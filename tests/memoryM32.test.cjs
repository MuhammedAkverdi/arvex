const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MemoryManager, KnowledgeCompiler, DailyMemory, SessionConsolidator,
  AutomaticMemoryWorker, MemoryShutdownCoordinator, ProjectSessionContext,
  ensureVaultStructure,
} = require('../dist-electron/electron/memory/index.js');

async function vault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m32-'));
  await ensureVaultStructure(dir);
  return dir;
}
const stage = (n = 3) => ({ type: 'project', subject: 'Proje Aşaması', content: `ARVEX şu anda M${n} knowledge compiler aşamasında.` });
const milestone = { type: 'project', subject: 'Proje Aşaması', content: 'ARVEX M2 session ve daily consolidation insan testi başarıyla tamamlandı.' };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FIXED_TEST_NOW = () => new Date('2026-09-17T18:00:00+03:00');
const providerConfig = { project: 'test', location: 'global', thinkingLevel: 'MEDIUM' };

async function manager(dir, options = {}) {
  const m = new MemoryManager({ vaultPath: dir, ...options });
  await m.rebuildIndex();
  return m;
}
function compiler(dir, state = { calls: 0, requests: [] }, output) {
  return new KnowledgeCompiler({ vaultPath: dir, providerConfig, clientFactory: () => ({ models: {
    async generateContent(request) {
      state.calls++; state.requests.push(request);
      const sources = JSON.parse(request.contents.split('<SOURCE_RECORDS>')[1].split('</SOURCE_RECORDS>')[0]);
      return { text: JSON.stringify(output || {
        entity: { name: 'ARVEX', type: 'PROJECT' },
        sections: [{ name: 'Current Status', items: [{ text: milestone.content, status: 'completed', sourceIds: sources.filter((s) => s.type === 'project').map((s) => s.sourceId) }] }], connections: [],
      }) };
    },
  } }) });
}
async function daily(dir, sessionId, text, category = 'PROJECT') {
  return DailyMemory.appendSession(dir, '2026-09-17', { sessionId, startedAt: '2026-09-17T18:00:00Z', updatedAt: '2026-09-17T18:00:00Z', contentFingerprint: sessionId,
    items: [{ text, category, importance: 'high' }] });
}

test('M3.2 two distinct PROJECT dimensions coexist on disk and after restart', async () => {
  const dir = await vault(); const m = await manager(dir);
  const a = await m.remember(milestone); const b = await m.remember(stage());
  assert.notEqual(a.filePath, b.filePath);
  assert.equal((await manager(dir)).listActive().filter((i) => i.type === 'project').length, 2);
});
test('M3.2 same exact project status dedupes', async () => {
  const dir = await vault(); const m = await manager(dir);
  assert.equal((await m.remember(stage())).id, (await m.remember(stage())).id);
});
test('M3.2 newer current stage supersedes only the previous stage', async () => {
  const dir = await vault(); const m = await manager(dir);
  const first = await m.remember(stage()); const second = await m.remember(stage(4));
  assert.notEqual(first.id, second.id); assert.equal(m.listActive().length, 1);
  const historical = (await new (require('../dist-electron/electron/memory/index.js').MemoryStore)(dir).readAllMemories()).find((i) => i.id === first.id);
  assert.notEqual(historical.status, 'active');
});
test('M3.2 completed milestone survives current-stage changes', async () => {
  const dir = await vault(); const m = await manager(dir);
  const fact = await m.remember(milestone); await m.remember(stage()); await m.remember(stage(4));
  assert.ok(m.listActive().some((i) => i.id === fact.id));
});
test('M3.2 generic project labels do not create knowledge entities', async () => {
  const dir = await vault(); const m = await manager(dir);
  await m.remember({ type: 'project', subject: 'Proje Aşaması', content: 'Şu anda M3 knowledge compiler aşamasında.' });
  const candidates = await compiler(dir).getEntityCandidates();
  assert.deepEqual(candidates, []);
});
test('M3.2 explicit project evidence discovers ARVEX', async () => {
  const dir = await vault(); const m = await manager(dir); await m.remember(milestone);
  assert.deepEqual((await compiler(dir).getEntityCandidates()).map((c) => c.entity), ['ARVEX']);
});
test('M3.2 newer explicit correction rejects stale completed milestone output', async () => {
  const dir = await vault(); const m = await manager(dir);
  await daily(dir, 'session_old', 'ARVEX M3 session ve daily consolidation insan testi başarıyla tamamlandı.');
  const correct = await m.remember({ ...milestone, tags: ['correction'] });
  const c = compiler(dir, undefined, { entity: { name: 'ARVEX', type: 'PROJECT' }, sections: [{ name: 'Milestones', items: [
    { text: 'ARVEX M3 session ve daily consolidation completed.', status: 'completed', sourceIds: [correct.id] },
    { text: milestone.content, status: 'completed', sourceIds: [correct.id] },
  ] }], connections: [] });
  const result = await c.compileAll();
  assert.equal(result.results[0].claimsRejected, 1);
  const text = fs.readFileSync(path.join(dir, '80 Knowledge/Projects/ARVEX.md'), 'utf8');
  assert.doesNotMatch(text, /\[completed\] ARVEX M3 session/);
});
test('M3.2 wrong historical Daily source remains unchanged and is labelled historical in model data', async () => {
  const dir = await vault(); const m = await manager(dir);
  const old = await daily(dir, 'session_old_history', 'ARVEX M3 session ve daily consolidation completed.');
  const original = fs.readFileSync(old.filePath, 'utf8');
  await m.remember({ ...milestone, tags: ['correction'] });
  const state = { calls: 0, requests: [] }; await compiler(dir, state).compileAll();
  assert.equal(fs.readFileSync(old.filePath, 'utf8'), original);
  const sources = JSON.parse(state.requests[0].contents.split('<SOURCE_RECORDS>')[1].split('</SOURCE_RECORDS>')[0]);
  assert.ok(sources.find((s) => s.recordKind === 'DAILY').historicalItems.some((t) => /M3/.test(t)));
});
test('M3.2 Daily CORRECTION category and provenance parse', async () => {
  const dir = await vault(); await daily(dir, 'session_correction', 'ARVEX — Düzeltme: M2 session daily consolidation completed.', 'CORRECTION');
  const sources = await compiler(dir).collectSources();
  assert.equal(sources[0].dailyItems[0].category, 'CORRECTION');
  assert.equal((await compiler(dir).getEntityCandidates())[0].entity, 'ARVEX');
});
test('M3.2 correction changes ARVEX fingerprint and recompiles', async () => {
  const dir = await vault(); const m = await manager(dir); await m.remember(milestone);
  const state = { calls: 0, requests: [] }; const c = compiler(dir, state);
  await c.compileAll(); await daily(dir, 'session_new', 'ARVEX — Düzeltme: M2 session daily consolidation completed.', 'CORRECTION');
  const run = await c.compileAll(); assert.deepEqual(run.dirtyEntities, ['ARVEX']); assert.equal(state.calls, 2);
});
test('M3.2 unrelated same-day correction does not dirty ARVEX', async () => {
  const dir = await vault(); const m = await manager(dir); await m.remember(milestone);
  await daily(dir, 'session_arvex', 'ARVEX M2 session daily consolidation completed.');
  const state = { calls: 0, requests: [] }; const c = compiler(dir, state); await c.compileAll();
  await daily(dir, 'session_trace', 'TRACE — Düzeltme: M2 session daily consolidation completed.', 'CORRECTION');
  const run = await c.compileEntity('ARVEX'); assert.equal(run.requestAttempted, false); assert.equal(state.calls, 1);
});
test('M3.2 shutdown drains in-flight M1 before M2 snapshot and correction flush', async () => {
  const dir = await vault(); let calls = 0;
  const s = new SessionConsolidator({ vaultPath: dir, now: FIXED_TEST_NOW, idleMs: 0, classifier: { async evaluate() { calls++; throw new Error('provider unavailable'); } } });
  s.recordUserTurn('ARVEX hafıza geliştirmesi üzerinde çalışıyoruz.');
  s.recordUserTurn('Düzeltme M2 session daily consolidation testini tamamladık. Şimdi M3 knowledge compiler aşamasındayız.');
  const m = await manager(dir, { onMemoryEvent: (event) => s.recordMemoryEvent(event) });
  const w = new AutomaticMemoryWorker(async () => { await wait(20); await m.remember({ ...milestone, tags: ['correction'] }); await m.remember({ ...stage(), tags: ['correction'] }); });
  w.enqueue({ key: 'test', userText: 'test', assistantText: '' });
  const coordinator = new MemoryShutdownCoordinator({ stopVoice() {}, beginSessionShutdown: () => s.beginShutdown(), drainAutomatic: () => w.close(), flushDaily: (budget) => s.shutdown(budget), disposeCompiler() {} }, 1000, 500);
  await coordinator.shutdown(); assert.equal(calls, 0);
  const text = fs.readFileSync(path.join(dir, '70 Daily/2026-09-17.md'), 'utf8');
  assert.match(text, /\[CORRECTION\]\[high\].*M2/); assert.match(text, /\[CORRECTION\]\[high\].*M3/);
});
test('M3.2 stuck provider cannot exceed bounded overall shutdown', async () => {
  let flushed = 0; const started = Date.now();
  const c = new MemoryShutdownCoordinator({ stopVoice() {}, beginSessionShutdown() {}, drainAutomatic: () => new Promise(() => {}), flushDaily: () => { flushed++; return new Promise(() => {}); }, disposeCompiler() {} }, 80, 25);
  await c.shutdown(); assert.ok(Date.now() - started < 500); assert.equal(flushed, 1);
});
test('M3.2 repeated shutdown requests share exactly one M2 flush', async () => {
  let flushes = 0;
  const c = new MemoryShutdownCoordinator({ stopVoice() {}, beginSessionShutdown() {}, drainAutomatic: async () => { await wait(10); }, flushDaily: async () => { flushes++; }, disposeCompiler() {} }, 500, 250);
  await Promise.all([c.shutdown(), c.shutdown(), c.shutdown()]); assert.equal(flushes, 1);
});
test('M3.2 no invalid PROJE artifact is produced or compiled', async () => {
  const dir = await vault(); const m = await manager(dir); await m.remember({ type: 'project', subject: 'Proje Aşaması', content: 'M3 active current stage.' });
  const state = { calls: 0, requests: [] }; await compiler(dir, state).compileAll();
  assert.equal(state.calls, 0); assert.equal(fs.existsSync(path.join(dir, '80 Knowledge/Projects/PROJE.md')), false);
});
test('M3.2 contextual binding expires and refuses ambiguous project context', () => {
  const context = new ProjectSessionContext(1000);
  assert.equal(context.observe('ARVEX hafıza geliştirmesi.', 100), 'ARVEX');
  assert.equal(context.observe('Şimdi M3 aşamasındayız.', 500), 'ARVEX');
  assert.equal(context.observe('Şimdi M3 aşamasındayız.', 1101), undefined);
  assert.equal(context.observe('ARVEX projesi ve TRACE projesi.', 1200), undefined);
});

test('M3.2 canonical conflicting milestone is archived only after an explicit same-project correction', async () => {
  const dir = await vault(); const m = await manager(dir);
  const old = await m.remember({ ...milestone, content: milestone.content.replace('M2', 'M3') });
  const replacement = await m.remember({ ...milestone, tags: ['correction'] });
  assert.ok(m.listActive().some((item) => item.id === replacement.id));
  assert.ok(!m.listActive().some((item) => item.id === old.id));
  assert.ok(fs.readdirSync(path.join(dir, '90 Archive')).length > 0);
});

test('M3.2 manual generic entity request is rejected without a provider call', async () => {
  const dir = await vault(); const m = await manager(dir);
  await m.remember({ type: 'project', subject: 'Project Status', content: 'M3 active.' });
  const state = { calls: 0, requests: [] }; const result = await compiler(dir, state).compileEntity('PROJE');
  assert.equal(result.requestAttempted, false); assert.equal(state.calls, 0);
});

test('M3.2 queued classifier uses captured context and preserves both facts', async () => {
  const dir = await vault(); const m = await manager(dir);
  const { MemoryClassifier } = require('../dist-electron/electron/memory/index.js');
  const original = MemoryClassifier.evaluateTurn;
  let captured;
  MemoryClassifier.evaluateTurn = async (text) => {
    captured = text; await wait(20);
    return { shouldRemember: true, memories: [
      { type: 'project', subject: 'Proje Aşaması', memory: 'M2 session ve daily consolidation testini başarıyla tamamladık.', confidence: 0.95, tags: [] },
      { type: 'project', subject: 'Proje Aşaması', memory: 'Şu anda M3 knowledge compiler aşamasındayız.', confidence: 0.95, tags: [] },
    ] };
  };
  try {
    m.observeProjectContext('ARVEX hafıza geliştirmesi.');
    const text = 'Düzeltme M2 session daily consolidation tamamlandı. Şimdi M3 aşamasındayız.';
    assert.equal(m.enqueueAutomaticTurn(text, '', 'correction-turn'), true);
    m.observeProjectContext('TRACE projesi.');
    await m.waitForAutomaticMemoryIdle();
    assert.equal(captured, text);
    assert.equal(m.listActive().filter((item) => item.type === 'project').length, 2);
    assert.ok(m.listActive().every((item) => item.tags.includes('project:ARVEX') && item.tags.includes('correction')));
  } finally { MemoryClassifier.evaluateTurn = original; }
});

test('M3.2 later same-day Daily correction takes precedence over an earlier canonical correction', async () => {
  const dir = await vault();
  const { MemoryStore } = require('../dist-electron/electron/memory/index.js');
  await new MemoryStore(dir).writeMemory({ ...milestone, id: 'old_correction', status: 'active', source: 'explicit', tags: ['project:ARVEX', 'correction'], confidence: 1,
    createdAt: '2026-09-17T08:00:00Z', updatedAt: '2026-09-17T08:00:00Z' });
  await DailyMemory.appendSession(dir, '2026-09-17', { sessionId: 'session_later', startedAt: '2026-09-17T20:00:00Z', updatedAt: '2026-09-17T20:00:00Z', contentFingerprint: 'later',
    items: [{ text: 'ARVEX — Düzeltme: M3 session daily consolidation testleri tamamlandı.', category: 'CORRECTION', importance: 'high' }] });
  const state = { calls: 0, requests: [] }; await compiler(dir, state).compileAll();
  const sources = JSON.parse(state.requests[0].contents.split('<SOURCE_RECORDS>')[1].split('</SOURCE_RECORDS>')[0]);
  assert.equal(sources.find((source) => source.sourceId === 'old_correction').status, 'superseded');
});

test('M3.2 M2 binds a model summary to the sole explicit session project', async () => {
  const dir = await vault();
  const s = new SessionConsolidator({ vaultPath: dir, now: FIXED_TEST_NOW, idleMs: 0, classifier: { async evaluate() { return { shouldWrite: true, summary: [{ text: 'M2 Session/Daily Consolidation completed.', importance: 'high', category: 'PROJECT' }] }; } } });
  s.recordUserTurn('TRACE projesinin geliştirilmesine devam ediyoruz.');
  s.recordUserTurn('Düzeltme M2 session daily consolidation tamamlandı.');
  await s.shutdown();
  const file = fs.readFileSync(path.join(dir, '70 Daily/2026-09-17.md'), 'utf8');
  assert.match(file, /\[CORRECTION\]\[high\] TRACE — M2/);
});
