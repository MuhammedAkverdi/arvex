/*
 * M3 development-only real Vertex compiler probe.
 *
 * It creates a temporary source vault, makes exactly one M3 compiler request,
 * writes only inside that temporary vault, and removes it afterwards. It never
 * touches the canonical ARVEX Brain vault.
 * Run after `npm run build`:
 *   npm run test:memory-m3
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const { ThinkingLevel } = require('@google/genai');
const {
  KnowledgeCompiler,
  MemoryStore,
  ensureVaultStructure,
  resolveVertexMemoryProviderConfig,
} = require('../dist-electron/electron/memory/index.js');
const { ARVEX_CONFIG } = require('../dist-electron/shared/arvexConfig.js');

const now = '2026-09-17T19:30:00.000Z';

async function writeProbeSources(vaultPath) {
  await ensureVaultStructure(vaultPath);
  const store = new MemoryStore(vaultPath);
  const sources = [
    {
      id: 'mem_m3_probe_m1',
      subject: 'ARVEX M1',
      content: 'ARVEX M1 automatic durable memory was completed.',
      tags: ['m3-probe'],
    },
    {
      id: 'mem_m3_probe_m2',
      subject: 'ARVEX M2',
      content: 'ARVEX M2 session daily consolidation was completed.',
      tags: ['m3-probe'],
    },
    {
      id: 'mem_m3_probe_vertex',
      subject: 'ARVEX memory provider',
      content: 'ARVEX memory classifier uses Vertex AI.',
      tags: ['m3-probe'],
    },
  ];
  for (const source of sources) {
    await store.writeMemory({
      ...source,
      type: 'project',
      createdAt: now,
      updatedAt: now,
      status: 'active',
      confidence: 1,
      source: 'manual',
    });
  }
  return sources.length;
}

function safeSuccess(result, provider, latencyMs) {
  return {
    probe: 'ARVEX MEMORY M3',
    provider: 'vertex',
    model: ARVEX_CONFIG.memoryKnowledgeModel,
    location: provider.location,
    thinking: 'MEDIUM',
    request: 'success',
    requestCount: 1,
    latencyMs,
    inputSourceCount: result.inputSourceCount,
    claimsGenerated: result.claimsGenerated,
    validatedClaims: result.claimsValidated,
    rejectedClaims: result.claimsRejected,
    connectionsValidated: result.connectionsValidated,
    writtenToCanonicalVault: false,
    keyExposed: false,
  };
}

async function main() {
  assert.equal(ARVEX_CONFIG.memoryKnowledgeModel, 'gemini-3.8-flash');
  const baseProvider = resolveVertexMemoryProviderConfig();
  assert.ok(baseProvider.project, 'GOOGLE_CLOUD_PROJECT is required for the M3 probe');
  assert.ok(baseProvider.location, 'GOOGLE_CLOUD_LOCATION must resolve to a non-empty location');
  const provider = { ...baseProvider, thinkingLevel: ThinkingLevel.MEDIUM };
  const temporaryVault = await fs.mkdtemp(path.join(os.tmpdir(), 'arvex-m3-probe-'));
  try {
    const inputSourceCount = await writeProbeSources(temporaryVault);
    const compiler = new KnowledgeCompiler({ vaultPath: temporaryVault, providerConfig: provider });
    const startedAt = Date.now();
    const result = await compiler.compileEntity('ARVEX', { force: true });
    const latencyMs = Date.now() - startedAt;
    assert.equal(result.requestAttempted, true);
    assert.equal(result.written, true, result.failure || 'M3 compiler did not produce a document');
    assert.ok(result.document, 'M3 probe document is missing');
    assert.equal(result.document.entity, 'ARVEX');
    assert.ok(result.claimsValidated > 0, 'M3 probe returned no validated claims');
    console.log(JSON.stringify({
      ...safeSuccess(result, provider, latencyMs),
      sourceFixtureCount: inputSourceCount,
    }, null, 2));
  } catch (error) {
    const diagnostics = error?.diagnostics || null;
    console.error(JSON.stringify({
      probe: 'ARVEX MEMORY M3',
      provider: 'vertex',
      model: ARVEX_CONFIG.memoryKnowledgeModel,
      location: provider.location,
      thinking: 'MEDIUM',
      request: 'failure',
      requestCount: 1,
      status: diagnostics?.status ?? 'unknown',
      providerCode: diagnostics?.providerCode ?? 'unknown',
      providerStatus: diagnostics?.providerStatus ?? 'unknown',
      providerReason: diagnostics?.providerReason ?? (error instanceof Error ? error.message : 'unknown provider failure'),
      failureClass: diagnostics?.failureClass ?? 'UNKNOWN_PROVIDER_ERROR',
      writtenToCanonicalVault: false,
      keyExposed: false,
    }, null, 2));
    process.exitCode = 1;
  } finally {
    await fs.rm(temporaryVault, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(JSON.stringify({
    probe: 'ARVEX MEMORY M3',
    request: 'setup-failure',
    reason: error instanceof Error ? error.message : 'unknown setup failure',
    writtenToCanonicalVault: false,
    keyExposed: false,
  }, null, 2));
  process.exitCode = 1;
});
