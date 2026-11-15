/*
 * M2 development-only Vertex session/daily consolidation probe.
 *
 * This invokes only the real Vertex-backed consolidation classifier. It does
 * not instantiate MemoryManager, does not flush a session, and never writes
 * to the canonical ARVEX Brain vault.
 * Run after `npm run build`:
 *   npm run test:memory-m2
 */
const assert = require('node:assert/strict');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const {
  DailyConsolidationClassifier,
  resolveVertexMemoryProviderConfig,
} = require('../dist-electron/electron/memory/index.js');
const { ARVEX_CONFIG } = require('../dist-electron/shared/arvexConfig.js');

const snapshot = {
  sessionId: 'session_m2_probe_20260917',
  startedAt: '2026-09-17T19:30:00.000Z',
  lastActivityAt: '2026-09-17T19:35:00.000Z',
  truncatedTurnCount: 0,
  contentFingerprint: 'm2-probe-fingerprint',
  turns: [
    { recordedAt: '2026-09-17T19:30:00.000Z', text: 'ARVEX hafıza sistemindeki M1 aşamasını tamamladık.' },
    { recordedAt: '2026-09-17T19:32:00.000Z', text: 'Vertex AI classifier artık çalışıyor.' },
    { recordedAt: '2026-09-17T19:34:00.000Z', text: 'Sıradaki aşama M2 session ve daily consolidation.' },
  ],
  memoryEvents: [],
};

function safeSuccess(result, latencyMs, providerConfig) {
  return {
    probe: 'ARVEX MEMORY M2',
    provider: 'vertex',
    requestCount: 1,
    model: ARVEX_CONFIG.memoryModel,
    location: providerConfig.location,
    thinking: providerConfig.thinkingLevel,
    request: 'success',
    latencyMs,
    shouldWrite: result.shouldWrite === true,
    summaryItems: result.summary.length,
    summary: result.summary.map((item) => ({
      category: item.category,
      importance: item.importance,
      text: item.text,
    })),
    vaultWrite: false,
    keyExposed: false,
  };
}

function safeFailure(classifier, latencyMs, providerConfig, reason) {
  const diagnostics = classifier.lastDiagnostics;
  return {
    probe: 'ARVEX MEMORY M2',
    provider: 'vertex',
    requestCount: 1,
    model: ARVEX_CONFIG.memoryModel,
    location: providerConfig.location,
    thinking: providerConfig.thinkingLevel,
    request: 'failure',
    latencyMs,
    status: diagnostics?.status ?? 'unknown',
    providerCode: diagnostics?.providerCode ?? 'unknown',
    providerStatus: diagnostics?.providerStatus ?? 'unknown',
    providerReason: diagnostics?.providerReason ?? reason,
    providerMessage: diagnostics?.providerMessage ?? reason,
    failureClass: diagnostics?.failureClass ?? 'UNKNOWN_PROVIDER_ERROR',
    keyExposed: false,
    vaultWrite: false,
  };
}

async function main() {
  assert.equal(ARVEX_CONFIG.memoryProvider, 'vertex');
  assert.equal(ARVEX_CONFIG.memoryModel, 'gemini-3.8-flash');
  const providerConfig = resolveVertexMemoryProviderConfig();
  assert.ok(providerConfig.project, 'GOOGLE_CLOUD_PROJECT is required for the M2 probe');
  assert.ok(providerConfig.location, 'GOOGLE_CLOUD_LOCATION must resolve to a non-empty location');

  const classifier = new DailyConsolidationClassifier({ providerConfig });
  const startedAt = Date.now();
  const result = await classifier.evaluate(snapshot);
  const latencyMs = Date.now() - startedAt;
  if (!result.shouldWrite || result.summary.length === 0) {
    console.error(JSON.stringify(safeFailure(classifier, latencyMs, providerConfig, 'structured result did not request a daily write'), null, 2));
    process.exitCode = 1;
    return;
  }

  console.log(JSON.stringify(safeSuccess(result, latencyMs, providerConfig), null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({
    probe: 'ARVEX MEMORY M2',
    provider: 'vertex',
    request: 'setup-failure',
    reason: error instanceof Error ? error.message : 'unknown setup failure',
    keyExposed: false,
    vaultWrite: false,
  }, null, 2));
  process.exitCode = 1;
});
