const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');
const { MemoryManager, RuleStore, parseRuleIntent } = require('../dist-electron/electron/memory/index.js');
const { MemoryShutdownCoordinator } = require('../dist-electron/electron/memory/memoryShutdown.js');

function makeVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m42-'));
}

function cleanup(vaultPath) {
  fs.rmSync(vaultPath, { recursive: true, force: true });
}

function makeFakeManager() {
  const automatic = [];
  const manager = {
    automatic,
    vaultPath: makeVault(),
    buildHotMemoryContext: () => '',
    buildActiveRulesContext: () => '',
    getStats: () => ({ vaultPath: manager.vaultPath, status: 'READY', totalCount: 0, lastOperation: 'NONE', recalledCount: 0, lastMemoryIds: [] }),
    enqueueAutomaticTurn: (...args) => { automatic.push(args); return true; },
    applyRuleIntent: async () => ({ ok: true, changed: true, rule: { id: 'rule-test' } }),
    listRules: () => [],
    getRuleOperationState: () => ({ status: 'IDLE' }),
    remember: async () => null,
    forget: async () => ({ success: true, forgottenIds: [] }),
  };
  return manager;
}

function makeService(manager, options = {}) {
  const finalized = [];
  const reconnects = [];
  const { onUserTurnFinalized, ...serviceOptions } = options;
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
    onUserTurnFinalized: onUserTurnFinalized ?? ((event) => finalized.push(event)),
  }, manager, {
    inputFinalizationGraceMs: 20,
    responseWatchdogMs: 500,
    allowShortWatchdogForTests: true,
    ...serviceOptions,
  });
  service.session = {
    sendRealtimeInput() {},
    sendToolResponse() {},
    close() {},
  };
  service.intentionallyDisconnected = false;
  service.reconnectForActiveLanguage = async () => { reconnects.push(true); };
  return { service, finalized, reconnects };
}

function sendInput(service, text, finished = false) {
  service.handleMessage({ serverContent: { inputTranscription: { text, finished } } });
}

function sendOutput(service) {
  service.handleMessage({ serverContent: { outputTranscription: { text: 'Yanıt.' } } });
}

function sendTurnComplete(service) {
  service.handleMessage({ serverContent: { turnComplete: true } });
}

function sendGenerationComplete(service) {
  service.handleMessage({ serverContent: { generationComplete: true } });
}

function wait(ms = 45) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settle(service, ms = 45) {
  await wait(ms);
  if (service.pendingRuleOperation) await service.pendingRuleOperation;
  await new Promise((resolve) => setImmediate(resolve));
}

test('M4.2 explicit input final keeps the normal immediate finalization path', () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Ben Adıyamanlıyım.', true);
    assert.equal(live.finalized.length, 1);
    assert.equal(live.finalized[0].turnId, 1);
    assert.equal(live.service.lastFinalizationReason, 'explicit');
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 missing input final plus turnComplete uses bounded fallback exactly once', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Ben Adıyamanlıyım.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    assert.equal(live.finalized.length, 0);
    await settle(live.service);
    assert.equal(live.finalized.length, 1);
    assert.equal(live.finalized[0].turnId, 1);
    assert.equal(live.service.lastFinalizationReason, 'fallback');
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 generationComplete without turnComplete still finalizes after the grace period', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'ARVEX için güçlü beyin ekleyeceğiz.');
    sendOutput(live.service);
    sendGenerationComplete(live.service);
    await settle(live.service);
    assert.equal(live.finalized.length, 1);
    assert.equal(live.service.lastFinalizationReason, 'fallback');
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 late explicit final after fallback is ignored without a second ingestion', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  const text = 'Ben YTÜ’de okuyorum.';
  try {
    sendInput(live.service, text);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    sendInput(live.service, text, true);
    assert.equal(live.finalized.length, 1);
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 duplicate completion events cannot duplicate the finalized turn', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Bölümüm mekatronik mühendisliği.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(live.finalized.length, 1);
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 partial input with no server completion is not finalized', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Şunu kalıcı...');
    await wait(60);
    assert.equal(live.finalized.length, 0);
    assert.equal(manager.automatic.length, 0);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 mismatched completion turn id is diagnosed and not attached to the active turn', () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Ben Adıyamanlıyım.');
    live.service.handleMessage({ serverContent: { turnId: 0, turnComplete: true } });
    assert.deepEqual(live.service.lastTurnMismatch, { expected: 1, received: 0 });
    assert.equal(live.finalized.length, 0);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 durable rule command without input final persists once', async () => {
  const vault = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath: vault });
    await manager.initializeVault();
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => { applyCalls += 1; return originalApply(intent); };
    const live = makeService(manager);
    sendInput(live.service, 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service, 70);
    const loaded = await new RuleStore(vault).load();
    assert.equal(applyCalls, 1);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 1);
    assert.equal(loaded.rules[0].text.includes('kısa ve net'), true);
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});

test('M4.2 ordinary M1 fact without input final reaches automatic memory once', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Ben İstanbul’da yaşıyorum.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(manager.automatic.length, 1);
    assert.equal(manager.automatic[0][0], 'Ben İstanbul’da yaşıyorum.');
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 finalized user event is the exactly-once M2 ingestion boundary', async () => {
  const manager = makeFakeManager();
  let m2Records = 0;
  const live = makeService(manager, {
    onUserTurnFinalized: () => { m2Records += 1; },
  });
  try {
    sendInput(live.service, 'Bugün ARVEX M2 session testini tamamladık.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(m2Records, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 successful durable operation exposes SUCCESS only after RuleStore resolves', async () => {
  const vault = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath: vault });
    await manager.initializeVault();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const originalApply = manager.ruleStore.apply.bind(manager.ruleStore);
    manager.ruleStore.apply = async (intent) => { await gate; return originalApply(intent); };
    const pending = manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(manager.getRuleOperationState().status, 'PENDING');
    release();
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(manager.getRuleOperationState().status, 'SUCCESS');
  } finally {
    cleanup(vault);
  }
});

test('M4.2 no durable rule job means no PENDING or success claim state', async () => {
  const vault = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath: vault });
    await manager.initializeVault();
    assert.deepEqual(manager.getRuleOperationState(), { status: 'IDLE' });
  } finally {
    cleanup(vault);
  }
});

test('M4.2 failed durable operation exposes FAILURE and never SUCCESS', async () => {
  const vault = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath: vault });
    await manager.initializeVault();
    manager.ruleStore.apply = async () => ({ ok: false, changed: false, error: 'simulated failure' });
    const result = await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(result.ok, false);
    assert.equal(manager.getRuleOperationState().status, 'FAILURE');
  } finally {
    cleanup(vault);
  }
});

test('M4.2 reconnect after fallback rule write does not re-execute the command', async () => {
  const vault = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath: vault });
    await manager.initializeVault();
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => { applyCalls += 1; return originalApply(intent); };
    const live = makeService(manager);
    const text = 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.';
    sendInput(live.service, text);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service, 70);
    sendInput(live.service, text, true);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(applyCalls, 1);
    assert.equal((await new RuleStore(vault).load()).rules.filter((rule) => rule.status === 'active').length, 1);
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});

test('M4.2 interruption with only a partial fragment does not enter durable turn processing', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Bunda');
    live.service.handleMessage({ serverContent: { interrupted: true, turnComplete: true } });
    await wait(60);
    assert.equal(live.finalized.length, 0);
    assert.equal(manager.automatic.length, 0);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 shutdown finalizes a provider-completed pending turn before disconnect', () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Bugün ARVEX üzerinde çalıştık.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    live.service.finalizePendingUserTurnForShutdown();
    assert.equal(live.finalized.length, 1);
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.2 bounded shutdown still reaches a terminal outcome when a provider is stuck', async () => {
  let terminal = false;
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() {},
    beginSessionShutdown() {},
    drainAutomatic: async () => {},
    flushDaily: async () => { await new Promise(() => {}); },
    disposeCompiler() {},
  }, 80, 20);
  const started = Date.now();
  await coordinator.shutdown();
  terminal = true;
  assert.equal(terminal, true);
  assert.ok(Date.now() - started < 250);
});

test('M4.2 rules_list reports the canonical operation status', async () => {
  const vault = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath: vault });
    await manager.initializeVault();
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    const responses = [];
    const live = makeService(manager);
    live.service.session.sendToolResponse = (response) => responses.push(response);
    live.service.handleMessage({ toolCall: { functionCalls: [{ id: 'rules-1', name: 'rules_list', args: {} }] } });
    assert.equal(responses[0].functionResponses[0].response.output.operationStatus, 'SUCCESS');
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});
