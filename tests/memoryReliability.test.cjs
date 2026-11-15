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
  validateCandidateAgainstUserPolarity,
  hasNegatedProjectAssertion,
} = require('../dist-electron/electron/memory/index.js');

const ADAYIM = 'Şimdi sana bir tane daha bilgi ekleyeceğim. Ben bir tane daha proje geliştiriyorum. Adı Adayım. Onu da hafızama kaydet.';

function makeVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-reliability-'));
}

async function withManager(run) {
  const vaultPath = makeVault();
  try {
    const manager = new MemoryManager({ vaultPath });
    await manager.initializeVault();
    manager.enqueueAutomaticTurn = () => true; // never reach a provider
    await run(manager, vaultPath);
  } finally {
    fs.rmSync(vaultPath, { recursive: true, force: true });
  }
}

function makeLive(manager) {
  const service = new GeminiLiveService('', {
    onStatus() {}, onTranscript() {}, onClearAudio() {}, onError() {}, onAudio() {},
  }, manager, { inputFinalizationGraceMs: 20, responseWatchdogMs: 500, allowShortWatchdogForTests: true });
  service.session = { sendRealtimeInput() {}, sendToolResponse() {}, close() {} };
  service.intentionallyDisconnected = false;
  service.reconnectForActiveLanguage = async () => {};
  return service;
}

/** One complete user turn through the real Live explicit router. */
async function say(service, text) {
  service.handleMessage({ serverContent: { inputTranscription: { text, finished: true } } });
  const result = await service.explicitMemoryChain;
  service.handleMessage({ serverContent: { outputTranscription: { text: 'Tamam.' } } });
  service.handleMessage({ serverContent: { turnComplete: true } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await service.explicitMemoryChain;
  return result;
}

function activeIds(manager) {
  return manager.memoryCache.filter((item) => item.status === 'active').map((item) => item.id).sort();
}

function spyForget(manager) {
  const calls = [];
  const original = manager.forget.bind(manager);
  manager.forget = async (query) => { calls.push(query); return original(query); };
  return calls;
}

// ============================================================================
// A. Deictic "last" forget — exact explicit ID only
// ============================================================================

test('LAST 1: explicit remember ADAYIM, then "bunu sil" deletes exactly that ID', async () => {
  await withManager(async (manager, vaultPath) => {
    const service = makeLive(manager);
    try {
      const item = await say(service, ADAYIM);
      assert.equal(item.subject, 'ADAYIM');
      assert.equal(item.type, 'project');
      const calls = spyForget(manager);
      await say(service, 'bunu sil.');
      assert.deepEqual(calls, [item.id], 'forget called with the exact ID, never "last"');
      assert.deepEqual(activeIds(manager), []);
      assert.equal(fs.existsSync(path.join(vaultPath, item.filePath)), false);
      const again = spyForget(manager);
      await say(service, 'bunu sil.');
      assert.deepEqual(again, [], 'target is consumed; a second "bunu sil" mutates nothing');
    } finally {
      service.disconnect();
    }
  });
});

test('LAST 2: no previous explicit write in this session -> "bunu sil" makes zero mutations', async () => {
  await withManager(async (manager) => {
    const existing = await manager.remember({ content: 'Benim adım Ali', source: 'explicit' });
    const service = makeLive(manager);
    try {
      const calls = spyForget(manager);
      for (const phrase of ['bunu sil.', 'Şunu unut.', 'az önce kaydettiğimi sil']) await say(service, phrase);
      assert.deepEqual(calls, [], 'MemoryManager.forget is never called');
      assert.deepEqual(activeIds(manager), [existing.id]);
    } finally {
      service.disconnect();
    }
  });
});

test('LAST 3: remember A then B -> "bunu sil" deletes B only', async () => {
  await withManager(async (manager) => {
    const service = makeLive(manager);
    try {
      const a = await say(service, 'Benim adım Ali, bunu kaydet.');
      const b = await say(service, 'TRACE adında bir proje geliştiriyorum, bunu kaydet.');
      assert.notEqual(a.id, b.id);
      const calls = spyForget(manager);
      await say(service, 'az önce kaydettiğimi sil');
      assert.deepEqual(calls, [b.id]);
      assert.deepEqual(activeIds(manager), [a.id]);
    } finally {
      service.disconnect();
    }
  });
});

test('LAST 4: automatic M1 writes never become the "bunu sil" target', async () => {
  await withManager(async (manager) => {
    const service = makeLive(manager);
    try {
      await manager.remember({ type: 'profile', subject: 'Kullanıcı Şehri', content: 'Kullanıcı İstanbul’da yaşıyor.', source: 'automatic' });
      const calls = spyForget(manager);
      await say(service, 'bunu sil.');
      assert.deepEqual(calls, [], 'automatic-only session has no deictic target');

      const explicitItem = await say(service, 'Benim adım Ali, bunu kaydet.');
      const automaticItem = await manager.remember({ type: 'preference', subject: 'Kahve', content: 'Kullanıcı kahveyi şekersiz içer.', source: 'automatic' });
      await say(service, 'bunu sil.');
      assert.deepEqual(calls, [explicitItem.id], 'a later automatic write does not steal the target');
      assert.ok(activeIds(manager).includes(automaticItem.id));
    } finally {
      service.disconnect();
    }
  });
});

test('LAST 5: failed explicit remember keeps the previous authoritative target; disconnect clears it', async () => {
  await withManager(async (manager) => {
    const service = makeLive(manager);
    try {
      const a = await say(service, 'Benim adım Ali, bunu kaydet.');
      const original = manager.remember.bind(manager);
      manager.remember = async () => null;
      await say(service, 'YTÜ de okuyorum, bunu kaydet.');
      manager.remember = async () => { throw new Error('disk full'); };
      await say(service, 'Kahveyi şekersiz içerim, bunu kaydet.');
      manager.remember = original;
      const calls = spyForget(manager);
      await say(service, 'bunu sil.');
      assert.deepEqual(calls, [a.id]);

      const b = await say(service, 'TRACE adında bir proje geliştiriyorum, bunu kaydet.');
      service.disconnect();
      service.session = { sendRealtimeInput() {}, sendToolResponse() {}, close() {} };
      service.intentionallyDisconnected = false;
      await say(service, 'bunu sil.');
      assert.deepEqual(calls, [a.id], 'a new session has no inherited target');
      assert.ok(activeIds(manager).includes(b.id));
    } finally {
      service.disconnect();
    }
  });
});

test('LAST 6: deictic phrases map to query "last"; targeted forget is unchanged', () => {
  for (const phrase of ['bunu sil.', 'Bunu unut', 'şunu unut', 'az önce kaydettiğimi sil', 'Son kaydettiğini unut', 'demin söylediğimi sil']) {
    const result = MemoryClassifier.checkExplicit(phrase);
    assert.equal(result.action, 'forget', phrase);
    assert.equal(result.query, 'last', phrase);
  }
  assert.equal(MemoryClassifier.checkExplicit('Antigravity kararını unut.').query, 'Antigravity');
});

test('LAST 7: MemoryManager.forget("last") itself still fails closed', async () => {
  await withManager(async (manager) => {
    const item = await manager.remember({ content: 'Benim adım Ali', source: 'explicit' });
    const result = await manager.forget('last');
    assert.equal(result.success, false);
    assert.deepEqual(activeIds(manager), [item.id]);
  });
});

// ============================================================================
// B. Negated project assertions never become project memories (mocked classifier)
// ============================================================================

function candidate(type, subject, memory) {
  return { type, subject, memory, context: 'test', confidence: 0.95, tags: ['proje'] };
}

async function automaticTurn(manager, userText, candidates) {
  const original = MemoryClassifier.evaluateTurn;
  let providerCalls = 0;
  MemoryClassifier.evaluateTurn = async () => {
    providerCalls += 1; // mocked: no Vertex
    return {
      shouldRemember: candidates.length > 0,
      ...(candidates[0] ?? { type: 'decision', subject: '', memory: '', confidence: 0, tags: [] }),
      memories: candidates,
      classifierCandidateCount: candidates.length,
    };
  };
  try {
    const batch = await manager.evaluateAndRememberTurnBatch(userText, 'Anladım.');
    assert.equal(providerCalls, 1);
    return batch;
  } finally {
    MemoryClassifier.evaluateTurn = original;
  }
}

test('NEGATION 5: real case "Kanlı Zincir adında bir projem yok." writes nothing', async () => {
  await withManager(async (manager, vaultPath) => {
    const real = candidate('project', 'Kanlı Zincir', "Kullanıcının 'Kanlı Zincir' adında bir projesi yoktur.");
    const positive = candidate('project', 'Kanlı Zincir', 'Kullanıcı Kanlı Zincir adında bir proje geliştiriyor.');
    const batch = await automaticTurn(manager, 'Kanlı Zincir adında bir projem yok.', [real, positive]);
    assert.deepEqual(batch.writtenIds, []);
    assert.deepEqual(activeIds(manager), []);
    const projects = path.join(vaultPath, '30 Projects');
    assert.ok(!fs.existsSync(projects) || fs.readdirSync(projects).length === 0);
  });
});

test('NEGATION 6-7: negated ownership / development never creates a project memory', async () => {
  const cases = [
    ['TRACE adında bir projem yok.', 'TRACE', 'Kullanıcının TRACE adında bir projesi var.'],
    ['TRACE diye bir projem yok.', 'TRACE', 'Kullanıcı TRACE projesini geliştiriyor.'],
    ['TRACE diye bir proje geliştirmiyorum.', 'TRACE', 'Kullanıcı TRACE projesini geliştiriyor.'],
    ['TRACE benim projem değil.', 'TRACE', 'TRACE kullanıcının projesidir.'],
    ['Ben TRACE projesini geliştirmiyorum.', 'TRACE', 'Kullanıcı TRACE projesini geliştiriyor.'],
    ['TRACE projesinde çalışmıyorum.', 'TRACE', 'Kullanıcı TRACE projesinde çalışıyor.'],
    ['Artık TRACE projesini geliştirmiyorum.', 'TRACE', 'Kullanıcı artık TRACE projesini geliştirmiyor.'],
    ['ARVEX dışında başka projem yok.', 'ARVEX', 'Kullanıcının tek projesi ARVEX.'],
    ["I don't have a project called TRACE.", 'TRACE', 'User develops the TRACE project.'],
  ];
  for (const [userText, subject, memory] of cases) {
    await withManager(async (manager) => {
      const batch = await automaticTurn(manager, userText, [candidate('project', subject, memory)]);
      assert.deepEqual(batch.writtenIds, [], userText);
      assert.deepEqual(activeIds(manager), [], userText);
    });
  }
});

test('NEGATION 8: positive project statements are still written', async () => {
  const cases = [
    ['TRACE adında bir proje geliştiriyorum.', 'Kullanıcı TRACE adında bir proje geliştiriyor.'],
    ['TRACE benim projem.', 'TRACE kullanıcının projesidir.'],
    ['Y projesini bıraktım.', 'Kullanıcı Y projesini bıraktı.'],
  ];
  for (const [userText, memory] of cases) {
    await withManager(async (manager) => {
      const subject = userText.startsWith('Y ') ? 'Y projesi' : 'TRACE';
      const batch = await automaticTurn(manager, userText, [candidate('project', subject, memory)]);
      assert.equal(batch.writtenIds.length, 1, userText);
      if (subject === 'TRACE') assert.ok(batch.items[0].tags.includes('project:TRACE'));
    });
  }
});

test('NEGATION 8b: mixed turn keeps the asserted project, rejects the negated one; non-project negations pass', async () => {
  await withManager(async (manager) => {
    const batch = await automaticTurn(manager, 'TRACE benim projem değil ama ARVEX benim projem.', [
      candidate('project', 'TRACE', 'TRACE kullanıcının projesidir.'),
      candidate('project', 'ARVEX', 'ARVEX kullanıcının projesidir.'),
    ]);
    assert.equal(batch.items.length, 1);
    assert.match(batch.items[0].content, /ARVEX/u);
  });
  await withManager(async (manager) => {
    const batch = await automaticTurn(manager, 'Artık Codex kullanmıyoruz.', [
      candidate('decision', 'Codex kullanımı', 'Kullanıcı artık Codex kullanmıyor.'),
    ]);
    assert.equal(batch.writtenIds.length, 1, 'non-project negated fact is not discarded');
  });
  assert.equal(validateCandidateAgainstUserPolarity('Kanlı Zincir adında bir projem yok.', candidate('profile', 'Hobi', 'Kullanıcı kitap okumayı sever.')).allowed, true);
  assert.equal(hasNegatedProjectAssertion('ARVEX projesi için bunu not et.'), false);
});

test('NEGATION explicit path: negated project sentences never become a named project', () => {
  const cases = [
    'Kanlı Zincir adında bir projem yok, bunu kaydet.',
    'TRACE projesini geliştirmiyorum, bunu kaydet.',
    'Bir proje daha geliştirmiyorum; adı TRACE. Bunu hatırla.',
  ];
  for (const input of cases) {
    const explicit = MemoryClassifier.checkExplicit(input);
    const payload = normalizeExplicitRemember(explicit.extractedText);
    assert.equal(payload.subject, undefined, input);
    assert.equal(payload.type, undefined, input);
    assert.equal(payload.content, explicit.extractedText, 'faithful user text, not a positive rewrite');
  }
});

test('REGRESSION 9-10: ADAYIM named project and simple explicit profile remain PASS', async () => {
  const explicit = MemoryClassifier.checkExplicit(ADAYIM);
  assert.deepEqual(normalizeExplicitRemember(explicit.extractedText), {
    content: 'ADAYIM adında bir proje daha geliştiriyorum.',
    subject: 'ADAYIM',
    type: 'project',
    tags: ['project:ADAYIM'],
  });
  await withManager(async (manager) => {
    const service = makeLive(manager);
    try {
      const name = await say(service, 'Benim adım Ali, bunu kaydet.');
      assert.equal(name.type, 'profile');
      assert.equal(name.content, 'Benim adım Ali');
      const again = await say(service, 'Benim adım Ali. Bunu kaydet.');
      assert.equal(again.id, name.id, 'deduplicated');
    } finally {
      service.disconnect();
    }
  });
});

// ============================================================================
// C. Referential forget routing ("... Onu sil" must reach the exact-ID target)
// ============================================================================

test('REFERENTIAL 1-8: pronoun / "just saved" forget clauses map to query "last"', () => {
  const phrases = [
    'Bunu sil.',
    'Şunu unut.',
    'Onu sil.',
    'Bunu hafızandan sil.',
    'Onu hafızandan sil.',
    'Deneme projesi hafızana kaydettin ya. Onu sil.',
    'deneme.md dosyası oluşturdun galiba. Onu sil.',
    'Az önce kaydettiğimi sil.',
    'Demin hafızana kaydettiğimi unut.',
    'Son kaydettiğimi sil.',
    'Unut onu.',
  ];
  for (const phrase of phrases) {
    const result = MemoryClassifier.checkExplicit(phrase);
    assert.equal(result.isExplicit, true, phrase);
    assert.equal(result.action, 'forget', phrase);
    assert.equal(result.query, 'last', phrase);
  }
});

test('REFERENTIAL 9-10: explicit semantic targets keep the conservative targeted flow', () => {
  const targeted = {
    'TRACE projesini sil.': 'TRACE projesi',
    'ARVEX hakkındaki bilgiyi unut.': 'ARVEX',
    'M5 test anahtarımı sil.': 'M5 test anahtarımı',
    'Ali ile ilgili notu unut.': 'Ali',
    'Antigravity kararını unut.': 'Antigravity',
  };
  for (const [phrase, query] of Object.entries(targeted)) {
    const result = MemoryClassifier.checkExplicit(phrase);
    assert.equal(result.action, 'forget', phrase);
    assert.notEqual(result.query, 'last', phrase);
    assert.equal(result.query, query, phrase);
  }
  const remember = MemoryClassifier.checkExplicit(ADAYIM);
  assert.equal(remember.action, 'remember', 'a trailing "Onu da hafızama kaydet" stays a remember');
});

test('REFERENTIAL 11: real DENEME flow deletes exactly the saved ID and nothing else', async () => {
  await withManager(async (manager, vaultPath) => {
    const service = makeLive(manager);
    try {
      const profile = await say(service, 'Benim adım Ali, bunu kaydet.');
      const deneme = await say(service, 'Bir proje daha geliştiriyorum. Adı Deneme. Onu da hafızama kaydet.');
      assert.equal(deneme.subject, 'DENEME');
      assert.equal(service.lastExplicitMemoryId, deneme.id);
      const automatic = await manager.remember({ type: 'preference', subject: 'Kahve', content: 'Kullanıcı kahveyi şekersiz içer.', source: 'automatic' });
      assert.equal(service.lastExplicitMemoryId, deneme.id, 'automatic write does not move the target');

      const calls = spyForget(manager);
      await say(service, 'Deneme projesi hafızana kaydettin ya. Onu sil.');
      assert.deepEqual(calls, [deneme.id], 'forget receives the exact saved ID');
      assert.equal(fs.existsSync(path.join(vaultPath, deneme.filePath)), false, 'DENEME.md removed');
      assert.deepEqual(activeIds(manager), [profile.id, automatic.id].sort(), 'no other memory removed');

      await say(service, 'deneme.md dosyası oluşturdun galiba. Onu sil.');
      assert.deepEqual(calls, [deneme.id], 'consumed target: the second request mutates nothing');
    } finally {
      service.disconnect();
    }
  });
});

test('REFERENTIAL 12: "Onu sil" without a prior explicit save makes zero mutations', async () => {
  await withManager(async (manager) => {
    const existing = await manager.remember({ type: 'project', subject: 'DENEME', content: 'DENEME adında bir proje geliştiriyorum.', source: 'automatic' });
    const service = makeLive(manager);
    try {
      const calls = spyForget(manager);
      await say(service, 'Onu sil.');
      await say(service, 'Deneme projesi hafızana kaydettin ya. Onu sil.');
      assert.deepEqual(calls, []);
      assert.deepEqual(activeIds(manager), [existing.id]);
    } finally {
      service.disconnect();
    }
  });
});

// ============================================================================
// D. Comma-terminal referential forget ("…kaydettin ya, onu sil")
// ============================================================================

test('COMMA 1: terminal referential clause after , ; or a discourse word maps to "last"', () => {
  const phrases = [
    'Siltes projesini hafızana kaydettin ya, onu sil.', // exact real human input
    'Deneme projesini kaydettin ya, onu sil.',
    'Kaydetmiştik; onu unut.',
    'Az önce ekledik, bunu sil.',
    'Tamam, bunu sil.',
    'Tamam onu sil.',
    'Tamam, onu sil.',
    'Onu sil.',
    'Bunu sil.',
    'Şunu unut.',
  ];
  for (const phrase of phrases) {
    const result = MemoryClassifier.checkExplicit(phrase);
    assert.equal(result.action, 'forget', phrase);
    assert.equal(result.query, 'last', phrase);
  }
});

test('COMMA 2: named targets and bare "<target> onu sil" never become "last"', () => {
  for (const phrase of ['TRACE projesini sil.', 'ARVEX hakkındaki bilgiyi unut.', 'M5 test anahtarımı sil.', 'TRACE onu sil.']) {
    const result = MemoryClassifier.checkExplicit(phrase);
    assert.equal(result.action, 'forget', phrase);
    assert.notEqual(result.query, 'last', phrase);
  }
});

test('COMMA 3: real SILTES flow deletes exactly the saved ID; unrelated records remain', async () => {
  await withManager(async (manager, vaultPath) => {
    const service = makeLive(manager);
    try {
      const trace = await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
      const profile = await say(service, 'Benim adım Ali, bunu kaydet.');
      const siltes = await say(service, 'Bir proje daha geliştiriyorum, adı Siltes. Onu da hafızama kaydet.');
      assert.equal(siltes.subject, 'SİLTES'); // tr-TR uppercase via validProjectName
      const calls = spyForget(manager);
      await say(service, 'Siltes projesini hafızana kaydettin ya, onu sil.');
      assert.deepEqual(calls, [siltes.id], 'forget receives the exact saved ID');
      assert.equal(fs.existsSync(path.join(vaultPath, siltes.filePath)), false, 'SILTES removed');
      assert.deepEqual(activeIds(manager), [trace.id, profile.id].sort(), 'TRACE and profile kept');
      await say(service, 'Tamam, onu sil.');
      assert.deepEqual(calls, [siltes.id], 'consumed target: no further mutation');
    } finally {
      service.disconnect();
    }
  });
});

test('TOMBSTONE: forgetting one named project never hides another after reload; the forgotten fact stays suppressed', async () => {
  await withManager(async (manager, vaultPath) => {
    const trace = await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
    const adayim = await manager.remember({ type: 'project', subject: 'ADAYIM', content: 'ADAYIM adında bir proje daha geliştiriyorum.', source: 'explicit' });
    const siltes = await manager.remember({ type: 'project', subject: 'SİLTES', content: 'SİLTES adında bir proje daha geliştiriyorum.', source: 'explicit' });
    const result = await manager.forget(siltes.id);
    assert.deepEqual(result.forgottenIds, [siltes.id]);
    assert.deepEqual(activeIds(manager), [trace.id, adayim.id].sort(), 'same-session cache keeps unrelated projects');

    const reloaded = new MemoryManager({ vaultPath });
    await reloaded.initializeVault();
    assert.deepEqual(activeIds(reloaded), [trace.id, adayim.id].sort(), 'reload keeps unrelated projects');

    // Privacy barrier for the forgotten project itself: automatic relearn is
    // rejected before write (project_entity relearn barrier) and stays sealed.
    const relearned = await reloaded.remember({ type: 'project', subject: 'SİLTES', content: 'SİLTES adında bir proje daha geliştiriyorum.', source: 'automatic' });
    assert.equal(relearned, null, 'automatic relearn of a forgotten project entity is rejected');
    const again = new MemoryManager({ vaultPath });
    await again.initializeVault();
    assert.deepEqual(activeIds(again), [trace.id, adayim.id].sort(), 'the forgotten SİLTES project stays suppressed');
  });
});
