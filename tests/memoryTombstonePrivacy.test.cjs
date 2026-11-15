const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryManager,
  TombstoneStore,
  DailyMemory,
  KnowledgeStore,
} = require('../dist-electron/electron/memory/index.js');

// Tombstone privacy barrier proof for NON-NUMERIC facts. Temp vaults only.
// Daily and Knowledge fixtures are written through the production writers.

function makeVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-tombstone-privacy-'));
}

async function ready(vaultPath) {
  const manager = new MemoryManager({ vaultPath });
  await manager.initializeVault();
  manager.enqueueAutomaticTurn = () => true; // never reach a provider
  return manager;
}

async function withVault(run) {
  const vaultPath = makeVault();
  try {
    await run(vaultPath);
  } finally {
    fs.rmSync(vaultPath, { recursive: true, force: true });
  }
}

async function writeDaily(vaultPath, texts) {
  await DailyMemory.appendSession(vaultPath, '2026-09-19', {
    sessionId: 'session_privacy_1',
    startedAt: '2026-09-19T10:00:00.000Z',
    updatedAt: '2026-09-19T10:05:00.000Z',
    items: texts.map(([category, text]) => ({ category, importance: 'high', text })),
    contentFingerprint: `fp_${texts.length}`,
  });
}

async function writeKnowledge(vaultPath, entity, entityType, claims) {
  await KnowledgeStore.ensureStructure(vaultPath);
  await KnowledgeStore.writeDocument(vaultPath, {
    knowledgeId: `knowledge:${entityType.toLowerCase()}:${entity.toLocaleLowerCase('tr-TR')}`,
    entity,
    entityType,
    updatedAt: '2026-09-19T10:10:00.000Z',
    compilerVersion: 'm3.0.0',
    sourceCount: claims.length,
    sourceFingerprint: `fp_${entity}`,
    sections: [{ name: 'Facts', items: claims.map(([text, sourceIds]) => ({ text, status: 'active', sourceIds })) }],
    // Compiler-style source list: the canonical path carries the entity/subject name.
    sources: claims.flatMap(([, sourceIds, sourcePath]) => sourceIds.map((id) => ({ id, path: sourcePath ?? `10 Profile/${id}.md`, type: 'profile', status: 'active' }))),
  });
}

/** Every read surface that can reach the model or the user. */
async function surfaces(manager, vaultPath, queries) {
  const tombstones = await TombstoneStore.load(vaultPath);
  const daily = (await DailyMemory.readIndexedMemories(vaultPath, tombstones)).map((item) => item.content).join('\n');
  const knowledge = (await KnowledgeStore.readIndexedKnowledge(vaultPath, tombstones)).map((item) => item.content).join('\n');
  const active = manager.listActive().map((item) => `${item.subject} ${item.content}`).join('\n');
  const hot = manager.buildHotMemoryContext();
  const recall = queries.map((query) => manager.recall(query, 20).map((r) => `${r.item.subject} ${r.item.content}`).join('\n')).join('\n');
  const context = queries.map((query) => manager.buildContext(query)).join('\n');
  return { active, hot, recall, context, daily, knowledge };
}

function assertAbsent(view, pattern, label) {
  for (const [surface, text] of Object.entries(view)) {
    const leak = text.split('\n').find((line) => pattern.test(line));
    assert.equal(leak, undefined, `${label}: ${surface} leaks ${pattern}: ${leak}`);
  }
}

function assertPresent(view, pattern, surfacesToCheck, label) {
  for (const surface of surfacesToCheck) {
    assert.ok(pattern.test(view[surface]), `${label}: ${surface} must still contain ${pattern}`);
  }
}

// ============================================================================
// 1. Non-numeric profile / preference fact
// ============================================================================

test('PRIVACY 1: forgotten non-numeric favourite colour cannot leak via HOT, recall, context, Daily or Knowledge (incl. restart)', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const colour = await manager.remember({ type: 'preference', subject: 'Kullanıcı Favori Rengi', content: 'Kullanıcının favori rengi mavidir.', source: 'explicit' });
    const city = await manager.remember({ type: 'profile', subject: 'Kullanıcı Şehri', content: 'Kullanıcı İstanbul’da yaşıyor.', source: 'explicit' });
    await writeDaily(vaultPath, [
      ['PERSONAL', 'Kullanıcının favori rengi mavidir.'],
      ['PERSONAL', 'Kullanıcının favori rengi mavi.'],
      ['PERSONAL', 'Kullanıcı İstanbul’da yaşıyor.'],
    ]);
    await writeKnowledge(vaultPath, 'Kullanıcı', 'TOPIC', [
      ['Kullanıcının favori rengi mavidir.', [colour.id], '60 Preferences/Kullanıcı Favori Rengi (mavi).md'],
      // Paraphrase that slot matching alone would not catch: sealed by its source ID.
      ['Gökyüzü tonlarındaki maviyi en çok sevdiğini söyledi.', [colour.id], '60 Preferences/Kullanıcı Favori Rengi (mavi).md'],
      ['Kullanıcı İstanbul’da yaşıyor.', [city.id], '10 Profile/Kullanıcı Şehri.md'],
    ]);
    await manager.rebuildIndex();

    const queries = ['favori rengim ne', 'mavi', 'renk', 'kullanıcı hakkında ne biliyorsun'];
    const before = await surfaces(manager, vaultPath, queries);
    assertPresent(before, /mavi/iu, ['active', 'hot', 'recall', 'daily', 'knowledge'], 'fixture sanity');

    const result = await manager.forget(colour.id);
    assert.deepEqual(result.forgottenIds, [colour.id]);

    const check = async (label) => {
      const view = await surfaces(manager, vaultPath, queries);
      assertAbsent(view, /mavi/iu, label);
      // Startup recompiles Knowledge and removes hand-written derived docs that
      // have no manifest entry, so Knowledge presence is asserted before restart.
      const kept = label === 'same session' ? ['active', 'hot', 'daily', 'knowledge'] : ['active', 'hot', 'daily'];
      assertPresent(view, /İstanbul/u, kept, label);
      assert.ok(manager.recall('İstanbul').some((r) => /İstanbul/u.test(r.item.content)), `${label}: unrelated recall kept`);
    };
    await check('same session');
    manager = await ready(vaultPath); // restart: tombstones reloaded from disk
    await check('after restart');
  });
});

test('PRIVACY 1b: natural-language forget of the colour slot is equally sealed', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    await manager.remember({ type: 'preference', subject: 'Kullanıcı Favori Rengi', content: 'Kullanıcının favori rengi mavidir.', source: 'explicit' });
    await manager.remember({ type: 'profile', subject: 'Kullanıcı Şehri', content: 'Kullanıcı İstanbul’da yaşıyor.', source: 'explicit' });
    await writeDaily(vaultPath, [['PERSONAL', 'Kullanıcının favori rengi mavidir.'], ['PERSONAL', 'Kullanıcı İstanbul’da yaşıyor.']]);
    await manager.rebuildIndex();
    const result = await manager.forget('favori rengimi unut');
    assert.equal(result.success, true);
    for (const label of ['same session', 'after restart']) {
      if (label === 'after restart') manager = await ready(vaultPath);
      const view = await surfaces(manager, vaultPath, ['favori rengim ne', 'mavi']);
      assertAbsent(view, /mavi/iu, label);
      assertPresent(view, /İstanbul/u, ['active', 'hot', 'daily'], label);
    }
  });
});

// ============================================================================
// 2. Non-numeric project entity: forgetting SİLTES never hides ADAYIM
// ============================================================================

test('PRIVACY 2: forgotten SİLTES stays hidden everywhere after restart; unrelated ADAYIM stays visible everywhere', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const siltes = await manager.remember({ type: 'project', subject: 'SİLTES', content: 'SİLTES adında bir proje daha geliştiriyorum.', source: 'explicit' });
    const adayim = await manager.remember({ type: 'project', subject: 'ADAYIM', content: 'ADAYIM adında bir proje daha geliştiriyorum.', source: 'explicit' });
    const trace = await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
    await writeDaily(vaultPath, [
      ['PROJECT', 'SİLTES adında bir proje daha geliştiriyorum.'],
      ['PROJECT', 'ADAYIM adında bir proje daha geliştiriyorum.'],
      ['PROJECT', 'TRACE adında bir proje geliştiriyorum.'],
    ]);
    await writeKnowledge(vaultPath, 'SİLTES', 'PROJECT', [
      ['SİLTES adında bir proje daha geliştiriyorum.', [siltes.id], '30 Projects/SİLTES.md'],
      ['Kullanıcı bu yeni girişimi aktif olarak sürdürüyor.', [siltes.id], '30 Projects/SİLTES.md'],
    ]);
    await writeKnowledge(vaultPath, 'ADAYIM', 'PROJECT', [['ADAYIM adında bir proje daha geliştiriyorum.', [adayim.id], '30 Projects/ADAYIM.md']]);
    await manager.rebuildIndex();

    const queries = ['projelerim neler', 'SİLTES', 'Siltes projesi', 'ADAYIM', 'proje geliştiriyorum'];
    const before = await surfaces(manager, vaultPath, queries);
    assertPresent(before, /SİLTES/u, ['active', 'hot', 'recall', 'daily', 'knowledge'], 'fixture sanity');

    const result = await manager.forget(siltes.id); // exact authoritative ID
    assert.deepEqual(result.forgottenIds, [siltes.id]);
    const [tombstone] = await TombstoneStore.load(vaultPath);
    assert.deepEqual(tombstone.sourceItemIds, [siltes.id]);

    const check = async (label) => {
      const view = await surfaces(manager, vaultPath, queries);
      assertAbsent(view, /SİLTES|siltes|sürdürüyor/u, label);
      const knowledge = label === 'same session' ? ['knowledge'] : [];
      assertPresent(view, /ADAYIM/u, ['active', 'hot', 'recall', 'daily', ...knowledge], label);
      assertPresent(view, /TRACE/u, ['active', 'hot', 'daily'], label);
      const ids = manager.listActive().map((item) => item.id);
      assert.ok(ids.includes(adayim.id) && ids.includes(trace.id), `${label}: shared verb "geliştiriyorum" hides nothing unrelated`);
    };
    await check('same session');
    manager = await ready(vaultPath);
    await check('after restart');
  });
});

// ============================================================================
// 4. Source-ID safety independent of value heuristics
// ============================================================================

test('PRIVACY 4: sourceItemIds block the exact forgotten canonical item even when slot and value differ', async () => {
  await withVault(async (vaultPath) => {
    const manager = await ready(vaultPath);
    const item = await manager.remember({ type: 'preference', subject: 'Kullanıcı Favori Rengi', content: 'Kullanıcının favori rengi mavidir.', source: 'explicit' });
    const unrelated = { id: 'mem_other', type: 'profile', subject: 'Kullanıcı Şehri', content: 'Kullanıcı İstanbul’da yaşıyor.', tags: [], status: 'active' };
    const tombstone = {
      id: 'tomb_source_only', slotKey: 'zzz:unrelated', slotTokens: ['zzz', 'unrelated'], values: [],
      sourceItemIds: [item.id], forgottenAt: new Date().toISOString(), query: item.id,
    };
    assert.equal(TombstoneStore.matchesTombstone(item, [tombstone]), true, 'exact source ID always blocked');
    assert.equal(TombstoneStore.matchesTombstone({ ...item, subject: 'Tamamen farklı', content: 'Başka bir metin.' }, [tombstone]), true, 'even if the text is rewritten');
    assert.equal(TombstoneStore.matchesTombstone(unrelated, [tombstone]), false);

    await TombstoneStore.addTombstone(vaultPath, tombstone);
    const reloaded = await ready(vaultPath);
    assert.equal(reloaded.listActive().some((m) => m.id === item.id), false, 'source-ID tombstone applies after restart');
  });
});

// ============================================================================
// 3. Numeric/code behaviour (value-mention rule still active for identifiers)
// ============================================================================

test('PRIVACY 3: identifier values keep the cross-slot mention barrier (ORION72 / NOVA 41)', () => {
  const tombstone = {
    id: 'tomb_code', slotKey: 'anahtar:final:m5', slotTokens: ['anahtar', 'final', 'm5'],
    values: ['orion72', 'orion 72'], sourceItemIds: [], forgottenAt: new Date().toISOString(), query: 'M5 final anahtarımı unut',
  };
  assert.equal(TombstoneStore.matchesTombstone('M5 final anahtarı Orion 72 olarak doğrulandı.', [tombstone]), true);
  assert.equal(TombstoneStore.matchesTombstone({ id: 'x', type: 'project', subject: 'ARVEX notu', content: 'M5 final kontrolünde orion72 anahtar kullanıldı.', tags: [] }, [tombstone]), true);
  const nova = { ...tombstone, id: 'tomb_nova', slotKey: 'gecic:kod', slotTokens: ['gecic', 'kod'], values: ['nova41', 'nova 41'] };
  assert.equal(TombstoneStore.matchesTombstone('Geçici kod NOVA 41 olarak kaydedildi.', [nova]), true);
  assert.equal(TombstoneStore.matchesTombstone('ARVEX M5.2 mimari testleri tamamlandı.', [tombstone, nova]), false);
});

// ============================================================================
// 5-8. Daily rewording: project_entity scope vs fact scope
// ============================================================================

function dailyFile(vaultPath) {
  return fs.readFileSync(DailyMemory.filePath(vaultPath, '2026-09-19'), 'utf8');
}

async function dailyView(vaultPath) {
  const tombstones = await TombstoneStore.load(vaultPath);
  return (await DailyMemory.readIndexedMemories(vaultPath, tombstones)).map((item) => item.content).join('\n');
}

test('PRIVACY 5: forgetting the SİLTES identity record seals reworded Daily mentions; ADAYIM and the physical audit file stay', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const siltes = await manager.remember({ type: 'project', subject: 'SİLTES', content: 'SİLTES adında bir proje geliştiriyorum.', source: 'explicit' });
    const adayim = await manager.remember({ type: 'project', subject: 'ADAYIM', content: 'ADAYIM adında bir proje geliştiriyorum.', source: 'explicit' });
    await writeDaily(vaultPath, [
      ['PROJECT', 'Kullanıcı SİLTES projesini sürdürüyor.'],
      ['PROJECT', 'SİLTES projesinde geliştirme devam ediyor.'],
      ['PROJECT', 'Kullanıcı ADAYIM projesini sürdürüyor.'],
      ['PROJECT', 'TRACE projesi devam ediyor.'],
    ]);
    await manager.rebuildIndex();
    const physicalBefore = dailyFile(vaultPath);

    await manager.forget(siltes.id);
    const [tombstone] = await TombstoneStore.load(vaultPath);
    assert.equal(tombstone.scope, 'project_entity');
    assert.equal(tombstone.projectEntity, 'SİLTES');

    for (const label of ['same session', 'after restart']) {
      if (label === 'after restart') manager = await ready(vaultPath);
      const view = await surfaces(manager, vaultPath, ['SİLTES', 'Siltes projesi', 'projelerim neler']);
      assertAbsent(view, /SİLTES|siltes/u, label);
      const daily = await dailyView(vaultPath);
      assert.match(daily, /Kullanıcı ADAYIM projesini sürdürüyor\./u, `${label}: ADAYIM Daily kept`);
      assert.match(daily, /TRACE projesi devam ediyor\./u, `${label}: TRACE Daily kept`);
      assert.ok(manager.listActive().some((item) => item.id === adayim.id), `${label}: ADAYIM canonical kept`);
      assert.equal(dailyFile(vaultPath), physicalBefore, `${label}: physical Daily audit file untouched`);
      assert.match(dailyFile(vaultPath), /Kullanıcı SİLTES projesini sürdürüyor\./u);
    }
  });
});

test('PRIVACY 6: forgetting ONE TRACE fact stays fact-scoped and never hides TRACE history or the TRACE project', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const trace = await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
    const stage = await manager.remember({ type: 'project', subject: 'TRACE — current stage', content: 'TRACE şu anda v0.4 aşamasında.', tags: ['project:TRACE'], source: 'explicit' });
    assert.notEqual(trace.id, stage.id);
    await writeDaily(vaultPath, [
      ['PROJECT', 'TRACE projesi geliştirilmeye devam ediyor.'],
      ['PROJECT', 'TRACE şu anda v0.4 aşamasında.'],
      ['PROJECT', 'TRACE için masaüstü uygulaması geliştirilecek.'],
    ]);
    await manager.rebuildIndex();

    await manager.forget(stage.id);
    const [tombstone] = await TombstoneStore.load(vaultPath);
    assert.equal(tombstone.scope, 'fact');
    assert.equal(tombstone.projectEntity, undefined);
    assert.ok(tombstone.contentFingerprints.every((hash) => /^[0-9a-f]{24}$/u.test(hash)));
    assert.doesNotMatch(fs.readFileSync(TombstoneStore.filePath(vaultPath), 'utf8'), /aşamasında|asamasinda/u, 'tombstone stores hashes, never the forgotten sentence');

    for (const label of ['same session', 'after restart']) {
      if (label === 'after restart') manager = await ready(vaultPath);
      const ids = manager.listActive().map((item) => item.id);
      assert.equal(ids.includes(stage.id), false, `${label}: forgotten fact hidden`);
      assert.ok(ids.includes(trace.id), `${label}: TRACE canonical project kept`);
      const daily = await dailyView(vaultPath);
      assert.doesNotMatch(daily, /v0\.4/u, `${label}: forgotten stage fact absent from Daily`);
      assert.match(daily, /TRACE projesi geliştirilmeye devam ediyor\./u, `${label}: TRACE history kept`);
      assert.match(daily, /TRACE için masaüstü uygulaması geliştirilecek\./u, `${label}: TRACE history kept`);
      assert.ok(manager.recall('TRACE').some((r) => r.item.id === trace.id), `${label}: TRACE recall kept`);
    }
  });
});

test('PRIVACY 7: forgetting the TRACE identity record seals TRACE existence / reworded Daily lines; legacy tombstones stay fact-scoped', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const trace = await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
    await manager.remember({ type: 'project', subject: 'ADAYIM', content: 'ADAYIM adında bir proje geliştiriyorum.', source: 'explicit' });
    await writeDaily(vaultPath, [
      ['PROJECT', 'TRACE adında yeni proje geliştiriliyor.'],
      ['PROJECT', 'TRACE’in masaüstü uygulaması planlandı.'],
      ['PROJECT', 'ADAYIM projesini geliştiriyor.'],
    ]);
    await manager.rebuildIndex();
    await manager.forget(trace.id);
    for (const label of ['same session', 'after restart']) {
      if (label === 'after restart') manager = await ready(vaultPath);
      const view = await surfaces(manager, vaultPath, ['TRACE', 'projelerim neler']);
      assertAbsent(view, /TRACE/u, label);
      assert.match(await dailyView(vaultPath), /ADAYIM projesini geliştiriyor\./u, `${label}: ADAYIM kept`);
    }
  });

  // Backward compatibility: a legacy tombstone (no scope) never seals by entity mention.
  const legacy = [{ id: 'tomb_legacy', slotKey: 'adin:daha:proje:siltes', slotTokens: ['adin', 'daha', 'proje', 'siltes'], values: ['gelistiriyorum'], sourceItemIds: ['mem_x'], forgottenAt: 'x', projectEntity: 'SİLTES' }];
  assert.equal(TombstoneStore.mentionsForgottenProjectEntity('Kullanıcı SİLTES projesini sürdürüyor.', legacy), false);
  assert.equal(TombstoneStore.mentionsForgottenProjectEntity('Kullanıcı SİLTES projesini sürdürüyor.', [{ ...legacy[0], scope: 'fact' }]), false);
});

test('PRIVACY 8: identity classifier is strict — facts ABOUT a project never get entity scope', () => {
  const { projectEntityOfIdentityRecord } = require('../dist-electron/electron/memory/index.js');
  const identity = (subject, content, tags = []) => projectEntityOfIdentityRecord({ type: 'project', subject, content, tags });
  assert.equal(identity('SİLTES', 'SİLTES adında bir proje geliştiriyorum.', ['project:SİLTES']), 'SİLTES');
  assert.equal(identity('SİLTES', 'SİLTES benim projem.'), 'SİLTES');
  assert.equal(identity('SİLTES', 'Bir projem var, adı SİLTES.'), 'SİLTES');
  assert.equal(identity('Trace Projesi', 'Kullanıcı TRACE adında bir proje geliştiriyor.'), 'TRACE');
  for (const content of ['TRACE v0.4 tamamlandı.', 'TRACE şu anda M5 aşamasında.', 'TRACE PostgreSQL kullanıyor.', 'TRACE için masaüstü uygulaması geliştirilecek.', 'TRACE adında bir projem yok.']) {
    assert.equal(identity('TRACE', content), undefined, content);
  }
  assert.equal(identity('TRACE', 'ADAYIM adında bir proje geliştiriyorum.'), undefined, 'subject and asserted name must agree');
  assert.equal(identity('TRACE', 'TRACE adında bir proje geliştiriyorum.', ['project:ADAYIM']), undefined, 'conflicting project tag');
  assert.equal(projectEntityOfIdentityRecord({ type: 'profile', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', tags: [] }), undefined);
});

// ============================================================================
// 9-12. project_entity canonical privacy (real UZAY human failure)
// ============================================================================

const { MemoryStore, MemoryClassifier } = require('../dist-electron/electron/memory/index.js');

/** M3 compiler source scan: MemoryStore.readAllMemories(tombstones). */
async function m3Sources(vaultPath) {
  const tombstones = await TombstoneStore.load(vaultPath);
  return (await new MemoryStore(vaultPath).readAllMemories(tombstones))
    .filter((item) => !item.filePath?.startsWith('70 Daily') && !item.filePath?.startsWith('80 Knowledge'))
    .map((item) => `${item.subject} ${item.content}`).join('\n');
}

async function seedProjects(manager) {
  return {
    trace: await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' }),
    arvex: await manager.remember({ type: 'project', subject: 'ARVEX', content: 'ARVEX adında bir proje geliştiriyorum.', source: 'explicit' }),
    adayim: await manager.remember({ type: 'project', subject: 'ADAYIM', content: 'ADAYIM adında bir proje geliştiriyorum.', source: 'explicit' }),
    unbound: await manager.remember({ type: 'project', subject: 'Mobil fikir', content: 'Yeni bir mobil uygulama fikri üzerinde düşünülüyor.', source: 'automatic' }),
  };
}

test('PRIVACY 9: real UZAY case — forgetting the identity record seals every canonical UZAY record on every surface, incl. restart', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const others = await seedProjects(manager);
    const a = await manager.remember({ type: 'project', subject: 'UZAY', content: 'UZAY adında bir proje daha geliştiriyorum.', tags: ['project:UZAY'], source: 'explicit' });
    const b = await manager.remember({ type: 'project', subject: 'Uzay Projesi', content: 'Kullanıcı Uzay projesinde test ve geliştirme yapıyor.', source: 'automatic' });
    const c = await manager.remember({ type: 'project', subject: 'UZAY veritabanı', content: 'UZAY projesi PostgreSQL kullanıyor.', tags: ['project:UZAY'], source: 'automatic' });
    assert.ok(b.tags.includes('project:UZAY'), 'sibling is canonically bound to UZAY');
    await writeDaily(vaultPath, [['PROJECT', 'Kullanıcı Uzay projesinde test yapıyor.'], ['PROJECT', 'TRACE projesi devam ediyor.']]);
    await writeKnowledge(vaultPath, 'UZAY', 'PROJECT', [['Kullanıcı Uzay projesinde test ve geliştirme yapıyor.', [b.id], '30 Projects/Uzay Projesi.md']]);
    await manager.rebuildIndex();
    const queries = ['Uzay projesi', 'UZAY', 'projelerim neler', 'hangi projeler'];
    assertPresent(await surfaces(manager, vaultPath, queries), /uzay/iu, ['active', 'hot', 'recall', 'daily', 'knowledge'], 'fixture sanity');

    const result = await manager.forget(a.id); // exact-ID "last" target of the human test
    assert.deepEqual(result.forgottenIds, [a.id], 'only the identity record is deleted');
    const [tombstone] = await TombstoneStore.load(vaultPath);
    assert.equal(tombstone.scope, 'project_entity');
    assert.equal(tombstone.projectEntity, 'UZAY');

    for (const label of ['same session', 'after restart']) {
      if (label === 'after restart') manager = await ready(vaultPath);
      const view = await surfaces(manager, vaultPath, queries);
      assertAbsent(view, /uzay/iu, label);
      const ids = manager.listActive().map((item) => item.id);
      for (const id of [a.id, b.id, c.id]) assert.equal(ids.includes(id), false, `${label}: ${id} excluded from active index`);
      assert.doesNotMatch(await m3Sources(vaultPath), /uzay/iu, `${label}: M3 source scan has no UZAY`);
      for (const other of Object.values(others)) assert.ok(ids.includes(other.id), `${label}: unrelated ${other.subject} kept`);
      assertPresent(view, /TRACE/u, ['active', 'hot', 'daily'], label);
      assertPresent(view, /ARVEX/u, ['active', 'hot'], label);
      assertPresent(view, /ADAYIM/u, ['active', 'hot'], label);
      assert.match(view.active, /mobil uygulama fikri/u, `${label}: unbound project fact kept`);
    }

    // Physical policy: siblings stay on disk (non-destructive audit) and are fully barriered.
    for (const item of [b, c]) assert.ok(fs.existsSync(path.join(vaultPath, item.filePath)), `${item.filePath} kept on disk`);
    assert.equal(fs.existsSync(path.join(vaultPath, a.filePath)), false, 'only the identity file was deleted');
  });
});

test('PRIVACY 10: automatic M1 cannot silently relearn a forgotten project entity', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const a = await manager.remember({ type: 'project', subject: 'UZAY', content: 'UZAY adında bir proje geliştiriyorum.', source: 'explicit' });
    await manager.forget(a.id);
    const original = MemoryClassifier.evaluateTurn;
    MemoryClassifier.evaluateTurn = async () => {
      const candidate = { type: 'project', subject: 'Uzay Projesi', memory: 'Kullanıcı Uzay projesinde yeni testler yapıyor.', context: 'mock', confidence: 0.95, tags: [] };
      return { shouldRemember: true, ...candidate, memories: [candidate], classifierCandidateCount: 1 };
    };
    try {
      const batch = await manager.evaluateAndRememberTurnBatch('Uzay projesinde yeni testler yapıyorum.', 'Anladım.');
      assert.deepEqual(batch.writtenIds, [], 'rejected before write (mocked classifier, no Vertex)');
    } finally {
      MemoryClassifier.evaluateTurn = original;
    }
    assert.equal(fs.readdirSync(path.join(vaultPath, '30 Projects')).some((file) => /uzay/iu.test(file)), false, 'nothing written');
    manager = await ready(vaultPath);
    assertAbsent(await surfaces(manager, vaultPath, ['Uzay projesi']), /uzay/iu, 'after reload');
  });
});

test('PRIVACY 11: fact-scoped TRACE forget keeps the TRACE identity and every other TRACE fact', async () => {
  await withVault(async (vaultPath) => {
    let manager = await ready(vaultPath);
    const identity = await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
    const v04 = await manager.remember({ type: 'project', subject: 'TRACE v0.4', content: 'TRACE v0.4 tamamlandı.', tags: ['project:TRACE'], source: 'explicit' });
    const db = await manager.remember({ type: 'project', subject: 'TRACE veritabanı', content: 'TRACE projesi PostgreSQL kullanıyor.', tags: ['project:TRACE'], source: 'automatic' });
    await manager.forget(v04.id);
    const [tombstone] = await TombstoneStore.load(vaultPath);
    assert.equal(tombstone.scope, 'fact');
    for (const label of ['same session', 'after restart']) {
      if (label === 'after restart') manager = await ready(vaultPath);
      const ids = manager.listActive().map((item) => item.id);
      assert.equal(ids.includes(v04.id), false, `${label}: v0.4 hidden`);
      assert.ok(ids.includes(identity.id), `${label}: TRACE identity kept`);
      assert.ok(ids.includes(db.id), `${label}: other TRACE fact kept`);
      assert.match(await m3Sources(vaultPath), /PostgreSQL/u, `${label}: M3 keeps other TRACE facts`);
    }
    // Automatic TRACE facts are still accepted: a fact tombstone is no entity barrier.
    const accepted = await manager.remember({ type: 'project', subject: 'TRACE testleri', content: 'TRACE projesinde entegrasyon testleri yazılıyor.', tags: ['project:TRACE'], source: 'automatic' });
    assert.ok(accepted);
  });
});

test('PRIVACY 12: canonical binding is structural — mentions, other projects and unbound facts never match', () => {
  const tombstones = [{ id: 't', slotKey: 'uzay', slotTokens: ['uzay'], values: [], sourceItemIds: ['mem_a'], forgottenAt: 'x', scope: 'project_entity', projectEntity: 'UZAY' }];
  const binds = (item) => TombstoneStore.bindsForgottenProjectEntity(item, tombstones);
  assert.equal(binds({ type: 'project', subject: 'Uzay Projesi', content: 'Kullanıcı Uzay projesinde test ve geliştirme yapıyor.', tags: [] }), true);
  assert.equal(binds({ type: 'project', subject: 'Veritabanı', content: 'PostgreSQL seçildi.', tags: ['project:UZAY'] }), true);
  assert.equal(binds({ type: 'project', subject: 'TRACE', content: 'TRACE projesinde uzay temalı bir ekran var.', tags: ['project:TRACE'] }), false);
  assert.equal(binds({ type: 'project', subject: 'Fikir', content: 'Yeni bir mobil uygulama fikri.', tags: [] }), false);
  assert.equal(binds({ type: 'profile', subject: 'Hobi', content: 'Kullanıcı uzay belgeselleri izler.', tags: [] }), false);
  const factOnly = tombstones.map((t) => ({ ...t, scope: 'fact' }));
  assert.equal(TombstoneStore.bindsForgottenProjectEntity({ type: 'project', subject: 'Uzay Projesi', content: 'Uzay projesinde test.', tags: ['project:UZAY'] }, factOnly), false);
  const legacy = tombstones.map(({ scope, ...rest }) => rest);
  assert.equal(TombstoneStore.bindsForgottenProjectEntity({ type: 'project', subject: 'Uzay Projesi', content: 'Uzay projesinde test.', tags: ['project:UZAY'] }, legacy), false);
});

test('PRIVACY 13: Memory Doctor treats barrier-sealed canonical records as intentionally unindexed (read-only)', async () => {
  const { MemoryDoctor } = require('../dist-electron/electron/memory/index.js');
  await withVault(async (vaultPath) => {
    const manager = await ready(vaultPath);
    const a = await manager.remember({ type: 'project', subject: 'UZAY', content: 'UZAY adında bir proje geliştiriyorum.', source: 'explicit' });
    await manager.remember({ type: 'project', subject: 'Uzay Projesi', content: 'Kullanıcı Uzay projesinde test ve geliştirme yapıyor.', source: 'automatic' });
    await manager.remember({ type: 'project', subject: 'TRACE', content: 'TRACE adında bir proje geliştiriyorum.', source: 'explicit' });
    await manager.forget(a.id);
    const tombstonesBefore = fs.readFileSync(TombstoneStore.filePath(vaultPath), 'utf8');
    const doctor = new MemoryDoctor({ vaultPath, indexProvider: async () => manager.listActive(), indexRebuilder: async () => manager.rebuildIndex() });
    const report = await doctor.scan({ fixSafe: false });
    assert.equal(report.vertexCalls, 0);
    assert.deepEqual(report.index.missing, [], 'sealed UZAY sibling is not "missing"');
    assert.deepEqual(report.index.extra, []);
    assert.equal(report.issues.some((issue) => issue.code === 'index-out-of-sync'), false);
    assert.equal(fs.readFileSync(TombstoneStore.filePath(vaultPath), 'utf8'), tombstonesBefore, 'Doctor never rewrites tombstones');
  });
});
