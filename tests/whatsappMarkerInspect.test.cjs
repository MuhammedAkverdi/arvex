// All data below is SYNTHETIC and deliberately full of leak markers. No real WhatsApp data is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { MARKER_ALIASES, analyzeMarkers, formatMarkerDiagnostics, maskWithMarkers } = require('../dist-electron/electron/whatsapp/index.js');

const ROOT = path.join(__dirname, '..');
const A = 'ARVEX_DISC_ALPHA_31415';
const B = 'ARVEX_DISC_BETA_27182';
const C = 'ARVEX_DISC_GAMMA_16180';
const LITERALS = [A, B, C, 'ALPHA', 'BETA', 'GAMMA', '31415', '27182', '16180'];
const SECRETS = ['SYNTHETIC-CONTACT', 'SECRET-BODY', 'secret.example', 'https', 'DRAFT-SECRET-VALUE', '905551234567', '12:3', 'Photo of SECRET'];

let counter = 0;
function build(spec) {
  const elements = [];
  const layout = {};
  const visit = (node, depth, parentElementId) => {
    const elementId = `el_${String(++counter).padStart(16, '0')}`;
    const el = { elementId, role: node.role, name: node.name ?? '', depth, parentElementId };
    if (node.value !== undefined) el.value = node.value;
    if (node.isPassword) el.isPassword = true;
    elements.push(el);
    if (node.y !== undefined) layout[elementId] = { x: node.x ?? 0.5, y: node.y };
    for (const child of node.children ?? []) visit(child, depth + 1, elementId);
  };
  visit(spec, 0, null);
  return { elements, layout };
}
const n = (role, name, extra = {}, children = []) => ({ role, name, ...extra, children });

/** Conversation-like tree: 14 unnamed DataItems under one Group; markers (if any) live in nested Text. */
function tree({ markerRows = { 3: A, 7: B, 11: C }, where = 'text', chatListPreview = null, draft = null } = {}) {
  const rows = Array.from({ length: 14 }, (_, i) => {
    const marker = markerRows[i];
    const inner = where === 'text' && marker ? [n('Text', `${marker} 12:3${i % 10}`)] : [n('Text', `SECRET-BODY ${i} https://secret.example +905551234567`)];
    return n('DataItem', where === 'self' && marker ? marker : '', { y: Math.round((0.1 + i * 0.05) * 100) / 100 }, [n('Group', '', {}, [...inner, ...(i === 5 ? [n('Image', 'Photo of SECRET')] : [])])]);
  });
  return build(n('Pane', 'WhatsApp', { y: 0.5 }, [n('Document', 'WhatsApp', {}, [
    ...(chatListPreview ? [n('DataGrid', 'Sohbet listesi', {}, [n('DataItem', `SYNTHETIC-CONTACT ${chatListPreview}`, { y: 0.3, x: 0.2 })])] : []),
    n('Group', 'SYNTHETIC-CONTACT header', {}, [n('Button', 'back')]),
    n('Group', '', { y: 0.5 }, rows),
    n('Group', '', {}, [n('Edit', 'Bir mesaj yazın', { value: draft ?? 'DRAFT-SECRET-VALUE', y: 0.95 })]),
  ])]));
}
const analyze = (built, truncated = false) => analyzeMarkers(built.elements, built.layout, truncated);
const printed = (built) => formatMarkerDiagnostics(analyze(built)).join('\n');
const strings = (v, out = []) => { if (typeof v === 'string') out.push(v); else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out)); return out; };

// ------------------------------------------------------------------ privacy

test('marker literals are never printed or stored in the diagnostics; only aliases appear', () => {
  for (const built of [tree(), tree({ where: 'self' }), tree({ chatListPreview: C })]) {
    const d = analyze(built);
    const out = formatMarkerDiagnostics(d).join('\n');
    for (const lit of LITERALS) assert.ok(!out.includes(lit), `printed literal ${lit}`);
    for (const s of strings(d)) for (const lit of LITERALS) assert.ok(!s.includes(lit), `diagnostics string "${s}" contains ${lit}`);
    for (const alias of MARKER_ALIASES) assert.ok(out.includes(alias));
  }
});

test('no names, message text, timestamps, URLs, phone numbers, image labels or edit values appear', () => {
  const d = analyze(tree());
  const out = formatMarkerDiagnostics(d).join('\n');
  for (const secret of SECRETS) assert.ok(!out.includes(secret), `leaked: ${secret}`);
  for (const s of strings(d)) for (const secret of SECRETS) assert.ok(!s.includes(secret), `"${s}" contains ${secret}`);
  assert.ok(!/\d{1,2}:\d{2}/.test(out), 'no verbatim time');
  assert.ok(!/https?:|\.example/.test(out), 'no URL');
  assert.ok(!/\+?\d{7,}/.test(out), 'no phone-like digit run');
  assert.ok(!/Photo|Sohbet|Bir mesaj/.test(out));
});

test('masks replace marker occurrences with the alias before masking', () => {
  const mask = maskWithMarkers(`${B} 12:34`);
  assert.equal(mask, '[MARKER_B]_9:9');
  assert.equal(maskWithMarkers('SECRET-BODY 9'), 'a-a_9');
  for (const lit of LITERALS) assert.ok(!maskWithMarkers(`x ${A} ${B} ${C}`).includes(lit));
});

test('Edit and password values are never matched', () => {
  const d = analyze(tree({ markerRows: {}, draft: A }));
  assert.equal(d.verdict, 'MARKERS_NOT_EXPOSED');
  const pw = build(n('Pane', 'W', {}, [n('Group', '', {}, [n('DataItem', '', {}, [n('Text', '', { value: B, isPassword: true })])])]));
  assert.equal(analyze(pw).mappings[1].found, false);
});

// ------------------------------------------------------------------ mapping + verdict

test('three markers in three distinct DataItems under one container => SUPPORTED', () => {
  const d = analyze(tree());
  assert.equal(d.verdict, 'CONTROLLED_MARKER_MAPPING_SUPPORTED');
  assert.deepEqual(d.mappings.map((m) => m.candidates), [[4], [8], [12]]);
  assert.deepEqual(d.mappings.map((m) => m.signatures), [['name@Group > Text:Text'], ['name@Group > Text:Text'], ['name@Group > Text:Text']]);
  assert.equal(d.checks.treeOrderABC, true);
  assert.equal(d.containers.length, 1);
  assert.equal(d.containers[0].candidateDataItems, 14);
  const hit = d.hits[0];
  assert.equal(hit.role, 'Text');
  assert.equal(hit.property, 'name');
  assert.equal(hit.exact, false);
  assert.equal(hit.container, 'container_1');
  assert.ok(Math.abs(hit.dataItemLayout.y - 0.25) < 1e-9 && hit.layout === null, 'DataItem ratio reported; nested Text has none');
  const nested = d.nested[3];
  assert.equal(nested.namedDescendants, 1);
  assert.deepEqual(nested.rolesWithNames, { Text: 1 });
  assert.deepEqual(nested.markers, ['MARKER_A']);
  assert.equal(d.nested[5].rolesWithNames.Image, 1);
  assert.match(printed(tree()), /VERDICT: CONTROLLED_MARKER_MAPPING_SUPPORTED/);
});

test('markers on the DataItem itself map with relativePath (self)', () => {
  const d = analyze(tree({ where: 'self' }));
  assert.equal(d.verdict, 'CONTROLLED_MARKER_MAPPING_SUPPORTED');
  assert.ok(d.hits.every((h) => h.relativePath === '(self)' && h.exact));
});

test('nothing exposed => MARKERS_NOT_EXPOSED', () => {
  const d = analyze(tree({ markerRows: {} }));
  assert.equal(d.verdict, 'MARKERS_NOT_EXPOSED');
  assert.equal(d.nested.length, 14);
  assert.ok(d.nested.every((c) => c.selfNameLength === 0));
});

test('missing, shared, ambiguous or inconsistent markers => INCONCLUSIVE', () => {
  assert.equal(analyze(tree({ markerRows: { 3: A, 7: B } })).verdict, 'MARKER_MAPPING_INCONCLUSIVE');
  // two markers in one DataItem
  const shared = tree({ markerRows: { 3: A, 7: `${B} ${C}` } });
  const s = analyze(shared);
  assert.equal(s.verdict, 'MARKER_MAPPING_INCONCLUSIVE');
  assert.equal(s.checks.distinct, false);
  // one marker in two DataItems
  const amb = analyze(tree({ markerRows: { 3: A, 5: A, 7: B, 11: C } }));
  assert.equal(amb.verdict, 'MARKER_MAPPING_INCONCLUSIVE');
  assert.deepEqual(amb.mappings[0].candidates, [4, 6]);
  // different containers
  const split = build(n('Pane', 'W', {}, [
    n('Group', '', {}, [n('DataItem', '', {}, [n('Text', A)]), n('DataItem', '', {}, [n('Text', B)])]),
    n('Group', '', {}, [n('DataItem', '', {}, [n('Text', C)])]),
  ]));
  const sp = analyze(split);
  assert.equal(sp.checks.sameContainer, false);
  assert.equal(sp.verdict, 'MARKER_MAPPING_INCONCLUSIVE');
  // inconsistent location
  const mixed = build(n('Pane', 'W', {}, [n('Group', '', {}, [
    n('DataItem', '', {}, [n('Text', A)]), n('DataItem', B), n('DataItem', '', {}, [n('Text', C)]),
  ])]));
  const mx = analyze(mixed);
  assert.equal(mx.checks.consistentPath, false);
  assert.equal(mx.verdict, 'MARKER_MAPPING_INCONCLUSIVE');
});

test('a chat-list preview hit is reported but excluded from the mapping', () => {
  const d = analyze(tree({ chatListPreview: C }));
  assert.equal(d.verdict, 'CONTROLLED_MARKER_MAPPING_SUPPORTED');
  const c = d.mappings[2];
  assert.equal(c.hits, 2);
  assert.equal(c.candidateHits, 1);
  assert.ok(d.hits.some((h) => h.alias === 'MARKER_C' && h.dataItem === 'excluded_chat_list_or_chrome' && h.candidate === null));
});

test('a marker outside every DataItem is exposed but not mapped', () => {
  const built = build(n('Pane', 'W', {}, [n('Group', '', {}, [n('Text', A), n('DataItem', '', {}, [n('Text', B)]), n('DataItem', '', {}, [n('Text', C)])])]));
  const d = analyze(built);
  assert.equal(d.verdict, 'MARKER_MAPPING_INCONCLUSIVE');
  assert.equal(d.hits[0].dataItem, 'none');
});

test('truncation is reported as evidence against', () => {
  const d = analyze(tree(), true);
  assert.ok(d.against.some((l) => /truncated/.test(l)));
  assert.equal(d.verdict, 'CONTROLLED_MARKER_MAPPING_SUPPORTED');
});

// ------------------------------------------------------------------ static read-only guarantees

test('static: the marker module and probe never click, type, scroll, screenshot, OCR or enable interaction', () => {
  // comments and string literals (log text) are stripped: only code is checked
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/'[^'\n]*'|`[^`]*`/g, "''");
  const module = strip(fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappMarkerInspect.ts'), 'utf8'));
  const rawProbe = fs.readFileSync(path.join(ROOT, 'scripts/whatsappInspectMarkers.cjs'), 'utf8');
  const probe = strip(rawProbe);
  for (const [label, code] of [['module', module], ['probe', probe]]) {
    assert.ok(!/clickUiElement|typeIntoUiElement|sendUiKey|openChat|scroll|screenshot|ocr\b|ui_read|ui_find|clipboard|uiAct\s*:\s*true|readFileSync|writeFile/i.test(code), `${label} references a forbidden capability`);
  }
  assert.ok(!/openApplication|launch/.test(probe), 'the probe never launches WhatsApp');
  assert.ok(/READ_ONLY_TOOLS/.test(probe) && /must stay read-only/.test(rawProbe));
  assert.ok(/getUiDiagnosticSnapshot/.test(probe));
  for (const lit of LITERALS) assert.ok(!rawProbe.includes(lit), 'the probe never contains a marker literal');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts['whatsapp:inspect-markers'], /scripts\/whatsappInspectMarkers\.cjs/);
});

test('production read service does not use the marker discovery module', () => {
  const service = fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappReadService.ts'), 'utf8');
  assert.ok(!/whatsappMarkerInspect|analyzeMarkers/.test(service));
});
