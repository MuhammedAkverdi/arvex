// All data below is SYNTHETIC. No real contact, number or message is ever used in tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { WindowsBackendClient, AppRegistry } = require('../dist-electron/electron/windowsBridge/index.js');
const {
  WhatsAppReadService,
  WHATSAPP_APP,
  MAX_RECENT_MESSAGES,
  MAX_VISIBLE_CHATS,
  formatSummary,
  maskText,
  summarizeTree,
  splitTimeToken,
  createWhatsAppReadRuntime,
} = require('../dist-electron/electron/whatsapp/index.js');

const ROOT = path.join(__dirname, '..');
const CHAT_REF = /^wa_chat_[0-9a-f]{16}$/;
const MSG_REF = /^wa_msg_[0-9a-f]{16}$/;
const SCALE = 0.8;

// ------------------------------------------------------------------ fake desktop: WebView2-like WhatsApp
//  measured on the real app: default snapshot = stub, content view (controlTypeFilter) = real tree;
//  snapshots FAIL (E_FAIL) while the window is not the foreground window.

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify({ success: true, ...payload }) }], isError: false });
const fail = (errorCode) => ({ content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode, error: 'x' }) }], isError: false });
const errType = (errorType, error = 'x') => ({ content: [{ type: 'text', text: JSON.stringify({ success: false, errorType, error }) }], isError: true });
const pub = (w) => ({ handle: w.handle, title: w.title, className: 'C', processName: w.processName, pid: w.pid, bounds: w.bounds, state: 'normal', monitorIndex: 0 });
const node = (type, name, rect, extra = {}, children = []) => ({ type, name, rect, enabled: true, ...extra, children });

function whatsappTree(state, bounds) {
  const [bx, by] = bounds;
  let n = 0;
  const r = () => [bx + 20, by + 40 + ((n++) % 40) * 20, 300, 18];
  const parts = [];
  const showList = state.layout === 'wide' || state.active === null;
  if (showList) {
    const rows = state.chats.map((c, i) => {
      const label = `${c.title} ${c.preview} ${c.time}`;
      return node('DataItem', label, r(), { onClick: () => { state.active = i; } }, [
        node('DataItem', label, r(), {}, [
          node('Group', '', r(), {}, [
            node('DataItem', `${c.title} ${c.time}`, r()),
            node('Group', '', r(), {}, [node('Image', 'x', r())]),
            node('DataItem', c.preview, r(), {}, [node('Group', 'part one', r()), node('Group', 'part two', r())]),
          ]),
        ]),
      ]);
    });
    parts.push(node('DataGrid', 'Sohbet listesi', r(), {}, rows));
  }
  if (state.active !== null) {
    parts.push(node('Group', '', r(), {}, [node('Text', state.chats[state.active].title, r())])); // conversation header
    if (state.messages) {
      parts.push(node('Group', 'Mesaj listesi', r(), {}, state.messages.map((m) => node('DataItem', m, r()))));
    }
  }
  parts.push(node('Edit', 'Ara veya yeni sohbet başlat', r(), { value: '' }));
  return node('Pane', 'WhatsApp', bounds, {}, [node('Document', 'WhatsApp', r(), {}, [node('Group', '', r(), {}, parts)])]);
}

class FakeDesktop {
  constructor() {
    this.windows = new Map();
    this.fg = null;
    this.calls = [];
    this.acts = [];
    this.idTable = new Map();
    this.nextId = 1;
    this.nextHandle = 3000;
    this.silent = new Set();
    this.activateNoop = false;
    this.requireForeground = false;
    this.clickFails = false;
    this.state = { chats: [], active: null, layout: 'wide', messages: null };
    this.launchers = {
      'whatsapp:': (d) => { d.installWhatsApp(); return fail('SystemError'); }, // launcher stub: reports failure although it worked
    };
  }
  installWhatsApp({ shell = true, count = 1 } = {}) {
    if (shell) this.addWindow('WhatsApp', 'WhatsApp.Root', null);
    for (let i = 0; i < count; i += 1) {
      const w = this.addWindow('(2) WhatsApp', 'msedgewebview2', this.state);
      this.fg = w.handle;
    }
  }
  addWindow(title, processName, state) {
    const handle = String(this.nextHandle++);
    const w = { handle, title, processName, pid: 9000 + this.windows.size, bounds: [1, 1, 958, 1018], state };
    this.windows.set(handle, w);
    return w;
  }
  webview() { return [...this.windows.values()].find((w) => w.processName === 'msedgewebview2'); }
  callsTo(tool, action) { return this.calls.filter((c) => c.name === tool && (action === undefined || c.args.action === action)); }

  snapshotTree(win, content) {
    let count = 0;
    this.idTable = new Map();
    const convert = (nd) => {
      const kids = nd.children.map(convert);
      const id = String(this.nextId++);
      this.idTable.set(id, { node: nd, window: win });
      const [x, y, w, h] = nd.rect;
      const out = { id, name: nd.name, type: nd.type, click: [Math.round((x + w / 2) * SCALE), Math.round((y + h / 2) * SCALE), 0], enabled: nd.enabled };
      if (nd.value !== undefined) out.value = nd.value;
      if (kids.length) out.children = kids;
      count += 1;
      return out;
    };
    const full = whatsappTree(win.state, win.bounds);
    const tree = content ? full : node('Pane', 'WhatsApp', win.bounds, {}, [node('Document', 'WhatsApp', [10, 10, 10, 10], {}, [node('Group', '', [10, 10, 10, 10])])]);
    return { tree: [convert(tree)], elementCount: count };
  }

  handle(name, args) {
    if (name === 'app') return this.launchers[args.programPath]?.(this, args) ?? fail('WindowNotFound');
    if (name === 'ui_snapshot') {
      const win = this.windows.get(args.windowHandle);
      if (!win || !win.state) return errType('internal_error', 'GetTree failed: Operation failed unexpectedly. (HRESULT: 0x80004005)');
      if (this.requireForeground && this.fg !== win.handle) return errType('internal_error', 'GetTree failed: Operation failed unexpectedly. (HRESULT: 0x80004005)');
      return ok({ action: 'get_tree', kind: 'full', ...this.snapshotTree(win, typeof args.controlTypeFilter === 'string') });
    }
    if (name === 'ui_click') {
      const entry = this.idTable.get(args.elementId);
      if (!entry) return errType('element_not_found');
      if (this.clickFails) return errType('pattern_not_supported', 'Element cannot be clicked: semantic pattern unavailable and no clickable point');
      this.acts.push({ kind: 'click', window: entry.window.handle, name: entry.node.name });
      entry.node.onClick?.();
      return ok({ action: 'click', items: [{ id: args.elementId, name: entry.node.name, type: entry.node.type, click: [1, 2, 0], enabled: true }] });
    }
    assert.equal(name, 'window_management', `unexpected backend tool ${name}`);
    switch (args.action) {
      case 'list': return ok({ windows: [...this.windows.values()].map((w) => ({ handle: w.handle, title: w.title, processName: w.processName, monitorIndex: 0 })) });
      case 'get_foreground': return this.fg && this.windows.has(this.fg) ? ok({ window: pub(this.windows.get(this.fg)) }) : ok({ window: null });
      case 'get_state': return this.windows.has(args.handle) ? ok({ window: pub(this.windows.get(args.handle)) }) : fail('WindowNotFound');
      case 'activate':
        if (!this.windows.has(args.handle)) return fail('WindowNotFound');
        if (!this.activateNoop) this.fg = args.handle;
        return ok({});
      case 'close': this.windows.delete(args.handle); return ok({});
      default: return fail('UnsupportedAction');
    }
  }
}

class DesktopTransport {
  constructor(desktop) { this.desktop = desktop; this.dead = false; }
  send(raw) {
    if (this.dead) throw new Error('pipe closed');
    const msg = JSON.parse(raw);
    if (msg.id === undefined) return;
    let reply;
    if (msg.method === 'initialize') reply = { result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake' }, capabilities: {} } };
    else if (msg.method === 'tools/list') reply = { result: { tools: ['window_management', 'app', 'ui_snapshot', 'ui_click', 'ui_type', 'keyboard_control'].map((n) => ({ name: n, description: n })) } };
    else if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      this.desktop.calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
      if (this.desktop.silent.has(name)) return;
      reply = { result: this.desktop.handle(name, args) };
    } else reply = { error: { code: -32601, message: 'nope' } };
    setImmediate(() => this.lineHandler && this.lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })));
  }
  onMessageLine(h) { this.lineHandler = h; }
  onExit(h) { this.exitHandler = h; }
  onOversizedFrame() {}
  async close() { this.dead = true; }
  crash() { this.dead = true; this.exitHandler({ code: 1, signal: null }); }
}

const CHATS = [
  { title: 'Test Contact Alpha', preview: 'synthetic preview one', time: '12:30' },
  { title: 'Test Contact Beta', preview: 'synthetic preview two', time: '11:05' },
  { title: 'Test Group Gamma', preview: 'synthetic preview three', time: 'Dün' },
];

/**
 * Synthetic direct-UIA conversation (the production message source). Each message string may end in a
 * time token ("text 12:01"): it becomes an incoming-style row [body Group > Text][time Group > Text];
 * strings without a time become rows with text only (separators, never reported as messages).
 * `null` => a WhatsApp window with no conversation rows at all.
 */
function uiaReaderFor(messages) {
  const nodes = [];
  const add = (role, name, depth, parent) => { nodes.push({ role, name, depth, parent, rect: null }); return nodes.length - 1; };
  const root = add('Window', 'WhatsApp', 0, -1);
  const container = add('Group', '', 1, root);
  for (const m of messages ?? []) {
    const wrapper = add('Group', '', 2, container);
    const row = add('DataItem', '', 3, wrapper);
    const bubble = add('Group', '', 4, row);
    const { text, timeText } = splitTimeToken(m);
    if (text.trim()) add('Text', text, 6, add('Group', '', 5, bubble));
    if (timeText) add('Text', timeText, 6, add('Group', '', 5, bubble));
  }
  return { readTree: async () => ({ status: 'OK', nodes: nodes.map((x) => ({ ...x })), truncated: false }) };
}

async function makeWorld({ chats = CHATS, installed = true, layout = 'wide', messages = null, bridgeOpts = {}, serviceOpts = {} } = {}) {
  const desktop = new FakeDesktop();
  desktop.state = { chats: chats.map((c) => ({ ...c })), active: null, layout, messages };
  if (installed) desktop.installWhatsApp();
  const clock = { t: 0 };
  const bridgeLogs = [];
  const logs = [];
  let transport;
  const bridge = new WindowsBackendClient({
    transportFactory: () => (transport = new DesktopTransport(desktop)),
    approvedApps: [WHATSAPP_APP],
    uiAct: true,
    uiLimits: { maxElements: 800, snapshotTimeoutMs: 200 },
    log: (l) => bridgeLogs.push(l),
    requestTimeoutMs: 500,
    connectTimeoutMs: 500,
    shutdownGraceMs: 5,
    sleep: async (ms) => { clock.t += ms; },
    now: () => clock.t,
    actionTiming: { pollIntervalMs: 250, launchResolveTimeoutMs: 1000, focusVerifyTimeoutMs: 500, closeVerifyTimeoutMs: 1000 },
    ...bridgeOpts,
  });
  await bridge.connect();
  const service = new WhatsAppReadService(bridge, { log: (l) => logs.push(l), sleep: async () => {}, verifyAttempts: 2, verifyIntervalMs: 1, wakeDelayMs: 1, conversationReader: uiaReaderFor(messages), ...serviceOpts });
  return { desktop, bridge, service, logs, bridgeLogs, transport: () => transport };
}

// ------------------------------------------------------------------ target

test('WhatsApp target is required: absent, unproven identity, and ambiguous windows all fail honestly', async () => {
  const missing = await makeWorld({ installed: false });
  missing.desktop.launchers['whatsapp:'] = () => fail('SystemError'); // launch produces no window
  assert.deepEqual(await missing.service.ensureWhatsAppTarget(), { status: 'NOT_AVAILABLE' });
  assert.equal((await missing.service.listVisibleChats()).status, 'NOT_AVAILABLE');
  assert.equal((await missing.service.openChat('wa_chat_0123456789abcdef')).status, 'STALE_CHAT');

  const noShell = await makeWorld({ installed: false });
  noShell.desktop.addWindow('(1) WhatsApp', 'msedgewebview2', noShell.desktop.state); // a look-alike WebView2 window, no WhatsApp shell
  assert.deepEqual(await noShell.service.ensureWhatsAppTarget(), { status: 'NOT_WHATSAPP' });

  const two = await makeWorld({ installed: false });
  two.desktop.installWhatsApp({ count: 2 });
  assert.deepEqual(await two.service.ensureWhatsAppTarget(), { status: 'AMBIGUOUS_TARGET', candidates: 2 });
  assert.equal(two.desktop.callsTo('ui_snapshot').length, 0, 'never observed an unproven target');
});

test('WhatsApp is opened through the trusted registry when it is not running (launcher stub failure is not trusted)', async () => {
  const w = await makeWorld({ installed: false });
  assert.equal(w.desktop.callsTo('app').length, 0);
  assert.deepEqual(await w.service.ensureWhatsAppTarget(), { status: 'READY' });
  const launch = w.desktop.callsTo('app')[0].args;
  assert.equal(launch.programPath, 'whatsapp:');
  assert.deepEqual(Object.keys(launch).sort(), ['programPath', 'timeoutMs', 'waitForWindow']);
  assert.equal((await w.service.listVisibleChats()).status, 'OK');
});

test('an already-open WhatsApp is adopted without launching anything', async () => {
  const w = await makeWorld();
  assert.deepEqual(await w.service.ensureWhatsAppTarget(), { status: 'READY' });
  assert.equal(w.desktop.callsTo('app').length, 0);
});

// ------------------------------------------------------------------ content view

test('the target uses the fixed role-filtered content view; a default-view app would only see the stub', async () => {
  const w = await makeWorld();
  assert.equal((await w.service.listVisibleChats()).status, 'OK');
  const call = w.desktop.callsTo('ui_snapshot')[0].args;
  assert.equal(call.maxDepth, 20);
  assert.equal(call.mode, 'full');
  assert.match(call.controlTypeFilter, /^Document,Group,Text,Button,Edit,Tab,TabItem,DataGrid,DataItem,/);
  assert.deepEqual(Object.keys(call).sort(), ['controlTypeFilter', 'maxDepth', 'mode', 'windowHandle']);

  const stub = await makeWorld({ bridgeOpts: { approvedApps: [{ ...WHATSAPP_APP, uiView: 'default' }] } });
  assert.deepEqual(await stub.service.listVisibleChats(), { status: 'CHAT_LIST_NOT_VISIBLE' }, 'the default view shows only the stub');
  assert.ok(!('controlTypeFilter' in stub.desktop.callsTo('ui_snapshot')[0].args));
  assert.throws(() => new AppRegistry([{ ...WHATSAPP_APP, uiView: 'everything' }]), (e) => e.code === 'INVALID_INPUT');
});

test('WhatsApp is only readable while active: a background snapshot failure focuses the exact window and retries once', async () => {
  const w = await makeWorld();
  const other = w.desktop.addWindow('Some other window', 'other', null);
  w.desktop.fg = other.handle;
  w.desktop.requireForeground = true;
  w.desktop.calls.length = 0;
  assert.equal((await w.service.listVisibleChats()).status, 'OK');
  const order = w.desktop.calls.map((c) => `${c.name}:${c.args.action ?? ''}`);
  assert.ok(order.indexOf('window_management:activate') > order.indexOf('ui_snapshot:'), 'activated after the failed snapshot');
  assert.equal(w.desktop.callsTo('ui_snapshot').length, 2, 'exactly one retry');
  assert.equal(w.desktop.callsTo('window_management', 'activate')[0].args.handle, w.desktop.webview().handle);

  // if focusing does not help there is no loop
  const stuck = await makeWorld();
  const o2 = stuck.desktop.addWindow('Other', 'other', null);
  stuck.desktop.fg = o2.handle; stuck.desktop.requireForeground = true; stuck.desktop.activateNoop = true;
  assert.deepEqual(await stuck.service.listVisibleChats(), { status: 'FAILED', code: 'TOOL_FAILED' });
  assert.ok(stuck.desktop.callsTo('ui_snapshot').length <= 3);
});

// ------------------------------------------------------------------ chats

test('the visible chat list is parsed: titles, time tokens, opaque refs, bounded', async () => {
  const w = await makeWorld();
  const res = await w.service.listVisibleChats();
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.chats.map((c) => [c.title, c.timeText]), [['Test Contact Alpha', '12:30'], ['Test Contact Beta', '11:05'], ['Test Group Gamma', 'Dün']]);
  for (const chat of res.chats) {
    assert.match(chat.chatRef, CHAT_REF);
    assert.deepEqual(Object.keys(chat).sort(), ['ambiguousTitle', 'chatRef', 'timeText', 'title']);
    assert.equal(chat.ambiguousTitle, false);
  }
  assert.equal(res.truncated, false);

  const many = Array.from({ length: 100 }, (_, i) => ({ title: `Test Chat ${i}`, preview: `preview ${i}`, time: '10:00' }));
  const big = await makeWorld({ chats: many });
  const bigRes = await big.service.listVisibleChats();
  assert.equal(bigRes.chats.length, MAX_VISIBLE_CHATS);
  assert.equal(bigRes.truncated, true);
});

test('chat refs are opaque, stable per chat, and never contain names, element ids or handles', async () => {
  const w = await makeWorld();
  const first = (await w.service.listVisibleChats()).chats;
  const second = (await w.service.listVisibleChats()).chats;
  assert.deepEqual(first.map((c) => c.chatRef), second.map((c) => c.chatRef), 'stable across observations');
  assert.equal(new Set(first.map((c) => c.chatRef)).size, 3);
  for (const chat of first) {
    assert.ok(!/alpha|beta|gamma|el_|win_/i.test(chat.chatRef));
  }
  const handle = w.desktop.webview().handle;
  assert.ok(!JSON.stringify(first).includes(handle));
});

test('duplicate visible names are reported as ambiguity, never resolved to a first match', async () => {
  const dup = [
    { title: 'Test Contact Alpha', preview: 'one', time: '12:30' },
    { title: 'Test Contact Alpha', preview: 'two', time: '12:31' },
    { title: 'Test Contact Beta', preview: 'three', time: '11:05' },
  ];
  const w = await makeWorld({ chats: dup });
  const list = await w.service.listVisibleChats();
  assert.deepEqual(list.chats.map((c) => c.ambiguousTitle), [true, true, false]);
  assert.deepEqual(await w.service.resolveChatByName('test contact alpha'), { status: 'AMBIGUOUS', candidates: 2 });
  const unique = await w.service.resolveChatByName('Test Contact Beta');
  assert.equal(unique.status, 'RESOLVED');
  assert.equal(unique.chat.title, 'Test Contact Beta');
  assert.deepEqual(await w.service.resolveChatByName('Nobody'), { status: 'NOT_FOUND' });
  for (const bad of ['', '   ', null, undefined, 5, {}]) assert.deepEqual(await w.service.resolveChatByName(bad), { status: 'REJECTED', code: 'INVALID_INPUT' });
  assert.equal(w.desktop.acts.length, 0, 'resolving never clicks');
});

test('forged, foreign and malformed chat refs are rejected without touching the UI', async () => {
  const w = await makeWorld();
  const [alpha] = (await w.service.listVisibleChats()).chats;
  const other = await makeWorld(); // another session
  const foreign = (await other.service.listVisibleChats()).chats[0];
  w.desktop.calls.length = 0;
  for (const forged of ['wa_chat_0000000000000000', 'wa_chat_zzzz', '', null, undefined, 4, {}, w.desktop.webview().handle, 'el_0000000000000000', foreign.chatRef]) {
    assert.deepEqual(await w.service.openChat(forged), { status: 'STALE_CHAT' });
  }
  assert.equal(w.desktop.callsTo('ui_click').length, 0);
  assert.equal(w.desktop.acts.length, 0);
  assert.match(alpha.chatRef, CHAT_REF);
});

test('stale chats are rejected: removed from the list, or changed since they were listed', async () => {
  const w = await makeWorld();
  const [alpha, beta] = (await w.service.listVisibleChats()).chats;
  w.desktop.state.chats = w.desktop.state.chats.filter((c) => c.title !== 'Test Contact Alpha'); // scrolled away / archived
  w.desktop.state.chats.find((c) => c.title === 'Test Contact Beta').preview = 'a NEW message arrived'; // row label changed
  w.desktop.acts.length = 0;
  assert.deepEqual(await w.service.openChat(alpha.chatRef), { status: 'STALE_CHAT' });
  assert.deepEqual(await w.service.openChat(beta.chatRef), { status: 'STALE_CHAT' });
  assert.equal(w.desktop.acts.length, 0);
  // once re-listed, the current rows can be opened
  const relisted = (await w.service.listVisibleChats()).chats;
  assert.equal((await w.service.openChat(relisted.find((c) => c.title === 'Test Contact Beta').chatRef)).status, 'OPENED');
});

// ------------------------------------------------------------------ open chat

test('opening a chat clicks exactly that chat\'s element after proving the window is foreground', async () => {
  const w = await makeWorld();
  const chats = (await w.service.listVisibleChats()).chats;
  const beta = chats.find((c) => c.title === 'Test Contact Beta');
  const other = w.desktop.addWindow('Unrelated', 'other', null);
  w.desktop.fg = other.handle;
  w.desktop.calls.length = 0;
  w.desktop.acts.length = 0;

  assert.deepEqual(await w.service.openChat(beta.chatRef), { status: 'OPENED', verification: 'VERIFIED' });
  assert.deepEqual(w.desktop.acts, [{ kind: 'click', window: w.desktop.webview().handle, name: 'Test Contact Beta synthetic preview two 11:05' }], 'exactly one click, on the exact row');
  const order = w.desktop.calls.map((c) => `${c.name}:${c.args.action ?? ''}`);
  assert.ok(order.indexOf('window_management:activate') < order.indexOf('ui_click:'), 'window focused before the click');
  assert.equal(w.desktop.state.active, 1);
  assert.equal(w.desktop.callsTo('ui_click').length, 1);
});

test('verification is honest: a conversation-only layout with no proof of the title is UNVERIFIED, and reads refuse it', async () => {
  const w = await makeWorld({ layout: 'narrow', messages: ['synthetic message'] });
  w.desktop.state.chats[0].title = 'Test Contact Alpha';
  const [alpha] = (await w.service.listVisibleChats()).chats;
  // make the header stop showing the title so the conversation cannot be proven
  const original = w.desktop.snapshotTree.bind(w.desktop);
  w.desktop.snapshotTree = (win, content) => {
    const out = original(win, content);
    const strip = (nd) => { nd.children?.forEach(strip); if (nd.type === 'Text' && nd.name === 'Test Contact Alpha') nd.name = ''; };
    out.tree.forEach(strip);
    return out;
  };
  assert.deepEqual(await w.service.openChat(alpha.chatRef), { status: 'OPENED', verification: 'UNVERIFIED' });
  w.desktop.state.active = null;
  const fresh = (await w.service.listVisibleChats()).chats[0];
  assert.deepEqual(await w.service.readLatestVisibleMessage(fresh.chatRef), { status: 'CONVERSATION_UNVERIFIED' });
});

test('an ambiguous chat element (identical rows) is refused: no click, no first-match fallback', async () => {
  const same = [
    { title: 'Test Contact Alpha', preview: 'identical', time: '12:30' },
    { title: 'Test Contact Alpha', preview: 'identical', time: '12:30' },
  ];
  const w = await makeWorld({ chats: same });
  const chats = (await w.service.listVisibleChats()).chats;
  assert.equal(chats.length, 2);
  for (const chat of chats) assert.deepEqual(await w.service.openChat(chat.chatRef), { status: 'AMBIGUOUS_CHAT' });
  assert.equal(w.desktop.acts.length, 0);
});

test('if the window cannot be brought to the foreground, nothing is clicked (NOT_FOREGROUND)', async () => {
  const w = await makeWorld();
  const [alpha] = (await w.service.listVisibleChats()).chats;
  const other = w.desktop.addWindow('Unrelated', 'other', null);
  w.desktop.fg = other.handle;
  w.desktop.activateNoop = true;
  assert.deepEqual(await w.service.openChat(alpha.chatRef), { status: 'NOT_FOREGROUND' });
  assert.equal(w.desktop.callsTo('ui_click').length, 0);
});

test('a click the backend cannot perform is CLICK_FAILED, with no other channel tried', async () => {
  const w = await makeWorld();
  const [alpha] = (await w.service.listVisibleChats()).chats;
  w.desktop.clickFails = true;
  w.desktop.calls.length = 0;
  assert.deepEqual(await w.service.openChat(alpha.chatRef), { status: 'FAILED', code: 'CLICK_FAILED' });
  const tools = new Set(w.desktop.calls.map((c) => c.name));
  for (const forbidden of ['keyboard_control', 'ui_type', 'mouse_control', 'clipboard', 'ui_read', 'screenshot_control']) assert.ok(!tools.has(forbidden), forbidden);
  assert.equal(w.desktop.callsTo('ui_click').length, 1, 'no retry');
});

// ------------------------------------------------------------------ messages

const MESSAGES = ['Synthetic hello 12:01', 'Synthetic reply 12:02', 'Synthetic third 12:03'];

test('the latest and recent visible messages are read through the direct UIA reader; direction stays unknown', async () => {
  const w = await makeWorld({ messages: MESSAGES });
  const [alpha] = (await w.service.listVisibleChats()).chats;
  const latest = await w.service.readLatestVisibleMessage(alpha.chatRef);
  assert.equal(latest.status, 'OK');
  assert.equal(latest.messages.length, 1);
  assert.equal(latest.messages[0].text, 'Synthetic third');
  assert.deepEqual(
    { d: latest.messages[0].direction, k: latest.messages[0].kind, t: latest.messages[0].timestampText },
    { d: 'unknown', k: 'text', t: '12:03' },
  );
  assert.match(latest.messages[0].messageRef, MSG_REF);
  assert.ok(!/synthetic|12:03/i.test(latest.messages[0].messageRef));

  const recent = await w.service.readRecentVisibleMessages(2);
  assert.deepEqual(recent.messages.map((m) => m.text), ['Synthetic reply', 'Synthetic third']);
  assert.equal(recent.truncated, true);
  assert.deepEqual(Object.keys(recent.messages[0]).sort(), ['direction', 'kind', 'messageRef', 'text', 'timestampText']);
});

test('recent messages obey the hard limit and reject nonsense limits', async () => {
  const many = Array.from({ length: 50 }, (_, i) => `Synthetic message ${i} 10:${String(i).padStart(2, '0')}`);
  const w = await makeWorld({ messages: many });
  const [alpha] = (await w.service.listVisibleChats()).chats;
  await w.service.openChat(alpha.chatRef);
  const res = await w.service.readRecentVisibleMessages(1000);
  assert.equal(res.messages.length, MAX_RECENT_MESSAGES);
  assert.equal(res.messages.at(-1).text, 'Synthetic message 49');
  assert.equal(res.messages[0].text, 'Synthetic message 30');
  assert.equal(res.truncated, true);
  for (const bad of [0, -1, 1.5, '5', null, undefined, NaN]) assert.deepEqual(await w.service.readRecentVisibleMessages(bad), { status: 'REJECTED', code: 'INVALID_INPUT' });
  assert.equal(w.desktop.callsTo('ui_click').length, 1, 'only the explicit chat open clicked: no scrolling or history loading');
  assert.ok(w.desktop.callsTo('window_management', 'activate').length <= 1, 'only the single pre-click focus');
});

test('rows without a time token are never reported as messages; an empty conversation is not recognized', async () => {
  const w = await makeWorld({ messages: ['', 'no time here', '   ', 'has time 09:41'] });
  const res = await w.service.readRecentVisibleMessages(10);
  assert.deepEqual(res.messages.map((m) => [m.text, m.timestampText]), [['has time', '09:41']]);
  assert.ok(res.messages.every((m) => m.direction === 'unknown'));

  const empty = await makeWorld({ messages: [] });
  assert.deepEqual(await empty.service.readRecentVisibleMessages(5), { status: 'MESSAGES_NOT_RECOGNIZED' });
});

test('when the message area is not recognized the service says so instead of guessing', async () => {
  const w = await makeWorld({ messages: null });
  const [alpha] = (await w.service.listVisibleChats()).chats;
  await w.service.openChat(alpha.chatRef);
  assert.deepEqual(await w.service.readRecentVisibleMessages(5), { status: 'MESSAGES_NOT_RECOGNIZED' });
  assert.deepEqual(await w.service.readLatestVisibleMessage(), { status: 'MESSAGES_NOT_RECOGNIZED' });
});

test('no snapshot fallback: without the UIA reader, reads fail closed before any click or snapshot', async () => {
  const w = await makeWorld({ messages: MESSAGES, serviceOpts: { conversationReader: undefined } });
  const [alpha] = (await w.service.listVisibleChats()).chats;
  w.desktop.calls.length = 0;
  assert.deepEqual(await w.service.readRecentVisibleMessages(5), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
  assert.deepEqual(await w.service.readLatestVisibleMessage(alpha.chatRef), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
  assert.equal(w.desktop.calls.length, 0, 'no snapshot, focus or click happened');
  const service = fs.readFileSync(path.join(ROOT, 'electron/whatsapp/whatsappReadService.ts'), 'utf8');
  assert.ok(!/parseMessageRows|messageRefFor/.test(service), 'the snapshot message parser is not used in production');
});

// ------------------------------------------------------------------ privacy

test('WhatsApp content never reaches any log: service logs and bridge logs carry metadata only', async () => {
  const secretTitle = 'Test Contact ZZQ-SECRET-NAME';
  const secretText = 'ZZQ-SECRET-MESSAGE-BODY';
  const w = await makeWorld({ chats: [{ title: secretTitle, preview: 'ZZQ-SECRET-PREVIEW', time: '08:08' }, ...CHATS], messages: [`${secretText} 08:09`] });
  const list = await w.service.listVisibleChats();
  const secret = list.chats.find((c) => c.title === secretTitle);
  await w.service.resolveChatByName(secretTitle);
  await w.service.openChat(secret.chatRef);
  await w.service.readLatestVisibleMessage();
  await w.service.readRecentVisibleMessages(5, secret.chatRef);
  await w.service.openChat('wa_chat_ffffffffffffffff');
  w.desktop.silent.add('ui_snapshot');
  await w.service.listVisibleChats();

  const everything = JSON.stringify({ svc: w.logs, bridge: w.bridgeLogs });
  assert.ok(!/ZZQ-SECRET|Test Contact|Test Group|synthetic preview|08:0/i.test(everything), 'no names, previews, text or times in logs');
  assert.ok(w.logs.length > 0 && w.logs.every((l) => l.startsWith('[WHATSAPP] ')));
  assert.ok(w.logs.some((l) => /chats count=\d+/.test(l)) && w.logs.some((l) => /messages count=\d+/.test(l)));
  // and the content IS available to the local caller
  assert.equal(secret.title, secretTitle);
});

test('the inspect summary is content-free: roles, counts, masks and allowlisted generic labels only', async () => {
  const marker = 'ZZQ-PRIVATE-9';
  const w = await makeWorld({ chats: [{ title: `Contact ${marker}`, preview: `secret preview ${marker}`, time: '12:30' }, ...CHATS], messages: [`Message ${marker} 12:31`] });
  const [first] = (await w.service.listVisibleChats()).chats;
  await w.service.openChat(first.chatRef);
  const snap = await w.bridge.getUiSnapshot((await (async () => { const r = await w.bridge.resolveApplicationWindow('whatsapp'); return r.target.targetId; })()));
  assert.equal(snap.status, 'OK');
  const lines = formatSummary(summarizeTree(snap.snapshot.elements, snap.snapshot.truncated));
  const printed = lines.join('\n');
  assert.ok(!printed.includes(marker) && !/Test Contact|Test Group|synthetic|Synthetic/.test(printed), 'no synthetic names or text');
  assert.ok(/chat list: visible=true rows=4/.test(printed));
  assert.ok(/message area: recognized=true rows=1/.test(printed));
  assert.ok(printed.includes('Sohbet listesi'), 'generic labels are allowed');

  assert.equal(maskText('Ali Veli: merhaba 12:30, "ok" 3x'), 'A_:_a_9:9,_"a"_9a');
  assert.deepEqual(splitTimeToken('Some title 12:30'), { text: 'Some title', timeText: '12:30' });
  assert.deepEqual(splitTimeToken('Some title Dün'), { text: 'Some title', timeText: 'Dün' });
  assert.deepEqual(splitTimeToken('Just words'), { text: 'Just words', timeText: null });
});

// ------------------------------------------------------------------ read-only by construction

test('there are no send, type, key, close or generic-call APIs on the service or its bridge port', async () => {
  const methods = Object.getOwnPropertyNames(WhatsAppReadService.prototype).filter((n) => n !== 'constructor').sort();
  // v0.5.3 adds two READ-ONLY accessors used by the (separate, Action-Engine-gated) write skill
  assert.deepEqual(methods, ['activeTargetId', 'chatTitle', 'ensureWhatsAppTarget', 'listVisibleChats', 'openChat', 'readLatestVisibleMessage', 'readRecentVisibleMessages', 'resolveChatByName']);
  const w = await makeWorld();
  for (const forbidden of ['send', 'sendMessage', 'type', 'typeMessage', 'draft', 'pressKey', 'click', 'callTool', 'request', 'closeChat', 'attach']) assert.equal(w.service[forbidden], undefined, forbidden);

  // a bridge that would blow up on any typing/keyboard/close call proves the service never makes one
  const guarded = {
    resolveApplicationWindow: (...a) => w.bridge.resolveApplicationWindow(...a),
    openApplication: (...a) => w.bridge.openApplication(...a),
    listWindows: (...a) => w.bridge.listWindows(...a),
    getUiSnapshot: (...a) => w.bridge.getUiSnapshot(...a),
    focusWindow: (...a) => w.bridge.focusWindow(...a),
    clickUiElement: (...a) => w.bridge.clickUiElement(...a),
    typeIntoUiElement: () => { throw new Error('typing must never be called'); },
    sendUiKey: () => { throw new Error('keys must never be sent'); },
    closeWindow: () => { throw new Error('close must never be called'); },
  };
  const svc = new WhatsAppReadService(guarded, { log: () => {}, sleep: async () => {}, verifyAttempts: 1, verifyIntervalMs: 1, wakeDelayMs: 1 });
  const [alpha] = (await svc.listVisibleChats()).chats;
  await svc.openChat(alpha.chatRef);
  await svc.readRecentVisibleMessages(5);
  const usedTools = new Set(w.desktop.calls.map((c) => c.name));
  for (const tool of ['ui_type', 'keyboard_control', 'mouse_control', 'clipboard', 'ui_read', 'ui_find', 'screenshot_control', 'process']) assert.ok(!usedTools.has(tool), tool);
  assert.ok([...usedTools].every((t) => ['window_management', 'app', 'ui_snapshot', 'ui_click'].includes(t)));
});

test('static: WhatsApp code has no clipboard, OCR, screenshot, keyboard, typing, DOM or storage access', () => {
  const dir = path.join(ROOT, 'electron/whatsapp');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const file of fs.readdirSync(dir)) {
    let code = strip(fs.readFileSync(path.join(dir, file), 'utf8'));
    // v0.5.3: ONLY the write skill may type (keyboard path) and use Action Engine types; its own
    // stricter guards live in whatsappWrite.test.cjs
    if (file === 'whatsappWriteService.ts') code = code.replace(/KeyboardTypeIntoUiElementResult|typeIntoUiElementByKeyboard/g, '').replace(/from '\.\.\/actions\/actionTypes'/g, '');
    assert.ok(!/typeIntoUiElement|sendUiKey|closeWindow|readFileSync|writeFile|localStorage|clipboard|screenshot|ocr\b|devtools|executeJavaScript|cookie|(session|auth|access|api)[_-]?token/i.test(code.replace(/no clipboard[^\n]*/gi, '')), `${file} touches a forbidden capability`);
    assert.ok(!/from ['"]electron['"]|require\(['"]electron['"]\)/.test(code), `${file} must not import electron`);
    assert.ok(!/from ['"]\.\.\/(actions|geminiLiveService|actionTools|main|preload|memory|brain)/.test(code), `${file} imports a forbidden layer`);
  }
});

test('WhatsApp is not wired into Gemini, the Action Engine, main or the renderer', () => {
  for (const file of ['electron/geminiLiveService.ts', 'electron/actionTools.ts', 'electron/main.ts', 'electron/preload.ts']) {
    assert.ok(!/whatsapp/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} must not reference WhatsApp`);
  }
  const { ACTION_TOOLS } = require('../dist-electron/electron/actionTools.js');
  assert.ok(!/whatsapp/i.test(JSON.stringify(ACTION_TOOLS)));
  const runtime = createWhatsAppReadRuntime({ bridge: { allowDevFallback: false, env: {} } });
  assert.ok(runtime.service instanceof WhatsAppReadService);
  assert.deepEqual(Object.keys(runtime).sort(), ['bridge', 'connect', 'disconnect', 'service']);
});

// ------------------------------------------------------------------ resilience

test('a backend timeout is a FAILED result, never a throw, and the service recovers', async () => {
  const w = await makeWorld({ bridgeOpts: { requestTimeoutMs: 40, uiLimits: { maxElements: 800, snapshotTimeoutMs: 40 } } });
  w.desktop.silent.add('ui_snapshot');
  assert.deepEqual(await w.service.listVisibleChats(), { status: 'FAILED', code: 'TIMEOUT' });
  // messages do not travel through the bridge: a bridge timeout cannot affect them
  assert.deepEqual(await w.service.readRecentVisibleMessages(3), { status: 'MESSAGES_NOT_RECOGNIZED' });
  assert.deepEqual(await w.service.openChat('wa_chat_0123456789abcdef'), { status: 'STALE_CHAT' });
  w.desktop.silent.clear();
  assert.equal((await w.service.listVisibleChats()).status, 'OK');
});

test('a backend crash never throws: FAILED results, then NOT_CONNECTED', async () => {
  const w = await makeWorld();
  const [alpha] = (await w.service.listVisibleChats()).chats;
  w.transport().crash();
  const results = [await w.service.listVisibleChats(), await w.service.openChat(alpha.chatRef), await w.service.readLatestVisibleMessage(), await w.service.ensureWhatsAppTarget()];
  for (const r of results) assert.ok(['FAILED', 'STALE_CHAT', 'MESSAGES_NOT_RECOGNIZED'].includes(r.status) || r.status === 'READY', JSON.stringify(r));
  assert.deepEqual(await w.service.listVisibleChats(), { status: 'FAILED', code: 'NOT_CONNECTED' });
});

test('WhatsApp closing mid-session invalidates the target and the service resolves again', async () => {
  const w = await makeWorld();
  const [alpha] = (await w.service.listVisibleChats()).chats;
  for (const win of [...w.desktop.windows.values()]) w.desktop.windows.delete(win.handle);
  w.desktop.launchers['whatsapp:'] = () => fail('SystemError'); // relaunch produces no window
  assert.deepEqual(await w.service.listVisibleChats(), { status: 'NOT_AVAILABLE' });
  assert.deepEqual(await w.service.openChat(alpha.chatRef), { status: 'NOT_AVAILABLE' });
  w.desktop.installWhatsApp();
  assert.equal((await w.service.listVisibleChats()).status, 'OK');
});
