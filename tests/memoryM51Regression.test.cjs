// ARVEX MEMORY M5.1 — Scoped Forget + Correction Identity + Shutdown Daily Fix Regression Suite
// Covers Tests 1 through 20 in isolated temporary vaults.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryDoctor,
  MemoryManager,
  MemoryStore,
  DailyMemory,
  MemoryRetriever,
  MemoryShutdownCoordinator,
  SessionConsolidator,
  ensureVaultStructure,
  resolveForgetTargets,
  localDateString,
} = require('../dist-electron/electron/memory/index.js');
const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');

async function createTempVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m51-vault-'));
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

function makeLiveService(manager, overrides = {}) {
  const finalized = [];
  const responses = [];
  const cleared = [];
  const transcripts = [];
  const service = new GeminiLiveService('', {
    onStatus() {},
    onTranscript(msg) { transcripts.push(msg); },
    onClearAudio() { cleared.push(true); },
    onError() {},
    onAudio() {},
    onUserTurnFinalized(event) { finalized.push(event); },
  }, manager, {
    inputFinalizationGraceMs: 15,
    responseWatchdogMs: 500,
    allowShortWatchdogForTests: true,
    ...overrides,
  });
  service.session = {
    sendRealtimeInput() {},
    sendToolResponse(resp) { responses.push(resp); },
    close() {},
  };
  service.intentionallyDisconnected = false;
  return { service, finalized, responses, cleared, transcripts };
}

// ==================================================
// TEST 1: explicit remember fact X=v1, automatic correction X=v2 -> 1 active semantic truth
// ==================================================
test('1. explicit remember fact X=v1, automatic correction X=v2 -> 1 active semantic truth', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Initial explicit memory
    const f1 = await mgr.remember({
      content: 'M5 kabul kodum ATLAS27.',
      source: 'explicit',
    });
    assert.ok(f1, 'Initial memory must be created');

    // Automatic correction
    const f2 = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: "Kullanıcının M5 kabul kodu ATLAS28'dir.",
      source: 'automatic',
    });
    assert.ok(f2, 'Corrected memory must be created');
    assert.notEqual(f2.id, f1.id, 'New memory has distinct ID');

    // Only 1 active truth in that semantic slot
    const active = mgr.listActive();
    assert.equal(active.length, 1, 'Exactly one active memory must remain');
    assert.equal(active[0].id, f2.id, 'Active memory must be the correction ATLAS28');
    assert.ok(active[0].content.includes('ATLAS28'));

    // Check superseded record in store
    const store = new MemoryStore(vaultPath);
    const storeItems = await store.readAllMemories();
    const oldItem = storeItems.find((m) => m.id === f1.id);
    assert.ok(oldItem, 'Old memory must exist in store');
    assert.ok(['superseded', 'archived'].includes(oldItem.status), 'Old memory must be superseded/archived');

    // Hot context must reflect only the single active truth
    const hotContext = mgr.buildHotMemoryContext();
    assert.ok(hotContext.includes('ATLAS28'), 'Hot memory must contain ATLAS28');
    assert.ok(!hotContext.includes('ATLAS27'), 'Hot memory must not contain superseded ATLAS27');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 2: same fact across DECISION vs PROFILE -> correction supersedes safely
// ==================================================
test('2. same fact across DECISION vs PROFILE -> correction supersedes safely', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Initial fact recorded with type DECISION
    const decisionFact = await mgr.remember({
      type: 'decision',
      subject: 'M5 kabul kodum ATLAS27.',
      content: 'M5 kabul kodum ATLAS27.',
      source: 'explicit',
    });
    assert.equal(decisionFact.type, 'decision');

    // Correction recorded with type PROFILE
    const profileCorrection = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: "Kullanıcının M5 kabul kodu ATLAS28'dir.",
      source: 'automatic',
    });
    assert.equal(profileCorrection.type, 'profile');

    // Cross-type supersede: decisionFact must be superseded by profileCorrection
    const active = mgr.listActive();
    assert.equal(active.length, 1, 'Only one memory should be active after cross-type supersede');
    assert.equal(active[0].id, profileCorrection.id);
    assert.equal(active[0].type, 'profile');

    const store = new MemoryStore(vaultPath);
    const storeItems = await store.readAllMemories();
    const oldDecision = storeItems.find((m) => m.id === decisionFact.id);
    assert.ok(oldDecision, 'Old decision must exist in store');
    assert.ok(['superseded', 'archived'].includes(oldDecision.status), 'Old decision must be superseded/archived');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 3: unrelated similar text -> no accidental supersede
// ==================================================
test('3. unrelated similar text -> no accidental supersede', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Personal acceptance code
    const personal = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: 'Kullanıcının M5 kabul kodu ATLAS28.',
      source: 'automatic',
    });

    // Unrelated project status sharing "M5"
    const project = await mgr.remember({
      type: 'project',
      subject: 'ARVEX current stage',
      content: 'Şu anda ARVEX projesinde M5 aşamasındayız.',
      source: 'explicit',
    });

    const active = mgr.listActive();
    assert.equal(active.length, 2, 'Both distinct memories must remain active');
    const activeIds = active.map((m) => m.id);
    assert.ok(activeIds.includes(personal.id), 'Personal fact must remain active');
    assert.ok(activeIds.includes(project.id), 'Project fact must remain active');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 4: forget exact current fact -> only that slot affected
// ==================================================
test('4. forget exact current fact -> only that slot affected', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    const fact1 = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: 'Kullanıcının M5 kabul kodu NOVA41.',
      source: 'automatic',
    });

    const fact2 = await mgr.remember({
      type: 'project',
      subject: 'ARVEX current stage',
      content: 'Şu anda ARVEX projesinde M5 aşamasındayız.',
      source: 'explicit',
    });

    const forgetResult = await mgr.forget('M5 kabul kodumu unut.');
    assert.equal(forgetResult.success, true);
    assert.deepEqual(forgetResult.forgottenIds, [fact1.id]);

    const remainingActive = mgr.listActive();
    assert.equal(remainingActive.length, 1);
    assert.equal(remainingActive[0].id, fact2.id, 'Project fact must be completely untouched');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 5: forget fact family with 1 current + 1 superseded value -> correct behavior
// ==================================================
test('5. forget fact family with 1 current + 1 superseded value -> correct behavior', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Initial value (will be superseded)
    const f1 = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: 'Kullanıcının M5 kabul kodu NOVA41.',
      source: 'automatic',
    });

    // Correction (supersedes f1)
    const f2 = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: 'Kullanıcının M5 kabul kodu NOVA42.',
      source: 'automatic',
    });

    // Unrelated fact to ensure isolation
    const unrelated = await mgr.remember({
      type: 'preference',
      subject: 'Tema Tercihi',
      content: 'Kullanıcı karanlık temayı tercih ediyor.',
      source: 'explicit',
    });

    // Forget the entire slot family
    const forgetResult = await mgr.forget('M5 kabul kodumu unut.');
    assert.equal(forgetResult.success, true);
    assert.ok(forgetResult.forgottenIds.includes(f2.id), 'Active version f2 must be forgotten');
    assert.ok(forgetResult.forgottenIds.includes(f1.id), 'Superseded version f1 in same family must be forgotten');

    const remainingActive = mgr.listActive();
    assert.equal(remainingActive.length, 1);
    assert.equal(remainingActive[0].id, unrelated.id);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 6: forget query with retrieval containing unrelated project records -> project records NOT deleted
// ==================================================
test('6. forget query with retrieval containing unrelated project records -> project records NOT deleted', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    const personalCode = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: 'Kullanıcının M5 kabul kodu NOVA41.',
      source: 'automatic',
    });

    const projectNote = await mgr.remember({
      type: 'project',
      subject: 'ARVEX M5 Test Planı',
      content: 'M5 kabul kriterleri ARVEX için test edildi.',
      source: 'explicit',
    });

    // Both match lexical search on "M5"
    const lexicalSearch = mgr.search('M5');
    assert.equal(lexicalSearch.length, 2, 'Lexical search should find both notes');

    // Scoped forget must only touch the user acceptance code
    const forgetResult = await mgr.forget('M5 kabul kodumu unut.');
    assert.equal(forgetResult.success, true);
    assert.deepEqual(forgetResult.forgottenIds, [personalCode.id]);

    // Verify project note still exists in active cache and on disk
    const active = mgr.listActive();
    assert.equal(active.length, 1);
    assert.equal(active[0].id, projectNote.id);
    assert.equal(fs.existsSync(path.join(vaultPath, projectNote.filePath)), true);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 7: forget personal fact -> Knowledge project dossier NOT directly deleted
// ==================================================
test('7. forget personal fact -> Knowledge project dossier NOT directly deleted', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Write a Knowledge note in 80 Knowledge/Projects/
    const knowledgeDir = path.join(vaultPath, '80 Knowledge', 'Projects');
    fs.mkdirSync(knowledgeDir, { recursive: true });
    const knowledgeFile = path.join(knowledgeDir, 'ARVEX.md');
    fs.writeFileSync(
      knowledgeFile,
      `---
type: KNOWLEDGE
entity: ARVEX
entity_type: PROJECT
derived: true
updated_at: ${new Date().toISOString()}
---

# ARVEX

ARVEX M5 kabul aşamasında.
`,
      'utf8',
    );

    assert.ok(fs.existsSync(knowledgeFile), 'Knowledge note must exist before forget');

    // Personal fact
    await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: 'Kullanıcının M5 kabul kodu NOVA41.',
      source: 'automatic',
    });

    // Forget command
    await mgr.forget('M5 kabul kodumu unut.');

    // Knowledge note must remain completely intact
    assert.ok(fs.existsSync(knowledgeFile), 'Knowledge note must NOT be deleted by forget');
    const content = fs.readFileSync(knowledgeFile, 'utf8');
    assert.ok(content.includes('ARVEX M5 kabul aşamasında.'));

    // Even if direct knowledge ID is passed to forget, it is rejected safely
    const forgetKnowledgeResult = await mgr.forget('knowledge:project:arvex');
    assert.equal(forgetKnowledgeResult.success, false);
    assert.equal(forgetKnowledgeResult.forgottenIds.length, 0);
    assert.ok(fs.existsSync(knowledgeFile), 'Knowledge note must never be deleted by forget ID');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 8: ambiguous forget target -> zero mutation + clarification state
// ==================================================
test('8. ambiguous forget target -> zero mutation + clarification state', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Two distinct active items across different durable categories that both share "Antigravity"
    const f1 = await mgr.remember({
      type: 'decision',
      subject: 'Antigravity IDE kararı',
      content: 'IDE seçimi kararı yapıldı.',
      source: 'explicit',
    });

    const f2 = await mgr.remember({
      type: 'preference',
      subject: 'Antigravity Tema tercihi',
      content: 'Kullanıcı teması tercihi yapıldı.',
      source: 'explicit',
    });

    assert.equal(mgr.listActive().length, 2, 'Both distinct items must coexist active');

    // Query "Antigravity kararını unut." matches both via Antigravity token but resolves to distinct slots
    const resolution = resolveForgetTargets('Antigravity kararını unut.', mgr.listActive());
    assert.equal(resolution.matched, false);
    assert.equal(resolution.reason, 'AMBIGUOUS');
    assert.equal(resolution.targetItems.length, 0);

    const forgetResult = await mgr.forget('Antigravity kararını unut.');
    assert.equal(forgetResult.success, false);
    assert.equal(forgetResult.forgottenIds.length, 0);

    // Zero mutations: both items must remain active
    const active = mgr.listActive();
    assert.equal(active.length, 2);
    const ids = active.map((m) => m.id);
    assert.ok(ids.includes(f1.id));
    assert.ok(ids.includes(f2.id));

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 9: no matching forget target -> zero mutation
// ==================================================
test('9. no matching forget target -> zero mutation', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    const fact = await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı Adı',
      content: 'Kullanıcının adı Ali.',
      source: 'explicit',
    });

    const forgetResult = await mgr.forget('Hiç var olmayan gizli X9999 anahtarını unut.');
    assert.equal(forgetResult.success, false);
    assert.equal(forgetResult.forgottenIds.length, 0);

    const active = mgr.listActive();
    assert.equal(active.length, 1);
    assert.equal(active[0].id, fact.id);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 10: forget path never consumes raw memory_recall IDs as mutation authority
// ==================================================
test('10. forget path never consumes raw memory_recall IDs as mutation authority', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Add note
    const pythonFact = await mgr.remember({
      type: 'preference',
      subject: 'Python Tercihi',
      content: 'Kullanıcı Python 3.12 tercih eder.',
      source: 'explicit',
    });

    // Unrelated forget query: even if retriever would score something,
    // forget strictly relies on semantic slot token analysis via resolveForgetTargets
    const query = 'M5 kabul kodumu unut.';
    const resolution = resolveForgetTargets(query, mgr.listActive());
    assert.equal(resolution.matched, false);
    assert.equal(resolution.reason, 'NOT_FOUND');

    const result = await mgr.forget(query);
    assert.equal(result.success, false);
    assert.equal(result.forgottenIds.length, 0);
    assert.equal(mgr.listActive().length, 1);
    assert.equal(mgr.listActive()[0].id, pythonFact.id);

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 11: normal M2 meaningful session shutdown -> Daily write completes
// ==================================================
test('11. normal M2 meaningful session shutdown -> Daily write completes', async () => {
  const vaultPath = await createTempVault();
  try {
    const fakeClassifier = {
      async evaluate() {
        return {
          shouldWrite: true,
          summary: [
            { text: 'M5.1 kabul testleri başarıyla koşturuldu.', category: 'PROJECT', importance: 'high' },
          ],
        };
      },
    };

    const consolidator = new SessionConsolidator({
      vaultPath,
      classifier: fakeClassifier,
      idleMs: 0,
    });

    let flushed = false;
    const coordinator = new MemoryShutdownCoordinator({
      stopVoice() {},
      beginSessionShutdown() { consolidator.beginShutdown(); },
      drainAutomatic: async () => {},
      flushDaily: async (budget) => {
        await consolidator.shutdown(budget);
        flushed = true;
      },
      disposeCompiler() {},
    });

    consolidator.startSession();
    consolidator.recordUserTurn('M5.1 test durumu nedir?');
    consolidator.recordUserTurn('M5.1 kabul testleri başarıyla koşturuldu.');

    await coordinator.shutdown();

    assert.equal(flushed, true, 'Daily flush must be called during shutdown');
    const today = localDateString();
    const dailyFile = path.join(vaultPath, '70 Daily', `${today}.md`);
    assert.ok(fs.existsSync(dailyFile), 'Daily file must be written');
    const content = fs.readFileSync(dailyFile, 'utf8');
    assert.ok(content.includes('M5.1 kabul testleri başarıyla koşturuldu.'));
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 12: trivial M2 shutdown -> shouldWrite=false
// ==================================================
test('12. trivial M2 shutdown -> shouldWrite=false', async () => {
  const vaultPath = await createTempVault();
  try {
    let classifierCalled = false;
    const fakeClassifier = {
      async evaluate() {
        classifierCalled = true;
        return { shouldWrite: false, summary: [] };
      },
    };

    const consolidator = new SessionConsolidator({
      vaultPath,
      classifier: fakeClassifier,
      idleMs: 0,
    });

    const coordinator = new MemoryShutdownCoordinator({
      stopVoice() {},
      beginSessionShutdown() { consolidator.beginShutdown(); },
      drainAutomatic: async () => {},
      flushDaily: async (budget) => {
        await consolidator.shutdown(budget);
      },
      disposeCompiler() {},
    });

    consolidator.startSession();
    consolidator.recordUserTurn('selam');
    consolidator.recordUserTurn('merhaba');

    await coordinator.shutdown();

    assert.equal(classifierCalled, false, 'Trivial turns must not trigger classifier');
    const dailyDir = path.join(vaultPath, '70 Daily');
    const files = fs.existsSync(dailyDir) ? fs.readdirSync(dailyDir) : [];
    assert.equal(files.length, 0, 'No daily files should be created for trivial session');
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 13: slow provider -> bounded terminal result
// ==================================================
test('13. slow provider -> bounded terminal result', async () => {
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() {},
    beginSessionShutdown() {},
    drainAutomatic: async () => {},
    flushDaily: () => new Promise((resolve) => {
      // Simulate hanging network request
      setTimeout(resolve, 5000);
    }),
    disposeCompiler() {},
  }, 100, 30); // 100ms total budget, 30ms automatic grace

  const started = Date.now();
  await coordinator.shutdown();
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `Slow provider shutdown must bound within budget, took ${elapsed}ms`);
});

// ==================================================
// TEST 14: process wrapper waits for MemoryManager terminal shutdown
// ==================================================
test('14. process wrapper waits for MemoryManager terminal shutdown', async () => {
  let stage = 0;
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() { stage = 1; },
    beginSessionShutdown() { stage = 2; },
    drainAutomatic: async () => {
      await new Promise((r) => setTimeout(r, 20));
      stage = 3;
    },
    flushDaily: async () => {
      await new Promise((r) => setTimeout(r, 20));
      stage = 4;
    },
    disposeCompiler() { stage = 5; },
  }, 500, 100);

  const shutdownPromise = coordinator.shutdown();
  assert.ok(stage < 5, 'Shutdown should be in progress');
  await shutdownPromise;
  assert.equal(stage, 5, 'Coordinator must wait until all terminal steps complete');
});

// ==================================================
// TEST 15: no duplicate M2 flush
// ==================================================
test('15. no duplicate M2 flush', async () => {
  let flushCount = 0;
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() {},
    beginSessionShutdown() {},
    drainAutomatic: async () => {},
    flushDaily: async () => {
      flushCount++;
      await new Promise((r) => setTimeout(r, 15));
    },
    disposeCompiler() {},
  }, 500, 100);

  // Call concurrently
  const [p1, p2] = [coordinator.shutdown(), coordinator.shutdown()];
  await Promise.all([p1, p2]);

  // Call again sequentially
  await coordinator.shutdown();

  assert.equal(flushCount, 1, 'M2 flushDaily must execute exactly once');
});

// ==================================================
// TEST 16: restart after successful Daily flush -> current session retrievable by "Bugün ne yaptık?"
// ==================================================
test('16. restart after successful Daily flush -> current session retrievable by "Bugün ne yaptık?"', async () => {
  const vaultPath = await createTempVault();
  try {
    const today = localDateString();
    await DailyMemory.appendSession(vaultPath, today, {
      sessionId: 'session_m51_retrieval',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      contentFingerprint: 'fp_m51_retrieval',
      items: [
        { text: 'ARVEX M5.1 mimari düzeltmeleri ve unutma modülü doğrulandı.', category: 'PROJECT', importance: 'high' },
      ],
    });

    // Restart: instantiate brand new MemoryManager
    const freshMgr = await createReadyManager(vaultPath);

    // Query retriever with natural Turkish temporal question
    const recallResults = MemoryRetriever.search('Bugün ne yaptık?', freshMgr.listActive());
    assert.ok(recallResults.length > 0, 'Must retrieve daily note');
    const matched = recallResults[0];
    assert.ok(matched.item.type === 'episodic');
    assert.ok(matched.item.content.includes('ARVEX M5.1 mimari düzeltmeleri'));

    await freshMgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 17: M4 rules remain unaffected
// ==================================================
test('17. M4 rules remain unaffected', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Save a rule
    await mgr.applyRuleIntent({
      action: 'add',
      slot: 'response-style',
      text: 'Varsayılan olarak Türkçe ve net yanıt ver.',
    });

    // Exercise M5.1 memory add, supersede, and forget
    await mgr.remember({
      content: 'M5 kabul kodum NOVA41.',
      source: 'explicit',
    });
    await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı M5 Kabul Kodu',
      content: "Kullanıcının M5 kabul kodu NOVA42'dir.",
      source: 'automatic',
    });
    await mgr.forget('M5 kabul kodumu unut.');

    // Verify rules are completely unaffected
    const rules = mgr.listRules();
    assert.equal(rules.length, 1);
    assert.equal(rules[0].status, 'active');
    assert.equal(rules[0].text, 'Varsayılan olarak Türkçe ve net yanıt ver.');

    const rulesContext = mgr.buildActiveRulesContext();
    assert.ok(rulesContext.includes('Varsayılan olarak Türkçe ve net yanıt ver.'));

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 18: M4.2 fallback finalization remains intact
// ==================================================
test('18. M4.2 fallback finalization remains intact', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);
    const { service, finalized } = makeLiveService(mgr, { responseWatchdogMs: 30 });

    try {
      service.handleMessage({
        serverContent: {
          inputTranscription: { text: 'Kütüphaneye gitmem gerekiyor.', finished: false },
        },
      });
      service.handleMessage({
        serverContent: {
          outputTranscription: { text: 'İyi çalışmalar!' },
        },
      });
      service.handleMessage({
        serverContent: {
          turnComplete: true,
        },
      });

      await new Promise((r) => setTimeout(r, 70));

      assert.equal(finalized.length, 1, 'Turn must finalize via fallback watchdog');
      assert.equal(finalized[0].text, 'Kütüphaneye gitmem gerekiyor.');
      assert.equal(service.lastFinalizationReason, 'fallback');
    } finally {
      service.disconnect();
      await mgr.shutdownAutomaticMemoryWorker();
    }
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 19: M1 automatic worker failure still cannot break voice
// ==================================================
test('19. M1 automatic worker failure still cannot break voice', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Deliberately make enqueueAutomaticTurn fail or throw
    mgr.enqueueAutomaticTurn = () => {
      throw new Error('Simulated worker queue crash');
    };

    const { service, finalized } = makeLiveService(mgr);
    try {
      // Voice turn must complete cleanly without throwing
      service.handleMessage({
        serverContent: {
          inputTranscription: { text: 'Bugün hava nasıl?', finished: true },
        },
      });
      service.handleMessage({
        serverContent: {
          outputTranscription: { text: 'Güneşli ve açık.' },
        },
      });
      service.handleMessage({
        serverContent: {
          turnComplete: true,
        },
      });

      assert.equal(finalized.length, 1);
      assert.equal(finalized[0].text, 'Bugün hava nasıl?');
    } finally {
      service.disconnect();
      await mgr.shutdownAutomaticMemoryWorker();
    }
  } finally {
    cleanupVault(vaultPath);
  }
});

// ==================================================
// TEST 20: Doctor remains vertex_calls=0
// ==================================================
test('20. Doctor remains vertex_calls=0', async () => {
  const vaultPath = await createTempVault();
  try {
    const mgr = await createReadyManager(vaultPath);

    // Populate vault with various note types
    await mgr.remember({
      type: 'profile',
      subject: 'Kullanıcı Adı',
      content: 'Kullanıcının adı Ali.',
      source: 'explicit',
    });
    await mgr.remember({
      type: 'project',
      subject: 'ARVEX Projesi',
      content: 'ARVEX masaüstü asistan projesidir.',
      source: 'explicit',
    });

    const doctor = new MemoryDoctor({
      vaultPath,
      indexProvider: async () => mgr.listActive(),
      indexRebuilder: async () => mgr.rebuildIndex(),
    });

    const report = await doctor.scan({ fixSafe: false });

    assert.equal(report.vertexCalls, 0, 'MemoryDoctor must strictly make 0 Vertex AI calls');
    assert.equal(report.healthy, true, 'Doctor should report healthy vault');
    assert.ok(report.recordsScanned >= 2, 'Doctor must have scanned the records');

    await mgr.shutdownAutomaticMemoryWorker();
  } finally {
    cleanupVault(vaultPath);
  }
});
