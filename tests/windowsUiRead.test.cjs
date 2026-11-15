const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  WindowsBackendClient,
  WINDOWS_BACKEND_ARGS,
  DEFAULT_UI_LIMITS,
  UI_LIMIT_CEILINGS,
  flattenUiTree,
  isSensitiveInput,
  parseUiQuery,
} = require('../dist-electron/electron/windowsBridge/index.js');

const ROOT = path.join(__dirname, '..');
const EL_ID = /^el_[0-9a-f]{16}$/;

// ------------------------------------------------------------------ fake desktop with backend-format UI trees

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify({ success: true, ...payload }) }], isError: false });
const fail = (errorCode) => ({ content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode, error: 'x' }) }], isError: false });
const pub = (w) => ({ handle: w.handle, title: w.title, className: 'C', processName: w.processName, pid: w.pid, bounds: [0, 0, 100, 100], state: 'normal', monitorIndex: 0 });

let backendId = 0;
/** Backend-format node, deliberately carrying backend ids + click coordinates (must never leak). */
const n = (type, name, extra = {}, children) => ({ id: String(++backendId), name, type, click: [123, 456, 0], enabled: true, ...extra, ...(children ? { children } : {}) });

const formTree = (title = 'Form', boxValue = 'hello arvex') => [
  n('Window', title, {}, [
    n('Text', 'ARVEX Label'),
    n('Edit', 'ARVEX Textbox', { value: boxValue }),
    n('Edit', 'ARVEX Password', { value: '' }),
    n('Button', 'Test Button'),
  ]),
];

class FakeDesktop {
  constructor() {
    this.windows = new Map();
    this.ui = new Map(); // handle -> () => raw snapshot payload fields
    this.fg = null;
    this.calls = [];
    this.nextHandle = 1000;
    this.nextPid = 5000;
    this.silent = new Set();
    this.raw = new Map(); // handle -> custom raw tools/call result for ui_snapshot
    this.launchers = {
      'notepad.exe': (d) => {
        const w = d.add({ title: 'Untitled - Notepad', processName: 'Notepad' });
        d.fg = w.handle;
        return ok({ window: pub(w) });
      },
      'chrome.exe': (d) => {
        const w = d.add({ title: 'New Tab - Google Chrome', processName: 'chrome' });
        d.fg = w.handle;
        return ok({ window: pub(w) });
      },
    };
  }
  add({ title, processName, pid }) {
    const handle = String(this.nextHandle++);
    const w = { handle, title, processName, pid: pid ?? this.nextPid++ };
    this.windows.set(handle, w);
    this.ui.set(handle, () => ({ tree: formTree(title) }));
    return w;
  }
  remove(handle) {
    this.windows.delete(handle);
    if (this.fg === handle) this.fg = null;
  }
  callsTo(tool, action) {
    return this.calls.filter((c) => c.name === tool && (action === undefined || c.args.action === action));
  }
  handle(name, args) {
    if (name === 'app') return this.launchers[args.programPath]?.(this, args) ?? fail('WindowNotFound');
    if (name === 'ui_snapshot') {
      if (this.raw.has(args.windowHandle)) return this.raw.get(args.windowHandle);
      if (!this.windows.has(args.windowHandle)) return { content: [{ type: 'text', text: JSON.stringify({ success: false, errorType: 'window_not_found' }) }], isError: true };
      const body = this.ui.get(args.windowHandle)();
      const count = body.elementCount ?? countNodes(body.tree);
      return ok({ action: 'get_tree', kind: 'full', ...body, elementCount: count });
    }
    assert.equal(name, 'window_management', `unexpected backend tool ${name}`);
    switch (args.action) {
      case 'list':
        return ok({ windows: [...this.windows.values()].map((w) => ({ handle: w.handle, title: w.title, processName: w.processName, monitorIndex: 0 })) });
      case 'get_foreground':
        return this.fg && this.windows.has(this.fg) ? ok({ window: pub(this.windows.get(this.fg)) }) : ok({ window: null });
      case 'get_state':
        return this.windows.has(args.handle) ? ok({ window: pub(this.windows.get(args.handle)) }) : fail('WindowNotFound');
      case 'activate':
        this.fg = args.handle;
        return ok({});
      case 'close':
        this.remove(args.handle);
        return ok({});
      default:
        return fail('UnsupportedAction');
    }
  }
}

const countNodes = (tree) => (Array.isArray(tree) ? tree : []).reduce((sum, node) => sum + 1 + countNodes(node && node.children), 0);

class DesktopTransport {
  constructor(desktop) { this.desktop = desktop; this.dead = false; }
  send(raw) {
    if (this.dead) throw new Error('pipe closed');
    const msg = JSON.parse(raw);
    if (msg.id === undefined) return;
    let reply;
    if (msg.method === 'initialize') reply = { result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake' }, capabilities: {} } };
    else if (msg.method === 'tools/list') reply = { result: { tools: ['window_management', 'app', 'ui_snapshot'].map((name) => ({ name, description: name })) } };
    else if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      this.desktop.calls.push({ name, args });
      if (this.desktop.silent.has(name)) return;
      reply = { result: this.desktop.handle(name, args) };
    } else reply = { error: { code: -32601, message: 'nope' } };
    setImmediate(() => this.lineHandler && this.lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })));
  }
  onMessageLine(h) { this.lineHandler = h; }
  onExit(h) { this.exitHandler = h; }
  onOversizedFrame(h) { this.oversized = h; }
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
    sleep: async (ms) => { clock.t += ms; },
    now: () => clock.t,
    actionTiming: { pollIntervalMs: 250, launchResolveTimeoutMs: 1000, focusVerifyTimeoutMs: 500, closeVerifyTimeoutMs: 1000 },
    ...opts,
  });
  await client.connect();
  return { client, desktop, logs, transport: () => transport };
}

/** Opens an approved app window and installs its UI tree. Returns { targetId, handle }. */
async function openWith(client, desktop, appId = 'notepad', tree) {
  const opened = await client.openApplication(appId);
  assert.equal(opened.status, 'OPENED');
  const handle = [...desktop.windows.keys()].pop();
  if (tree) desktop.ui.set(handle, () => ({ tree }));
  return { targetId: opened.target.targetId, handle };
}

// ------------------------------------------------------------------ snapshot: target authority

test('snapshot requires a valid registered targetId (forged / raw handle / malformed ids never reach the backend)', async () => {
  const { client, desktop } = await makeBridge();
  const { handle } = await openWith(client, desktop);
  const before = desktop.calls.length;
  for (const forged of [handle, `win_${'0'.repeat(16)}`, 'win_zzzzzzzzzzzzzzzz', '', null, undefined, 7, {}, '2']) {
    assert.deepEqual(await client.getUiSnapshot(forged), { status: 'STALE_TARGET' });
    assert.equal((await client.findUiElements(forged, { role: 'Button' })).status, 'STALE_TARGET');
  }
  assert.equal(desktop.calls.length, before, 'no backend call for unregistered targets');
  await client.disconnect();
});

test('a stale target (window gone, or handle recycled by another process) is rejected before any snapshot', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openWith(client, desktop, 'notepad');
  const b = await openWith(client, desktop, 'chrome');
  desktop.remove(a.handle);
  const w = desktop.windows.get(b.handle);
  w.processName = 'someOtherApp';
  w.pid = 99999;

  assert.deepEqual(await client.getUiSnapshot(a.targetId), { status: 'STALE_TARGET' });
  assert.deepEqual(await client.getUiSnapshot(b.targetId), { status: 'STALE_TARGET' });
  assert.equal((await client.readUiElement(b.targetId, 'el_0000000000000000')).status, 'STALE_ELEMENT');
  assert.equal(desktop.callsTo('ui_snapshot').length, 0, 'never snapshotted a stale target');
  await client.disconnect();
});

test('a closed target cannot be read', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop);
  assert.equal((await client.closeWindow(targetId)).status, 'CLOSED');
  assert.deepEqual(await client.getUiSnapshot(targetId), { status: 'STALE_TARGET' });
  await client.disconnect();
});

test('the only UI backend call is ui_snapshot of the verified target handle with fixed arguments', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);
  desktop.calls.length = 0;
  const result = await client.getUiSnapshot(targetId);
  assert.equal(result.status, 'OK');
  assert.deepEqual(desktop.calls.map((c) => `${c.name}:${c.args.action ?? ''}`), ['window_management:get_state', 'ui_snapshot:']);
  const snapshotCall = desktop.callsTo('ui_snapshot')[0];
  assert.deepEqual(snapshotCall.args, { windowHandle: handle, mode: 'full', maxDepth: DEFAULT_UI_LIMITS.maxDepth });
  await client.disconnect();
});

// ------------------------------------------------------------------ safe model

test('snapshot returns bounded safe elements: opaque ids, no backend ids, coordinates, handles or pids', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);
  const result = await client.getUiSnapshot(targetId);
  assert.equal(result.status, 'OK');
  const { snapshot } = result;
  assert.equal(snapshot.targetId, targetId);
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.elementCount, snapshot.elements.length);

  const allowedKeys = new Set(['elementId', 'role', 'name', 'value', 'valueTruncated', 'enabled', 'isPassword', 'depth', 'parentElementId']);
  for (const el of snapshot.elements) {
    assert.match(el.elementId, EL_ID);
    for (const key of Object.keys(el)) assert.ok(allowedKeys.has(key), `unexpected field ${key}`);
  }
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('"click"') && !serialized.includes('"id"'), 'no backend id/click fields');
  assert.ok(!serialized.includes(handle) && !serialized.includes(String(desktop.windows.get(handle).pid)));

  const root = snapshot.elements[0];
  assert.equal(root.role, 'Window');
  assert.equal(root.parentElementId, null);
  assert.equal(root.depth, 0);
  const box = snapshot.elements.find((e) => e.name === 'ARVEX Textbox');
  assert.equal(box.value, 'hello arvex');
  assert.equal(box.parentElementId, root.elementId);
  assert.equal(box.depth, 1);
  await client.disconnect();
});

test('element ids are opaque, stable per element across snapshots, and differ per target', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openWith(client, desktop, 'notepad');
  const b = await openWith(client, desktop, 'chrome'); // identical UI structure
  const ids = async (targetId) => new Map((await client.getUiSnapshot(targetId)).snapshot.elements.map((e) => [e.name, e.elementId]));
  const a1 = await ids(a.targetId);
  const a2 = await ids(a.targetId);
  const b1 = await ids(b.targetId);
  assert.deepEqual([...a1], [...a2], 'stable across observations');
  for (const [name, id] of a1) {
    assert.match(id, EL_ID);
    if (name) assert.notEqual(b1.get(name), id, `ids of identical elements differ across targets (${name})`);
  }
  await client.disconnect();
});

// ------------------------------------------------------------------ bounds & sanitizing

test('the result is bounded: element count, depth, and honest truncation', async () => {
  const many = [n('Window', 'W', {}, Array.from({ length: 1000 }, (_, i) => n('Button', `B${i}`)))];
  const { client, desktop } = await makeBridge(new FakeDesktop(), { uiLimits: { maxElements: 50 } });
  const { targetId } = await openWith(client, desktop, 'notepad', many);
  const result = await client.getUiSnapshot(targetId);
  assert.equal(result.snapshot.elements.length, 50);
  assert.equal(result.snapshot.truncated, true);

  // depth: a 30-deep chain is cut at maxDepth and flagged
  let chain = n('Text', 'leaf');
  for (let i = 0; i < 30; i++) chain = n('Pane', `p${i}`, {}, [chain]);
  const deskB = await makeBridge();
  const deep = await openWith(deskB.client, deskB.desktop, 'notepad', [chain]);
  const deepResult = await deskB.client.getUiSnapshot(deep.targetId);
  assert.ok(Math.max(...deepResult.snapshot.elements.map((e) => e.depth)) < DEFAULT_UI_LIMITS.maxDepth);
  assert.equal(deepResult.snapshot.truncated, true);

  // the backend itself reporting more elements than were returned is also truncation
  const deskC = await makeBridge();
  const c = await openWith(deskC.client, deskC.desktop);
  deskC.desktop.ui.set(c.handle, () => ({ tree: formTree(), elementCount: 9999 }));
  assert.equal((await deskC.client.getUiSnapshot(c.targetId)).snapshot.truncated, true);

  // configured limits can be lowered but never exceed the hard ceilings
  const huge = await makeBridge(new FakeDesktop(), { uiLimits: { maxElements: 10 ** 9, maxDepth: 999 } });
  const hugeTarget = await openWith(huge.client, huge.desktop, 'notepad', [n('Window', 'W', {}, Array.from({ length: 1500 }, (_, i) => n('Button', `B${i}`)))]);
  const hugeResult = await huge.client.getUiSnapshot(hugeTarget.targetId);
  assert.equal(hugeResult.snapshot.elements.length, UI_LIMIT_CEILINGS.maxElements);
  assert.equal(huge.desktop.callsTo('ui_snapshot')[0].args.maxDepth, UI_LIMIT_CEILINGS.maxDepth);
  await client.disconnect();
});

test('long names and values are truncated; control characters are sanitized', async () => {
  const tree = [n('Window', 'W', {}, [
    n('Text', 'N'.repeat(5000)),
    n('Edit', 'Notes', { value: 'V'.repeat(5000) }),
    n('Edit', 'Title', { value: 'line1\nline2\u001b[31mred\u0007\u0000end' }),
    n('Button', 'Bad\u001b]0;pwned\u0007Name\r\n'),
  ])];
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop, 'notepad', tree);
  const { snapshot } = await client.getUiSnapshot(targetId);
  const byRole = (role, i = 0) => snapshot.elements.filter((e) => e.role === role)[i];

  assert.equal(byRole('Text').name.length, DEFAULT_UI_LIMITS.maxNameChars);
  const notes = snapshot.elements.find((e) => e.name === 'Notes');
  assert.equal(notes.value.length, DEFAULT_UI_LIMITS.maxValueChars);
  assert.equal(notes.valueTruncated, true);
  const title = snapshot.elements.find((e) => e.name === 'Title');
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(title.value), 'control characters removed from values');
  assert.equal(title.valueTruncated, undefined);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(byRole('Button').name), 'control characters removed from names');
  await client.disconnect();
});

// ------------------------------------------------------------------ sensitive inputs

test('password / secure inputs never return a value (backend value stripped, flag set)', async () => {
  const tree = [n('Window', 'W', {}, [
    n('Edit', 'Password', { value: 'hunter2-LEAK' }), // a backend that DOES expose the text
    n('Edit', 'Şifre', { value: 'sifre-LEAK' }),
    n('Edit', 'API key', { value: 'sk-LEAK' }),
    n('Edit', '', { value: '••••••' }), // unlabeled, masked
    n('Edit', 'Username', { value: 'alice' }), // ordinary field keeps its value
    n('Text', 'Password:'), // a label is not a secure input
  ])];
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop, 'notepad', tree);

  const snap = await client.getUiSnapshot(targetId);
  const found = await client.findUiElements(targetId, { role: 'Edit' });
  const reads = [];
  for (const el of snap.snapshot.elements.filter((e) => e.isPassword)) reads.push(await client.readUiElement(targetId, el.elementId));

  const secured = snap.snapshot.elements.filter((e) => e.isPassword);
  assert.equal(secured.length, 4);
  for (const el of secured) {
    assert.equal(el.isPassword, true);
    assert.equal(el.value, undefined);
    assert.equal(el.valueTruncated, undefined);
  }
  const everything = JSON.stringify([snap, found, reads]);
  for (const secret of ['hunter2-LEAK', 'sifre-LEAK', 'sk-LEAK', '•••']) assert.ok(!everything.includes(secret), `leaked ${secret}`);
  assert.equal(reads.length, 4);
  for (const read of reads) assert.equal(read.element.isPassword, true);

  assert.equal(snap.snapshot.elements.find((e) => e.name === 'Username').value, 'alice');
  const label = snap.snapshot.elements.find((e) => e.name === 'Password:');
  assert.equal(label.isPassword, undefined);
  assert.equal(label.value, undefined);
  await client.disconnect();
});

test('isSensitiveInput is conservative for text inputs and ignores non-input roles', () => {
  assert.equal(isSensitiveInput('Edit', 'Confirm password', 'x'), true);
  assert.equal(isSensitiveInput('Edit', 'Search', '●●●'), true);
  assert.equal(isSensitiveInput('Edit', 'Search', 'weather'), false);
  assert.equal(isSensitiveInput('Text', 'Password', undefined), false);
  assert.equal(isSensitiveInput('Button', 'Show password', undefined), false);
  assert.equal(isSensitiveInput('Edit', 'Pin code', undefined), true);
});

// ------------------------------------------------------------------ find

test('find returns every candidate honestly and never silently picks the first', async () => {
  const tree = [n('Window', 'W', {}, [
    n('Button', 'OK'), n('Button', 'OK'), n('Button', 'Cancel'), n('Text', 'OK'),
  ])];
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop, 'notepad', tree);

  const both = await client.findUiElements(targetId, { name: 'ok', role: 'button' });
  assert.equal(both.status, 'OK');
  assert.equal(both.matches.length, 2, 'both OK buttons returned');
  assert.equal(both.totalMatches, 2);
  assert.notEqual(both.matches[0].elementId, both.matches[1].elementId, 'duplicates stay distinguishable');

  const anyOk = await client.findUiElements(targetId, { nameContains: 'OK' });
  assert.equal(anyOk.matches.length, 3);

  const limited = await client.findUiElements(targetId, { nameContains: 'OK', limit: 1 });
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.totalMatches, 3, 'the caller can see more matches exist');
  assert.equal(limited.truncated, true);

  const none = await client.findUiElements(targetId, { name: 'Nope' });
  assert.deepEqual([none.status, none.matches.length, none.totalMatches], ['OK', 0, 0]);

  const enabledOnly = await client.findUiElements(targetId, { role: 'Button', enabledOnly: true });
  assert.equal(enabledOnly.matches.length, 3);
  await client.disconnect();
});

test('find accepts only a strict structured query (no selectors, ids, handles, regex, or unbounded input)', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);
  const before = desktop.calls.length;
  const bad = [
    {}, null, undefined, 'Button', 42, [], { role: 'Button', extra: 1 },
    { selector: 'Button' }, { namePattern: '.*' }, { regex: true, name: 'a' }, { windowHandle: handle, role: 'Button' },
    { elementId: 'el_0000000000000000' }, { parentElementId: '2', role: 'Button' }, { automationId: 'x' },
    { name: '' }, { name: '   ' }, { name: 'x'.repeat(201) }, { name: 5 }, { role: 'Bu tt;on' }, { role: '1Button' },
    { role: 'Button', limit: 0 }, { role: 'Button', limit: 51 }, { role: 'Button', limit: 1.5 }, { role: 'Button', limit: '5' },
    { role: 'Button', enabledOnly: 'yes' }, Object.create({ role: 'Button' }), { __proto__: { name: 'x' }, role: 'Button', constructor: 1 },
  ];
  for (const query of bad) {
    assert.deepEqual(await client.findUiElements(targetId, query), { status: 'REJECTED', code: 'INVALID_INPUT' }, JSON.stringify(query));
  }
  assert.equal(desktop.calls.length, before, 'invalid queries never reach the backend');
  assert.equal(parseUiQuery({ role: 'Button' }).ok, true);
  await client.disconnect();
});

// ------------------------------------------------------------------ read / stale / cross-target

test('read returns the fresh value of exactly one element of the exact target', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);
  const box = (await client.findUiElements(targetId, { name: 'ARVEX Textbox' })).matches[0];
  assert.equal(box.value, 'hello arvex');

  desktop.ui.set(handle, () => ({ tree: formTree('Form', 'changed later') }));
  const read = await client.readUiElement(targetId, box.elementId);
  assert.equal(read.status, 'OK');
  assert.equal(read.element.elementId, box.elementId);
  assert.equal(read.element.value, 'changed later', 'read observes the current state, not a cached one');
  await client.disconnect();
});

test('elements are bound to one target: an element id from target A is rejected against target B', async () => {
  const { client, desktop } = await makeBridge();
  const a = await openWith(client, desktop, 'notepad');
  const b = await openWith(client, desktop, 'chrome'); // identical UI
  const aBox = (await client.findUiElements(a.targetId, { name: 'ARVEX Textbox' })).matches[0];
  const bBox = (await client.findUiElements(b.targetId, { name: 'ARVEX Textbox' })).matches[0];
  assert.notEqual(aBox.elementId, bBox.elementId);

  desktop.calls.length = 0;
  assert.deepEqual(await client.readUiElement(b.targetId, aBox.elementId), { status: 'REJECTED', code: 'WRONG_TARGET' });
  assert.deepEqual(await client.readUiElement(a.targetId, bBox.elementId), { status: 'REJECTED', code: 'WRONG_TARGET' });
  assert.equal(desktop.calls.length, 0, 'rejected before touching the backend');

  assert.equal((await client.readUiElement(a.targetId, aBox.elementId)).status, 'OK');
  assert.equal((await client.readUiElement(b.targetId, bBox.elementId)).status, 'OK');
  // every backend UI read carries only the handle of the target it was asked about
  const handles = desktop.callsTo('ui_snapshot').map((c) => c.args.windowHandle);
  assert.deepEqual(handles, [a.handle, b.handle]);
  await client.disconnect();
});

test('stale elements are rejected: vanished, renamed, unknown, forged, and raw backend ids', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);
  const button = (await client.findUiElements(targetId, { name: 'Test Button' })).matches[0];
  const box = (await client.findUiElements(targetId, { name: 'ARVEX Textbox' })).matches[0];

  // the button is removed and the textbox is renamed
  desktop.ui.set(handle, () => ({ tree: [n('Window', 'Form', {}, [n('Text', 'ARVEX Label'), n('Edit', 'Renamed Box', { value: 'x' })])] }));
  assert.deepEqual(await client.readUiElement(targetId, button.elementId), { status: 'STALE_ELEMENT' });
  assert.deepEqual(await client.readUiElement(targetId, box.elementId), { status: 'STALE_ELEMENT' });

  desktop.calls.length = 0;
  for (const forged of ['2', '11', 'el_0000000000000000', 'el_zzzzzzzzzzzzzzzz', '', null, undefined, 5, {}]) {
    assert.deepEqual(await client.readUiElement(targetId, forged), { status: 'STALE_ELEMENT' });
  }
  assert.equal(desktop.calls.length, 0, 'unknown element ids never reach the backend');
  await client.disconnect();
});

test('a stale target is reported as STALE_TARGET when reading a known element', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);
  const el = (await client.findUiElements(targetId, { role: 'Button' })).matches[0];
  desktop.remove(handle);
  desktop.calls.length = 0;
  assert.deepEqual(await client.readUiElement(targetId, el.elementId), { status: 'STALE_TARGET' });
  assert.equal(desktop.callsTo('ui_snapshot').length, 0);
  await client.disconnect();
});

test('duplicate siblings keep distinct, stable identities', async () => {
  const tree = [n('Window', 'W', {}, [n('Button', 'OK', { enabled: true }), n('Button', 'OK', { enabled: false })])];
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop, 'notepad', tree);
  const [first, second] = (await client.findUiElements(targetId, { name: 'OK' })).matches;
  assert.equal((await client.readUiElement(targetId, first.elementId)).element.enabled, true);
  assert.equal((await client.readUiElement(targetId, second.elementId)).element.enabled, false);
  await client.disconnect();
});

// ------------------------------------------------------------------ malformed payloads / timeouts / crashes

test('malformed backend payloads are rejected, never trusted', async () => {
  const cases = {
    'no tree': { content: [{ type: 'text', text: JSON.stringify({ success: true, kind: 'full' }) }], isError: false },
    'tree is a string': { content: [{ type: 'text', text: JSON.stringify({ success: true, tree: 'oops' }) }], isError: false },
    'tree is an empty array': { content: [{ type: 'text', text: JSON.stringify({ success: true, tree: [] }) }], isError: false },
    'tree of garbage nodes': { content: [{ type: 'text', text: JSON.stringify({ success: true, tree: [1, null, 'x', [], true] }) }], isError: false },
    'not JSON': { content: [{ type: 'text', text: 'The window contains a label and a textbox' }], isError: false },
    'no content': { content: [], isError: false },
    'not an object': 'nope',
  };
  for (const [label, raw] of Object.entries(cases)) {
    const { client, desktop } = await makeBridge();
    const { targetId, handle } = await openWith(client, desktop);
    desktop.raw.set(handle, raw);
    const snap = await client.getUiSnapshot(targetId);
    assert.equal(snap.status, 'FAILED', label);
    assert.equal((await client.findUiElements(targetId, { role: 'Button' })).status, 'FAILED', label);
    await client.disconnect();
  }
});

test('backend-reported failure and oversized payloads are FAILED results', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId, handle } = await openWith(client, desktop);

  desktop.raw.set(handle, fail('WindowNotFound'));
  assert.deepEqual(await client.getUiSnapshot(targetId), { status: 'FAILED', code: 'TOOL_FAILED' });

  const big = JSON.stringify({ success: true, tree: [{ type: 'Window', name: 'x'.repeat(3 * 1024 * 1024) }] });
  desktop.raw.set(handle, { content: [{ type: 'text', text: big }], isError: false });
  assert.deepEqual(await client.getUiSnapshot(targetId), { status: 'FAILED', code: 'INVALID_RESPONSE' });

  desktop.raw.delete(handle);
  assert.equal((await client.getUiSnapshot(targetId)).status, 'OK', 'the bridge is unaffected');
  await client.disconnect();
});

test('individual malformed nodes are skipped while well-formed ones are kept', async () => {
  const tree = [n('Window', 'W', {}, [
    'junk', null, 7, { type: 42, name: 'no role' }, { type: 'Bad Role;;', name: 'weird role' },
    n('Button', 'Good'),
    { type: 'Edit', name: 'Val', value: 12345, enabled: 'yes', children: 'not-an-array' },
  ])];
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop, 'notepad', tree);
  const { snapshot } = await client.getUiSnapshot(targetId);
  assert.ok(snapshot.elements.some((e) => e.name === 'Good' && e.role === 'Button'));
  const val = snapshot.elements.find((e) => e.name === 'Val');
  assert.equal(val.value, undefined, 'non-string value ignored');
  assert.equal(val.enabled, undefined, 'non-boolean enabled ignored');
  assert.ok(snapshot.elements.filter((e) => e.role === 'Unknown').length >= 1, 'unparseable roles collapse to Unknown');
  await client.disconnect();
});

test('a backend timeout is a FAILED/TIMEOUT result and the bridge keeps working', async () => {
  const { client, desktop } = await makeBridge(new FakeDesktop(), { uiLimits: { snapshotTimeoutMs: 40 } });
  const { targetId } = await openWith(client, desktop);
  desktop.silent.add('ui_snapshot');
  const started = Date.now();
  assert.deepEqual(await client.getUiSnapshot(targetId), { status: 'FAILED', code: 'TIMEOUT' });
  assert.deepEqual(await client.findUiElements(targetId, { role: 'Button' }), { status: 'FAILED', code: 'TIMEOUT' });
  assert.ok(Date.now() - started < 2000);
  desktop.silent.clear();
  assert.equal((await client.getUiSnapshot(targetId)).status, 'OK');
  await client.disconnect();
});

test('a backend crash never throws: FAILED results with a code', async () => {
  const { client, desktop, transport } = await makeBridge();
  const { targetId } = await openWith(client, desktop);
  const el = (await client.findUiElements(targetId, { role: 'Button' })).matches[0];

  desktop.silent.add('ui_snapshot');
  const pending = client.getUiSnapshot(targetId);
  await new Promise((r) => setTimeout(r, 20));
  transport().crash();
  assert.deepEqual(await pending, { status: 'FAILED', code: 'BACKEND_EXITED' });

  assert.deepEqual(await client.getUiSnapshot(targetId), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.deepEqual(await client.findUiElements(targetId, { role: 'Button' }), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.deepEqual(await client.readUiElement(targetId, el.elementId), { status: 'FAILED', code: 'NOT_CONNECTED' });
});

// ------------------------------------------------------------------ no interaction (structural)

test('UI read cannot click, type, press keys, move the mouse, or open/focus/close anything', async () => {
  const { client, desktop } = await makeBridge();
  const { targetId } = await openWith(client, desktop);
  const fgBefore = desktop.fg;
  desktop.calls.length = 0;

  const snap = await client.getUiSnapshot(targetId);
  const found = await client.findUiElements(targetId, { role: 'Button' });
  await client.readUiElement(targetId, found.matches[0].elementId);
  await client.findUiElements(targetId, { nameContains: 'ARVEX' });

  const allowed = new Set(['window_management:get_state', 'ui_snapshot:']);
  for (const call of desktop.calls) {
    assert.ok(allowed.has(`${call.name}:${call.args.action ?? ''}`), `unexpected backend call ${call.name}:${call.args.action}`);
    assert.ok(!JSON.stringify(call.args).includes('discardChanges'));
  }
  // ui_snapshot arguments are exactly windowHandle/mode/maxDepth: never an element id or a selector
  for (const call of desktop.callsTo('ui_snapshot')) {
    assert.deepEqual(Object.keys(call.args).sort(), ['maxDepth', 'mode', 'windowHandle']);
  }
  assert.equal(desktop.callsTo('window_management', 'activate').length, 0);
  assert.equal(desktop.callsTo('window_management', 'close').length, 0);
  assert.equal(desktop.callsTo('app').length, 0);
  assert.equal(desktop.fg, fgBefore, 'foreground untouched');
  assert.equal(snap.status, 'OK');
  await client.disconnect();
});

test('the backend allowlist enables ui_snapshot as the only UI tool: no click/type/keyboard/mouse/read/find', () => {
  assert.deepEqual([...WINDOWS_BACKEND_ARGS], ['--tools', 'window_management,app,ui_snapshot']);
  const enabled = WINDOWS_BACKEND_ARGS[1].split(',');
  const forbidden = ['ui_click', 'ui_type', 'ui_select', 'ui_batch', 'ui_macro', 'ui_read', 'ui_find', 'ui_wait', 'ui_read_table',
    'keyboard_control', 'mouse_control', 'clipboard', 'process', 'screenshot_control', 'file_open', 'file_save'];
  for (const tool of forbidden) assert.ok(!enabled.includes(tool), `${tool} must not be enabled`);
});

test('bridge source never names an interaction, OCR, clipboard, screenshot, file or process tool', () => {
  const dir = path.join(ROOT, 'electron/windowsBridge');
  const forbidden = ['ui_select', 'ui_batch', 'ui_macro', 'ui_read', 'ui_find', 'ui_wait', 'ui_read_table',
    'mouse_control', 'clipboard', 'process', 'screenshot_control', 'file_open', 'file_save'];
  // v0.5.0C2 opt-in interaction tools: their names may exist ONLY in the protocol constants file.
  const actOnly = ['ui_click', 'ui_type', 'keyboard_control'];
  for (const file of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (file !== 'windowsBackendProtocol.ts') {
      for (const tool of actOnly) assert.ok(!new RegExp(`['"\`]${tool}['"\`]`).test(code), `${file} references tool ${tool}`);
    }
    for (const tool of forbidden) {
      assert.ok(!new RegExp(`['"\`]${tool}['"\`]`).test(code), `${file} references tool ${tool}`);
    }
    // backend-side selectors/ids are never part of any call this bridge builds (arguments are proven exact in the behavioural test)
    assert.ok(!/includeChildren|automationId|namePattern|sortByProminence|nearElement/.test(code), `${file} must not build backend selector arguments`);
    // The role filter exists only for the per-app "content view" and is ALWAYS the fixed constant.
    for (const match of code.matchAll(/controlTypeFilter/g)) {
      assert.equal(file, 'windowsBackendClient.ts', `${file} must not mention controlTypeFilter`);
      assert.ok(/controlTypeFilter:\s*UI_CONTENT_ROLES/.test(code.slice(match.index, match.index + 60)), 'controlTypeFilter must be bound to UI_CONTENT_ROLES');
    }
  }
});

test('public UI API takes only targetId / elementId / a strict query (no handles, tools, selectors)', async () => {
  const proto = Object.getOwnPropertyNames(WindowsBackendClient.prototype);
  for (const name of ['getUiSnapshot', 'findUiElements', 'readUiElement']) assert.ok(proto.includes(name));
  assert.equal(WindowsBackendClient.prototype.getUiSnapshot.length, 1);
  assert.equal(WindowsBackendClient.prototype.findUiElements.length, 2);
  assert.equal(WindowsBackendClient.prototype.readUiElement.length, 2);
  for (const forbidden of ['callTool', 'request', 'send', 'snapshot', 'uiSnapshot', 'findByHandle']) assert.ok(!proto.includes(forbidden));
});

test('UI read is still not wired into Gemini or the Action Engine', () => {
  for (const file of ['electron/geminiLiveService.ts', 'electron/actionTools.ts', 'electron/main.ts', 'electron/preload.ts']) {
    assert.ok(!/windowsBridge/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} must not reference the bridge`);
  }
  const { ACTION_TOOLS } = require('../dist-electron/electron/actionTools.js');
  assert.ok(!JSON.stringify(ACTION_TOOLS).includes('windows.'));
});

// ------------------------------------------------------------------ pure model

test('flattenUiTree ignores backend ids, keeps order, and is iteration-safe on hostile input', () => {
  const tree = [{ id: '99', type: 'Window', name: 'T', children: [{ id: '5', type: 'Button', name: 'A' }, { id: '5', type: 'Button', name: 'A' }] }];
  const flat = flattenUiTree(tree, DEFAULT_UI_LIMITS);
  assert.deepEqual(flat.nodes.map((x) => [x.role, x.name, x.depth, x.parentIndex]), [['Window', 'T', 0, -1], ['Button', 'A', 1, 0], ['Button', 'A', 1, 0]]);
  assert.notEqual(flat.nodes[1].pathKey, flat.nodes[2].pathKey, 'duplicate siblings get distinct path keys');
  assert.ok(!flat.nodes[0].pathKey.includes('T'), 'the window title is not part of identity');
  assert.equal(flattenUiTree('not a tree', DEFAULT_UI_LIMITS).nodes.length, 0);
  assert.equal(flattenUiTree(undefined, DEFAULT_UI_LIMITS).nodes.length, 0);
});
