// ARVEX MEMORY M5.2 — Final Memory Reliability Regression Suite
// Tests 1 to 15 covering Explicit Router, Personal Property Isolation,
// Canonical Semantic Slots, Fact Family Forget, ASR Robustness, and Authoritative Shutdown.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryDoctor,
  MemoryManager,
  MemoryStore,
  MemoryShutdownCoordinator,
  MemoryClassifier,
  KnowledgeCompiler,
  ensureVaultStructure,
  validProjectName,
  normalizeProjectFact,
  isPersonalPropertyFact,
  extractSemanticSlot,
  areSameSemanticSlot,
  resolveForgetTargets,
  DailyMemory,
  TombstoneStore,
  ProjectSessionContext,
  explicitProjectNames,
} = require('../dist-electron/electron/memory/index.js');

async function createTempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m52-vault-'));
  await ensureVaultStructure(dir);
  return dir;
}

function cleanupVault(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

async function createReadyManager(vaultPath) {
  const mgr = new MemoryManager({ vaultPath });
  await mgr.initializeVault();
  return mgr;
}

// ==================================================
// TEST 1: Explicit Remember Router: :, ., ,, space separators & M1 bypass
// ==================================================
test('1. Explicit remember router handles :, ., ,, and space separators; bypasses M1 automatic gate', async () => {
  const variants = [
    'Şunu hatırla: M5 test anahtarı Nova41',
    'Şunu hatırla. M5 test anahtarı Nova41',
    'Şunu hatırla, M5 test anahtarı Nova41',
    'Şunu hatırla M5 test anahtarı Nova41',
    'Bunu hatırla: ARVEX projesinde v0.3 aşamasında 3D modele geçeceğiz.',
    'Bunu da kaydet: Tercihim her zaman Türkçe.',
    'Aklında tut: M5 test kodu Atlas28',
  ];

  for (const input of variants) {
    const explicit = MemoryClassifier.checkExplicit(input);
    assert.equal(explicit.isExplicit, true, `Should detect explicit for: "${input}"`);
    assert.equal(explicit.action, 'remember', `Action must be remember for: "${input}"`);
    assert.ok(explicit.extractedText, `Must extract text for: "${input}"`);
    assert.ok(
      explicit.extractedText.includes('Nova41') ||
      explicit.extractedText.includes('3D') ||
      explicit.extractedText.includes('Türkçe') ||
      explicit.extractedText.includes('Atlas28'),
      `Extracted text must preserve core fact for: "${input}" (got: "${explicit.extractedText}")`
    );

    // Explicit commands must be rejected by automaticCandidate so they never enter M1 background worker
    const candidate = MemoryClassifier.automaticCandidate(input);
    assert.equal(candidate.plausible, false, `Automatic candidate must reject explicit command: "${input}"`);
    assert.ok(candidate.reason.includes('explicit'), `Reason must mention explicit router: "${candidate.reason}"`);
  }
});

// ==================================================
// TEST 2: Personal property cannot become PROJECT; KULLANICININ rejected
// ==================================================
test('2. Personal property cannot become PROJECT; KULLANICININ rejected and routed to Profile', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Generic noise words must be rejected by validProjectName
    assert.equal(validProjectName('KULLANICININ'), undefined);
    assert.equal(validProjectName('Kullanıcı'), undefined);
    assert.equal(validProjectName('BENİM'), undefined);
    assert.equal(validProjectName('PROJE'), undefined);
    assert.equal(validProjectName('PROJECT'), undefined);
    assert.equal(validProjectName('USER'), undefined);
    assert.equal(validProjectName('kullaniciya'), undefined);

    // Personal property detector
    assert.equal(isPersonalPropertyFact('Kullanıcı M5 Test Anahtarı', 'Nova41'), true);
    assert.equal(isPersonalPropertyFact('Anahtar', 'Nova41'), true);
    assert.equal(isPersonalPropertyFact('Şifrem', 'Secret123'), true);
    assert.equal(isPersonalPropertyFact('ARVEX', 'Desktop assistant'), false);

    // Structural guard converts to profile
    const normalized = normalizeProjectFact({
      type: 'project',
      subject: 'Kullanıcı M5 Test Anahtarı',
      content: 'Kullanıcının M5 test anahtarı Nova41.',
    });
    assert.equal(normalized.type, 'profile', 'Personal property must be normalized to profile, not project');

    // Storing fact via memoryManager must save to 10 Profile, never 30 Projects/KULLANICININ
    const item = await mgr.remember({
      content: 'Kullanıcının M5 test anahtarı Nova41.',
      source: 'explicit',
    });
    assert.ok(item);
    assert.ok(
      item.filePath.startsWith('10 Profile'),
      `File must be stored under 10 Profile, but was: ${item.filePath}`
    );

    // Ensure no files exist under 30 Projects for KULLANICININ
    const projectsDir = path.join(vaultPath, '30 Projects');
    if (fs.existsSync(projectsDir)) {
      const files = fs.readdirSync(projectsDir);
      assert.equal(
        files.filter((f) => f.toUpperCase().includes('KULLANICI')).length,
        0,
        'No KULLANICI files may exist in 30 Projects'
      );
    }

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 3: Canonical slot: two-token and single-token value extraction
// ==================================================
test('3. Semantic slot separates value from slot key; NOVA 41 and NOVA 42 map to same slot', async () => {
  const slot1 = extractSemanticSlot('Kullanıcının M5 test anahtarı Nova 41.');
  const slot2 = extractSemanticSlot('Kullanıcının M5 test anahtarı Nova 42.');
  const slot3 = extractSemanticSlot('M5 test anahtarı Nova41');
  const slot4 = extractSemanticSlot('M5 test anahtarı Nova42');

  // Value token must be excluded from slotTokens
  assert.equal(slot1.slotTokens.includes('nova'), false, 'Nova should be in value, not slotTokens');
  assert.equal(slot1.slotTokens.includes('41'), false, '41 should be in value, not slotTokens');
  assert.equal(slot2.slotTokens.includes('nova'), false, 'Nova should be in value, not slotTokens');
  assert.equal(slot2.slotTokens.includes('42'), false, '42 should be in value, not slotTokens');

  // Both two-token phrases must produce identical slot keys
  assert.equal(slot1.slotKey, slot2.slotKey, 'Nova 41 and Nova 42 must have identical slot keys');
  assert.equal(slot3.slotKey, slot4.slotKey, 'Nova41 and Nova42 must have identical slot keys');
  assert.equal(slot1.slotKey, slot3.slotKey, 'Two-token and joined tokens must have identical slot keys');

  assert.equal(areSameSemanticSlot(slot1, slot2), true);
  assert.equal(areSameSemanticSlot(slot3, slot4), true);
  assert.equal(areSameSemanticSlot(slot1, slot4), true);
});

// ==================================================
// TEST 4: Stage/version mismatch guard prevents cross-stage slot collisions
// ==================================================
test('4. Version/stage mismatch guard prevents M5 and M4 slots from colliding', async () => {
  const slotM5 = extractSemanticSlot('M5 test anahtarı Nova41');
  const slotM4 = extractSemanticSlot('M4 test anahtarı Nova41');

  assert.notEqual(slotM5.slotKey, slotM4.slotKey, 'M5 and M4 must have distinct slot keys');
  assert.equal(
    areSameSemanticSlot(slotM5, slotM4),
    false,
    'areSameSemanticSlot must return false when stage/version differs'
  );
});

// ==================================================
// TEST 5: Canonical slot: NOVA41 -> NOVA42 supersedes without literal "düzeltme"
// ==================================================
test('5. NOVA41 -> NOVA42 supersedes without explicit "düzeltme" keyword', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    const f1 = await mgr.remember({
      content: 'M5 test anahtarı Nova 41.',
      source: 'explicit',
    });
    assert.ok(f1);

    const f2 = await mgr.remember({
      content: 'M5 test anahtarı Nova 42.',
      source: 'explicit',
    });
    assert.ok(f2);
    assert.notEqual(f2.id, f1.id);

    // Only 1 active memory in that semantic slot
    const active = mgr.listActive();
    assert.equal(active.length, 1, 'Exactly one memory must remain active in slot');
    assert.equal(active[0].id, f2.id, 'Active memory must be the newer Nova 42');
    assert.ok(active[0].content.includes('42'), 'Active memory must have value 42');

    // Check store confirms f1 is superseded/archived
    const store = new MemoryStore(vaultPath);
    const all = await store.readAllMemories();
    const oldFact = all.find((m) => m.id === f1.id);
    assert.ok(oldFact);
    assert.ok(['superseded', 'archived'].includes(oldFact.status), 'Old fact must be superseded or archived');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 6: Fact family forget deletes both active and superseded records
// ==================================================
test('6. Fact family forget deletes both active and historical/superseded members', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Initial fact
    const f1 = await mgr.remember({
      content: 'M5 test anahtarı Nova 41.',
      source: 'explicit',
    });

    // Correction (f1 is superseded)
    const f2 = await mgr.remember({
      content: 'M5 test anahtarı Nova 42.',
      source: 'explicit',
    });

    assert.equal(mgr.listActive().length, 1);

    // Forget by property query
    const forgetResult = await mgr.forget('M5 test anahtarını unut');
    assert.equal(forgetResult.success, true);
    assert.ok(forgetResult.forgottenIds.includes(f2.id), 'Active fact f2 must be forgotten');
    assert.ok(forgetResult.forgottenIds.includes(f1.id), 'Superseded fact f1 must be forgotten in same family');

    // No active memories remain
    assert.equal(mgr.listActive().length, 0);

    // Read store directly: neither record exists in active or superseded status
    const store = new MemoryStore(vaultPath);
    const remaining = await store.readAllMemories();
    assert.equal(remaining.length, 0, 'All records in fact family must be physically removed from active files');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 7: Fact family forget prevents resurrection upon store reload
// ==================================================
test('7. Forgotten fact family cannot resurrect upon reload or index rebuild', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr1 = await createReadyManager(vaultPath);

    await mgr1.remember({ content: 'M5 test anahtarı Nova 41.', source: 'explicit' });
    await mgr1.remember({ content: 'M5 test anahtarı Nova 42.', source: 'explicit' });
    await mgr1.forget('M5 test anahtarını unut');

    await mgr1.shutdownAutomaticMemoryWorker();

    // Re-instantiate manager on same vault
    const mgr2 = await createReadyManager(vaultPath);
    assert.equal(mgr2.listActive().length, 0, 'No facts should resurrect in active index');

    const hot = mgr2.buildHotMemoryContext();
    assert.equal(hot.includes('Nova'), false, 'Hot memory must not contain forgotten values');
    assert.equal(hot.includes('Nova 41'), false);
    assert.equal(hot.includes('Nova 42'), false);

    await mgr2.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 8: ASR-robust noisy prefix resolution: unique safe family resolves
// ==================================================
test('8. ASR-robust noisy prefix ("Lambo test anahtarı") resolves to unique fact family', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    const f1 = await mgr.remember({
      content: 'M5 test anahtarı Nova 41.',
      source: 'explicit',
    });
    const f2 = await mgr.remember({
      content: 'M5 test anahtarı Nova 42.',
      source: 'explicit',
    });

    const store = new MemoryStore(vaultPath);
    const allItems = await store.readAllMemories();

    // "Lambo test anahtarı" has noisy prefix "Lambo" + property core "test anahtarı"
    const resolution = resolveForgetTargets('Lambo test anahtarını unut', allItems);

    assert.equal(resolution.matched, true);
    assert.equal(resolution.reason, 'MATCHED');
    const targetIds = resolution.targetItems.map((t) => t.id);
    assert.ok(targetIds.includes(f2.id), 'Must include active fact f2');
    assert.ok(targetIds.includes(f1.id), 'Must include superseded fact f1');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 9: ASR-robust noisy prefix resolution: multiple safe families returns AMBIGUOUS
// ==================================================
test('9. ASR-robust noisy prefix with multiple candidate families returns AMBIGUOUS (zero mutation)', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Two distinct test keys
    await mgr.remember({ content: 'M5 test anahtarı Nova 42.', source: 'explicit' });
    await mgr.remember({ content: 'M4 test anahtarı Atlas 10.', source: 'explicit' });

    const activeItems = mgr.listActive();
    assert.equal(activeItems.length, 2);

    const resolution = resolveForgetTargets('Lambo test anahtarını unut', activeItems);

    assert.equal(resolution.matched, false, 'Ambiguous query must NOT match');
    assert.equal(resolution.reason, 'AMBIGUOUS', 'Ambiguous query must return AMBIGUOUS');
    assert.equal(resolution.targetItems.length, 0, 'Zero targets must be selected on ambiguity');

    // Direct forget must fail safely with zero deletions
    const forgetResult = await mgr.forget('Lambo test anahtarını unut');
    assert.equal(forgetResult.success, false);
    assert.equal(forgetResult.forgottenIds.length, 0);
    assert.equal(mgr.listActive().length, 2, 'Both memories must remain untouched');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 10: Value-targeted forget: "Nova42'yi unut" resolves to owning slot family
// ==================================================
test('10. Value-targeted forget ("Nova42\'yi unut") strips accusative suffix and deletes owning slot family', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    const f1 = await mgr.remember({ content: 'M5 test anahtarı Nova 41.', source: 'explicit' });
    const f2 = await mgr.remember({ content: 'M5 test anahtarı Nova 42.', source: 'explicit' });

    const forgetResult = await mgr.forget("Nova42'yi unut");
    assert.equal(forgetResult.success, true);
    assert.ok(forgetResult.forgottenIds.includes(f2.id));
    assert.ok(forgetResult.forgottenIds.includes(f1.id));
    assert.equal(mgr.listActive().length, 0);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 11: Security & isolation: Knowledge files cannot be forget targets
// ==================================================
test('11. Knowledge store cannot be a forget target; retrieval IDs cannot authorize bulk forget', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Create a fact
    const f1 = await mgr.remember({ content: 'Kullanıcının adı Ali.', source: 'explicit' });

    // Try to forget a knowledge target or non-existent random ID
    const forgetResult1 = await mgr.forget('Knowledge:User');
    assert.equal(forgetResult1.forgottenIds.length, 0);

    // Try to pass an invalid or synthetic recall ID
    const forgetResult2 = await mgr.forget('recall:synthetic:99999');
    assert.equal(forgetResult2.forgottenIds.length, 0);

    // Active fact f1 must remain safe
    assert.equal(mgr.listActive().length, 1);
    assert.equal(mgr.listActive()[0].id, f1.id);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 12: KnowledgeCompiler prune removes invalid project entities from disk & manifest
// ==================================================
test('12. KnowledgeCompiler prunes invalid/orphaned project entities (e.g. KULLANICININ)', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Artificially plant contaminated project file & manifest entry
    const invalidProjFile = path.join(vaultPath, '80 Knowledge', 'Projects', 'KULLANICININ.md');
    fs.mkdirSync(path.dirname(invalidProjFile), { recursive: true });
    fs.writeFileSync(invalidProjFile, '# Project: KULLANICININ\nContaminated test content\n', 'utf-8');

    const manifestPath = path.join(vaultPath, '00 System', 'knowledge-compiler.json');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        entities: {
          'PROJECT:KULLANICININ': {
            knowledgeId: 'kn_test_kullanicinin',
            entity: 'KULLANICININ',
            entityType: 'PROJECT',
            sourceFingerprint: 'dummy',
            sourceCount: 1,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
      'utf-8'
    );

    assert.equal(fs.existsSync(invalidProjFile), true);

    const compiler = new KnowledgeCompiler({ vaultPath });
    await compiler.compileAll();

    // The invalid project entity must have been pruned from disk
    assert.equal(fs.existsSync(invalidProjFile), false, 'KULLANICININ.md must be deleted by prune step');

    // The manifest must not contain PROJECT:KULLANICININ
    const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    assert.equal(updatedManifest.entities['PROJECT:KULLANICININ'], undefined);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 13: Authoritative shutdown coordinator is deterministic and idempotent
// ==================================================
test('13. MemoryShutdownCoordinator executes single-owner shutdown deterministically without duplicate flushes', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    let flushCount = 0;
    const coordinator = new MemoryShutdownCoordinator({
      stopVoice() {},
      beginSessionShutdown() {},
      drainAutomatic: async () => {},
      flushDaily: async (budget) => {
        flushCount++;
      },
      disposeCompiler() {},
    }, 1000, 500);

    // Run two concurrent shutdown requests
    await Promise.all([
      coordinator.shutdown(),
      coordinator.shutdown(),
    ]);

    assert.equal(flushCount, 1, 'Flush must execute exactly once, no duplicate flushes');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 14: Slow provider in shutdown reaches bounded timeout without hanging
// ==================================================
test('14. Slow provider during shutdown hits bounded timeout and finishes safely', async () => {
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() {},
    beginSessionShutdown() {},
    drainAutomatic: async () => new Promise(() => {}), // hangs indefinitely
    flushDaily: async (budget) => {},
    disposeCompiler() {},
  }, 80, 20);

  const start = Date.now();
  await coordinator.shutdown();
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 1000, `Must finish within bounded timeout, took: ${elapsed}ms`);
});

// ==================================================
// TEST 15: MemoryDoctor scan and fix runs with zero Vertex calls
// ==================================================
test('15. MemoryDoctor scan and fix runs with vertexCalls=0 and verifies vault cleanliness', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    await mgr.remember({ content: 'Kullanıcı adı Ali.', source: 'explicit' });

    const doctor = new MemoryDoctor({
      vaultPath,
      indexProvider: async () => mgr.listActive(),
      indexRebuilder: async () => mgr.rebuildIndex(),
    });

    const report = await doctor.scan({ fixSafe: true });
    assert.equal(report.vertexCalls, 0, 'Doctor scan must make zero Vertex AI calls');
    assert.equal(report.healthy, true, 'Doctor should report healthy state');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 16: Negative checks for explicit remember router (coding/conversational prompts)
// ==================================================
test('16. Imperative coding requests and file save commands do NOT trigger explicit remember', async () => {
  const negativeExamples = [
    'React için bir bileşen yaz bana',
    'Bu dosyayı kaydet lütfen',
    'Python kodu yaz',
    'Bana bir email yaz: başlık proje durumu olsun',
    'React ve TypeScript ile bir Electron uygulaması yazıyorum.',
    'Biraz dinlenmek istiyorum.',
    'Lütfen buradaki hatayı düzelt',
  ];

  for (const input of negativeExamples) {
    const explicit = MemoryClassifier.checkExplicit(input);
    assert.equal(
      explicit.isExplicit,
      false,
      `Should NOT trigger explicit remember for coding/conversational prompt: "${input}"`
    );
  }
});

// ==================================================
// TEST 17: Software project facts mentioning source code or architecture remain PROJECT
// ==================================================
test('17. Software project facts mentioning source code or architecture remain PROJECT and do NOT become profile', async () => {
  assert.equal(isPersonalPropertyFact('ARVEX', 'Kaynak kodları GitHub üzerinde barındırılıyor.'), false);
  assert.equal(isPersonalPropertyFact('ARVEX', 'Backend ve frontend bölümleri ayrıldı.'), false);
  assert.equal(isPersonalPropertyFact('ARVEX', 'TypeScript sınıfları ve tipleri tanımlandı.'), false);

  // Normalizing a real project fact with code/architecture preserves type=project
  const normalized = normalizeProjectFact(
    {
      type: 'project',
      subject: 'ARVEX Kod Tabanı',
      content: 'Kaynak kodları GitHub üzerinde barındırılıyor.',
    },
    'ARVEX'
  );
  assert.equal(normalized.type, 'project', 'Project code fact must remain project');
  assert.ok(normalized.tags?.some((t) => t === 'project:ARVEX'), 'Must retain project:ARVEX tag');
});

// ==================================================
// TEST 18: Forget isolation: 70 Daily episodic journal notes cannot be mutated by personal forget
// ==================================================
test('18. Forget operations never target or delete 70 Daily episodic notes', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Create an active canonical memory
    const f1 = await mgr.remember({
      content: 'M5 test anahtarı Nova 42.',
      source: 'explicit',
    });

    // Write a daily episodic journal entry that mentions "Nova 42"
    const dailyDir = path.join(vaultPath, '70 Daily');
    fs.mkdirSync(dailyDir, { recursive: true });
    const dailyFile = path.join(dailyDir, '2026-09-19.md');
    fs.writeFileSync(
      dailyFile,
      '---\ndate: 2026-09-19\nsession_id: test-session-1\n---\n\n# Daily Summary\n\nKullanıcı test anahtarını Nova 42 olarak belirledi.\n',
      'utf-8'
    );

    // Rebuild index so daily memory is indexed for search
    await mgr.rebuildIndex();

    // Verify daily entry exists on disk
    assert.equal(fs.existsSync(dailyFile), true);

    // Run forget for the test key
    const forgetResult = await mgr.forget('M5 test anahtarını unut');
    assert.equal(forgetResult.success, true);
    assert.ok(forgetResult.forgottenIds.includes(f1.id));

    // The daily file MUST still exist completely intact
    assert.equal(fs.existsSync(dailyFile), true, '70 Daily note must NOT be deleted by forget');
    const dailyContent = fs.readFileSync(dailyFile, 'utf-8');
    assert.ok(dailyContent.includes('Daily Summary'), 'Daily content must remain intact');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 19: Dev parent DevelopmentShutdown timer clears on shutdown-complete
// ==================================================
test('19. DevelopmentShutdown disarms timer upon shutdown-complete without timing race', async () => {
  const { EventEmitter } = require('node:events');
  const { DevelopmentShutdown } = await import('../scripts/devLifecycle.mjs');

  const child = new EventEmitter();
  child.connected = true;
  child.send = (_msg, cb) => cb && cb();
  child.kill = () => {};

  const warnings = [];
  const shutdown = new DevelopmentShutdown(child, {
    budgetMs: 1000,
    warn: (msg) => warnings.push(msg),
  });

  // Parent requests shutdown
  shutdown.request();
  assert.ok(shutdown.timer !== null, 'Timer must be armed when shutdown is requested');

  // Electron sends shutdown-complete
  child.emit('message', { type: 'arvex:shutdown-complete' });
  assert.equal(shutdown.completed, true, 'Shutdown must be marked completed');
  assert.equal(shutdown.timer, null, 'Timer must be disarmed immediately on shutdown-complete');

  // Child exits
  shutdown.exited();
  assert.deepEqual(warnings, [], 'Zero warnings should be emitted on clean exit');
});

// ==================================================
// TEST 20 (Test A): Forget Privacy Barrier (canonical, HOT, Daily claim, Knowledge claim, restart exclude Orion71/72)
// ==================================================
test('20. (Test A) Forget Privacy Barrier: canonical, HOT, Daily claim, Knowledge claim, and restart all exclude Orion71/72', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // 1. Initial canonical memory: Orion 71
    await mgr.remember({
      content: 'M5 final anahtarı Orion 71',
      source: 'explicit',
    });

    // 2. Updated canonical memory: Orion 72 (supersedes 71)
    await mgr.remember({
      content: 'M5 final anahtarı Orion 72 olarak düzeltildi ve güncellendi.',
      source: 'explicit',
    });

    // 3. Historical Daily note with Orion 72 claim
    const dailyDir = path.join(vaultPath, '70 Daily');
    fs.mkdirSync(dailyDir, { recursive: true });
    const dailyPath = path.join(dailyDir, '2026-09-19.md');
    fs.writeFileSync(
      dailyPath,
      [
        '---',
        'date: 2026-09-19',
        'type: DAILY',
        '---',
        '# 2026-09-19',
        '## Session — 18:18',
        'session_id: session_20260919_181806_e1e7',
        'content_fingerprint: 518595c899025ee61258d488',
        '- [CORRECTION][medium] M5 final anahtarı Orion 72 olarak düzeltildi ve güncellendi.',
      ].join('\n') + '\n',
      'utf8'
    );

    // 4. Derived Knowledge document with Orion 72
    const knowProjectsDir = path.join(vaultPath, '80 Knowledge', 'Projects');
    fs.mkdirSync(knowProjectsDir, { recursive: true });
    const knowPath = path.join(knowProjectsDir, 'ARVEX.md');
    fs.writeFileSync(
      knowPath,
      [
        '---',
        'type: KNOWLEDGE',
        'derived: true',
        'knowledge_id: knowledge:project:arvex',
        'entity: ARVEX',
        'entity_type: PROJECT',
        'compiler_version: m3.0.0',
        '---',
        '# ARVEX',
        '## Milestones',
        '- [completed] M5 final anahtarı Orion 72 doğrulandı.',
        '## Sources',
        '- mem_test (project, active) — 30 Projects/test.md',
      ].join('\n') + '\n',
      'utf8'
    );

    await mgr.rebuildIndex();

    // Verify initial state: Orion 72 is recalled and in HOT memory
    const beforeRecall = mgr.recall('M5 final anahtarım ne?');
    assert.ok(beforeRecall.some((r) => r.item.content.includes('Orion 72') || r.item.content.includes('Orion72')));
    const beforeHot = mgr.buildHotMemoryContext();
    assert.ok(beforeHot.includes('Orion 72') || beforeHot.includes('Orion72'));

    // 5. Execute forget
    const forgetResult = await mgr.forget('M5 final anahtarımı unut');
    assert.equal(forgetResult.success, true);
    assert.ok(forgetResult.forgottenIds.length >= 1);

    // Verify durable tombstone persisted
    const tombstones = await TombstoneStore.load(vaultPath);
    assert.equal(tombstones.length, 1);
    assert.ok(tombstones[0].slotTokens.includes('anahtar'));
    assert.ok(tombstones[0].slotTokens.includes('final'));

    // Verify memory recall returns ZERO Orion matches
    const afterRecall = mgr.recall('M5 final anahtarım ne?');
    assert.equal(afterRecall.some((r) => r.item.content.includes('Orion')), false, 'Recall must not return Orion');

    // Verify HOT context has ZERO Orion mentions
    const afterHot = mgr.buildHotMemoryContext();
    assert.equal(afterHot.includes('Orion'), false, 'HOT memory must not contain Orion');

    // Verify Daily note on disk is physically preserved (not deleted)
    assert.equal(fs.existsSync(dailyPath), true, 'Daily file must remain on disk for audit');

    // Verify Daily indexed content filters out the Orion claim
    const filteredDailyMemories = await DailyMemory.readIndexedMemories(vaultPath, tombstones);
    for (const mem of filteredDailyMemories) {
      assert.equal(mem.content.includes('Orion'), false, 'Daily memory index must not leak Orion');
    }

    // 6. Restart manager to verify post-restart privacy barrier
    const mgr2 = await createReadyManager(vaultPath);
    const restartRecall = mgr2.recall('M5 final anahtarım ne?');
    assert.equal(restartRecall.some((r) => r.item.content.includes('Orion')), false, 'Post-restart recall must exclude Orion');
    const restartHot = mgr2.buildHotMemoryContext();
    assert.equal(restartHot.includes('Orion'), false, 'Post-restart HOT context must exclude Orion');

    await mgr.shutdownAutomaticMemoryWorker();
    await mgr2.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 21 (Test B): Mixed Daily: Unrelated ARVEX progress survives, forgotten key claim is suppressed
// ==================================================
test('21. (Test B) Mixed Daily: Unrelated ARVEX progress survives while forgotten claim is suppressed', async () => {
  const vaultPath = await createTempVault();
  try {
    const dailyRaw = [
      '---',
      'date: 2026-09-19',
      'type: DAILY',
      '---',
      '# 2026-09-19',
      '## Session — 18:18',
      'session_id: session_mixed_1',
      'content_fingerprint: mixed123',
      '- [PROJECT][high] ARVEX üzerinde M5.2 mimari testleri tamamlandı.',
      '- [CORRECTION][medium] M5 final anahtarı Orion 72 olarak düzeltildi ve güncellendi.',
      '- [TASK][medium] 3D sahne render performansı optimize edilecek.',
      '- Plain bullet describing ARVEX architecture validation.',
    ].join('\n') + '\n';

    const tombstones = [
      {
        id: 'tomb_1',
        slotKey: 'anahtar:final:m5',
        slotTokens: ['anahtar', 'final', 'm5'],
        values: ['orion71', 'orion 71', 'orion72', 'orion 72'],
        sourceItemIds: ['mem_old'],
        forgottenAt: new Date().toISOString(),
      },
    ];

    // 1. Direct filterDailyContent test including plain bullets
    const filtered = DailyMemory.filterDailyContent(dailyRaw, tombstones);
    assert.ok(filtered.includes('ARVEX üzerinde M5.2 mimari testleri tamamlandı.'), 'Unrelated project progress must survive');
    assert.ok(filtered.includes('3D sahne render performansı optimize edilecek.'), 'Unrelated task must survive');
    assert.ok(filtered.includes('Plain bullet describing ARVEX architecture validation.'), 'Plain bullet must survive');
    assert.equal(filtered.includes('Orion 72'), false, 'Forgotten claim must be suppressed');

    // 2. End-to-end MemoryManager test
    const mgr = await createReadyManager(vaultPath);
    await mgr.remember({ content: 'M5 final anahtarı Orion 72', source: 'explicit' });
    await DailyMemory.appendSession(vaultPath, '2026-09-19', {
      sessionId: 'session_mixed_e2e',
      startedAt: '2026-09-19T18:18:00.000Z',
      updatedAt: '2026-09-19T18:18:00.000Z',
      contentFingerprint: 'mixed_e2e_fp',
      items: [
        { category: 'PROJECT', importance: 'high', text: 'ARVEX üzerinde M5.2 mimari testleri tamamlandı.' },
        { category: 'CORRECTION', importance: 'medium', text: 'M5 final anahtarı Orion 72 olarak düzeltildi ve güncellendi.' },
      ],
    });
    await mgr.rebuildIndex();

    // Forget the key
    const forgetRes = await mgr.forget('M5 final anahtarımı unut');
    assert.equal(forgetRes.success, true);

    // Assert mixed daily survives and ARVEX progress is recallable
    const recallArvex = mgr.recall('ARVEX');
    assert.ok(recallArvex.length > 0, 'ARVEX progress from mixed daily must remain recallable');
    assert.ok(recallArvex.some((r) => r.item.content.includes('ARVEX üzerinde M5.2 mimari testleri tamamlandı.')));

    // Assert forgotten Orion 72 is NOT recallable from any source
    const recallKey = mgr.recall('M5 final anahtarı');
    assert.equal(recallKey.some((r) => r.item.content.includes('Orion')), false, 'Orion must never be returned in recall');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 22 (Test C): No Rollback: Forgetting Orion 72 does not resurrect Orion 71
// ==================================================
test('22. (Test C) No Rollback: Forgetting Orion 72 does not resurrect historical Orion 71', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // 1. Initial memory: Orion 71
    await mgr.remember({
      content: 'M5 final anahtarı Orion 71',
      source: 'explicit',
    });

    // 2. Correction: Orion 72 (supersedes 71)
    await mgr.remember({
      content: 'M5 final anahtarı Orion 72',
      source: 'explicit',
    });

    // 3. User targets Orion 72 to forget: "Orion72'yi unut"
    const forgetResult = await mgr.forget("Orion72'yi unut");
    assert.equal(forgetResult.success, true);

    // Verify neither Orion 72 nor Orion 71 is active
    const active = mgr.listActive();
    assert.equal(active.some((m) => m.content.includes('Orion')), false, 'No Orion should remain active');

    // Recall must not find Orion 71 or Orion 72
    const recallResults = mgr.recall('M5 final anahtarı');
    assert.equal(recallResults.some((r) => r.item.content.includes('Orion')), false, 'Recall must not resurrect Orion 71');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 23 (Test D): Noisy ASR resolution: "N5 final anahtarımı unut"
// ==================================================
test('23. (Test D) Noisy ASR resolution: "N5 final anahtarımı unut" resolves target slot family', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    await mgr.remember({
      content: 'M5 final anahtarı Nova 42.',
      source: 'explicit',
    });

    // Forget with ASR acoustic error "N5" instead of "M5"
    const forgetResult = await mgr.forget('N5 final anahtarımı unut');
    assert.equal(forgetResult.success, true, 'Noisy prefix N5 must resolve to final anahtar slot');

    const recallResults = mgr.recall('M5 final anahtarı');
    assert.equal(recallResults.length, 0, 'Forgotten slot must not be recalled');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 24 (Test E): Idempotent already-forgotten follow-up
// ==================================================
test('24. (Test E) Idempotent already-forgotten follow-up returns NOT_FOUND; recall stays blocked', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    await mgr.remember({
      content: 'M5 final anahtarı Nova 42.',
      source: 'explicit',
    });

    // First forget
    const r1 = await mgr.forget('M5 final anahtarımı unut');
    assert.equal(r1.success, true);

    // Second forget for already forgotten item
    const r2 = await mgr.forget('final anahtarımı unut');
    assert.equal(r2.success, false, 'Already forgotten query must return false (NOT_FOUND)');

    // Recall still blocked
    const recallResults = mgr.recall('M5 final anahtarı');
    assert.equal(recallResults.length, 0, 'Recall must stay blocked');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 25 (Test F): False Project Guard rejects BUGÜN, DÜN, MEMORY while accepting ARVEX
// ==================================================
test('25. (Test F) False Project Guard: Temporal and generic tokens rejected; real project accepted', async () => {
  // Rejection of generic and temporal names
  assert.equal(validProjectName('BUGÜN'), undefined);
  assert.equal(validProjectName('Bugün'), undefined);
  assert.equal(validProjectName('bugün'), undefined);
  assert.equal(validProjectName('DÜN'), undefined);
  assert.equal(validProjectName('YARIN'), undefined);
  assert.equal(validProjectName('ŞİMDİ'), undefined);
  assert.equal(validProjectName('TODAY'), undefined);
  assert.equal(validProjectName('MEMORY'), undefined);
  assert.equal(validProjectName('HAFIZA'), undefined);
  assert.equal(validProjectName('PROJE'), undefined);
  assert.equal(validProjectName('PROJECT'), undefined);
  assert.equal(validProjectName('KULLANICININ'), undefined);

  // Acceptance of real projects
  assert.equal(validProjectName('ARVEX'), 'ARVEX');
  assert.equal(validProjectName('Orion'), 'ORİON');

  // Sentence testing with explicitProjectNames
  const nonProjectSentence = 'Bugün M5.2 kapsamında hafıza düzeltme ve güvenli unutma test edildi.';
  assert.deepEqual(explicitProjectNames(nonProjectSentence), [], 'Bugün M5.2 must NOT create project entity');

  const realProjectSentence1 = 'Bugün ARVEX projesinde çalıştık.';
  assert.deepEqual(explicitProjectNames(realProjectSentence1), ['ARVEX'], 'Must extract ARVEX');

  const realProjectSentence2 = 'Bugün ARVEX üzerinde M5.2 testleri yapıldı.';
  assert.deepEqual(explicitProjectNames(realProjectSentence2), ['ARVEX'], 'Must extract ARVEX with temporal discourse prefix');

  // ProjectSessionContext observation
  const ctx = new ProjectSessionContext();
  assert.equal(ctx.observe(nonProjectSentence), undefined);
  assert.equal(ctx.observe(realProjectSentence1), 'ARVEX');

  // M3 Candidate Discovery on vault
  const vaultPath = await createTempVault();
  try {
    await DailyMemory.appendSession(vaultPath, '2026-09-19', {
      sessionId: 'session_test_f',
      startedAt: '2026-09-19T10:00:00.000Z',
      updatedAt: '2026-09-19T10:00:00.000Z',
      contentFingerprint: 'fp_test_f',
      items: [
        { category: 'PROJECT', importance: 'high', text: nonProjectSentence },
        { category: 'PROJECT', importance: 'high', text: 'Yeni özellikler eklendi ve test edildi.' },
        { category: 'PROJECT', importance: 'high', text: realProjectSentence2 },
      ],
    });

    const compiler = new KnowledgeCompiler({ vaultPath });
    const candidates = await compiler.getEntityCandidates();
    const candidateNames = candidates.map((c) => c.entity);
    assert.equal(candidateNames.includes('BUGÜN'), false, 'BUGÜN must NOT be discovered as project candidate');
    assert.equal(candidateNames.includes('MEMORY'), false, 'MEMORY must NOT be discovered as project candidate');
    assert.equal(candidateNames.includes('YENİ'), false, 'YENİ must NOT be discovered as project candidate');
    assert.ok(candidateNames.includes('ARVEX'), 'ARVEX must be discovered as legitimate project candidate');
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 26 (Test G): M3 Interruption and Consistency Recovery
// ==================================================
test('26. (Test G) M3 interruption simulation: cleans dead lock, prunes orphan dossier, MemoryDoctor reports healthy', async () => {
  const vaultPath = await createTempVault();
  try {
    // 1. Simulate dead lock from exited PID 999999
    const lockPath = path.join(vaultPath, '00 System', 'knowledge-compiler.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: new Date().toISOString() }), 'utf8');

    // 2. Simulate orphan knowledge document without manifest entry
    const projectsKnowledgeDir = path.join(vaultPath, '80 Knowledge', 'Projects');
    fs.mkdirSync(projectsKnowledgeDir, { recursive: true });
    const orphanDocPath = path.join(projectsKnowledgeDir, 'BUGÜN.md');
    fs.writeFileSync(
      orphanDocPath,
      [
        '---',
        'type: KNOWLEDGE',
        'derived: true',
        'knowledge_id: knowledge:project:bugün',
        'entity: BUGÜN',
        'entity_type: PROJECT',
        'compiler_version: m3.0.0',
        '---',
        '# BUGÜN',
        'Orphan content',
      ].join('\n') + '\n',
      'utf8'
    );

    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.existsSync(orphanDocPath), true);

    // 3. Run recoverConsistency (deterministic local recovery, zero Vertex calls)
    const recoveryResult = await KnowledgeCompiler.recoverConsistency(vaultPath);
    assert.equal(recoveryResult.cleanedLock, true, 'Stale lock must be removed');
    assert.ok(recoveryResult.prunedDocs.includes('BUGÜN.md'), 'Orphan/invalid doc must be pruned');

    assert.equal(fs.existsSync(lockPath), false, 'Lock must be gone');
    assert.equal(fs.existsSync(orphanDocPath), false, 'Orphan doc must be gone');

    // 4. Run MemoryDoctor on vault
    const doctor = new MemoryDoctor({ vaultPath });
    const report = await doctor.scan();
    assert.equal(report.healthy, true, 'Vault must be healthy after recovery');
    assert.equal(report.vertexCalls, 0, 'Recovery must make 0 Vertex calls');
  } finally {
    cleanupVault(vaultPath);
  }
});


