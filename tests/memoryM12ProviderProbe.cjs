/*
 * M1.2 development-only probe.
 *
 * This makes exactly one MemoryClassifier request, never writes to a vault,
 * and never retries outside the classifier's single provider attempt.
 * Run after `npm run build` with GEMINI_API_KEY in .env:
 *   node tests/memoryM12ProviderProbe.cjs
 */
const assert = require('node:assert/strict');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const {
  MemoryClassifier,
  MemoryClassifierApiError,
  diagnoseMemoryProviderError,
} = require('../dist-electron/electron/memory/index.js');
const { ARVEX_CONFIG } = require('../dist-electron/shared/arvexConfig.js');

const input = 'Bölümüm mekatronik mühendisliği. 1. sınıfa geçtim.';
const apiKey = String(process.env.GEMINI_API_KEY || '').trim();

function safeProbeResult(result) {
  const memories = Array.isArray(result.memories) ? result.memories : [];
  return {
    probe: 'ARVEX MEMORY M1.2',
    requestCount: 1,
    model: ARVEX_CONFIG.memoryModel,
    endpointFamily: 'GEMINI_DEVELOPER_API',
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

async function main() {
  assert.equal(ARVEX_CONFIG.memoryModel, 'gemini-3.8-flash');
  assert.ok(apiKey, 'GEMINI_API_KEY is required for the one-request provider probe');

  try {
    const result = await MemoryClassifier.evaluateTurn(
      input,
      'Anladım.',
      apiKey,
      {
        prefiltered: true,
        throwOnApiError: true,
        attempt: 1,
        maxAttempts: 1,
      },
    );

    console.log(JSON.stringify(safeProbeResult(result), null, 2));
  } catch (error) {
    const diagnostics = error instanceof MemoryClassifierApiError
      ? error.diagnostics
      : diagnoseMemoryProviderError(error, ARVEX_CONFIG.memoryModel, 1, 1);

    console.error(JSON.stringify({
      probe: 'ARVEX MEMORY M1.2',
      requestCount: 1,
      model: diagnostics.model,
      endpointFamily: diagnostics.endpointFamily,
      endpointBase: diagnostics.endpointBase,
      apiVersion: diagnostics.apiVersion,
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
    }, null, 2));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`M1.2 probe setup failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
