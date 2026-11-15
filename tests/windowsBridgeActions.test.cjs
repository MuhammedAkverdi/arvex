const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  WindowsBackendClient,
  WindowsBridgeError,
  AppRegistry,
} = require('../dist-electron/electron/windowsBridge/index.js');

const ROOT = path.join(__dirname, '..');
const TARGET_ID = /^win_[0-9a-f]{16}$/;

// ------------------------------------------------------------------ stateful fake desktop + backend

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify({ success: true, ...payload }) }], isError: false });
const fail = (errorCode) => ({ content: [{ type: 'text', text: JSON.stringify({ success: false, errorCode, error: 'x' }) }], isError: false });

class FakeDesktop {
  constructor() {
    this.windows = new Map();
    this.fg = null;
    this.calls = [];
    this.nextHandle = 1000;
    this.nextPid = 5000;
    this.blocked = new Set(); // handles whose close leaves the window open (unsaved-work prompt)
    this.silent = new Set(); // "tool:action" pairs the backend never receives/answers
    this.slow = new Set(); // "tool:action" pairs the backend executes but answers too late
    this.activateNoop = false; // activate succeeds but foreground does not change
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
    const w = { handle, title, processName, pid: pid ?? this.nextPid++, state: 'normal' };
    this.windows.set(handle, w);
    return w;
  }

  remove(handle) {
    this.windows.delete(handle);
    if (this.fg === handle) this.fg = [...this.windows.keys()].pop() ?? null;
  }

  /** Simulates a recycled handle: same handle number now belongs to a different process. */
  recycle(handle, processName, pid) {
    const w = this.windows.get(handle);
    w.processName = processName;
    w.pid = pid;
  }

  callsTo(tool, action) {
    return this.calls.filter((c) => c.name === tool && (action === undefined || c.args.action === action));
  }

  handle(name, args) {
    if (name === 'app') {
      const launcher = this.launchers[args.programPath];
      return launcher ? launcher(this, args) : fail('WindowNotFound');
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
        if (!this.windows.has(args.handle)) return fail('WindowNotFound');
        if (!this.activateNoop) this.fg = args.handle;
        return ok({ window: pub(this.windows.get(args.handle)) });
      case 'close':
        if (!this.windows.has(args.handle)) return fail('WindowNotFound');
        if (this.blocked.has(args.handle)) return fail('CloseFailed');
        this.remove(args.handle);
        return ok({ window: { handle: args.handle } });
      default:
        return fail('UnsupportedAction');
    }
  }
}

const pub = (w) => ({ handle: w.handle, title: w.title, className: 'C', processName: w.processName, pid: w.pid, bounds: [0, 0, 100, 100], state: w.state, monitorIndex: 0 });

class DesktopTransport {
  constructor(desktop) {
    this.desktop = desktop;
    this.dead = false;
    this.closeCalls = 0;
  }
  send(raw) {
    if (this.dead) throw new Error('pipe closed');
    const msg = JSON.parse(raw);
    if (msg.id === undefined) return;
    let reply;
    if (msg.method === 'initialize') reply = { result: { protocolVersion: '2025-06-18', serverInfo: { name: 'fake' }, capabilities: {} } };
    else if (msg.method === 'tools/list') reply = { result: { tools: [{ name: 'window_management', description: 'w' }, { name: 'app', description: 'a' }] } };
    else if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      this.desktop.calls.push({ name, args });
      const key = `${name}:${args.action ?? ''}`;
      if (this.desktop.silent.has(key)) return;
      const result = this.desktop.handle(name, args);
      if (this.desktop.slow.has(key)) return;
      reply = { result };
    } else reply = { error: { code: -32601, message: 'nope' } };
    setImmediate(() => this.lineHandler && this.lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })));
  }
  onMessageLine(h) { this.lineHandler = h; }
  onExit(h) { this.exitHandler = h; }
  onOversizedFrame(h) { this.oversized = h; }
  async close() { this.closeCalls++; this.dead = true; }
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
  return { client, desktop, logs, clock, transport: () => transport };
}

// ------------------------------------------------------------------ open: allowlist / fail closed

test('open of an approved app is accepted and yields an opaque targetId', async () => {
  const { client, desktop } = await makeBridge();
  const result = await client.openApplication('notepad');
  assert.equal(result.status, 'OPENED');
  assert.match(result.target.targetId, TARGET_ID);
  assert.equal(result.target.appId, 'notepad');
  assert.equal(result.target.displayName, 'Notepad');
  assert.equal(result.target.origin, 'launched');
  const launch = desktop.callsTo('app')[0].args;
  assert.equal(launch.programPath, 'notepad.exe');
  assert.deepEqual(Object.keys(launch).sort(), ['programPath', 'timeoutMs', 'waitForWindow']);
  await client.disconnect();
});

test('unknown appId is rejected fail-closed with no backend launch', async () => {
  const { client, desktop } = await makeBridge();
  const before = desktop.calls.length;
  assert.deepEqual(await client.openApplication('firefox'), { status: 'REJECTED', code: 'UNKNOWN_APP' });
  assert.equal(desktop.calls.length, before, 'no backend call at all');
  await client.disconnect();
});

test('raw executable paths, commands and malformed ids are rejected with no backend launch', async () => {
  const { client, desktop } = await makeBridge();
  const before = desktop.calls.length;
  const attempts = [
    'C:\\Windows\\System32\\notepad.exe', 'notepad.exe', '..\\evil', '/bin/sh', 'notepad --flag',
    'cmd /c calc', '', ' ', '__proto__', 'constructor', 'toString', 'NOTEPAD', null, undefined, 42, {}, ['notepad'],
  ];
  for (const attempt of attempts) {
    const result = await client.openApplication(attempt);
    assert.equal(result.status, 'REJECTED', `rejected: ${String(attempt)}`);
    assert.ok(['UNKNOWN_APP', 'INVALID_INPUT'].includes(result.code));
  }
  assert.equal(desktop.calls.length, before, 'nothing reached the backend');
  await client.disconnect();
});

test('app registry validates trusted configuration', () => {
  assert.throws(() => new AppRegistry([{ appId: 'Bad Id', displayName: 'x', programPath: 'x.exe', processNames: ['x'] }]), (e) => e.code === 'INVALID_INPUT');
  assert.throws(() => new AppRegistry([{ appId: 'ok', displayName: 'x', programPath: '', processNames: ['x'] }]), (e) => e.code === 'INVALID_INPUT');
  assert.throws(() => new AppRegistry([{ appId: 'ok', displayName: 'x', programPath: 'x.exe', processNames: [] }]), (e) => e.code === 'INVALID_INPUT');
  const dup = { appId: 'ok', displayName: 'x', programPath: 'x.exe', processNames: ['x'] };
  assert.throws(() => new AppRegistry([dup, dup]), (e) => e.code === 'INVALID_INPUT');
});

// ------------------------------------------------------------------ open: unique resolution

test('Store-style launch (backend reports failure but a window appears) resolves by handle diff', async () => {
  const desktop = new FakeDesktop();
  desktop.launchers['notepad.exe'] = (d) => {
    const w = d.add({ title: 'Untitled - Notepad', processName: 'Notepad' });
    d.fg = w.handle;
    return fail('SystemError'); // "Process has exited" although the window exists
  };
  const { client } = await makeBridge(desktop);
  const result = await client.openApplication('notepad');
  assert.equal(result.status, 'OPENED');
  await client.disconnect();
});

test('pre-existing windows are never bound when a unique new window appears', async () => {
  const desktop = new FakeDesktop();
  const old1 = desktop.add({ title: 'Doc1 - Google Chrome', processName: 'chrome' });
  const old2 = desktop.add({ title: 'Doc2 - Google Chrome', processName: 'chrome' });
  const { client } = await makeBridge(desktop);
  const result = await client.openApplication('chrome');
  assert.equal(result.status, 'OPENED');
  assert.equal(await (async () => (await client.closeWindow(result.target.targetId)).status)(), 'CLOSED');
  assert.ok(desktop.windows.has(old1.handle) && desktop.windows.has(old2.handle), 'user windows untouched');
  const closes = desktop.callsTo('window_management', 'close');
  assert.equal(closes.length, 1);
  assert.ok(![old1.handle, old2.handle].includes(closes[0].args.handle));
  await client.disconnect();
});

test('two new matching windows are AMBIGUOUS and no target is minted', async () => {
  const desktop = new FakeDesktop();
  desktop.launchers['notepad.exe'] = (d) => {
    const a = d.add({ title: 'brom_test.py - Notepad', processName: 'Notepad' }); // session restore
    d.add({ title: 'Untitled - Notepad', processName: 'Notepad' });
    d.fg = a.handle;
    return ok({ window: pub(a) });
  };
  const { client } = await makeBridge(desktop);
  const result = await client.openApplication('notepad');
  assert.deepEqual(result, { status: 'AMBIGUOUS', candidates: 2 });
  assert.equal(desktop.callsTo('window_management', 'close').length, 0);
  await client.disconnect();
});

test('a launch that the backend attributes to a pre-existing window of the same app is AMBIGUOUS', async () => {
  const desktop = new FakeDesktop();
  const existing = desktop.add({ title: 'Doc - Google Chrome', processName: 'chrome' });
  desktop.launchers['chrome.exe'] = (d) => {
    d.add({ title: 'Other - Google Chrome', processName: 'chrome' }); // unrelated new window appears
    return ok({ window: pub(existing) }); // backend says the launch landed in the existing one
  };
  const { client } = await makeBridge(desktop);
  assert.equal((await client.openApplication('chrome')).status, 'AMBIGUOUS');
  assert.equal(desktop.callsTo('window_management', 'close').length, 0);
  await client.disconnect();
});

test('a backend-reported handle that is not a window of the approved app is ignored (launcher wrapper)', async () => {
  const desktop = new FakeDesktop();
  desktop.launchers['chrome.exe'] = (d) => {
    const console = d.add({ title: 'launcher console', processName: 'conhost' });
    d.add({ title: 'A - Google Chrome', processName: 'chrome' });
    return ok({ window: pub(console) }); // backend names the wrapper, not the real window
  };
  const { client } = await makeBridge(desktop);
  const result = await client.openApplication('chrome');
  assert.equal(result.status, 'OPENED');
  assert.equal(result.target.title, 'A - Google Chrome');
  await client.disconnect();
});

test('a new window from a different process is not accepted', async () => {
  const desktop = new FakeDesktop();
  desktop.launchers['notepad.exe'] = (d) => { d.add({ title: 'Something', processName: 'calc' }); return ok({}); };
  const { client } = await makeBridge(desktop);
  assert.deepEqual(await client.openApplication('notepad'), { status: 'FAILED', code: 'NO_WINDOW' });
  await client.disconnect();
});

test('when no window ever appears, polling is bounded and the result is FAILED/NO_WINDOW', async () => {
  const desktop = new FakeDesktop();
  desktop.launchers['notepad.exe'] = () => ok({});
  const { client, clock } = await makeBridge(desktop);
  const result = await client.openApplication('notepad');
  assert.deepEqual(result, { status: 'FAILED', code: 'NO_WINDOW' });
  assert.ok(clock.t <= 1000 + 250, `bounded by the resolve timeout (elapsed ${clock.t}ms)`);
  assert.ok(desktop.callsTo('window_management', 'list').length <= 8, 'bounded number of polls');
  await client.disconnect();
});

test('existing-app semantics: 1 existing match resolves, >1 is AMBIGUOUS, launch failure never binds', async () => {
  const noNewWindow = (d) => { d.launchers['notepad.exe'] = () => ok({}); };

  const one = new FakeDesktop(); noNewWindow(one);
  const existing = one.add({ title: 'Untitled - Notepad', processName: 'Notepad' });
  const b1 = await makeBridge(one);
  const r1 = await b1.client.openApplication('notepad');
  assert.equal(r1.status, 'EXISTING');
  assert.equal(r1.target.origin, 'existing');
  assert.ok(one.windows.has(existing.handle));
  await b1.client.disconnect();

  const two = new FakeDesktop(); noNewWindow(two);
  two.add({ title: 'a - Notepad', processName: 'Notepad' });
  two.add({ title: 'b - Notepad', processName: 'Notepad' });
  const b2 = await makeBridge(two);
  assert.deepEqual(await b2.client.openApplication('notepad'), { status: 'AMBIGUOUS', candidates: 2 });
  await b2.client.disconnect();

  const failed = new FakeDesktop();
  failed.launchers['notepad.exe'] = () => fail('SystemError');
  failed.add({ title: 'Untitled - Notepad', processName: 'Notepad' });
  const b3 = await makeBridge(failed);
  assert.deepEqual(await b3.client.openApplication('notepad'), { status: 'FAILED', code: 'NO_WINDOW' });
  await b3.client.disconnect();
});

test('resolveApplicationWindow: 0 -> NOT_FOUND, 1 -> RESOLVED, >1 -> AMBIGUOUS (never "first window")', async () => {
  const desktop = new FakeDesktop();
  const { client } = await makeBridge(desktop);
  assert.deepEqual(await client.resolveApplicationWindow('chrome'), { status: 'NOT_FOUND' });

  desktop.add({ title: 'One - Google Chrome', processName: 'chrome' });
  const one = await client.resolveApplicationWindow('chrome');
  assert.equal(one.status, 'RESOLVED');
  assert.equal(one.target.origin, 'existing');

  desktop.add({ title: 'Two - Google Chrome', processName: 'chrome' });
  assert.deepEqual(await client.resolveApplicationWindow('chrome'), { status: 'AMBIGUOUS', candidates: 2 });
  assert.equal((await client.resolveApplicationWindow('nope')).status, 'REJECTED');
  await client.disconnect();
});

test('app registry title evidence tells same-process windows apart', async () => {
  const desktop = new FakeDesktop();
  const spike = (id, title) => ({ appId: id, displayName: id, programPath: 'ps.exe', launchArguments: `-Title ${title}`, processNames: ['powershell'], titleContains: title });
  desktop.launchers['ps.exe'] = (d, args) => {
    const title = args.arguments.split(' ')[1];
    const w = d.add({ title, processName: 'powershell' });
    d.fg = w.handle;
    return ok({ window: pub(w) });
  };
  const { client } = await makeBridge(desktop, { approvedApps: [spike('spike-a', 'SPIKE-A'), spike('spike-b', 'SPIKE-B')] });
  const a = await client.openApplication('spike-a');
  const b = await client.openApplication('spike-b');
  assert.equal(a.status, 'OPENED');
  assert.equal(b.status, 'OPENED');
  assert.notEqual(a.target.targetId, b.target.targetId);
  assert.equal(a.target.title, 'SPIKE-A');
  assert.equal(desktop.callsTo('app')[0].args.arguments, '-Title SPIKE-A', 'launch arguments come from the registry');
  await client.disconnect();
});

// ------------------------------------------------------------------ target identity

test('targetId hides the backend handle and pid from the caller API', async () => {
  const { client, desktop } = await makeBridge();
  const result = await client.openApplication('notepad');
  const [w] = [...desktop.windows.values()];
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(w.handle) || w.handle.length < 3, 'no handle');
  assert.ok(!serialized.includes(String(w.pid)), 'no pid');
  assert.deepEqual(Object.keys(result.target).sort(), ['appId', 'createdAt', 'displayName', 'origin', 'processName', 'targetId', 'title']);
  const focus = await client.focusWindow(result.target.targetId);
  assert.ok(!JSON.stringify(focus).includes(String(w.pid)));
  await client.disconnect();
});

test('raw handles and forged ids are not target authority', async () => {
  const { client, desktop } = await makeBridge();
  const opened = await client.openApplication('notepad');
  const handle = [...desktop.windows.keys()][0];
  const before = desktop.calls.length;
  for (const forged of [handle, `win_${'0'.repeat(16)}`, 'win_zzzzzzzzzzzzzzzz', '', null, undefined, 7, {}]) {
    assert.equal((await client.focusWindow(forged)).status, 'STALE_TARGET');
    assert.equal((await client.closeWindow(forged)).status, 'STALE_TARGET');
  }
  assert.equal(desktop.calls.length, before, 'no backend call for unknown targets');
  assert.ok(desktop.windows.has(handle));
  assert.match(opened.target.targetId, TARGET_ID);
  await client.disconnect();
});

// ------------------------------------------------------------------ focus

test('focus uses the stored exact target and verifies the foreground', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const aHandle = [...desktop.windows.keys()][0];
  const other = desktop.add({ title: 'Other', processName: 'other' });
  desktop.fg = other.handle;

  const result = await client.focusWindow(a.target.targetId);
  assert.equal(result.status, 'FOCUSED');
  assert.equal(desktop.fg, aHandle);
  const activates = desktop.callsTo('window_management', 'activate');
  assert.equal(activates.length, 1);
  assert.deepEqual(activates[0].args, { action: 'activate', handle: aHandle });
  await client.disconnect();
});

test('focus that Windows does not honor is reported as FOCUS_REQUESTED, not FOCUSED', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const other = desktop.add({ title: 'Other', processName: 'other' });
  desktop.fg = other.handle;
  desktop.activateNoop = true;
  assert.equal((await client.focusWindow(a.target.targetId)).status, 'FOCUS_REQUESTED');
  await client.disconnect();
});

test('focus of a stale target fails closed without activating anything', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const handle = [...desktop.windows.keys()][0];
  const bystander = desktop.add({ title: 'Bystander', processName: 'other' });
  desktop.fg = bystander.handle;
  desktop.remove(handle); // closed behind our back
  desktop.fg = bystander.handle;

  assert.equal((await client.focusWindow(a.target.targetId)).status, 'STALE_TARGET');
  assert.equal(desktop.callsTo('window_management', 'activate').length, 0);
  assert.equal(desktop.fg, bystander.handle, 'foreground untouched');
  await client.disconnect();
});

test('a recycled handle (same number, different process) is stale, never acted on', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const handle = [...desktop.windows.keys()][0];
  desktop.recycle(handle, 'someOtherApp', 99999);

  assert.equal((await client.focusWindow(a.target.targetId)).status, 'STALE_TARGET');
  assert.equal((await client.closeWindow(a.target.targetId)).status, 'STALE_TARGET');
  assert.equal(desktop.callsTo('window_management', 'activate').length, 0);
  assert.equal(desktop.callsTo('window_management', 'close').length, 0);
  assert.ok(desktop.windows.has(handle), 'the unrelated window survives');
  await client.disconnect();
});

test('a backend answering for a different window than asked is AMBIGUOUS and nothing is sent', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const original = desktop.handle.bind(desktop);
  desktop.handle = (name, args) => {
    if (name === 'window_management' && args.action === 'get_state') {
      return ok({ window: { handle: '777777', title: 'x', processName: 'Notepad', pid: 1 } });
    }
    return original(name, args);
  };
  assert.equal((await client.focusWindow(a.target.targetId)).status, 'AMBIGUOUS');
  assert.equal((await client.closeWindow(a.target.targetId)).status, 'AMBIGUOUS');
  assert.equal(desktop.callsTo('window_management', 'activate').length, 0);
  assert.equal(desktop.callsTo('window_management', 'close').length, 0);
  await client.disconnect();
});

// ------------------------------------------------------------------ close

test('close uses the stored exact target, sends exactly {action, handle}, and verifies it is gone', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const handle = [...desktop.windows.keys()][0];
  assert.deepEqual(await client.closeWindow(a.target.targetId), { status: 'CLOSED' });
  const closes = desktop.callsTo('window_management', 'close');
  assert.equal(closes.length, 1);
  assert.deepEqual(closes[0].args, { action: 'close', handle });
  assert.equal(desktop.windows.size, 0);
  await client.disconnect();
});

test('CRITICAL: open A, B becomes foreground, close A -> A closes, B stays alive and foreground', async () => {
  const desktop = new FakeDesktop();
  desktop.launchers['ps.exe'] = (d, args) => {
    const title = args.arguments;
    const w = d.add({ title, processName: 'powershell' });
    d.fg = w.handle;
    return ok({ window: pub(w) });
  };
  const apps = ['A', 'B'].map((n) => ({ appId: `win-${n.toLowerCase()}`, displayName: n, programPath: 'ps.exe', launchArguments: `SPIKE-${n}`, processNames: ['powershell'], titleContains: `SPIKE-${n}` }));
  const { client } = await makeBridge(desktop, { approvedApps: apps });

  const a = await client.openApplication('win-a');
  const b = await client.openApplication('win-b');
  assert.equal(a.status, 'OPENED');
  assert.equal(b.status, 'OPENED');
  const [handleA, handleB] = [...desktop.windows.keys()];
  assert.equal(desktop.fg, handleB, 'B is the foreground window');

  assert.deepEqual(await client.closeWindow(a.target.targetId), { status: 'CLOSED' });
  assert.ok(!desktop.windows.has(handleA), 'A closed');
  assert.ok(desktop.windows.has(handleB), 'B still alive');
  assert.equal(desktop.fg, handleB, 'B still foreground');
  const closes = desktop.callsTo('window_management', 'close');
  assert.deepEqual(closes.map((c) => c.args.handle), [handleA], 'only A was ever sent a close');
  await client.disconnect();
});

test('a foreground change after open does not change which window is closed', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const handleA = [...desktop.windows.keys()][0];
  for (let i = 0; i < 3; i++) desktop.fg = desktop.add({ title: `Unrelated ${i}`, processName: 'other' }).handle;
  const fgBefore = desktop.fg;
  assert.equal((await client.closeWindow(a.target.targetId)).status, 'CLOSED');
  assert.ok(!desktop.windows.has(handleA));
  assert.equal(desktop.windows.size, 3);
  assert.equal(desktop.fg, fgBefore);
  await client.disconnect();
});

test('close never falls back to the foreground window (stale, unknown and failing targets)', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const handleA = [...desktop.windows.keys()][0];
  const victim = desktop.add({ title: 'User document', processName: 'winword' });
  desktop.fg = victim.handle;
  desktop.remove(handleA);
  desktop.fg = victim.handle;

  assert.equal((await client.closeWindow(a.target.targetId)).status, 'STALE_TARGET');
  assert.equal((await client.closeWindow('win_deadbeefdeadbeef')).status, 'STALE_TARGET');
  assert.equal(desktop.callsTo('window_management', 'close').length, 0);
  assert.ok(desktop.windows.has(victim.handle));
  await client.disconnect();
});

test('close never invokes process kill, never sends discardChanges, and only uses allowlisted calls', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  await client.focusWindow(a.target.targetId);
  await client.closeWindow(a.target.targetId);
  await client.closeWindow(a.target.targetId);
  const allowed = { window_management: ['list', 'get_foreground', 'get_state', 'activate', 'close'], app: [undefined] };
  for (const call of desktop.calls) {
    assert.ok(Object.keys(allowed).includes(call.name), `tool ${call.name}`);
    assert.ok(allowed[call.name].includes(call.args.action), `action ${call.args.action}`);
    assert.ok(!JSON.stringify(call.args).includes('discardChanges'));
  }
  assert.equal(desktop.callsTo('process').length, 0);
  assert.ok(!desktop.calls.some((c) => ['mouse_control', 'keyboard_control', 'clipboard', 'ui_click', 'ui_type'].includes(c.name)));
  await client.disconnect();
});

test('an unsaved-work prompt is respected: CLOSE_REQUESTED, window stays, nothing is forced', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const handle = [...desktop.windows.keys()][0];
  desktop.blocked.add(handle);

  const result = await client.closeWindow(a.target.targetId);
  assert.deepEqual(result, { status: 'CLOSE_REQUESTED' });
  assert.ok(desktop.windows.has(handle), 'window still open for the user to answer');
  assert.equal(desktop.callsTo('window_management', 'close').length, 1, 'no retry storm');
  assert.equal(desktop.callsTo('process').length, 0);
  assert.ok(!desktop.calls.some((c) => JSON.stringify(c.args).includes('discardChanges')));

  // once the user resolves the prompt, the same exact target can be closed
  desktop.blocked.delete(handle);
  assert.equal((await client.closeWindow(a.target.targetId)).status, 'CLOSED');
  await client.disconnect();
});

test('duplicate close is safe and idempotent; concurrent closes share one backend close', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  const [first, second] = await Promise.all([client.closeWindow(a.target.targetId), client.closeWindow(a.target.targetId)]);
  assert.equal(first.status, 'CLOSED');
  assert.equal(second.status, 'CLOSED');
  assert.equal(desktop.callsTo('window_management', 'close').length, 1);

  const third = await client.closeWindow(a.target.targetId);
  assert.deepEqual(third, { status: 'CLOSED', alreadyClosed: true });
  assert.equal(desktop.callsTo('window_management', 'close').length, 1, 'no second close ever reached the backend');

  // a closed target can no longer be focused
  assert.equal((await client.focusWindow(a.target.targetId)).status, 'STALE_TARGET');
  await client.disconnect();
});

test('a target that vanished before close is STALE_TARGET, not an error', async () => {
  const { client, desktop } = await makeBridge();
  const a = await client.openApplication('notepad');
  desktop.remove([...desktop.windows.keys()][0]);
  assert.deepEqual(await client.closeWindow(a.target.targetId), { status: 'STALE_TARGET' });
  assert.deepEqual(await client.closeWindow(a.target.targetId), { status: 'STALE_TARGET' });
  await client.disconnect();
});

// ------------------------------------------------------------------ timeouts / crashes

test('a backend timeout during close is a FAILED/TIMEOUT result and the bridge keeps working', async () => {
  const desktop = new FakeDesktop();
  const { client } = await makeBridge(desktop, { requestTimeoutMs: 40 });
  const a = await client.openApplication('notepad');
  desktop.silent.add('window_management:close');
  const started = Date.now();
  const result = await client.closeWindow(a.target.targetId);
  assert.deepEqual(result, { status: 'FAILED', code: 'TIMEOUT' });
  assert.ok(Date.now() - started < 1500);

  desktop.silent.clear();
  assert.equal((await client.closeWindow(a.target.targetId)).status, 'CLOSED');
  await client.disconnect();
});

test('a timeout during launch still resolves from the window list evidence', async () => {
  const desktop = new FakeDesktop();
  desktop.slow.add('app:');
  desktop.launchers['notepad.exe'] = (d) => { d.add({ title: 'Untitled - Notepad', processName: 'Notepad' }); return ok({}); };
  const { client } = await makeBridge(desktop, { requestTimeoutMs: 40, actionTiming: { launchRequestTimeoutMs: 40, pollIntervalMs: 250, launchResolveTimeoutMs: 1000, focusVerifyTimeoutMs: 500, closeVerifyTimeoutMs: 1000 } });
  const result = await client.openApplication('notepad');
  assert.equal(result.status, 'OPENED');
  await client.disconnect();
});

test('a backend crash during open/focus/close returns FAILED results and never throws', async () => {
  const desktop = new FakeDesktop();
  const { client, transport } = await makeBridge(desktop);
  const a = await client.openApplication('notepad');

  transport().crash();
  assert.deepEqual(await client.openApplication('chrome'), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.deepEqual(await client.focusWindow(a.target.targetId), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.deepEqual(await client.closeWindow(a.target.targetId), { status: 'FAILED', code: 'NOT_CONNECTED' });
  assert.equal((await client.resolveApplicationWindow('chrome')).status, 'FAILED');
});

test('a crash in the middle of a close request fails that request cleanly', async () => {
  const desktop = new FakeDesktop();
  const { client, transport } = await makeBridge(desktop);
  const a = await client.openApplication('notepad');
  desktop.silent.add('window_management:close');
  const pending = client.closeWindow(a.target.targetId);
  await new Promise((r) => setTimeout(r, 20));
  transport().crash();
  assert.deepEqual(await pending, { status: 'FAILED', code: 'BACKEND_EXITED' });
});

test('after a crash a reconnect keeps registered targets usable (exact identity is re-verified)', async () => {
  const desktop = new FakeDesktop();
  const { client, transport } = await makeBridge(desktop);
  const a = await client.openApplication('notepad');
  transport().crash();
  await client.connect();
  assert.equal((await client.closeWindow(a.target.targetId)).status, 'CLOSED');
  await client.disconnect();
});

// ------------------------------------------------------------------ static guarantees

test('bridge sources contain no discardChanges argument, process tool, or foreground-close fallback', () => {
  const dir = path.join(ROOT, 'electron/windowsBridge');
  for (const file of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/discardChanges\s*[:=]/.test(code), `${file}: discardChanges must never be sent`);
    assert.ok(!/['"`]process['"`]/.test(code), `${file}: no process tool`);
    assert.ok(!/['"`](mouse_control|clipboard|screenshot_control)['"`]/.test(code), `${file}: no mouse/clipboard/screenshot tools`);
    // v0.5.0C2: the three opt-in interaction tool names live ONLY in the protocol constants file.
    if (file !== 'windowsBackendProtocol.ts') {
      assert.ok(!/['"`](keyboard_control|ui_click|ui_type)['"`]/.test(code), `${file}: interaction tool names belong in the protocol file only`);
    }
    assert.ok(!/child_process|powershell|execSync/i.test(file === 'windowsBackendProcess.ts' ? '' : code), `${file}: no shell fallback`);
  }
  const actions = fs.readFileSync(path.join(dir, 'windowsActions.ts'), 'utf8');
  assert.ok(!/getForeground\(\)[\s\S]{0,200}port\.close/.test(actions), 'close is never derived from the foreground window');
});

test('actions are still not wired into Gemini or the Action Engine (v0.5.0B is bridge-only)', () => {
  for (const file of ['electron/geminiLiveService.ts', 'electron/actionTools.ts', 'electron/main.ts', 'electron/preload.ts']) {
    assert.ok(!/windowsBridge/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} must not reference the bridge`);
  }
  const { ACTION_TOOLS } = require('../dist-electron/electron/actionTools.js');
  assert.ok(!JSON.stringify(ACTION_TOOLS).includes('windows.'));
});
