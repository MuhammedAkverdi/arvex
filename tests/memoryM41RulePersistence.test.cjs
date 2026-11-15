const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');
const { MEMORY_TOOLS } = require('../dist-electron/electron/memory/memoryTools.js');
const {
  MemoryManager,
  RuleStore,
  ensureVaultStructure,
  parseRuleIntent,
} = require('../dist-electron/electron/memory/index.js');

function makeVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m41-'));
}

async function makeManager(vaultPath) {
  const manager = new MemoryManager({ vaultPath });
  await manager.initializeVault();
  return manager;
}

function cleanup(vaultPath) {
  fs.rmSync(vaultPath, { recursive: true, force: true });
}

function makeService(manager, overrides = {}) {
  const responses = [];
  const statuses = [];
  const finalized = [];
  let reconnects = 0;
  const service = new GeminiLiveService('', {
    onStatus: (status) => statuses.push(status),
    onTranscript() {},
    onClearAudio() {},
    onError() {},
    onAudio() {},
    onUserTurnFinalized: (event) => finalized.push(event),
    ...overrides.events,
  }, manager);
  service.session = {
    sendRealtimeInput() {},
    sendToolResponse: (response) => responses.push(response),
    close() {},
  };
  service.intentionallyDisconnected = false;
  service.reconnectForActiveLanguage = async () => {
    reconnects += 1;
  };
  return { service, responses, statuses, finalized, reconnects: () => reconnects };
}

function sendFinal(service, text) {
  service.handleMessage({ serverContent: { inputTranscription: { text, finished: true } } });
}

function sendTurnComplete(service) {
  service.handleMessage({ serverContent: { turnComplete: true } });
}

async function settleRuleOperation(service) {
  const operation = service.pendingRuleOperation;
  if (operation) await operation;
  await new Promise((resolve) => setImmediate(resolve));
}

async function readRules(vaultPath) {
  const store = new RuleStore(vaultPath);
  return store.load();
}

test('M4.1 exact durable voice transcript persists one active rule before refresh', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const live = makeService(manager);
    sendFinal(live.service, 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.');
    sendTurnComplete(live.service);
    await settleRuleOperation(live.service);
    const loaded = await readRules(dir);
    assert.equal(loaded.malformed, false);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 1);
    assert.match(loaded.rules.find((rule) => rule.status === 'active').text, /kısa ve net/iu);
    assert.equal(live.reconnects(), 1);
  } finally { cleanup(dir); }
});

test('M4.1 completed rule transcript survives an interruption and is processed once', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => { applyCalls += 1; return originalApply(intent); };
    const live = makeService(manager);
    sendFinal(live.service, 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.');
    live.service.handleMessage({ serverContent: { interrupted: true, turnComplete: true } });
    await settleRuleOperation(live.service);
    const loaded = await readRules(dir);
    assert.equal(applyCalls, 1);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 1);
  } finally { cleanup(dir); }
});

test('M4.1 partial or noisy interruption fragments never become rules', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    let applyCalls = 0;
    manager.applyRuleIntent = async () => { applyCalls += 1; return { ok: true, changed: true }; };
    const live = makeService(manager);
    live.service.handleMessage({ serverContent: { inputTranscription: { text: 'Bunda', finished: false } } });
    live.service.handleMessage({ serverContent: { interrupted: true, turnComplete: true } });
    live.service.handleMessage({ serverContent: { turnComplete: true } });
    const loaded = await readRules(dir);
    assert.equal(applyCalls, 0);
    assert.equal(loaded.rules.length, 0);
  } finally { cleanup(dir); }
});

test('M4.1 complete finalized text arriving after an interrupted fragment is assembled as one turn', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const live = makeService(manager);
    live.service.handleMessage({ serverContent: {
      interrupted: true,
      inputTranscription: { text: 'Şunu kalıcı kural yap: Varsayılan cevapların', finished: false },
    } });
    live.service.handleMessage({ serverContent: {
      inputTranscription: { text: ' kısa ve net olsun.', finished: true },
    } });
    sendTurnComplete(live.service);
    await settleRuleOperation(live.service);
    const loaded = await readRules(dir);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 1);
    assert.match(loaded.rules[0].text, /kısa ve net/iu);
  } finally { cleanup(dir); }
});

test('M4.1 duplicate delivery after reconnect is semantic-idempotent', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => { applyCalls += 1; return originalApply(intent); };
    const live = makeService(manager);
    const text = 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.';
    sendFinal(live.service, text); sendTurnComplete(live.service); await settleRuleOperation(live.service);
    sendFinal(live.service, text); sendTurnComplete(live.service); await settleRuleOperation(live.service);
    const loaded = await readRules(dir);
    assert.equal(applyCalls, 1);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 1);
  } finally { cleanup(dir); }
});

test('M4.1 failed rule write exposes no success/reconnect state', async () => {
  const dir = makeVault();
  const lines = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (line) => lines.push(String(line));
  console.log = (line) => lines.push(String(line));
  try {
    const manager = await makeManager(dir);
    manager.applyRuleIntent = async () => ({ ok: false, changed: false, error: 'simulated write failure' });
    const live = makeService(manager);
    sendFinal(live.service, 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.');
    sendTurnComplete(live.service);
    await settleRuleOperation(live.service);
    assert.equal(live.reconnects(), 0);
    assert.equal(lines.some((line) => line.includes('rule operation succeeded')), false);
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
    cleanup(dir);
  }
});

test('M4.1 successful mutation reloads as active startup context after restart', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const result = await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(result.ok, true);
    const restarted = await makeManager(dir);
    assert.match(restarted.buildActiveRulesContext(), /Varsayılan cevapların kısa ve net olsun/iu);
  } finally { cleanup(dir); }
});

test('M4.1 exact remove transcript archives the active rule', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    const live = makeService(manager);
    sendFinal(live.service, 'Varsayılan cevapların kısa olması kuralını kaldır.');
    sendTurnComplete(live.service);
    await settleRuleOperation(live.service);
    const loaded = await readRules(dir);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'active').length, 0);
    assert.equal(loaded.rules.filter((rule) => rule.status === 'archived').length, 1);
  } finally { cleanup(dir); }
});

test('M4.1 removing an absent rule fails safely without changing the file', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const file = RuleStore.filePath(dir);
    const before = await fsp.readFile(file, 'utf8');
    const result = await manager.applyRuleIntent(parseRuleIntent('Varsayılan cevapların kısa olması kuralını kaldır.'));
    const after = await fsp.readFile(file, 'utf8');
    assert.equal(result.ok, false);
    assert.equal(after, before);
  } finally { cleanup(dir); }
});

test('M4.1 temporary response request never mutates canonical rules', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    let applyCalls = 0;
    manager.applyRuleIntent = async () => { applyCalls += 1; return { ok: true, changed: true }; };
    const live = makeService(manager);
    sendFinal(live.service, 'Bu cevabı kısa ver.');
    sendTurnComplete(live.service);
    await new Promise((resolve) => setImmediate(resolve));
    const loaded = await readRules(dir);
    assert.equal(parseRuleIntent('Bu cevabı kısa ver.'), null);
    assert.equal(applyCalls, 0);
    assert.equal(loaded.rules.length, 0);
  } finally { cleanup(dir); }
});

test('M4.1 persistent-rule question uses rules_list instead of memory_recall', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(parseRuleIntent('Bizim kalıcı kuralımız neydi?').action, 'list');
    assert.equal(MEMORY_TOOLS.flatMap((tool) => tool.functionDeclarations).some((item) => item.name === 'rules_list'), true);
    const live = makeService(manager);
    live.service.handleMessage({ toolCall: { functionCalls: [{ id: 'rules-1', name: 'rules_list', args: {} }] } });
    const payload = live.responses[0].functionResponses[0].response;
    assert.equal(payload.output.found, true);
    assert.match(payload.output.rules[0].text, /kısa ve net/iu);
    sendTurnComplete(live.service);
  } finally { cleanup(dir); }
});

test('M4.1 finalized rule event is marked as Rules-only and does not enter ordinary turn memory', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const live = makeService(manager);
    sendFinal(live.service, 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.');
    assert.equal(live.finalized[0].isRuleIntent, true);
    sendTurnComplete(live.service);
  } finally { cleanup(dir); }
});

test('M4.1 Rules.md leaves no temporary file after an atomic mutation', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const result = await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    assert.equal(result.ok, true);
    const entries = await fsp.readdir(path.join(dir, '00 System'));
    assert.equal(entries.some((entry) => entry.includes('.tmp.')), false);
  } finally { cleanup(dir); }
});

test('M4.1 updated_at changes only for successful mutations', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const file = RuleStore.filePath(dir);
    await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    const first = (await fsp.readFile(file, 'utf8')).match(/^updated_at:\s*(.+)$/mu)[1];
    await new Promise((resolve) => setTimeout(resolve, 5));
    const noop = await manager.applyRuleIntent(parseRuleIntent('Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.'));
    const same = (await fsp.readFile(file, 'utf8')).match(/^updated_at:\s*(.+)$/mu)[1];
    assert.equal(noop.changed, false);
    assert.equal(same, first);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await manager.applyRuleIntent(parseRuleIntent('Varsayılan cevaplar orta uzunlukta olsun.'));
    const updated = (await fsp.readFile(file, 'utf8')).match(/^updated_at:\s*(.+)$/mu)[1];
    assert.notEqual(updated, first);
  } finally { cleanup(dir); }
});

test('M4.1 reconnect sees the new active rule context after the write resolves', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    const live = makeService(manager);
    const contexts = [];
    live.service.reconnectForActiveLanguage = async () => { contexts.push(manager.buildActiveRulesContext()); };
    sendFinal(live.service, 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.');
    sendTurnComplete(live.service);
    await settleRuleOperation(live.service);
    assert.equal(contexts.length, 1);
    assert.match(contexts[0], /Varsayılan cevapların kısa ve net olsun/iu);
  } finally { cleanup(dir); }
});

test('M4.1 reconnect cannot execute the same rule operation twice', async () => {
  const dir = makeVault();
  try {
    const manager = await makeManager(dir);
    let applyCalls = 0;
    const originalApply = manager.applyRuleIntent.bind(manager);
    manager.applyRuleIntent = async (intent) => { applyCalls += 1; return originalApply(intent); };
    const live = makeService(manager);
    const text = 'Şunu kalıcı kural yap: Varsayılan cevapların kısa ve net olsun.';
    sendFinal(live.service, text); sendTurnComplete(live.service); await settleRuleOperation(live.service);
    sendFinal(live.service, text); sendTurnComplete(live.service); await settleRuleOperation(live.service);
    assert.equal(applyCalls, 1);
    assert.equal(live.reconnects(), 1);
  } finally { cleanup(dir); }
});
