const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');
const {
  MemoryManager,
  MemoryShutdownCoordinator,
  RuleStore,
  parseRuleIntent,
} = require('../dist-electron/electron/memory/index.js');

function makeVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m43-'));
}

function cleanup(vaultPath) {
  fs.rmSync(vaultPath, { recursive: true, force: true });
}

async function makeManager(vaultPath) {
  const manager = new MemoryManager({ vaultPath });
  await manager.initializeVault();
  return manager;
}

function makeFakeManager() {
  const automatic = [];
  const manager = {
    vaultPath: makeVault(),
    automatic,
    buildHotMemoryContext: () => '',
    buildActiveRulesContext: () => '',
    getStats: () => ({
      vaultPath: manager.vaultPath,
      status: 'READY',
      totalCount: 0,
      lastOperation: 'NONE',
      recalledCount: 0,
      lastMemoryIds: [],
    }),
    enqueueAutomaticTurn: (...args) => {
      automatic.push(args);
      return true;
    },
    applyRuleIntent: async () => ({ ok: true, changed: true, rule: { id: 'rule-test' } }),
    listRules: () => [],
    getRuleOperationState: () => ({ status: 'IDLE' }),
    getRuleStatus: () => ({
      activeCount: 0,
      pendingCount: 0,
      lastOperation: { status: 'NONE' },
    }),
    remember: async () => null,
    forget: async () => ({ success: true, forgottenIds: [] }),
  };
  return manager;
}

function makeService(manager, overrides = {}) {
  const finalized = [];
  const responses = [];
  const reconnects = [];
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
    onUserTurnFinalized: (event) => finalized.push(event),
  }, manager, {
    inputFinalizationGraceMs: 15,
    responseWatchdogMs: 500,
    allowShortWatchdogForTests: true,
    ...overrides,
  });
  service.session = {
    sendRealtimeInput() {},
    sendToolResponse: (response) => responses.push(response),
    close() {},
  };
  service.intentionallyDisconnected = false;
  service.reconnectForActiveLanguage = async () => {
    reconnects.push(true);
  };
  return { service, finalized, responses, reconnects };
}

function sendInput(service, text, finished = true) {
  service.handleMessage({
    serverContent: { inputTranscription: { text, finished } },
  });
}

function sendOutput(service, text = 'Yanıt.') {
  service.handleMessage({
    serverContent: { outputTranscription: { text } },
  });
}

function sendTurnComplete(service) {
  service.handleMessage({ serverContent: { turnComplete: true } });
}

async function settle(service, milliseconds = 50) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
  if (service.pendingRuleOperation) await service.pendingRuleOperation;
  await new Promise((resolve) => setImmediate(resolve));
}

function semanticText(text) {
  return text
    .normalize('NFC')
    .toLocaleLowerCase('tr-TR')
    .replace(/[.!?,;:…-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

test('M4.3 colon, period, comma, and no-punctuation durable markers route to the same add slot', () => {
  const body = 'Varsayılan cevapların kısa ve net olsun.';
  const inputs = [
    'Şunu kalıcı kural yap: ' + body,
    'Şunu kalıcı kural yap. ' + body,
    'Şunu kalıcı kural yap, ' + body.toLocaleLowerCase('tr-TR'),
    'Şunu kalıcı kural yap ' + body.toLocaleLowerCase('tr-TR'),
  ];
  for (const input of inputs) {
    const intent = parseRuleIntent(input);
    assert.equal(intent?.action, 'add');
    assert.equal(intent?.slot, 'response-style');
    assert.equal(semanticText(intent?.text || ''), semanticText(body));
    assert.doesNotMatch(intent?.text || '', /kalıcı\s+kural\s+yap/iu);
  }
});

test('M4.3 casing, Unicode normalization, and repeated spaces do not change explicit routing', () => {
  const intent = parseRuleIntent('ŞUNU   KALİCİ KURAL YAP .   Varsayılan cevapların kısa ve net olsun.');
  assert.equal(intent?.action, 'add');
  assert.equal(intent?.slot, 'response-style');
  assert.match(intent?.text || '', /kısa ve net/iu);
});

test('M4.3 kural olarak kaydet is a local explicit add marker', () => {
  const intent = parseRuleIntent('Kural olarak kaydet: Varsayılan cevapların kısa ve net olsun.');
  assert.equal(intent?.action, 'add');
  assert.match(intent?.text || '', /^Varsayılan cevapların/iu);
});

test('M4.3 temporary request is not persistent rule intent', () => {
  assert.equal(parseRuleIntent('Bu cevabı kısa ver.'), null);
  assert.equal(parseRuleIntent('Bugün kısa konuş.'), null);
});

test('M4.3 descriptive preference remains outside the rule router', () => {
  assert.equal(parseRuleIntent('Genelde kısa cevapları seviyorum.'), null);
});

test('M4.3 complete explicit period command uses RuleStore only and never enqueues M1', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => {
      applyCalls += 1;
      return originalApply(intent);
    };
    const live = makeService(manager);
    sendInput(live.service, 'Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    const rules = await new RuleStore(vault).load();
    assert.equal(applyCalls, 1);
    assert.equal(manager.getStats().lastOperation, 'NONE');
    assert.equal(rules.rules.filter((rule) => rule.status === 'active').length, 1);
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});

test('M4.3 explicit marker without a safe body fails closed and does not enter M1', async () => {
  const manager = makeFakeManager();
  let ruleIntent;
  manager.applyRuleIntent = async (intent) => {
    ruleIntent = intent;
    return { ok: false, changed: false, error: intent.error || 'invalid' };
  };
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Şunu kalıcı kural yap.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(ruleIntent.action, 'add');
    assert.match(ruleIntent.error, /missing|short/iu);
    assert.equal(manager.automatic.length, 0);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.3 duplicate delivery/reconnect produces one active rule', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => {
      applyCalls += 1;
      return originalApply(intent);
    };
    const live = makeService(manager);
    const text = 'Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.';
    sendInput(live.service, text);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    sendInput(live.service, text);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    const rules = await new RuleStore(vault).load();
    assert.equal(applyCalls, 1);
    assert.equal(rules.rules.filter((rule) => rule.status === 'active').length, 1);
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});

test('M4.3 rules_list with no active and no pending operation is authoritative', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    const live = makeService(manager);
    live.service.handleMessage({ toolCall: { functionCalls: [{ id: 'rules-empty', name: 'rules_list', args: {} }] } });
    const output = live.responses[0].functionResponses[0].response.output;
    assert.equal(output.activeCount, 0);
    assert.equal(output.pendingCount, 0);
    assert.equal(output.lastOperation.status, 'NONE');
    assert.equal(output.found, false);
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});

test('M4.3 pending count exists only while a real RuleStore mutation is in flight', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const originalApply = manager.ruleStore.apply.bind(manager.ruleStore);
    manager.ruleStore.apply = async (intent) => {
      await gate;
      return originalApply(intent);
    };
    const pending = manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(manager.getRuleStatus().pendingCount, 1);
    assert.equal(manager.getRuleStatus().lastOperation.status, 'PENDING');
    release();
    await pending;
    assert.equal(manager.getRuleStatus().pendingCount, 0);
    assert.equal(manager.getRuleStatus().lastOperation.status, 'SUCCESS');
  } finally {
    cleanup(vault);
  }
});

test('M4.3 successful RuleStore mutation exposes SUCCESS after disk persistence', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    const result = await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(result.ok, true);
    assert.equal(manager.getRuleStatus().lastOperation.status, 'SUCCESS');
    assert.equal(manager.getRuleStatus().activeCount, 1);
    assert.equal(fs.existsSync(RuleStore.filePath(vault)), true);
  } finally {
    cleanup(vault);
  }
});

test('M4.3 failed RuleStore mutation exposes FAILURE and no success state', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    manager.ruleStore.apply = async () => ({ ok: false, changed: false, error: 'simulated write failure' });
    const result = await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(result.ok, false);
    assert.equal(manager.getRuleStatus().lastOperation.status, 'FAILURE');
    assert.equal(manager.getRuleStatus().pendingCount, 0);
  } finally {
    cleanup(vault);
  }
});

test('M4.3 remove parser accepts the equivalent response-style phrasings', () => {
  const inputs = [
    'Varsayılan cevapların kısa olması kuralını kaldır.',
    'Varsayılan cevapların kısa olmasıyla ilgili kuralı kaldır.',
    'Bu kısa cevap kuralını kaldır.',
  ];
  for (const input of inputs) {
    const intent = parseRuleIntent(input);
    assert.equal(intent?.action, 'remove');
    assert.equal(intent?.slot, 'response-style');
  }
});

test('M4.3 remove matching response-style rule archives it conservatively', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.'));
    const result = await manager.applyRuleIntent(parseRuleIntent('Bu kısa cevap kuralını kaldır.'));
    assert.equal(result.ok, true);
    const loaded = await new RuleStore(vault).load();
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 0);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'archived').length, 1);
  } finally {
    cleanup(vault);
  }
});

test('M4.3 ambiguous text removal fails without mutating any active rule', async () => {
  const vault = makeVault();
  try {
    const store = new RuleStore(vault);
    await store.ensureFile();
    await store.load();
    await store.addOrUpdate('Keep the shared project note.', 'alpha');
    await store.addOrUpdate('Keep the shared project preference.', 'beta');
    const before = await fsp.readFile(RuleStore.filePath(vault), 'utf8');
    const result = await store.remove('shared');
    const after = await fsp.readFile(RuleStore.filePath(vault), 'utf8');
    assert.equal(result.ok, false);
    assert.match(result.error, /multiple|clarification/iu);
    assert.equal(after, before);
    assert.equal((await store.load()).rules.filter((rule) => rule.status === 'active').length, 2);
  } finally {
    cleanup(vault);
  }
});

test('M4.3 active rule reloads after restart and remains canonical for a rule query', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.'));
    const restarted = await makeManager(vault);
    const listResult = await restarted.applyRuleIntent(parseRuleIntent('Bizim kalıcı kuralımız neydi?'));
    assert.equal(listResult.ok, true);
    assert.equal(listResult.rules.length, 1);
    assert.match(restarted.buildActiveRulesContext(), /kısa ve net/iu);
  } finally {
    cleanup(vault);
  }
});

test('M4.3 rule event is isolated while ordinary user facts retain the M1/M2 route', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.');
    assert.equal(live.finalized[0].isRuleIntent, true);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    sendInput(live.service, 'Ben Adıyamanlıyım.');
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(live.finalized.length, 2);
    assert.equal(live.finalized[1].isRuleIntent, false);
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.3 M4.2 fallback finalization still delivers one ordinary turn', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Bugün ARVEX üzerinde çalıştık.', false);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    assert.equal(live.finalized.length, 0);
    await settle(live.service, 60);
    assert.equal(live.finalized.length, 1);
    assert.equal(live.finalized[0].isRuleIntent, false);
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});

test('M4.3 rules_list returns the last failed add without pretending it is pending', async () => {
  const vault = makeVault();
  try {
    const manager = await makeManager(vault);
    manager.ruleStore.apply = async () => ({ ok: false, changed: false, error: 'simulated failure' });
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap. Varsayılan cevapların kısa ve net olsun.'));
    const live = makeService(manager);
    live.service.handleMessage({ toolCall: { functionCalls: [{ id: 'rules-failed', name: 'rules_list', args: {} }] } });
    const output = live.responses[0].functionResponses[0].response.output;
    assert.equal(output.activeCount, 0);
    assert.equal(output.pendingCount, 0);
    assert.equal(output.lastOperation.status, 'FAILURE');
    assert.equal(output.lastOperation.action, 'add');
    live.service.disconnect();
  } finally {
    cleanup(vault);
  }
});

test('M4.3 shutdown routing remains bounded and flushes once', async () => {
  let flushes = 0;
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() {},
    beginSessionShutdown() {},
    drainAutomatic: async () => {},
    flushDaily: async () => { flushes += 1; },
    disposeCompiler() {},
  }, 100, 20);
  await coordinator.shutdown();
  assert.equal(flushes, 1);
});

test('M4.3 colon-separated command remains an explicit add after normalization', () => {
  const intent = parseRuleIntent('Şunu kalıcı kural yap: Cevapları Türkçe ver.');
  assert.equal(intent?.action, 'add');
  assert.equal(intent?.text, 'Cevapları Türkçe ver.');
});

test('M4.3 period-separated command remains an explicit add after normalization', () => {
  const intent = parseRuleIntent('Şunu kalıcı kural yap. Cevapları Türkçe ver.');
  assert.equal(intent?.action, 'add');
  assert.equal(intent?.text, 'Cevapları Türkçe ver.');
});

test('M4.3 comma-separated command remains an explicit add after normalization', () => {
  const intent = parseRuleIntent('Şunu kalıcı kural yap, cevapları Türkçe ver.');
  assert.equal(intent?.action, 'add');
  assert.equal(intent?.text, 'cevapları Türkçe ver.');
});

test('M4.3 no-punctuation command remains an explicit add after normalization', () => {
  const intent = parseRuleIntent('Şunu kalıcı kural yap cevapları Türkçe ver.');
  assert.equal(intent?.action, 'add');
  assert.equal(intent?.text, 'cevapları Türkçe ver.');
});

test('M4.3 ordinary finalized turn remains eligible for the existing M2 observation boundary', async () => {
  const manager = makeFakeManager();
  const live = makeService(manager);
  try {
    sendInput(live.service, 'Bugün ARVEX hafızası üzerinde çalıştık.', true);
    sendOutput(live.service);
    sendTurnComplete(live.service);
    await settle(live.service);
    assert.equal(live.finalized.length, 1);
    assert.equal(live.finalized[0].isRuleIntent, false);
    assert.equal(manager.automatic.length, 1);
  } finally {
    live.service.disconnect();
    cleanup(manager.vaultPath);
  }
});
