// All data below is SYNTHETIC. No real WhatsApp data is used and no real PowerShell is spawned.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');

const {
  UIA_READ_SCRIPT,
  WhatsAppReadService,
  createUiaConversationReader,
  findMarkerAliases,
  parseConversation,
  parseUiaOutput,
  uiaHelperArgs,
} = require('../dist-electron/electron/whatsapp/index.js');

const ROOT = path.join(__dirname, '..');
const A = 'ARVEX_DISC_ALPHA_31415';
const B = 'ARVEX_DISC_BETA_27182';
const C = 'ARVEX_DISC_GAMMA_16180';

// ------------------------------------------------------------------ synthetic raw trees (observed shape)

/** spec: { role, name?, rect?: [x,y,w,h], children? } -> flat tree-ordered UiaNode list. */
function build(spec) {
  const nodes = [];
  const visit = (node, depth, parent) => {
    const index = nodes.length;
    nodes.push({ role: node.role, name: node.name ?? '', depth, parent, rect: node.rect ? { x: node.rect[0], y: node.rect[1], w: node.rect[2], h: node.rect[3] } : null });
    for (const child of node.children ?? []) visit(child, depth + 1, index);
  };
  visit(spec, 0, -1);
  return nodes;
}
const n = (role, name = '', rect = null, children = []) => ({ role, name, rect, children });

const ROW_X = 89;
const ROW_W = 858;
/** One conversation row: DataItem > Group > Group > bubble(children) inside its own wrapper Group. */
function row(bubbleKids, { y = 0, side = 'left', width = 300 } = {}) {
  const bx = side === 'left' ? 174 : ROW_X + ROW_W - 20 - width;
  return n('Group', '', null, [n('DataItem', '', [ROW_X, y, ROW_W, 60], [n('Group', '', [ROW_X, y, ROW_W, 60], [n('Group', '', [bx, y, width, 50], bubbleKids)])])]);
}
const body = (text, y) => n('Group', '', [186, y + 20, 200, 24], [n('Text', text, [186, y + 20, 200, 24])]);
const time = (t, y) => n('Group', '', [437, y + 30, 40, 22], [n('Text', t, [437, y + 30, 40, 21])]);
/** Group-chat bubble: sender header Button + phone on the same line + quote Button + body + time. */
function groupBubble(text, t, y) {
  return [
    n('Button', 'SYNTH-SENDER', [186, y, 100, 31], [n('Text', '~', [186, y + 4, 10, 22]), n('Text', 'SYNTH-SENDER', [202, y + 4, 80, 22])]),
    n('Group', '', [353, y, 120, 31], [n('Text', '+90 555 000 00 00', [353, y + 6, 120, 19])]),
    n('Button', 'quote', [178, y + 37, 200, 75], [n('Text', 'QUOTED-SECRET', [194, y + 46, 100, 22]), n('Button', 'QUOTED-BODY-SECRET', [194, y + 72, 100, 29])]),
    body(text, y + 110),
    time(t, y + 110),
  ];
}

function conversation({ rows, chatList = false } = {}) {
  return build(n('Window', 'WhatsApp', [0, 0, 960, 1000], [
    n('Pane', '', null, [
      ...(chatList ? [n('DataGrid', 'Sohbet listesi', null, [n('DataItem', `CHAT-LIST-ROW ${C} 12:00`, null, [n('Text', '12:00')])])] : []),
      n('Group', 'header', null, [n('Button', 'SYNTH-CONTACT'), n('Edit', 'Bir mesaj yazın')]),
      n('Group', '', null, rows),
    ]),
  ]));
}

const selfChat = () => conversation({
  rows: [
    row([], { y: 0 }), // unnamed separator
    row([n('Text', 'Bugün')], { y: 40 }), // date separator (system)
    row([body(A, 100), time('12:01', 100), n('Image', 'read-receipt')], { y: 100, side: 'right' }),
    row([body(B, 200), time('12:02', 200)], { y: 200, side: 'right' }),
    row([body(C, 300), time('12:03', 300)], { y: 300, side: 'right' }),
  ],
});

const NO_BRIDGE = new Proxy({}, { get: () => () => { throw new Error('bridge must not be used'); } });
const readerOf = (...results) => {
  let i = 0;
  return { readTree: async () => results[Math.min(i++, results.length - 1)] };
};
const ok = (nodes, truncated = false) => ({ status: 'OK', nodes, truncated });

// ------------------------------------------------------------------ parser

test('parses the observed raw structure: outermost DataItems in tree order, body + time, side', () => {
  const p = parseConversation(selfChat());
  assert.equal(p.rowCount, 5);
  const rows = p.rows;
  assert.deepEqual(rows.map((r) => r.kind), ['system', 'text', 'text', 'text']);
  assert.deepEqual(rows.slice(1).map((r) => r.text), [A, B, C]);
  assert.deepEqual(rows.slice(1).map((r) => r.timestampText), ['12:01', '12:02', '12:03']);
  assert.deepEqual(rows.slice(1).map((r) => r.side), ['right', 'right', 'right']);
  assert.equal(rows[0].timestampText, null);
});

test('group-chat bubbles: sender header, sender phone and quoted reply are excluded from the body', () => {
  const p = parseConversation(conversation({ rows: [row(groupBubble('SYNTH-BODY-ONE', '09:15', 0), { y: 0 }), row(groupBubble('SYNTH-BODY-TWO', '09:16', 200), { y: 200 })] }));
  assert.deepEqual(p.rows.map((r) => r.text), ['SYNTH-BODY-ONE', 'SYNTH-BODY-TWO']);
  assert.deepEqual(p.rows.map((r) => r.side), ['left', 'left']);
  for (const r of p.rows) assert.ok(!/SENDER|QUOTED|\+90/.test(r.text));
});

test('a time token directly under the bubble and a media bubble without body are handled', () => {
  const media = row([n('Group', '', [186, 10, 300, 200], [n('Image', 'photo')]), n('Text', '10:00', [582, 220, 40, 21])], { y: 0 });
  const p = parseConversation(conversation({ rows: [media, row([body('x', 300), time('10:01', 300)], { y: 300 })] }));
  assert.equal(p.rows[0].kind, 'media');
  assert.equal(p.rows[0].text, '');
  assert.equal(p.rows[0].timestampText, '10:00');
});

test('the chat list and nested DataItems are never rows', () => {
  const nodes = conversation({ chatList: true, rows: [row([body(A, 0), time('12:01', 0), n('DataItem', 'nested', null, [n('Text', 'x')])], { y: 0 })] });
  const p = parseConversation(nodes);
  assert.equal(p.rowCount, 1);
  assert.deepEqual(p.rows.map((r) => r.text), [A]);
});

test('no row with a time token => not a conversation (null); no rows => null', () => {
  assert.equal(parseConversation(conversation({ rows: [row([n('Text', 'Bugün')])] })), null);
  assert.equal(parseConversation(build(n('Window', 'WhatsApp', null, [n('Group', '', null, [n('Text', '12:00')])]))), null);
});

test('side is unknown without rectangles; direction is never inferred by the parser', () => {
  const nodes = selfChat().map((node) => ({ ...node, rect: null }));
  assert.ok(parseConversation(nodes).rows.every((r) => r.side === 'unknown'));
});

// ------------------------------------------------------------------ regression: observed OUTGOING self-chat structure
// Observed 2026-09-22 (structure only): in an all-outgoing self chat the time Text sits INSIDE a
// time/status Button whose name starts with the time ("12:01 <state>"), next to a status Image; the
// bubble's first child is a short named Group label; off-screen rows are empty DataItems; document
// cards nest the bubble (with its own status Button) inside a card Button followed by action Buttons.

/** Outgoing bubble: [label Group][body Group > Text][time Group > status Button(Text time + Image)][edge Group]. */
function outgoing(text, t, y) {
  return row([
    n('Group', 'SYNTH-LABEL:', [523, y, 346, 48]),
    body(text, y),
    n('Group', '', [791, y + 22, 68, 22], [n('Button', `${t} SYNTH-STATE`, [791, y + 22, 68, 22], [
      n('Text', t, [791, y + 22, 42, 21]),
      n('Group', '', [837, y + 22, 22, 23], [n('Group', 'SYNTH-ICON', [837, y + 22, 22, 23], [n('Image', 'SYNTH-TICKS', [837, y + 22, 22, 23])])]),
    ])]),
    n('Group', '', [861, y + 10, 8, 38]),
  ], { y, side: 'right', width: 346 });
}

/** Outgoing document card: the bubble (with its own status Button) is nested inside a card Button. */
function documentCard(y) {
  return row([
    n('Group', 'SYNTH-LABEL:', [406, y, 463, 156]),
    n('Button', 'SYNTH-FILE-CARD 12:00 SYNTH-STATE', [410, y + 4, 455, 92], [n('Group', '', [410, y + 4, 455, 92], [
      n('Group', '', [436, y + 22, 37, 44], [n('Group', '', [436, y + 45, 37, 12], [n('Text', 'PDF', [444, y + 44, 21, 14])])]),
      n('Group', '', [486, y + 20, 339, 56], [n('Group', '', [486, y + 20, 339, 27], [n('Text', 'SECRET-FILE-NAME.pdf', [486, y + 21, 266, 25])]), n('Text', '2 sayfa', [486, y + 51, 50, 19])]),
      n('Group', '', [791, y + 69, 68, 22], [n('Button', '12:00 SYNTH-STATE', [791, y + 69, 68, 22], [n('Text', '12:00', [791, y + 69, 42, 21]), n('Image', 'SYNTH-TICKS', [837, y + 68, 22, 23])])]),
    ])]),
    n('Button', 'SYNTH-OPEN', [406, y + 102, 232, 50]),
    n('Button', 'SYNTH-SAVE', [637, y + 102, 232, 50]),
  ], { y, side: 'right', width: 463 });
}

const placeholder = () => n('Group', '', null, [n('DataItem', '', [ROW_X, -2000, ROW_W, 300])]); // off-screen, not materialized

const observedSelfChat = () => conversation({
  rows: [placeholder(), placeholder(), outgoing('SYNTH-EARLIER', '11:58', 100), documentCard(200), outgoing(A, '12:01', 400), outgoing(B, '12:02', 460), outgoing(C, '12:03', 520)],
});

test('regression: outgoing bubbles with the time inside a time/status Button are recognized', () => {
  const p = parseConversation(observedSelfChat());
  assert.ok(p, 'the self chat is recognized (was MESSAGES_NOT_RECOGNIZED)');
  assert.equal(p.rowCount, 7);
  assert.deepEqual(p.rows.map((r) => r.kind), ['text', 'media', 'text', 'text', 'text']);
  assert.deepEqual(p.rows.filter((r) => r.kind === 'text').map((r) => r.text), ['SYNTH-EARLIER', A, B, C]);
  assert.deepEqual(p.rows.map((r) => r.timestampText), ['11:58', '12:00', '12:01', '12:02', '12:03']);
  assert.ok(p.rows.every((r) => r.side === 'right'));
  for (const r of p.rows) assert.ok(!/SYNTH-(LABEL|STATE|ICON|TICKS|OPEN|SAVE)/.test(r.text), 'labels, status and actions never leak into bodies');
});

test('regression: a document card is media and its file name / size are not reported as a body', () => {
  const p = parseConversation(conversation({ rows: [documentCard(0)] }));
  assert.deepEqual(p.rows.map((r) => [r.kind, r.text, r.timestampText]), [['media', '', '12:00']]);
});

test('regression: off-screen placeholder rows are skipped; they never become messages', () => {
  const p = parseConversation(conversation({ rows: [placeholder(), outgoing(A, '12:01', 0)] }));
  assert.equal(p.rowCount, 2);
  assert.deepEqual(p.rows.map((r) => r.text), [A]);
});

test('a time-like Text inside a Button whose name does not start with it (quote, card) is not a time token', () => {
  const quoteOnly = row([n('Button', 'quote', [178, 0, 200, 75], [n('Text', '12:00'), n('Text', 'QUOTED-SECRET')]), body('SYNTH-BODY', 100)], { y: 0 });
  assert.equal(parseConversation(conversation({ rows: [quoteOnly] })), null, 'no valid time token => not recognized');
  const notFirst = row([body('SYNTH-BODY', 0), n('Group', '', null, [n('Button', '12:00 x', null, [n('Text', 'x'), n('Text', '12:00')])])], { y: 0 });
  assert.equal(parseConversation(conversation({ rows: [notFirst] })), null, 'the time must be the status Button\'s first named Text');
});

test('both proven structures coexist: incoming (time outside Buttons) and outgoing (time in status Button)', () => {
  const p = parseConversation(conversation({ rows: [row(groupBubble('SYNTH-IN', '09:15', 0), { y: 0 }), outgoing('SYNTH-OUT', '09:16', 300)] }));
  assert.deepEqual(p.rows.map((r) => [r.text, r.timestampText, r.side]), [['SYNTH-IN', '09:15', 'left'], ['SYNTH-OUT', '09:16', 'right']]);
});

test('service over the observed self chat: three markers, distinct, ordered, stable refs, 5 runs (aliases only)', async () => {
  const svc = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(ok(observedSelfChat())), log: () => {} });
  const refs = [];
  for (let run = 0; run < 5; run += 1) {
    const r = await svc.readRecentVisibleMessages(20);
    assert.equal(r.status, 'OK');
    const hits = r.messages.map((m, i) => [findMarkerAliases(m.text ?? ''), i]).filter(([a]) => a.length);
    assert.deepEqual(hits.map(([a]) => a[0]), ['MARKER_A', 'MARKER_B', 'MARKER_C']);
    assert.ok(hits[0][1] < hits[1][1] && hits[1][1] < hits[2][1]);
    refs.push(hits.map(([, i]) => r.messages[i].messageRef).join(','));
  }
  assert.equal(new Set(refs).size, 1);
});

// ------------------------------------------------------------------ strict output parsing

const okPayload = (nodes, extra = {}) => JSON.stringify({ status: 'OK', truncated: false, nodes: nodes.map((x) => [x.role, x.name, x.depth, x.parent, x.rect ? [x.rect.x, x.rect.y, x.rect.w, x.rect.h] : null]), ...extra });

test('parseUiaOutput accepts well-formed output and round-trips the tree', () => {
  const nodes = selfChat();
  const parsed = parseUiaOutput(okPayload(nodes));
  assert.equal(parsed.status, 'OK');
  assert.deepEqual(parsed.nodes, nodes);
  assert.deepEqual(parseUiaOutput('{"status":"NOT_AVAILABLE"}'), { status: 'NOT_AVAILABLE' });
  assert.deepEqual(parseUiaOutput('{"status":"NOT_WHATSAPP"}'), { status: 'NOT_WHATSAPP' });
  assert.deepEqual(parseUiaOutput('{"status":"AMBIGUOUS_TARGET","candidates":2}'), { status: 'AMBIGUOUS_TARGET', candidates: 2 });
  assert.deepEqual(parseUiaOutput('{"status":"FAILED","code":"anything"}'), { status: 'FAILED', code: 'TOOL_FAILED' });
});

test('parseUiaOutput fails closed on malformed or inconsistent output', () => {
  const good = selfChat();
  const bad = [
    '', 'not json', '[]', '{"status":"WHAT"}', '{"status":"AMBIGUOUS_TARGET","candidates":1}',
    JSON.stringify({ status: 'OK', truncated: 'no', nodes: [] }),
    JSON.stringify({ status: 'OK', truncated: false, nodes: [] }),
    JSON.stringify({ status: 'OK', truncated: false, nodes: [['Window', '', 0, -1, null], ['Bad Role!', '', 1, 0, null]] }),
    JSON.stringify({ status: 'OK', truncated: false, nodes: [['Window', '', 0, -1, null], ['Group', '', 2, 0, null]] }), // depth jump
    JSON.stringify({ status: 'OK', truncated: false, nodes: [['Window', '', 0, -1, null], ['Group', '', 1, 1, null]] }), // self parent
    JSON.stringify({ status: 'OK', truncated: false, nodes: [['Window', '', 0, -1, null], ['Group', '', 0, -1, null]] }), // second root
    JSON.stringify({ status: 'OK', truncated: false, nodes: [['Window', '', 0, -1, [1, 2, 3]]] }), // bad rect
    JSON.stringify({ status: 'OK', truncated: false, nodes: [['Window', 5, 0, -1, null]] }),
    okPayload(good).replace('"nodes":[[', '"nodes":[["Window","x".repeat(1),0,-1,null,"extra"],['),
  ];
  for (const raw of bad) assert.equal(parseUiaOutput(raw), null, raw.slice(0, 80));
});

// ------------------------------------------------------------------ helper process (fake spawn)

function fakeSpawn(behaviour) {
  const calls = [];
  const impl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    calls.push({ command, args, options, child });
    setImmediate(() => behaviour(child));
    return child;
  };
  return { impl, calls };
}

test('the reader spawns only the fixed hidden PowerShell helper and parses its output', async () => {
  const { impl, calls } = fakeSpawn((child) => { child.stdout.emit('data', Buffer.from(okPayload(selfChat()))); child.emit('close', 0); });
  const reader = createUiaConversationReader({ spawnImpl: impl, platform: 'win32' });
  const result = await reader.readTree();
  assert.equal(result.status, 'OK');
  assert.equal(calls.length, 1);
  assert.match(calls[0].command, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.deepEqual(calls[0].args, uiaHelperArgs());
  assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(Buffer.from(calls[0].args[3], 'base64').toString('utf16le'), UIA_READ_SCRIPT);
  assert.equal(calls[0].options.windowsHide, true);
});

test('reader failures are results, never throws: timeout, bad output, oversize, spawn error, non-Windows', async () => {
  const hang = fakeSpawn(() => {});
  const t = await createUiaConversationReader({ spawnImpl: hang.impl, platform: 'win32', timeoutMs: 20 }).readTree();
  assert.deepEqual(t, { status: 'FAILED', code: 'TIMEOUT' });
  assert.equal(hang.calls[0].child.killed, true);

  const garbage = fakeSpawn((c) => { c.stderr.emit('data', Buffer.from(`SECRET ${A}`)); c.stdout.emit('data', Buffer.from('garbage')); c.emit('close', 1); });
  assert.deepEqual(await createUiaConversationReader({ spawnImpl: garbage.impl, platform: 'win32' }).readTree(), { status: 'FAILED', code: 'INVALID_RESPONSE' });

  const huge = fakeSpawn((c) => { c.stdout.emit('data', Buffer.alloc(17 * 1024 * 1024, 32)); c.emit('close', 0); });
  const h = await createUiaConversationReader({ spawnImpl: huge.impl, platform: 'win32' }).readTree();
  assert.deepEqual(h, { status: 'FAILED', code: 'INVALID_RESPONSE' });
  assert.equal(huge.calls[0].child.killed, true);

  const err = fakeSpawn((c) => c.emit('error', new Error('ENOENT')));
  assert.deepEqual(await createUiaConversationReader({ spawnImpl: err.impl, platform: 'win32' }).readTree(), { status: 'FAILED', code: 'TOOL_FAILED' });

  const throwing = () => { throw new Error('spawn blocked'); };
  assert.deepEqual(await createUiaConversationReader({ spawnImpl: throwing, platform: 'win32' }).readTree(), { status: 'FAILED', code: 'TOOL_FAILED' });

  const never = fakeSpawn(() => assert.fail('must not spawn'));
  assert.deepEqual(await createUiaConversationReader({ spawnImpl: never.impl, platform: 'linux' }).readTree(), { status: 'NOT_AVAILABLE' });
  assert.equal(never.calls.length, 0);
});

test('static: the helper script is strictly read-only and verifies WhatsApp identity', () => {
  const s = UIA_READ_SCRIPT;
  assert.match(s, /RawViewCondition/);
  assert.match(s, /TreeScope\]::Subtree/);
  assert.match(s, /'WhatsApp\.Root\.exe'/);
  assert.match(s, /AMBIGUOUS_TARGET/);
  // only Name, ControlType and BoundingRectangle are requested; no pattern is ever read or invoked
  assert.deepEqual([...s.matchAll(/\$cr\.Add\(\$AE::(\w+)\)/g)].map((m) => m[1]), ['NameProperty', 'ControlTypeProperty', 'BoundingRectangleProperty']);
  assert.ok(!/Pattern|SetFocus|SendKeys|SendWait|Invoke\(|Click|Scroll|Clipboard|Screen|Bitmap|CopyFromScreen|Ocr|mouse_event|keybd|SendInput|PostMessage|Invoke-WebRequest|Invoke-RestMethod|WebClient|HttpClient|Net\.Sockets|Out-File|Set-Content|Add-Content|Start-Process/i.test(s));
  assert.ok(!/\$args|\$input|param\(/i.test(s), 'the script takes no input');
  assert.ok(!/__MAX_/.test(s), 'limits are substituted');
});

// ------------------------------------------------------------------ service integration


test('service reads recent messages through the UIA reader without touching the bridge', async () => {
  const logs = [];
  const svc = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(ok(selfChat())), log: (l) => logs.push(l) });
  const r = await svc.readRecentVisibleMessages(20);
  assert.equal(r.status, 'OK');
  assert.deepEqual(r.messages.map((m) => m.text), [A, B, C], 'system rows are not messages');
  assert.ok(r.messages.every((m) => m.direction === 'unknown' && m.kind === 'text' && /^wa_msg_[0-9a-f]{16}$/.test(m.messageRef)));
  assert.equal(r.truncated, false);
  const latest = await svc.readLatestVisibleMessage();
  assert.deepEqual(latest.messages.map((m) => m.text), [C]);
  const two = await svc.readRecentVisibleMessages(2);
  assert.equal(two.truncated, true);
  // logs are metadata only
  for (const line of logs) for (const secret of [A, B, C, '12:0']) assert.ok(!line.includes(secret), line);
  assert.ok(logs.some((l) => /count=3 truncated=false source=uia/.test(l)));
});

test('message refs are opaque, stable across reads of one session, distinct for duplicates, and per-session', async () => {
  const dup = conversation({ rows: [row([body('same', 0), time('10:00', 0)], { y: 0 }), row([body('same', 100), time('10:00', 100)], { y: 100 })] });
  const svc = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(ok(selfChat()), ok(selfChat()), ok(dup)), log: () => {} });
  const first = (await svc.readRecentVisibleMessages(20)).messages.map((m) => m.messageRef);
  const second = (await svc.readRecentVisibleMessages(20)).messages.map((m) => m.messageRef);
  assert.deepEqual(first, second);
  assert.equal(new Set(first).size, 3);
  const dups = (await svc.readRecentVisibleMessages(20)).messages.map((m) => m.messageRef);
  assert.notEqual(dups[0], dups[1]);
  const other = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(ok(selfChat())), log: () => {} });
  const third = (await other.readRecentVisibleMessages(20)).messages.map((m) => m.messageRef);
  assert.notDeepEqual(first, third, 'refs are keyed per session, not a content hash');
});

test('reader problems map to the existing result types; unrecognized trees are reported, not guessed', async () => {
  const cases = [
    [{ status: 'NOT_AVAILABLE' }, { status: 'NOT_AVAILABLE' }],
    [{ status: 'NOT_WHATSAPP' }, { status: 'NOT_WHATSAPP' }],
    [{ status: 'AMBIGUOUS_TARGET', candidates: 2 }, { status: 'AMBIGUOUS_TARGET', candidates: 2 }],
    [{ status: 'FAILED', code: 'TIMEOUT' }, { status: 'FAILED', code: 'TIMEOUT' }],
    [ok(build(n('Window', 'WhatsApp'))), { status: 'MESSAGES_NOT_RECOGNIZED' }],
  ];
  for (const [input, expected] of cases) {
    const svc = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(input), log: () => {} });
    assert.deepEqual(await svc.readRecentVisibleMessages(5), expected);
  }
  const svc = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(ok(selfChat(), true)), log: () => {} });
  assert.equal((await svc.readRecentVisibleMessages(20)).truncated, true, 'a truncated tree is reported');
  assert.deepEqual(await svc.readRecentVisibleMessages(0), { status: 'REJECTED', code: 'INVALID_INPUT' });
});

test('controlled markers are observable through the production read path (aliases only)', async () => {
  const svc = new WhatsAppReadService(NO_BRIDGE, { conversationReader: readerOf(ok(selfChat())), log: () => {} });
  for (let run = 0; run < 3; run += 1) {
    const r = await svc.readRecentVisibleMessages(20);
    assert.deepEqual(r.messages.flatMap((m) => findMarkerAliases(m.text ?? '')), ['MARKER_A', 'MARKER_B', 'MARKER_C']);
  }
});

test('static: the UIA probe is read-only, never prints content and never contains marker values', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'scripts/whatsappUiaReadProbe.cjs'), 'utf8');
  const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/'[^'\n]*'|`[^`]*`/g, "''");
  assert.ok(!/clickUiElement|typeIntoUiElement|sendUiKey|openChat|focusWindow|createWindowsBridge|screenshot|clipboard|writeFile|fetch\(|https?:/i.test(code));
  assert.ok(!/\.text\b(?!\s*\?\?)/.test(code.replace(/findMarkerAliases\([^)]*\)/g, '')), 'message text is only passed to findMarkerAliases');
  for (const lit of [A, B, C]) assert.ok(!raw.includes(lit));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts['whatsapp:uia-probe'], /scripts\/whatsappUiaReadProbe\.cjs/);
});

test('the runtime wires the UIA reader; the service still has no write/send/key capability', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/whatsapp/index.ts'), 'utf8');
  assert.match(src, /conversationReader: createUiaConversationReader\(\)/);
  const service = fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappReadService.ts'), 'utf8');
  assert.ok(!/typeIntoUiElement|sendUiKey|sendMessage|closeWindow/.test(service.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')));
});
