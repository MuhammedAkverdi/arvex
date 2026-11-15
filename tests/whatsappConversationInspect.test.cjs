// All data below is SYNTHETIC and deliberately full of leak markers. No real WhatsApp data is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { WindowsBackendClient, WINDOWS_BACKEND_ARGS } = require('../dist-electron/electron/windowsBridge/index.js');
const {
  OWNER_CHAT_LIST_REFERENCE,
  analyzeConversation,
  formatConversationDiagnostics,
  lowestCommonAncestor,
  maskText,
  WHATSAPP_APP,
} = require('../dist-electron/electron/whatsapp/index.js');

const ROOT = path.join(__dirname, '..');

// ------------------------------------------------------------------ synthetic element trees (bridge SafeUiElement shape)

let counter = 0;
/** spec: { role, name?, value?, enabled?, y?, x?, children? } -> flat depth-ordered elements + layout. */
function build(spec) {
  const elements = [];
  const layout = {};
  const visit = (node, depth, parentElementId) => {
    const elementId = `el_${String(++counter).padStart(16, '0')}`;
    const el = { elementId, role: node.role, name: node.name ?? '', depth, parentElementId };
    if (node.value !== undefined) el.value = node.value;
    if (node.enabled !== undefined) el.enabled = node.enabled;
    elements.push(el);
    if (node.y !== undefined) layout[elementId] = { x: node.x ?? 0.5, y: node.y };
    for (const child of node.children ?? []) visit(child, depth + 1, elementId);
  };
  visit(spec, 0, null);
  return { elements, layout };
}
const n = (role, name, extra = {}, children = []) => ({ role, name, ...extra, children });

const SECRETS = ['SYNTHETIC-CONTACT', 'SECRET-BODY', 'secret.example', 'https', 'DRAFT-SECRET-VALUE', '905551234567', '12:3', 'Photo of SECRET', 'LINK-TEXT-SECRET'];

/** A conversation-like tree: header, one repeated row shape in one container, a bottom Edit, plus chrome. */
function conversationTree({ rows = 8, scatter = false, noY = false } = {}) {
  const msgRows = Array.from({ length: rows }, (_, i) => n('DataItem', `SECRET-BODY ${i} 12:${30 + i} https://secret.example/x +905551234567`, noY ? {} : { y: 0.2 + i * 0.06 },
    [n('Group', '', {}, [n('Text', 'SECRET-BODY inner'), ...(i % 3 === 0 ? [n('Image', 'Photo of SECRET')] : [])])]));
  const body = scatter
    ? msgRows.map((row) => n('Group', '', {}, [row])) // every row under its own parent
    : msgRows;
  return build(n('Pane', 'WhatsApp', { y: 0.5 }, [
    n('Document', 'WhatsApp', {}, [
      n('Group', '', {}, [
        n('Group', '', {}, [n('Text', 'SYNTHETIC-CONTACT header'), n('Button', 'back'), n('Hyperlink', 'https://secret.example/LINK-TEXT-SECRET')]),
        n('Group', 'SYNTHETIC-CONTACT container-name', { y: 0.5 }, [
          ...body,
          n('DataItem', 'Bugün', noY ? {} : { y: 0.15 }, []), // a different shape (date separator)
        ]),
        n('Group', '', {}, [n('Edit', 'Bir mesaj yazın', { value: 'DRAFT-SECRET-VALUE', enabled: true, y: 0.95 }), n('Button', 'attach', {}), n('Button', 'send', {})]),
        n('Tab', '', {}, [n('TabItem', 'Tümü', {}, [n('DataItem', 'SECRET-BODY chrome item 09:09', { y: 0.05 })])]),
      ]),
    ]),
  ]));
}

const report = (built, truncated = false) => analyzeConversation(built.elements, built.layout, truncated);
const printed = (built) => formatConversationDiagnostics(report(built)).join('\n');

// ------------------------------------------------------------------ privacy

test('no raw names, text, timestamps, URLs, phone numbers or edit values ever appear in the output', () => {
  const out = printed(conversationTree());
  for (const secret of SECRETS) assert.ok(!out.includes(secret), `leaked: ${secret}`);
  assert.ok(!/\d{2}:\d{2}/.test(out), 'no verbatim time');
  assert.ok(!/https?:|\.example|\/x\b/.test(out), 'no URL');
  assert.ok(!/\+?\d{7,}/.test(out), 'no phone-like digit run');
  // Image and Hyperlink names are never printed in any form, only counted
  assert.ok(!/Photo|LINK/.test(out));
  assert.match(out, /withImage=\d/);
  assert.match(out, /candidate_edit_1: .*hasValue=true/);
});

test('the diagnostics object itself is content-free (deep scan of every string it contains)', () => {
  const d = report(conversationTree());
  const strings = [];
  const walk = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(d);
  for (const s of strings) for (const secret of SECRETS) assert.ok(!s.includes(secret), `"${s}" contains ${secret}`);
});

test('masks keep only structural classes: letters, digits, spaces, ASCII punctuation, other symbols', () => {
  const mask = maskText('SECRET-BODY 3 12:33 https://secret.example/x +905551234567 😀');
  assert.match(mask, /^[aA9_,.:;!?()\-/@#*+&"'%=[\]x]+$/);
  assert.ok(!/[A-Za-z]/.test(mask.replace(/[aAx]/g, '')), 'letters collapse to a (x marks other symbols)');
  assert.ok(!/[0-8]/.test(mask), 'digits collapse to 9');
  assert.ok(!mask.includes('SECRET') && !mask.includes('12') && !mask.includes('905'));
  assert.ok(mask.includes('x'), 'emoji become x');
});

test('an ancestor name is printed only when it is an allowlisted generic label, else masked', () => {
  const secretContainer = report(conversationTree());
  assert.equal(secretContainer.commonAncestor.label, null);
  assert.ok(secretContainer.commonAncestor.nameMask.length > 0);

  const generic = build(n('Pane', 'WhatsApp', { y: 0.5 }, [n('Group', 'Mesajlar', { y: 0.5 }, [
    n('DataItem', 'x', { y: 0.2 }), n('DataItem', 'y', { y: 0.3 }), n('DataItem', 'z', { y: 0.4 }),
  ])]));
  const d = report(generic);
  assert.equal(d.commonAncestor.label, 'Mesajlar');
  assert.ok(formatConversationDiagnostics(d).join('\n').includes('label="Mesajlar"'));
});

// ------------------------------------------------------------------ structure

test('candidate DataItems exclude navigation, the chat list and chrome', () => {
  const built = conversationTree({ rows: 5 });
  const d = report(built);
  assert.equal(d.dataItems.total, 5 + 1 + 1); // rows + separator + one inside a TabItem
  assert.equal(d.dataItems.excludedAsChrome, 1);
  assert.equal(d.dataItems.outsideChrome, 6);

  const withGrid = build(n('Pane', 'WhatsApp', { y: 0.5 }, [n('DataGrid', 'Sohbet listesi', {}, [n('DataItem', 'row a'), n('DataItem', 'row b')]), n('Group', '', {}, [n('DataItem', 'msg', { y: 0.4 })])]));
  const g = report(withGrid);
  assert.equal(g.dataItems.excludedAsChrome, 2, 'chat-list rows are excluded');
  assert.equal(g.view.chatListVisible, true);
  assert.ok(formatConversationDiagnostics(g).join('\n').includes('WARNING: the chat list is visible'));
});

test('repeated shapes are grouped deterministically and ordered by count then shape', () => {
  const built = conversationTree({ rows: 8 });
  const a = report(built);
  const b = report(built);
  assert.deepEqual(a, b, 'same input, same diagnostics');
  assert.deepEqual(formatConversationDiagnostics(a), formatConversationDiagnostics(b));
  assert.equal(a.groups[0].count, 5, 'DataItem(Group(Text+Image)) rows (i%3==0 have an Image)') ;

  // equal counts tie-break by shape string, independent of tree order
  const tie = build(n('Pane', 'WhatsApp', { y: 0.5 }, [n('Group', '', {}, [
    n('DataItem', 'a', { y: 0.2 }, [n('Text', 't')]), n('DataItem', 'b', { y: 0.3 }, [n('Text', 't')]),
    n('DataItem', 'c', { y: 0.4 }, [n('Image', 'i')]), n('DataItem', 'd', { y: 0.5 }, [n('Image', 'i')]),
  ])]));
  const groups = report(tie).groups;
  assert.deepEqual(groups.map((g) => [g.shape, g.count]), [['DataItem(Image)', 2], ['DataItem(Text)', 2]]);
});

test('shape signatures are canonical: repeated children collapse and depth is bounded', () => {
  const built = build(n('Pane', 'WhatsApp', { y: 0.5 }, [n('Group', '', {}, [
    n('DataItem', 'a', { y: 0.2 }, [n('Text', 't1'), n('Text', 't2'), n('Text', 't3'), n('Image', 'i')]),
    n('DataItem', 'b', { y: 0.3 }, [n('Text', 't1'), n('Text', 't2'), n('Text', 't3'), n('Image', 'i')]),
  ])]));
  assert.deepEqual(report(built).groups.map((g) => [g.shape, g.count]), [['DataItem(Text*3+Image)', 2]]);
});

test('lowest common ancestor is deterministic and correct', () => {
  const built = conversationTree({ rows: 6 });
  const rows = built.elements.filter((e) => e.role === 'DataItem' && built.layout[e.elementId] && e.name.startsWith('SECRET-BODY') && e.depth === 4);
  assert.equal(rows.length, 6);
  const idx = lowestCommonAncestor(built.elements, rows.map((r) => r.elementId));
  assert.equal(built.elements[idx].role, 'Group');
  assert.equal(built.elements[idx].elementId, rows[0].parentElementId);
  assert.equal(lowestCommonAncestor(built.elements, rows.map((r) => r.elementId).reverse()), idx, 'order independent');
  assert.equal(built.elements[lowestCommonAncestor(built.elements, [rows[0].elementId])].elementId, rows[0].parentElementId, 'single member -> its parent');

  const header = built.elements.find((e) => e.role === 'Text' && e.name.startsWith('SYNTHETIC'));
  const across = lowestCommonAncestor(built.elements, [rows[0].elementId, header.elementId]);
  assert.equal(built.elements[across].role, 'Group');
  assert.ok(built.elements[across].depth < built.elements[idx].depth, 'a wider set has a higher ancestor');
  assert.equal(lowestCommonAncestor(built.elements, ['el_nope']), null);
  assert.equal(lowestCommonAncestor(built.elements, []), null);

  const d = report(built);
  assert.equal(d.commonAncestor.role, 'Group');
  assert.equal(d.commonAncestor.depth, 3);
  assert.ok(d.commonAncestor.children >= 6);
  assert.ok(d.commonAncestor.descendantRoles.DataItem >= 6);
});

test('the candidate Edit is reported structurally, without its value, and never called "composer"', () => {
  const d = report(conversationTree());
  assert.equal(d.edits.length, 1);
  const edit = d.edits[0];
  assert.equal(edit.name, 'candidate_edit_1');
  assert.deepEqual([edit.enabled, edit.hasValue, edit.nearBottom, edit.belowCandidates, edit.insideCommonAncestor], [true, true, true, true, false]);
  assert.deepEqual(edit.sharedAncestorWithCommonAncestor, { role: 'Group', depth: 2 });
  assert.deepEqual(edit.layout, { x: 0.5, y: 0.95 });
  assert.ok(!JSON.stringify(d).includes('DRAFT-SECRET-VALUE'));
  assert.ok(!/composer/i.test(formatConversationDiagnostics(d).join('\n').replace('not called "composer" until proven', '')));

  const noEdit = build(n('Pane', 'WhatsApp', { y: 0.5 }, [n('Group', '', {}, [n('DataItem', 'a', { y: 0.2 }), n('DataItem', 'b', { y: 0.3 }), n('DataItem', 'c', { y: 0.4 })])]));
  assert.deepEqual(report(noEdit).edits, []);
});

test('the differential names structures that exist only in the conversation view', () => {
  const d = report(conversationTree());
  const row = (role) => d.differential.rows.find((r) => r.role === role);
  assert.deepEqual([row('Hyperlink').onlyInConversation, row('Image').onlyInConversation], [true, true]);
  assert.equal(row('DataItem').chatList, OWNER_CHAT_LIST_REFERENCE.roles.DataItem);
  assert.equal(row('DataItem').delta, row('DataItem').conversation - 77);
  assert.equal(row('DataGrid').conversation, 0);
  assert.ok(d.differential.conversationOnly.some((l) => /Hyperlink exists only in the conversation view/.test(l)));
  assert.ok(d.differential.conversationOnly.some((l) => /repeated DataItem group outside the chat list/.test(l)));
  assert.ok(d.differential.conversationOnly.some((l) => /Edit position: y=0.95/.test(l)));
});

test('message-like heuristics are diagnostics only and the conclusion is evidence-based', () => {
  const good = report(conversationTree({ rows: 9 }));
  assert.equal(good.heuristics.sameParent, true);
  assert.equal(good.heuristics.orderedByY, true);
  assert.equal(good.heuristics.contiguousStack, true);
  assert.equal(good.heuristics.middleLowerRegion, true);
  assert.equal(good.heuristics.rowsAboveNearestBottomEdit, good.groups[0].count);
  assert.ok(good.heuristics.rowSpacing.median > 0);
  assert.equal(good.conclusion.status, 'CANDIDATE_SUPPORTED');

  const scattered = report(conversationTree({ rows: 9, scatter: true }));
  assert.equal(scattered.heuristics.sameParent, false);
  assert.equal(scattered.conclusion.status, 'INCONCLUSIVE');

  const noLayout = report(conversationTree({ rows: 9, noY: true }));
  assert.equal(noLayout.heuristics.orderedByY, null);
  assert.equal(noLayout.conclusion.status, 'INCONCLUSIVE');
  assert.ok(noLayout.conclusion.against.some((l) => /layout unavailable/.test(l)));

  const none = report(build(n('Pane', 'WhatsApp', {}, [n('Group', '', {}, [n('Button', 'x')])])));
  assert.equal(none.conclusion.status, 'NO_CANDIDATES');
  assert.equal(none.dominant, null);

  // production parsing is untouched: the production message recognizer is still label-only
  const { parseMessageRows } = require('../dist-electron/electron/whatsapp/index.js');
  assert.equal(parseMessageRows(conversationTree().elements), null);
});

test('the output is bounded even for a huge conversation', () => {
  const lines = formatConversationDiagnostics(report(conversationTree({ rows: 300 })));
  assert.ok(lines.length < 400);
  assert.ok(lines.join('\n').includes('listing truncated'));
});

// ------------------------------------------------------------------ bridge: normalized ratios, read-only

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify({ success: true, ...payload }) }], isError: false });
const SCALE = 0.8;
const BOUNDS = [100, 60, 900, 1000];

class Backend {
  constructor() { this.calls = []; }
  tree() {
    const [bx, by, bw, bh] = BOUNDS;
    const at = (fx, fy) => [Math.round((bx + bw * fx) * SCALE), Math.round((by + bh * fy) * SCALE), 0];
    return [{ id: '9', name: 'WhatsApp', type: 'Pane', click: at(0.5, 0.5), enabled: true, children: [
      { id: '1', name: 'row', type: 'DataItem', click: at(0.25, 0.4), enabled: true },
      { id: '2', name: 'edit', type: 'Edit', click: at(0.6, 0.95), enabled: true, value: 'DRAFT-SECRET-VALUE' },
      { id: '3', name: 'no point', type: 'Button', enabled: true },
    ] }];
  }
  handle(name, args) {
    if (name === 'app') return ok({});
    if (name === 'ui_snapshot') return ok({ action: 'get_tree', kind: 'full', tree: this.tree(), elementCount: 4 });
    const win = { handle: '7', title: '(2) WhatsApp', className: 'C', processName: 'msedgewebview2', pid: 4, bounds: BOUNDS, state: 'normal', monitorIndex: 0 };
    if (args.action === 'list') return ok({ windows: [{ handle: '7', title: '(2) WhatsApp', processName: 'msedgewebview2', monitorIndex: 0 }] });
    if (args.action === 'get_state' || args.action === 'get_foreground') return ok({ window: win });
    return ok({});
  }
}

async function makeBridge(options = {}) {
  const backend = new Backend();
  let transport;
  const client = new WindowsBackendClient({
    transportFactory: () => (transport = {
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.id === undefined) return;
        let reply;
        if (msg.method === 'initialize') reply = { result: { protocolVersion: '2025-06-18', serverInfo: { name: 'f' }, capabilities: {} } };
        else if (msg.method === 'tools/list') reply = { result: { tools: ['window_management', 'app', 'ui_snapshot'].map((n2) => ({ name: n2, description: n2 })) } };
        else { backend.calls.push({ name: msg.params.name, args: msg.params.arguments }); reply = { result: backend.handle(msg.params.name, msg.params.arguments) }; }
        setImmediate(() => this.lineHandler && this.lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })));
      },
      onMessageLine(h) { this.lineHandler = h; }, onExit() {}, onOversizedFrame() {}, async close() {},
    }),
    approvedApps: [WHATSAPP_APP],
    log: () => {},
    requestTimeoutMs: 500, connectTimeoutMs: 500, shutdownGraceMs: 5,
    ...options,
  });
  await client.connect();
  const opened = await client.resolveApplicationWindow('whatsapp');
  return { client, backend, targetId: opened.target?.targetId, opened };
}

test('layout ratios are normalized centre fractions computed inside the bridge; coordinates never leave it', async () => {
  const { client, backend, targetId, opened } = await makeBridge({ layoutDiagnostics: true });
  assert.equal(opened.status, 'RESOLVED');
  const res = await client.getUiDiagnosticSnapshot(targetId);
  assert.equal(res.status, 'OK');
  const byName = (name) => res.elements.find((e) => e.name === name);
  assert.deepEqual(res.layout[byName('row').elementId], { x: 0.25, y: 0.4 });
  assert.deepEqual(res.layout[byName('edit').elementId], { x: 0.6, y: 0.95 });
  assert.deepEqual(res.layout[byName('WhatsApp').elementId], { x: 0.5, y: 0.5 });
  assert.equal(res.layout[byName('no point').elementId], undefined, 'no click point => no ratio');
  for (const v of Object.values(res.layout)) assert.ok(v.x >= 0 && v.x <= 1 && v.y >= 0 && v.y <= 1 && Math.round(v.x * 100) / 100 === v.x);
  const serialized = JSON.stringify(res);
  assert.ok(!/"click"|"clickPoint"|"id"/.test(serialized), 'no backend coordinates or ids');
  for (const raw of ['640', '1200', String(Math.round((BOUNDS[0] + BOUNDS[2] * 0.25) * SCALE))]) assert.ok(!serialized.includes(`:${raw},`) && !serialized.includes(`:${raw}}`));

  // the diagnostics of that snapshot are content-free too
  assert.ok(!formatConversationDiagnostics(analyzeConversation(res.elements, res.layout, res.truncated)).join('\n').includes('DRAFT-SECRET-VALUE'));
  assert.ok(backend.calls.every((c) => ['window_management', 'ui_snapshot'].includes(c.name)));
});

test('layout diagnostics are opt-in: disabled by default with zero backend calls', async () => {
  const { client, backend, targetId } = await makeBridge();
  backend.calls.length = 0;
  assert.deepEqual(await client.getUiDiagnosticSnapshot(targetId), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
  assert.equal(backend.calls.length, 0);
});

test('discovery is strictly read-only: no interaction tool exists or is invoked', async () => {
  assert.deepEqual([...WINDOWS_BACKEND_ARGS], ['--tools', 'window_management,app,ui_snapshot']);
  const { client, backend, targetId } = await makeBridge({ layoutDiagnostics: true });
  backend.calls.length = 0;
  await client.getUiDiagnosticSnapshot(targetId);
  await client.getUiDiagnosticSnapshot(targetId);
  assert.ok(backend.calls.every((c) => ['window_management', 'ui_snapshot'].includes(c.name)), JSON.stringify(backend.calls.map((c) => c.name)));
  assert.ok(backend.calls.filter((c) => c.name === 'window_management').every((c) => c.args.action === 'get_state'));
  for (const c of backend.calls.filter((x) => x.name === 'ui_snapshot')) assert.deepEqual(Object.keys(c.args).sort(), ['controlTypeFilter', 'maxDepth', 'mode', 'windowHandle']);
  // interaction is not even available on this bridge
  assert.deepEqual(await client.clickUiElement(targetId, 'el_0000000000000000'), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
  assert.deepEqual(await client.typeIntoUiElement(targetId, 'el_0000000000000000', 'x'), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
  assert.deepEqual(await client.sendUiKey(targetId, 'ENTER'), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
});

test('static: the discovery module and probe never click, type, press keys, or enable interaction', () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const module = strip(fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappConversationInspect.ts'), 'utf8'));
  const probe = strip(fs.readFileSync(path.join(ROOT, 'scripts/whatsappInspectConversation.cjs'), 'utf8'));
  for (const [label, code] of [['module', module], ['probe', probe]]) {
    assert.ok(!/clickUiElement|typeIntoUiElement|sendUiKey|openChat|focusWindow\(\s*\)|uiAct\s*:\s*true|readFileSync|writeFile/.test(code), `${label} references a forbidden capability`);
  }
  assert.ok(!/openApplication|launch/.test(probe), 'the probe never launches WhatsApp');
  assert.ok(/READ_ONLY_TOOLS/.test(probe) && /must stay read-only/.test(fs.readFileSync(path.join(ROOT, 'scripts/whatsappInspectConversation.cjs'), 'utf8')));
});

test('the production message recognizer is unchanged and still label-only (discovery adds no parsing rules)', () => {
  const model = fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappModel.ts'), 'utf8');
  assert.ok(/UNVERIFIED candidates/.test(model));
  const service = fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappReadService.ts'), 'utf8');
  assert.ok(!/whatsappConversationInspect|analyzeConversation/.test(service), 'the service does not use the discovery module');
});
