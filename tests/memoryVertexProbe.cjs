/*
 * M1.3 development-only Vertex classifier probe.
 *
 * This makes exactly one classifier request, uses ADC through the Vertex
 * client, never writes to a vault, and never invokes the Live client.
 * Run after `npm run build`:
 *   npm run test:memory-vertex
 */
const assert = require('node:assert/strict');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const {
  MemoryClassifier,
  MemoryClassifierApiError,
  diagnoseMemoryProviderError,
  resolveVertexMemoryProviderConfig,
} = require('../dist-electron/electron/memory/index.js');
const {
  VERTEX_MEMORY_PROVIDER_ENDPOINT,
} = require('../dist-electron/electron/memory/memoryProviderDiagnostics.js');
const { ARVEX_CONFIG } = require('../dist-electron/shared/arvexConfig.js');

const input = 'Bölümüm mekatronik mühendisliği. 1. sınıfa geçtim.';

function safeProbeResult(result, latencyMs, providerConfig) {
  const memories = Array.isArray(result.memories) ? result.memories : [];
  return {
    probe: 'ARVEX MEMORY M1.3',
    provider: 'vertex',
    requestCount: 1,
    model: ARVEX_CONFIG.memoryModel,
    location: providerConfig.location,
    thinking: providerConfig.thinkingLevel,
    request: 'success',
    latencyMs,
    shouldRemember: result.shouldRemember === true,
    candidateCount: result.classifierCandidateCount ?? memories.length,
    acceptedMemories: memories.map((memory) => ({
      type: memory.type,
      subject: memory.subject,
      memory: memory.memory,
      confidence: memory.confidence,
    })),
    keyExposed: false,
  };
}

function safeFailureResult(diagnostics, latencyMs, providerConfig) {
  return {
    probe: 'ARVEX MEMORY M1.3',
    provider: diagnostics.provider,
    requestCount: 1,
    model: diagnostics.model,
    location: providerConfig.location,
    thinking: providerConfig.thinkingLevel,
    request: 'failure',
    latencyMs,
    endpointFamily: diagnostics.endpointFamily,
    status: diagnostics.status,
    providerCode: diagnostics.providerCode,
    providerStatus: diagnostics.providerStatus,
    providerReason: diagnostics.providerReason,
    providerMessage: diagnostics.providerMessage,
    retryAfterMs: diagnostics.retryAfterMs,
    retryAfterSource: diagnostics.retryAfterSource,
    failureClass: diagnostics.failureClass,
    attempt: `${diagnostics.attempt}/${diagnostics.maxAttempts}`,
    keyExposed: false,
  };
}

async function main() {
  assert.equal(ARVEX_CONFIG.memoryProvider, 'vertex');
  assert.equal(ARVEX_CONFIG.memoryModel, 'gemini-3.8-flash');

  const providerConfig = resolveVertexMemoryProviderConfig();
  assert.ok(providerConfig.project, 'GOOGLE_CLOUD_PROJECT is required for the Vertex probe');
  assert.ok(providerConfig.location, 'GOOGLE_CLOUD_LOCATION must resolve to a non-empty location');

  const startedAt = Date.now();
  try {
    // The third argument is retained only for the existing call contract. The
    // Vertex classifier intentionally does not read or forward it as apiKey.
    const result = await MemoryClassifier.evaluateTurn(
      input,
      'Anladım.',
      '',
      {
        prefiltered: true,
        throwOnApiError: true,
        attempt: 1,
        maxAttempts: 1,
        providerConfig,
      },
    );

    const memories = Array.isArray(result.memories) ? result.memories : [];
    const serialized = memories.map((memory) => `${memory.subject} ${memory.memory}`).join(' ');
    assert.equal(result.shouldRemember, true, 'Vertex classifier must accept the durable turn');
    assert.equal(memories.length, 2, 'Vertex classifier must return exactly the two asserted facts');
    assert.match(serialized, /mekatronik/i, 'Department fact is missing');
    assert.match(serialized, /(?:1\.?\s*sınıf|birinci\s*sınıf)/i, 'Class/year fact is missing');
    assert.ok(!/üniversite|university|istanbul|yaş/i.test(serialized), 'Classifier invented a third fact');

    console.log(JSON.stringify(safeProbeResult(result, Date.now() - startedAt, providerConfig), null, 2));
  } catch (error) {
    const diagnostics = error instanceof MemoryClassifierApiError
      ? error.diagnostics
      : diagnoseMemoryProviderError(
        error,
        ARVEX_CONFIG.memoryModel,
        1,
        1,
        VERTEX_MEMORY_PROVIDER_ENDPOINT,
        { location: providerConfig.location, thinkingLevel: providerConfig.thinkingLevel },
      );

    console.error(JSON.stringify(safeFailureResult(diagnostics, Date.now() - startedAt, providerConfig), null, 2));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(JSON.stringify({
    probe: 'ARVEX MEMORY M1.3',
    requestCount: 0,
    request: 'setup-failure',
    message: error instanceof Error ? error.message : 'unknown setup failure',
    keyExposed: false,
  }, null, 2));
  process.exitCode = 1;
});
