const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');
const {
  MemoryManager,
  MemoryClassifier,
  normalizeExplicitRemember,
  explicitNamedProject,
} = require('../dist-electron/electron/memory/index.js');

// The exact failed utterance from the accepted audio test (ASR style).
const REAL_UTTERANCE = 'Yakın şimdi sana bir tane daha bilgi ekleyeceğim. Ben bir tane daha proje geliştiriyorum. Trace. Adı. Onu da hafızama kaydet.';

function makeVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-explicit-project-'));
}

function cleanup(vaultPath) {
  fs.rmSync(vaultPath, { recursive: true, force: true });
}

function explicitPayload(input) {
  const explicit = MemoryClassifier.checkExplicit(input);
  assert.equal(explicit.isExplicit, true, `explicit: ${input}`);
  assert.equal(explicit.action, 'remember', `remember: ${input}`);
  return normalizeExplicitRemember(explicit.extractedText);
}

async function withManager(run) {
  const vaultPath = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();
    await run(manager, vaultPath);
  } finally {
    cleanup(vaultPath);
  }
}

function assertTraceProjectItem(item, vaultPath) {
  assert.ok(item);
  assert.equal(item.type, 'project');
  assert.equal(item.subject, 'TRACE');
  assert.ok(item.tags.includes('project:TRACE'), `tags: ${item.tags.join(',')}`);
  assert.ok(!/^Yakın şimdi sana/u.test(item.content), `content: ${item.content}`);
  assert.ok(!/hafızama|kaydet/iu.test(item.content), 'command words are not stored');
  assert.ok(/TRACE/u.test(item.content));
  assert.ok(item.filePath.startsWith('30 Projects'), item.filePath);
  assert.ok(!item.filePath.includes('Yakın şimdi sana'), item.filePath);
  assert.ok(fs.existsSync(path.join(vaultPath, item.filePath)));
}

test('explicit project 1: real ASR utterance stores project TRACE, not the conversational preamble', async () => {
  const explicit = MemoryClassifier.checkExplicit(REAL_UTTERANCE);
  assert.equal(explicit.isExplicit, true);
  assert.equal(explicit.action, 'remember');
  const payload = normalizeExplicitRemember(explicit.extractedText);
  assert.deepEqual(payload, {
    content: 'TRACE adında bir proje daha geliştiriyorum.',
    subject: 'TRACE',
    type: 'project',
    tags: ['project:TRACE'],
  });
  await withManager(async (manager, vaultPath) => {
    const item = await manager.remember({ ...payload, source: 'explicit' });
    assertTraceProjectItem(item, vaultPath);
  });
});

test('explicit project 1b: real utterance through the Live explicit router writes TRACE (zero provider)', async () => {
  await withManager(async (manager, vaultPath) => {
    const service = new GeminiLiveService('', {
      onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
    }, manager, { inputFinalizationGraceMs: 20, responseWatchdogMs: 500, allowShortWatchdogForTests: true });
    service.session = { sendRealtimeInput() {}, sendToolResponse() {}, close() {} };
    service.intentionallyDisconnected = false;
    let automatic = 0;
    manager.enqueueAutomaticTurn = () => { automatic += 1; return true; };
    try {
      service.handleMessage({ serverContent: { inputTranscription: { text: REAL_UTTERANCE, finished: true } } });
      const item = await service.pendingMemoryWrite;
      assertTraceProjectItem(item, vaultPath);
      const active = manager.memoryCache.filter((memory) => memory.status === 'active');
      assert.equal(active.length, 1);
      assert.equal(automatic, 0, 'explicit command never reaches the automatic classifier');
      const files = fs.readdirSync(path.join(vaultPath, '30 Projects'));
      assert.ok(files.every((file) => !file.startsWith('Yakın')), files.join(','));
    } finally {
      service.disconnect();
    }
  });
});

test('explicit project 2-5: named project forms resolve to TRACE', async () => {
  const cases = [
    ['TRACE adında bir proje geliştiriyorum, bunu kaydet.', 'TRACE adında bir proje geliştiriyorum.'],
    ['Bir projem daha var. Adı TRACE. Bunu hafızana kaydet.', 'TRACE adında bir projem daha var.'],
    ['Ben bir tane daha proje geliştiriyorum. TRACE. Adı. Onu da hafızama kaydet.', 'TRACE adında bir proje daha geliştiriyorum.'],
    ['TRACE projesini geliştiriyorum, bunu kaydet.', 'TRACE adında bir proje geliştiriyorum.'],
    ['Bir proje daha geliştiriyorum; adı TRACE. Bunu hatırla.', 'TRACE adında bir proje daha geliştiriyorum.'],
  ];
  for (const [input, content] of cases) {
    const payload = explicitPayload(input);
    assert.equal(payload.type, 'project', input);
    assert.equal(payload.subject, 'TRACE', input);
    assert.equal(payload.content, content, input);
  }
  await withManager(async (manager, vaultPath) => {
    const item = await manager.remember({ ...explicitPayload(cases[1][0]), source: 'explicit' });
    assertTraceProjectItem(item, vaultPath);
  });
});

test('explicit project 5-6: simple explicit facts keep their existing behavior', async () => {
  const cases = [
    ['Benim adım Ali, bunu kaydet.', 'Benim adım Ali'],
    ['YTÜ de okuyorum, bunu kaydet.', 'YTÜ de okuyorum'],
    ["YTÜ'de okuyorum, bunu kaydet.", "YTÜ'de okuyorum"],
    ['Antigravity kullanacağız, bunu hatırla.', 'Antigravity kullanacağız'],
    ['Bunu hatırla: Bundan sonra projede Antigravity kullanacağız.', 'Bundan sonra projede Antigravity kullanacağız.'],
  ];
  for (const [input, content] of cases) {
    assert.deepEqual(explicitPayload(input), { content }, input);
  }
  await withManager(async (manager) => {
    const name = await manager.remember({ ...explicitPayload('Benim adım Ali, bunu kaydet.'), source: 'explicit' });
    assert.equal(name.type, 'profile');
    assert.equal(name.content, 'Benim adım Ali');
    const school = await manager.remember({ ...explicitPayload('YTÜ de okuyorum, bunu kaydet.'), source: 'explicit' });
    assert.equal(school.type, 'profile');
    assert.ok(!school.tags.some((tag) => tag.startsWith('project:')));
  });
});

test('explicit project 7-9: no project name is invented without structural evidence', () => {
  const cases = [
    'Bir proje geliştiriyorum, bunu kaydet.',
    'Yeni bir fikrim var, bunu kaydet.',
    'Projeye TRACE özelliği ekleyeceğim, bunu kaydet.',
    'Projeye TRACE özelliğini ekleyeceğim, bunu kaydet.',
    'TRACE kelimesini seviyorum, bunu kaydet.',
    'TRACE hakkında araştırma yap, bunu kaydet.',
    // Two names are ambiguous: fail closed to the ordinary fact.
    'TRACE ve ARVEX adında iki proje geliştiriyorum, bunu kaydet.',
    'Bir proje geliştiriyorum. TRACE. Adı. ARVEX. Adı. Bunu kaydet.',
    // A naming sentence alone (no project assertion) is not enough.
    'Kedimin adı Trace, bunu kaydet.',
  ];
  for (const input of cases) {
    const explicit = MemoryClassifier.checkExplicit(input);
    const payload = normalizeExplicitRemember(explicit.extractedText);
    assert.equal(payload.subject, undefined, input);
    assert.equal(payload.type, undefined, input);
    assert.equal(payload.content, explicit.extractedText, input);
  }
  assert.equal(explicitNamedProject('Bir proje geliştiriyorum. Proje adı'), undefined);
});

test('explicit project 10: forget routing and "onu da hafızama kaydet" command detection', async () => {
  const forget = MemoryClassifier.checkExplicit('Antigravity kararını unut.');
  assert.equal(forget.action, 'forget');
  assert.equal(forget.query, 'Antigravity');
  assert.equal(MemoryClassifier.checkExplicit('Bunu unut.').query, 'last');
  const suffix = MemoryClassifier.checkExplicit('Kahveyi şekersiz içerim. Onu da hafızama kaydet.');
  assert.equal(suffix.action, 'remember');
  assert.equal(suffix.extractedText, 'Kahveyi şekersiz içerim');

  await withManager(async (manager) => {
    const item = await manager.remember({ ...explicitPayload(REAL_UTTERANCE), source: 'explicit' });
    const result = await manager.forget('TRACE');
    assert.equal(result.success, true);
    assert.deepEqual(result.forgottenIds, [item.id]);
  });
});
