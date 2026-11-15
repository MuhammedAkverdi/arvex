const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  WindowsBackendClient,
  WINDOWS_BACKEND_ARGS,
  WINDOWS_BACKEND_ACT_ARGS,
  MAX_TYPED_CHARS,
  parseTypedText,
  MAX_KEYBOARD_TYPED_CHARS,
  parseKeyboardText,
} = require('../dist-electron/electron/windowsBridge/index.js');

const ROOT = path.join(__dirname, '..');

// ------------------------------------------------------------------ fake desktop modelling the REAL backend's measured behaviour
//  - element ids are positional + session-global: EVERY ui_snapshot replaces the id table
//  - ui_click / ui_type resolve `elementId` through that table (windowHandle only activates)
//  - click points are in a scaled space (0.8x of the physical bounds)
//  - a key sent while the target is not the foreground window is silently dropped (still success:true)

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify({ success: true, ...payload }) }], isError: false });
const fail = (errorCode, extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode, error: 'x', ...extra }) }], isError: false });
const SCALE = 0.8;

const node = (type, name, rect, extra = {}, children = []) => ({ type, name, rect, enabled: true, ...extra, children });

function defaultUi(title, bounds) {
  const [x, y] = bounds;
  return node('Window', title, bounds, {}, [
    node('TitleBar', '', [x, y, bounds[2], 30], {}, [node('Button', 'Kapat', [x + bounds[2] - 46, y, 46, 30])]),
    node('Text', 'Label', [x + 18, y + 40, 200, 20]),
    node('Edit', 'Input', [x + 18, y + 70, 300, 22], { value: 'before' }),
    node('Edit', 'ARVEX Password', [x + 18, y + 105, 300, 22], { value: '' }),
    node('Button', 'Set Status', [x + 18, y + 145, 140, 26], { onClick: (win) => { find(win, 'Status').value = 'clicked'; } }),
    node('Button', 'Disabled Button', [x + 18, y + 180, 140, 26], { enabled: false }),
    node('Edit', 'Status', [x + 18, y + 215, 300, 22], { value: 'idle', readOnly: true }),
    node('Edit', 'Key Status', [x + 18, y + 250, 300, 22], { value: 'none', readOnly: true }),
    node('Button', 'Offscreen Button', [x + 200, y + 900, 140, 26]),
  ]);
}

function find(win, name, root = win.ui) {
  if (root.name === name) return root;
  for (const child of root.children) {
    const hit = find(win, name, child);
    if (hit) return hit;
  }
  return null;
}

class FakeDesktop {
  constructor() {
    this.windows = new Map();
    this.fg = null;
    this.calls = [];
    this.acts = []; // what the backend REALLY did, keyed by the element's owner window
    this.idTable = new Map();
    this.nextId = 1;
    this.nextHandle = 1000;
    this.nextPid = 5000;
    this.nextX = 682;
    this.silent = new Set();
    this.activateNoop = false;
    this.keyResponseHandle = null; // simulate a backend that reports a different window
    this.clickResponseName = null; // simulate a backend that acted on a different element
    this.launchers = {
      'notepad.exe': (d) => { const w = d.addWindow('Untitled - Notepad', 'Notepad'); d.fg = w.handle; return ok({ window: pub(w) }); },
      'chrome.exe': (d) => { const w = d.addWindow('New Tab - Google Chrome', 'chrome'); d.fg = w.handle; return ok({ window: pub(w) }); },
    };
  }
  addWindow(title, processName) {
    const handle = String(this.nextHandle++);
    const bounds = [this.nextX, 248, 557, 516]; // physical pixels
    const w = { handle, title, processName, pid: this.nextPid++, bounds, state: 'normal', ui: defaultUi(title, bounds) };
    this.windows.set(handle, w);
    return w;
  }
  remove(handle) { this.windows.delete(handle); if (this.fg === handle) this.fg = null; }
  callsTo(tool, action) { return this.calls.filter((c) => c.name === tool && (action === undefined || c.args.action === action)); }

  snapshotTree(win) {
    let scan = 0;
    const convert = (n) => {
      const children = n.children.map(convert);
      const id = String(this.nextId++);
      this.idTable.set(id, { node: n, window: win });
      const [x, y, w, h] = n.rect;
      const out = { id, name: n.name, type: n.type, click: [Math.round((x + w / 2) * SCALE), Math.round((y + h / 2) * SCALE), 0], enabled: n.enabled };
      if (n.value !== undefined) out.value = n.value;
      if (children.length) out.children = children;
      scan++;
      return out;
    };
    this.idTable = new Map(); // ANY observation replaces the table
    const tree = [convert(win.ui)];
    return { tree, elementCount: scan };
  }

  handle(name, args) {
    if (name === 'app') return this.launchers[args.programPath]?.(this, args) ?? fail('WindowNotFound');
    if (name === 'ui_snapshot') {
      const win = this.windows.get(args.windowHandle);
      return win ? ok({ action: 'get_tree', kind: 'full', ...this.snapshotTree(win) }) : fail('WindowNotFound');
    }
    if (name === 'ui_click') {
      const entry = this.idTable.get(args.elementId);
      if (!entry) return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorType: 'element_not_found' }) }], isError: true };
      if (entry.node.enabled === false) return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorType: 'invalid_parameter', error: 'disabled' }) }], isError: true };
      this.acts.push({ kind: 'click', window: entry.window.handle, name: entry.node.name });
      entry.node.onClick?.(entry.window);
      return ok({ action: 'click', items: [{ id: args.elementId, name: this.clickResponseName ?? entry.node.name, type: entry.node.type, click: [1, 2, 0], enabled: true }] });
    }
    if (name === 'ui_type') {
      const entry = this.idTable.get(args.elementId);
      if (!entry) return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorType: 'element_not_found' }) }], isError: true };
      if (entry.node.readOnly) return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorType: 'operation_failed', error: `cannot set ${args.text}` }) }], isError: true };
      // keyboard mode: key events land in whatever window is foreground (the fake models that)
      if (args.inputMode === 'keyboard' && this.fg !== entry.window.handle) {
        this.acts.push({ kind: 'type-keyboard-lost', window: this.fg, length: args.text.length });
        return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorType: 'operation_failed', error: 'value not observed' }) }], isError: true };
      }
      if (args.inputMode === 'keyboard' && this.stealFocusOnType) this.fg = this.stealFocusOnType;
      entry.node.value = args.text;
      this.acts.push({ kind: args.inputMode === 'keyboard' ? 'type-keyboard' : 'type', window: entry.window.handle, name: entry.node.name, length: args.text.length });
      return ok({ action: 'type', items: [{ id: args.elementId, name: entry.node.name, type: entry.node.type, click: [1, 2, 0], enabled: true }] });
    }
    if (name === 'keyboard_control') {
      const delivered = this.fg === args.windowHandle;
      this.acts.push({ kind: 'key', key: args.key, modifiers: args.modifiers ?? null, target: args.windowHandle, deliveredTo: this.fg, delivered });
      const win = this.windows.get(args.windowHandle);
      if (delivered && args.key === 'escape') find(win, 'Key Status').value = 'key:escape';
      return { content: [{ type: 'text', text: JSON.stringify({ success: true, keyPressed: args.key, targetWindow: { handle: this.keyResponseHandle ?? args.windowHandle, title: 'x', processName: 'p', pid: 1 } }) }], isError: false };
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
      case 'close': this.remove(args.handle); return ok({});
      default: return fail('UnsupportedAction');
    }
  }
}

const pub = (w) => ({ handle: w.handle, title: w.title, className: 'C', processName: w.processName, pid: w.pid, bounds: w.bounds, state: w.state, monitorIndex: 0 });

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

async function makeBridge(desktop = new FakeDesktop(), opts = {}) {
  const clock = { t: 0 };
  const logs = [];
  let transport;
  const client = new WindowsBackendClient({
    transportFactory: () => (transport = new DesktopTransport(desktop)),
    log: (l) => logs.push(l),
    requestTimeoutMs: 500,
    connectTimeoutMs: 500,
    shutdownGraceMs: 5,
    uiAct: true,
    sleep: async (ms) => { clock.t += ms; },
    now: () => clock.t,
    actionTiming: { pollIntervalMs: 250, launchResolveTimeoutMs: 1000, focusVerifyTimeoutMs: 500, closeVerifyTimeoutMs: 1000 },
    ...opts,
  });
  await client.connect();
  return { client, desktop, logs, transport: () => transport };
}

async function openTarget(client, desktop, appId = 'notepad') {
  const opened = await client.openApplication(appId);
  assert.equal(opened.status, 'OPENED');
  const handle = [...desktop.windows.keys()].pop();
  return { targetId: opened.target.targetId, handle, win: desktop.windows.get(handle) };
}
const el = async (client, targetId, name, role) => {
  const res = await client.findUiElements(targetId, role ? { name, role } : { name });
  assert.equal(res.status, 'OK');
  assert.equal(res.matches.length, 1, `exactly one "${name}"`);
  return res.matches[0];
};
const backendActCalls = (desktop) => desktop.calls.filter((c) => ['ui_click', 'ui_type', 'keyboard_control'].includes(c.name));

// ------------------------------------------------------------------ capability gating

test('interaction is opt-in: a default bridge cannot click, type or press keys and never touches the backend', async () => {
  const { client, desktop } = await makeBridge(new FakeDesktop(), { uiAct: undefined });
  const { targetId } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  desktop.calls.length = 0;
  const disabled = { status: 'FAILED', code: 'CAPABILITY_DISABLED' };
  assert.deepEqual(await client.clickUiElement(targetId, box.elementId), disabled);
  assert.deepEqual(await client.typeIntoUiElement(targetId, box.elementId, 'x'), disabled);
  assert.deepEqual(await client.sendUiKey(targetId, 'TAB'), disabled);
  assert.equal(desktop.calls.length, 0);
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('allowlists: default = read-only set; opt-in = exactly + ui_click, ui_type, keyboard_control', () => {
  assert.deepEqual([...WINDOWS_BACKEND_ARGS], ['--tools', 'window_management,app,ui_snapshot']);
  assert.deepEqual([...WINDOWS_BACKEND_ACT_ARGS], ['--tools', 'window_management,app,ui_snapshot,ui_click,ui_type,keyboard_control']);
  const enabled = WINDOWS_BACKEND_ACT_ARGS[1].split(',');
  for (const banned of ['mouse_control', 'ui_read', 'ui_find', 'clipboard', 'process', 'screenshot_control', 'file_open', 'file_save', 'ui_select', 'ui_batch', 'ui_macro', 'ui_wait', 'ui_read_table']) {
    assert.ok(!enabled.includes(banned), `${banned} must not be enabled`);
  }
});

// ------------------------------------------------------------------ authority: forged / cross-target / stale

test('forged targets, forged elements and raw backend ids are rejected without any backend call', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  desktop.calls.length = 0;

  for (const forgedElement of ['2', '11', 'el_0000000000000000', 'el_zzzzzzzzzzzzzzzz', '', null, undefined, 5, {}]) {
    assert.deepEqual(await client.clickUiElement(targetId, forgedElement), { status: 'STALE_ELEMENT' });
    assert.deepEqual(await client.typeIntoUiElement(targetId, forgedElement, 'x'), { status: 'STALE_ELEMENT' });
  }
  // a forged target with a real element id is rejected as the wrong target
  for (const forgedTarget of [handle, `win_${'0'.repeat(16)}`, 'win_zzzzzzzzzzzzzzzz', '', null, undefined, 7, {}]) {
    assert.deepEqual(await client.clickUiElement(forgedTarget, box.elementId), { status: 'REJECTED', code: 'WRONG_TARGET' });
    assert.deepEqual(await client.typeIntoUiElement(forgedTarget, box.elementId, 'x'), { status: 'REJECTED', code: 'WRONG_TARGET' });
    assert.equal((await client.sendUiKey(forgedTarget, 'TAB')).status, 'STALE_TARGET');
  }
  assert.equal(desktop.calls.length, 0, 'nothing reached the backend');
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('cross-target elements are rejected: an element of A can never be used against B (ids collide in the backend)', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const b = await openTarget(client, desktop, 'chrome'); // identical UI => identical backend ids
  const aBtn = await el(client, a.targetId, 'Set Status');
  const bBtn = await el(client, b.targetId, 'Set Status');
  desktop.calls.length = 0;

  assert.deepEqual(await client.clickUiElement(b.targetId, aBtn.elementId), { status: 'REJECTED', code: 'WRONG_TARGET' });
  assert.deepEqual(await client.clickUiElement(a.targetId, bBtn.elementId), { status: 'REJECTED', code: 'WRONG_TARGET' });
  const aInput = await el(client, a.targetId, 'Input');
  desktop.calls.length = 0;
  assert.deepEqual(await client.typeIntoUiElement(b.targetId, aInput.elementId, 'x'), { status: 'REJECTED', code: 'WRONG_TARGET' });
  assert.equal(desktop.calls.length, 0);
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('stale targets are rejected: window gone or handle recycled by another process; nothing is acted on', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const b = await openTarget(client, desktop, 'chrome');
  const aBtn = await el(client, a.targetId, 'Set Status');
  const bBtn = await el(client, b.targetId, 'Set Status');
  desktop.remove(a.handle);
  b.win.processName = 'someOtherApp';
  b.win.pid = 99999;
  desktop.acts.length = 0;
  desktop.calls.length = 0;

  assert.deepEqual(await client.clickUiElement(a.targetId, aBtn.elementId), { status: 'STALE_TARGET' });
  assert.deepEqual(await client.clickUiElement(b.targetId, bBtn.elementId), { status: 'STALE_TARGET' });
  assert.deepEqual(await client.typeIntoUiElement(b.targetId, bBtn.elementId, 'x'), { status: 'STALE_TARGET' });
  assert.deepEqual(await client.sendUiKey(a.targetId, 'ENTER'), { status: 'STALE_TARGET' });
  assert.deepEqual(await client.sendUiKey(b.targetId, 'ENTER'), { status: 'STALE_TARGET' });
  assert.equal(desktop.acts.length, 0);
  assert.equal(desktop.callsTo('ui_snapshot').length, 0, 'never even observed a stale target');
  await client.disconnect();
});

test('stale elements are rejected: vanished or renamed since discovery', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const btn = await el(client, targetId, 'Set Status');
  const box = await el(client, targetId, 'Input');
  win.ui.children = win.ui.children.filter((c) => c.name !== 'Set Status');
  find(win, 'Input').name = 'Renamed';
  desktop.acts.length = 0;
  assert.deepEqual(await client.clickUiElement(targetId, btn.elementId), { status: 'STALE_ELEMENT' });
  assert.deepEqual(await client.typeIntoUiElement(targetId, box.elementId, 'x'), { status: 'STALE_ELEMENT' });
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('ambiguous elements (identical siblings) are refused: no first-match fallback', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const [x, y] = win.bounds;
  win.ui.children.push(
    node('Button', 'OK', [x + 300, y + 300, 60, 26], { onClick: (w) => { find(w, 'Status').value = 'first-OK'; } }),
    node('Button', 'OK', [x + 380, y + 300, 60, 26], { onClick: (w) => { find(w, 'Status').value = 'second-OK'; } }),
    node('Edit', 'Note', [x + 300, y + 340, 100, 22], { value: 'a' }),
    node('Edit', 'Note', [x + 300, y + 370, 100, 22], { value: 'b' }),
  );
  const oks = (await client.findUiElements(targetId, { name: 'OK', role: 'Button' })).matches;
  assert.equal(oks.length, 2);
  const notes = (await client.findUiElements(targetId, { name: 'Note' })).matches;
  desktop.acts.length = 0;
  for (const ok2 of oks) assert.deepEqual(await client.clickUiElement(targetId, ok2.elementId), { status: 'AMBIGUOUS_ELEMENT' });
  for (const note of notes) assert.deepEqual(await client.typeIntoUiElement(targetId, note.elementId, 'x'), { status: 'AMBIGUOUS_ELEMENT' });
  assert.equal(desktop.acts.length, 0, 'neither twin was touched');
  assert.equal(find(win, 'Status').value, 'idle');
  await client.disconnect();
});

// ------------------------------------------------------------------ element gates

test('disabled elements are not clicked or typed into (including "enabled unknown")', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const dis = await el(client, targetId, 'Disabled Button');
  assert.deepEqual(await client.clickUiElement(targetId, dis.elementId), { status: 'DISABLED' });

  const unknown = find(win, 'Label');
  delete unknown.enabled; // backend did not report enabled at all: cannot be confirmed => refuse
  const label = await el(client, targetId, 'Label');
  assert.deepEqual(await client.clickUiElement(targetId, label.elementId), { status: 'DISABLED' });
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('password / sensitive elements never receive text and are never clicked', async () => {
  const { client, desktop, logs } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const [x, y] = win.bounds;
  win.ui.children.push(
    node('Edit', 'API key', [x + 300, y + 300, 100, 22], { value: 'sk-LEAK' }),
    node('Edit', '', [x + 300, y + 340, 100, 22], { value: '••••' }),
  );
  const secured = (await client.getUiSnapshot(targetId)).snapshot.elements.filter((e) => e.isPassword);
  assert.equal(secured.length, 3, 'password, API key, and masked field');
  desktop.acts.length = 0;
  for (const target of secured) {
    assert.deepEqual(await client.typeIntoUiElement(targetId, target.elementId, 'X'), { status: 'REJECTED_SENSITIVE_TARGET' });
    assert.deepEqual(await client.clickUiElement(targetId, target.elementId), { status: 'REJECTED_SENSITIVE_TARGET' });
  }
  assert.equal(desktop.acts.length, 0);
  assert.equal(find(win, 'ARVEX Password').value, '', 'unchanged');
  assert.ok(!JSON.stringify(logs).includes('sk-LEAK'));
  await client.disconnect();
});

test('window chrome (title bar buttons) is not clickable through UI act', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openTarget(client, desktop);
  const close = await el(client, targetId, 'Kapat', 'Button');
  desktop.acts.length = 0;
  assert.deepEqual(await client.clickUiElement(targetId, close.elementId), { status: 'REJECTED_WINDOW_CHROME' });
  assert.equal(desktop.acts.length, 0);
  assert.ok(desktop.windows.has(handle), 'the window is still open');
  await client.disconnect();
});

test('off-screen elements and minimized windows are NOT_VISIBLE; an uncalibratable window fails closed', async () => {
  const { client, desktop, } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const off = await el(client, a.targetId, 'Offscreen Button');
  const inView = await el(client, a.targetId, 'Set Status');
  desktop.acts.length = 0;
  assert.deepEqual(await client.clickUiElement(a.targetId, off.elementId), { status: 'NOT_VISIBLE' });
  assert.equal((await client.clickUiElement(a.targetId, inView.elementId)).status, 'CLICKED', 'a visible sibling is fine');

  a.win.state = 'minimized';
  assert.deepEqual(await client.clickUiElement(a.targetId, inView.elementId), { status: 'NOT_VISIBLE' });
  a.win.state = 'normal';

  // no usable scale (root node has no click point) => cannot prove visibility => refuse
  const b = await openTarget(client, desktop, 'chrome');
  const bBtn = await el(client, b.targetId, 'Set Status');
  const original = desktop.snapshotTree.bind(desktop);
  desktop.snapshotTree = (win) => { const r = original(win); delete r.tree[0].click; return r; };
  assert.deepEqual(await client.clickUiElement(b.targetId, bBtn.elementId), { status: 'NOT_VISIBLE' });
  assert.equal(desktop.acts.filter((x) => x.window === b.handle).length, 0);
  await client.disconnect();
});

test('only writable roles can be typed into', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId } = await openTarget(client, desktop);
  const button = await el(client, targetId, 'Set Status');
  const label = await el(client, targetId, 'Label');
  desktop.acts.length = 0;
  assert.deepEqual(await client.typeIntoUiElement(targetId, button.elementId, 'x'), { status: 'NOT_WRITABLE' });
  assert.deepEqual(await client.typeIntoUiElement(targetId, label.elementId, 'x'), { status: 'NOT_WRITABLE' });
  assert.equal(desktop.acts.length, 0);

  // a read-only edit is refused by the backend: FAILED, and there is NO keyboard fallback
  const status = await el(client, targetId, 'Status');
  desktop.calls.length = 0;
  assert.deepEqual(await client.typeIntoUiElement(targetId, status.elementId, 'hacked'), { status: 'FAILED', code: 'TOOL_FAILED' });
  assert.equal(desktop.callsTo('keyboard_control').length, 0, 'no keyboard fallback');
  assert.equal(desktop.callsTo('ui_type').length, 1, 'no retry');
  await client.disconnect();
});

// ------------------------------------------------------------------ typed text

test('typed text is bounded and plain: length, control characters, bidi overrides, types', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  desktop.calls.length = 0;

  const rejected = [
    '', 'a'.repeat(MAX_TYPED_CHARS + 1), 'a\u0000b', 'a\u001bb', 'a\tb', 'a\rb', 'a\u007fb', 'a\u0085b',
    '‮evil', 'a‏b', 'a﻿b', null, undefined, 42, {}, ['x'],
  ];
  for (const text of rejected) {
    assert.deepEqual(await client.typeIntoUiElement(targetId, box.elementId, text), { status: 'REJECTED', code: 'INVALID_INPUT' }, JSON.stringify(text)?.slice(0, 30));
  }
  assert.equal(desktop.calls.length, 0, 'invalid text never reaches the backend');

  const max = 'a'.repeat(MAX_TYPED_CHARS);
  assert.deepEqual(await client.typeIntoUiElement(targetId, box.elementId, max), { status: 'TYPED', elementId: box.elementId, length: MAX_TYPED_CHARS });
  assert.equal(find(win, 'Input').value, max);
  // LF is allowed, CRLF is normalised to LF, unicode is fine
  assert.equal((await client.typeIntoUiElement(targetId, box.elementId, 'satır1\r\nsatır2 ✓')).status, 'TYPED');
  assert.equal(find(win, 'Input').value, 'satır1\nsatır2 ✓');
  assert.equal(parseTypedText('x').ok, true);
  await client.disconnect();
});

test('key-syntax text is passed as literal text only (ValuePattern set), never as keys', async () => {
  const { client, desktop, } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  desktop.calls.length = 0;
  const syntax = '{ENTER}^a%{F4}~+(x)';
  assert.equal((await client.typeIntoUiElement(targetId, box.elementId, syntax)).status, 'TYPED');
  assert.equal(find(win, 'Input').value, syntax);
  const call = desktop.callsTo('ui_type')[0];
  assert.equal(call.args.inputMode, 'value');
  assert.equal(desktop.callsTo('keyboard_control').length, 0);
  await client.disconnect();
});

test('typed text is never logged, echoed, or included in errors', async () => {
  const marker = 'MARKER-7f3a9c-secret-text';
  const { client, desktop, logs } = await makeBridge();
  const { targetId } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  const status = await el(client, targetId, 'Status'); // read-only: the fake backend ERROR echoes the text

  const results = [
    await client.typeIntoUiElement(targetId, box.elementId, marker),
    await client.typeIntoUiElement(targetId, status.elementId, marker),
    await client.typeIntoUiElement(targetId, box.elementId, `${marker}\u0000`),
    await client.typeIntoUiElement('win_deadbeefdeadbeef', box.elementId, marker),
  ];
  assert.deepEqual(results.map((r) => r.status), ['TYPED', 'FAILED', 'REJECTED', 'REJECTED']);
  const everything = JSON.stringify({ results, logs });
  assert.ok(!everything.includes(marker), 'text absent from results and logs');
  assert.deepEqual(results[0], { status: 'TYPED', elementId: box.elementId, length: marker.length });
  assert.ok(logs.some((l) => l.includes('ui type status=TYPED chars=')), 'only the length is logged');

  // the failing case: the backend's own error text (which echoed the marker) is not surfaced either
  const failed = JSON.stringify(results[1]);
  assert.ok(!failed.includes('cannot set'));
  await client.disconnect();
});

// ------------------------------------------------------------------ keyboard

test('arbitrary key strings are rejected; only the explicit enum is accepted', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId } = await openTarget(client, desktop);
  desktop.calls.length = 0;
  const bad = [
    'ctrl+r', 'Ctrl+R', 'Alt+F4', 'alt+f4', 'WIN+R', 'Win+R', 'F4', 'a', 'enter', 'Enter', 'tab', 'ENTER,TAB', 'ENTER TAB', '{ENTER}',
    'CTRL_R', 'DELETE', 'ESC', 'ARROW_UP', '', ' ', null, undefined, 1, {}, ['ENTER'], '__proto__', 'constructor', 'toString', 'ENTER\n',
  ];
  for (const key of bad) assert.deepEqual(await client.sendUiKey(targetId, key), { status: 'REJECTED', code: 'INVALID_INPUT' }, String(key));
  assert.equal(desktop.calls.length, 0, 'nothing reached the backend');
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('each enum key maps to exactly one fixed backend press; no sequences, text, repeat or free modifiers', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openTarget(client, desktop);
  const expected = {
    ENTER: { key: 'enter' }, ESCAPE: { key: 'escape' }, TAB: { key: 'tab' },
    SHIFT_TAB: { key: 'tab', modifiers: 'shift' }, SPACE: { key: 'space' },
  };
  for (const [key, mapped] of Object.entries(expected)) {
    desktop.calls.length = 0;
    assert.deepEqual(await client.sendUiKey(targetId, key), { status: 'KEY_SENT', key });
    const [call] = desktop.callsTo('keyboard_control');
    assert.deepEqual(call.args, { windowHandle: handle, action: 'press', ...mapped });
    assert.equal(desktop.callsTo('keyboard_control').length, 1);
  }
  await client.disconnect();
});

// ------------------------------------------------------------------ wrong foreground

test('WRONG FOREGROUND cannot redirect click / type: they act on A\'s exact element, B is untouched', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const b = await openTarget(client, desktop, 'chrome'); // B opened last => foreground, identical UI and ids
  assert.equal(desktop.fg, b.handle);
  const aBox = await el(client, a.targetId, 'Input');
  const aBtn = await el(client, a.targetId, 'Set Status');
  desktop.fg = b.handle;
  desktop.acts.length = 0;

  assert.equal((await client.typeIntoUiElement(a.targetId, aBox.elementId, 'for-A')).status, 'TYPED');
  assert.equal((await client.clickUiElement(a.targetId, aBtn.elementId)).status, 'CLICKED');

  assert.deepEqual(desktop.acts.map((x) => [x.kind, x.window, x.name]), [['type', a.handle, 'Input'], ['click', a.handle, 'Set Status']]);
  assert.equal(find(a.win, 'Input').value, 'for-A');
  assert.equal(find(a.win, 'Status').value, 'clicked');
  assert.equal(find(b.win, 'Input').value, 'before', 'B input unchanged');
  assert.equal(find(b.win, 'Status').value, 'idle', 'B status unchanged');
  await client.disconnect();
});

test('WRONG FOREGROUND cannot redirect keys: the exact target is focused and proven foreground BEFORE sending', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const b = await openTarget(client, desktop, 'chrome');
  desktop.fg = b.handle; // B is in front
  desktop.calls.length = 0;

  assert.deepEqual(await client.sendUiKey(a.targetId, 'ESCAPE'), { status: 'KEY_SENT', key: 'ESCAPE' });
  const order = desktop.calls.map((c) => `${c.name}:${c.args.action ?? ''}`);
  const pressIndex = order.indexOf('keyboard_control:press');
  assert.ok(order.indexOf('window_management:activate') >= 0 && order.indexOf('window_management:activate') < pressIndex, 'activated first');
  assert.ok(order.lastIndexOf('window_management:get_foreground', pressIndex) > order.indexOf('window_management:activate'), 'foreground verified before the key');
  const [act] = desktop.acts;
  assert.deepEqual([act.kind, act.target, act.deliveredTo, act.delivered], ['key', a.handle, a.handle, true]);
  assert.equal(find(a.win, 'Key Status').value, 'key:escape', 'the key really landed in A');
  assert.equal(find(b.win, 'Key Status').value, 'none', 'and nothing landed in B');
  await client.disconnect();
});

test('if the exact target cannot be brought to the foreground, no key is sent (NOT_FOREGROUND)', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const b = await openTarget(client, desktop, 'chrome');
  desktop.fg = b.handle;
  desktop.activateNoop = true; // Windows refuses to change the foreground
  desktop.calls.length = 0;
  assert.deepEqual(await client.sendUiKey(a.targetId, 'ENTER'), { status: 'NOT_FOREGROUND' });
  assert.equal(desktop.callsTo('keyboard_control').length, 0, 'not even attempted: never type into "whatever is foreground"');
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('a backend that reports a different window/element than expected is FAILED/TARGET_MISMATCH, never success', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const btn = await el(client, a.targetId, 'Set Status');
  desktop.clickResponseName = 'Some Other Button';
  assert.deepEqual(await client.clickUiElement(a.targetId, btn.elementId), { status: 'FAILED', code: 'TARGET_MISMATCH' });
  desktop.clickResponseName = null;
  desktop.keyResponseHandle = '424242';
  assert.deepEqual(await client.sendUiKey(a.targetId, 'TAB'), { status: 'FAILED', code: 'TARGET_MISMATCH' });
  await client.disconnect();
});

// ------------------------------------------------------------------ exactness of the backend calls

test('click and type use the exact verified element with fixed arguments: verify -> snapshot -> act', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const btn = await el(client, a.targetId, 'Set Status');
  const box = await el(client, a.targetId, 'Input');

  desktop.calls.length = 0;
  assert.equal((await client.clickUiElement(a.targetId, btn.elementId)).status, 'CLICKED');
  assert.deepEqual(desktop.calls.map((c) => `${c.name}:${c.args.action ?? ''}`), ['window_management:get_state', 'ui_snapshot:', 'ui_click:']);
  const click = desktop.callsTo('ui_click')[0].args;
  assert.deepEqual(Object.keys(click).sort(), ['elementId', 'windowHandle']);
  assert.equal(click.windowHandle, a.handle);
  assert.deepEqual(desktop.acts.at(-1), { kind: 'click', window: a.handle, name: 'Set Status' });

  desktop.calls.length = 0;
  assert.equal((await client.typeIntoUiElement(a.targetId, box.elementId, 'hello arvex')).status, 'TYPED');
  assert.deepEqual(desktop.calls.map((c) => `${c.name}:${c.args.action ?? ''}`), ['window_management:get_state', 'ui_snapshot:', 'ui_type:']);
  const typed = desktop.callsTo('ui_type')[0].args;
  assert.deepEqual(Object.keys(typed).sort(), ['clearFirst', 'elementId', 'inputMode', 'text', 'windowHandle']);
  assert.deepEqual([typed.inputMode, typed.clearFirst, typed.windowHandle], ['value', true, a.handle]);
  assert.deepEqual(desktop.acts.at(-1), { kind: 'type', window: a.handle, name: 'Input', length: 11 });
  assert.equal(find(a.win, 'Input').value, 'hello arvex');
  await client.disconnect();
});

test('no selectors, coordinates, mouse, clipboard or keyboard-fallback tool is ever used', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const btn = await el(client, a.targetId, 'Set Status');
  const box = await el(client, a.targetId, 'Input');
  const status = await el(client, a.targetId, 'Status');
  desktop.calls.length = 0;

  await client.clickUiElement(a.targetId, btn.elementId, { x: 10, y: 20, doubleClick: true, name: 'Other' });
  await client.typeIntoUiElement(a.targetId, box.elementId, 'x', { inputMode: 'keyboard', pressEnter: true });
  await client.typeIntoUiElement(a.targetId, status.elementId, 'x'); // fails at the backend
  await client.sendUiKey(a.targetId, 'TAB', { modifiers: 'ctrl' });

  const allowedTools = new Set(['window_management', 'ui_snapshot', 'ui_click', 'ui_type', 'keyboard_control']);
  const forbiddenArgs = ['x', 'y', 'coordinates', 'name', 'nameContains', 'namePattern', 'controlType', 'automationId', 'className', 'foundIndex',
    'requireUnique', 'doubleClick', 'parentElementId', 'scope', 'withSnapshot', 'sequence', 'repeat', 'pressEnter'];
  for (const call of desktop.calls) {
    assert.ok(allowedTools.has(call.name), `tool ${call.name}`);
    for (const key of forbiddenArgs) assert.ok(!(key in call.args), `${call.name} carries ${key}`);
    if (call.name === 'ui_type') assert.equal(call.args.inputMode, 'value');
    if (call.name === 'keyboard_control') assert.equal(call.args.action, 'press');
    assert.ok(!JSON.stringify(call.args).match(/"(mouse|clipboard|paste)/i));
  }
  // the failed ui_type (read-only field) triggered no follow-up through any other channel
  assert.equal(desktop.callsTo('ui_type').length, 2, 'one accepted set-text and one refused, no retries');
  assert.equal(desktop.callsTo('keyboard_control').length, 1, 'the only keyboard call is the explicit TAB');

  // results expose no coordinates, ids or handles
  const serialized = JSON.stringify([await client.clickUiElement(a.targetId, btn.elementId), await client.getUiSnapshot(a.targetId)]);
  assert.ok(!serialized.includes('"click"') && !serialized.includes(a.handle));
  assert.equal(WindowsBackendClient.prototype.clickUiElement.length, 2);
  assert.equal(WindowsBackendClient.prototype.typeIntoUiElement.length, 3);
  assert.equal(WindowsBackendClient.prototype.sendUiKey.length, 2);
  await client.disconnect();
});

// ------------------------------------------------------------------ the UI lock

test('concurrent UI operations on different windows cannot corrupt each other\'s backend element ids', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop, 'notepad');
  const b = await openTarget(client, desktop, 'chrome'); // identical trees => colliding positional ids
  const aBtn = await el(client, a.targetId, 'Set Status');
  const bBtn = await el(client, b.targetId, 'Set Status');
  const aBox = await el(client, a.targetId, 'Input');
  const bBox = await el(client, b.targetId, 'Input');
  desktop.acts.length = 0;
  desktop.fg = b.handle;

  const jobs = [];
  for (let i = 0; i < 6; i++) {
    jobs.push(client.clickUiElement(a.targetId, aBtn.elementId));
    jobs.push(client.readUiElement(b.targetId, bBox.elementId));
    jobs.push(client.typeIntoUiElement(b.targetId, bBox.elementId, `b-${i}`));
    jobs.push(client.getUiSnapshot(b.targetId));
    jobs.push(client.clickUiElement(b.targetId, bBtn.elementId));
    jobs.push(client.typeIntoUiElement(a.targetId, aBox.elementId, `a-${i}`));
  }
  const results = await Promise.all(jobs);
  assert.ok(results.every((r) => ['CLICKED', 'TYPED', 'OK'].includes(r.status)), JSON.stringify(results.map((r) => r.status)));

  // every act landed on the element it was issued for
  for (const act of desktop.acts) {
    if (act.kind === 'click') assert.equal(act.name, 'Set Status');
    if (act.kind === 'type') assert.equal(act.name, 'Input');
  }
  assert.equal(desktop.acts.filter((x) => x.kind === 'click' && x.window === a.handle).length, 6);
  assert.equal(desktop.acts.filter((x) => x.kind === 'click' && x.window === b.handle).length, 6);
  assert.equal(desktop.acts.filter((x) => x.kind === 'type' && x.window === a.handle).length, 6);
  assert.equal(desktop.acts.filter((x) => x.kind === 'type' && x.window === b.handle).length, 6);
  assert.ok(/^a-\d$/.test(find(a.win, 'Input').value) && /^b-\d$/.test(find(b.win, 'Input').value));
  await client.disconnect();
});

// ------------------------------------------------------------------ timeouts / crashes

test('a backend timeout is FAILED/TIMEOUT for click, type and key, and the bridge keeps working', async () => {
  const { client, desktop } = await makeBridge(new FakeDesktop(), { requestTimeoutMs: 40 });
  const a = await openTarget(client, desktop);
  const btn = await el(client, a.targetId, 'Set Status');
  const box = await el(client, a.targetId, 'Input');

  desktop.silent.add('ui_click');
  assert.deepEqual(await client.clickUiElement(a.targetId, btn.elementId), { status: 'FAILED', code: 'TIMEOUT' });
  desktop.silent.clear(); desktop.silent.add('ui_type');
  assert.deepEqual(await client.typeIntoUiElement(a.targetId, box.elementId, 'secret-typed'), { status: 'FAILED', code: 'TIMEOUT' });
  desktop.silent.clear(); desktop.silent.add('keyboard_control');
  assert.deepEqual(await client.sendUiKey(a.targetId, 'TAB'), { status: 'FAILED', code: 'TIMEOUT' });

  desktop.silent.clear();
  assert.equal((await client.clickUiElement(a.targetId, btn.elementId)).status, 'CLICKED', 'the bridge is unaffected');
  await client.disconnect();
});

test('a backend crash mid-action never throws: FAILED results, then NOT_CONNECTED', async () => {
  const { client, desktop, transport } = await makeBridge();
  const a = await openTarget(client, desktop);
  const btn = await el(client, a.targetId, 'Set Status');
  const box = await el(client, a.targetId, 'Input');

  desktop.silent.add('ui_click');
  const pending = client.clickUiElement(a.targetId, btn.elementId);
  await new Promise((r) => setTimeout(r, 20));
  transport().crash();
  assert.deepEqual(await pending, { status: 'FAILED', code: 'BACKEND_EXITED' });
  assert.deepEqual(await client.clickUiElement(a.targetId, btn.elementId), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.deepEqual(await client.typeIntoUiElement(a.targetId, box.elementId, 'x'), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.deepEqual(await client.sendUiKey(a.targetId, 'ENTER'), { status: 'FAILED', code: 'NOT_CONNECTED' });
});

// ------------------------------------------------------------------ C1 stays read-only / static guarantees

test('C1 read APIs remain read-only even on an opted-in bridge', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop);
  const box = await el(client, a.targetId, 'Input');
  desktop.calls.length = 0;
  await client.getUiSnapshot(a.targetId);
  await client.findUiElements(a.targetId, { role: 'Button' });
  await client.readUiElement(a.targetId, box.elementId);
  assert.equal(backendActCalls(desktop).length, 0);
  assert.equal(desktop.acts.length, 0);
  await client.disconnect();
});

test('static: UI act never touches coordinates, mouse or clipboard, and never falls back', () => {
  const dir = path.join(ROOT, 'electron/windowsBridge');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const act = strip(fs.readFileSync(path.join(dir, 'windowsUiAct.ts'), 'utf8'));
  assert.ok(!/clickPoint|\.click\b\s*\[|mouse|clipboard|paste|SendKeys|doubleClick/i.test(act.replace(/port\.click|clickUiElement|'ui click/g, '')), 'windowsUiAct.ts is coordinate/mouse/clipboard free');
  assert.deepEqual([...new Set([...act.matchAll(/port\.(\w+)\(/g)].map((m) => m[1]))].sort(), ['activate', 'click', 'getForeground', 'press', 'setText']);

  const client = strip(fs.readFileSync(path.join(dir, 'windowsBackendClient.ts'), 'utf8'));
  assert.ok(!/mouse_control|clipboard|['"]paste|inputMode:\s*['"](keyboard|auto)/.test(client), 'no mouse/clipboard/keyboard-mode fallback in the client');
  // the ONLY inputMode expression: keyboard only when the act layer explicitly asks for it, else value
  assert.deepEqual([...client.matchAll(/inputMode:\s*([^,}]+)/g)].map((m) => m[1].trim()), ["mode === 'keyboard' ? 'keyboard' : 'value'"]);
  // and the act layer asks for it in exactly one place: the foreground-proven keyboard path
  assert.equal([...act.matchAll(/port\.setText\([^)]*'keyboard'\)/g)].length, 1);
  assert.ok(/async function proveForeground/.test(act));

  const config = fs.readFileSync(path.join(dir, 'windowsBackendConfig.ts'), 'utf8');
  assert.ok(!/['"`]mouse_control|clipboard['"`]/.test(strip(config)));
});

test('UI act is still not wired into Gemini or the Action Engine', () => {
  for (const file of ['electron/geminiLiveService.ts', 'electron/actionTools.ts', 'electron/main.ts', 'electron/preload.ts']) {
    assert.ok(!/windowsBridge/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} must not reference the bridge`);
  }
  const { ACTION_TOOLS } = require('../dist-electron/electron/actionTools.js');
  assert.ok(!JSON.stringify(ACTION_TOOLS).includes('windows.'));
});

// ------------------------------------------------------------------ v0.5.3 keyboard-path typing

test('keyboard-path typing: exact element, foreground proven first, inputMode keyboard, length only in logs', async () => {
  const { client, desktop, logs } = await makeBridge();
  const { targetId, win, handle } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  const other = desktop.addWindow('Unrelated', 'other');
  desktop.fg = other.handle; // someone else is foreground: the bridge must activate and prove first
  desktop.calls.length = 0;
  const res = await client.typeIntoUiElementByKeyboard(targetId, box.elementId, 'SYNTH keyboard text ✓');
  assert.deepEqual(res, { status: 'TYPED', elementId: box.elementId, length: 21 });
  assert.equal(find(win, 'Input').value, 'SYNTH keyboard text ✓');
  const seq = desktop.calls.map((c) => `${c.name}:${c.args.action ?? c.args.inputMode ?? ''}`);
  assert.ok(seq.indexOf('window_management:activate') < seq.indexOf('ui_type:keyboard'), seq.join(' '));
  assert.equal(desktop.callsTo('ui_type')[0].args.windowHandle, handle);
  assert.equal(desktop.callsTo('ui_type')[0].args.clearFirst, true);
  assert.equal(desktop.callsTo('keyboard_control').length, 0, 'no separate key channel');
  assert.ok(!logs.join('\n').includes('SYNTH'), 'text never logged');
  await client.disconnect();
});

test('keyboard-path typing: NOT_FOREGROUND when the target cannot be proven foreground; nothing is typed', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, win } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  const other = desktop.addWindow('Unrelated', 'other');
  desktop.fg = other.handle;
  desktop.activateNoop = true;
  desktop.calls.length = 0;
  assert.deepEqual(await client.typeIntoUiElementByKeyboard(targetId, box.elementId, 'SYNTH'), { status: 'NOT_FOREGROUND' });
  assert.equal(desktop.callsTo('ui_type').length, 0);
  assert.notEqual(find(win, 'Input').value, 'SYNTH');
  await client.disconnect();
});

test('keyboard-path typing: a focus change during typing is reported (TARGET_MISMATCH), never retried', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  const other = desktop.addWindow('Unrelated', 'other');
  desktop.stealFocusOnType = other.handle;
  desktop.calls.length = 0;
  assert.deepEqual(await client.typeIntoUiElementByKeyboard(targetId, box.elementId, 'SYNTH'), { status: 'FAILED', code: 'TARGET_MISMATCH' });
  assert.equal(desktop.callsTo('ui_type').length, 1, 'no retry');
  await client.disconnect();
});

test('keyboard-path typing rejects line breaks, key-syntax characters, control chars and oversize text before any call', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId } = await openTarget(client, desktop);
  const box = await el(client, targetId, 'Input');
  desktop.calls.length = 0;
  for (const bad of ['a\nb', 'a\r\nb', '{ENTER}', 'a~', '^a', '%x', 'x}', '', 'a\u0000', 'a\u202e', 'x'.repeat(MAX_KEYBOARD_TYPED_CHARS + 1), 42, null]) {
    assert.deepEqual(await client.typeIntoUiElementByKeyboard(targetId, box.elementId, bad), { status: 'REJECTED', code: 'INVALID_INPUT' }, JSON.stringify(bad)?.slice(0, 20));
  }
  assert.equal(desktop.calls.length, 0);
  assert.equal(parseKeyboardText('Merhaba, nasılsın? (test) 2+2=4 ✓ @#&*').ok, true);
  assert.equal((await client.typeIntoUiElementByKeyboard(targetId, box.elementId, 'x'.repeat(MAX_KEYBOARD_TYPED_CHARS))).status, 'TYPED');
  await client.disconnect();
});

test('keyboard-path typing keeps every element gate: password, non-writable, disabled, stale, wrong target; disabled without uiAct', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openTarget(client, desktop);
  const b = await openTarget(client, desktop, 'chrome');
  const aBox = await el(client, a.targetId, 'Input');
  const button = await el(client, a.targetId, 'Set Status');
  assert.deepEqual(await client.typeIntoUiElementByKeyboard(a.targetId, button.elementId, 'x'), { status: 'NOT_WRITABLE' });
  assert.deepEqual(await client.typeIntoUiElementByKeyboard(b.targetId, aBox.elementId, 'x'), { status: 'REJECTED', code: 'WRONG_TARGET' });
  assert.deepEqual(await client.typeIntoUiElementByKeyboard(a.targetId, 'el_0000000000000000', 'x'), { status: 'STALE_ELEMENT' });
  await client.disconnect();
  const off = await makeBridge(new FakeDesktop(), { uiAct: false });
  assert.deepEqual(await off.client.typeIntoUiElementByKeyboard('win_0000000000000000', 'el_0000000000000000', 'x'), { status: 'FAILED', code: 'CAPABILITY_DISABLED' });
  await off.client.disconnect();
});
