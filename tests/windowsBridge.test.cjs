const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  WindowsBackendClient,
  WindowsBridgeError,
  WINDOWS_BACKEND_ARGS,
  buildBackendEnv,
  createProcessTransport,
  resolveWindowsBackendPath,
} = require('../dist-electron/electron/windowsBridge/index.js');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(predicate, label, ms = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error(`until timeout: ${label}`);
    await sleep(2);
  }
}

// ------------------------------------------------------------------ fakes

const TOOLS = [
  { name: 'window_management', description: 'Find, list and manage windows', inputSchema: { type: 'object' } },
];

const toolResult = (payload, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], isError });

class FakeTransport {
  constructor(opts = {}) {
    this.opts = opts;
    this.sent = [];
    this.held = [];
    this.hold = false;
    this.dead = false;
    this.closeCalls = 0;
    this.closeGrace = [];
  }

  send(raw) {
    if (this.dead) throw new Error('pipe closed');
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (msg.id === undefined) return; // notification
    if (msg.method === 'tools/call' && this.hold) {
      this.held.push(msg);
      return;
    }
    const reply = this.opts.respond ? this.opts.respond(msg, this) : this.defaultRespond(msg);
    if (reply === undefined) return; // stay silent (timeout tests)
    setImmediate(() => this.lineHandler && this.emit({ jsonrpc: '2.0', id: msg.id, ...reply }));
  }

  defaultRespond(msg) {
    if (msg.method === 'initialize') {
      return { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } };
    }
    if (msg.method === 'tools/list') return { result: { tools: this.opts.tools ?? TOOLS } };
    if (msg.method === 'tools/call') return { result: this.opts.callResult ? this.opts.callResult(msg) : this.callResult(msg) };
    return { error: { code: -32601, message: 'nope' } };
  }

  callResult(msg) {
    const { name, arguments: args } = msg.params;
    assert.equal(name, 'window_management');
    if (args.action === 'list') return toolResult({ success: true, windows: [{ handle: '11', title: 'One', processName: 'chrome', monitorIndex: 0 }], count: 1 });
    if (args.action === 'get_foreground') {
      return toolResult({ success: true, window: { handle: '11', title: 'One', className: 'X', processName: 'chrome', pid: 5, bounds: [1, 2, 3, 4], state: 'normal', monitorIndex: 0, isForeground: true } });
    }
    return toolResult({ success: false, errorCode: 'Nope' });
  }

  reply(msg, payload) {
    this.emit({ jsonrpc: '2.0', id: msg.id, result: payload });
  }

  emit(obj) { this.lineHandler(typeof obj === 'string' ? obj : JSON.stringify(obj)); }
  crash() { this.dead = true; this.exitHandler({ code: 1, signal: null }); }
  onMessageLine(h) { this.lineHandler = h; }
  onExit(h) { this.exitHandler = h; }
  onOversizedFrame(h) { this.oversizedHandler = h; }
  async close(graceMs) { this.closeCalls++; this.closeGrace.push(graceMs); this.dead = true; }
}

function makeClient(transportOpts = {}, clientOpts = {}) {
  const transports = [];
  const logs = [];
  const client = new WindowsBackendClient({
    transportFactory: () => {
      const t = new FakeTransport(transportOpts);
      transports.push(t);
      return t;
    },
    log: (l) => logs.push(l),
    requestTimeoutMs: 1000,
    connectTimeoutMs: 1000,
    shutdownGraceMs: 10,
    ...clientOpts,
  });
  return { client, transports, logs };
}

// ------------------------------------------------------------------ handshake

test('connect performs initialize -> initialized -> tools/list and becomes ready', async () => {
  const { client, transports, logs } = makeClient();
  await client.connect();
  const methods = transports[0].sent.map((m) => m.method);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  const init = transports[0].sent[0];
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.params.protocolVersion, '2025-06-18');
  assert.equal(transports[0].sent[1].id, undefined, 'initialized is a notification');
  assert.deepEqual(logs, ['[WINDOWS BRIDGE] backend_start', '[WINDOWS BRIDGE] connected', '[WINDOWS BRIDGE] tools=1']);
  await client.connect(); // idempotent
  assert.equal(transports.length, 1);
  await client.disconnect();
});

test('concurrent connect() calls share one handshake', async () => {
  const { client, transports } = makeClient();
  await Promise.all([client.connect(), client.connect(), client.connect()]);
  assert.equal(transports.length, 1);
  await client.disconnect();
});

test('initialize error fails cleanly, tears the transport down, and allows a fresh connect', async () => {
  let fail = true;
  const { client, transports, logs } = makeClient({
    respond: (msg, t) => (fail && msg.method === 'initialize' ? { error: { code: -32000, message: 'boom' } } : t.defaultRespond(msg)),
  });
  await assert.rejects(client.connect(), (e) => e instanceof WindowsBridgeError && e.code === 'INITIALIZE_FAILED');
  assert.equal(transports[0].closeCalls, 1);
  assert.ok(logs.includes('[WINDOWS BRIDGE] error code=INITIALIZE_FAILED'));
  await assert.rejects(client.listWindows(), (e) => e.code === 'NOT_CONNECTED');
  fail = false;
  await client.connect();
  assert.equal(transports.length, 2);
  await client.disconnect();
});

test('non-MCP initialize result is rejected', async () => {
  const { client } = makeClient({ respond: (msg, t) => (msg.method === 'initialize' ? { result: { hello: 'world' } } : t.defaultRespond(msg)) });
  await assert.rejects(client.connect(), (e) => e.code === 'INITIALIZE_FAILED');
});

test('connect fails with MISSING_TOOL when window_management is not offered', async () => {
  const { client, transports } = makeClient({ tools: [{ name: 'clipboard', description: 'x' }] });
  await assert.rejects(client.connect(), (e) => e.code === 'MISSING_TOOL');
  assert.equal(transports[0].closeCalls, 1);
});

test('spawn/config failure surfaces the factory error code without crashing', async () => {
  const client = new WindowsBackendClient({
    transportFactory: () => { throw new WindowsBridgeError('BACKEND_UNAVAILABLE', 'Windows backend unavailable.'); },
    log: () => {},
  });
  await assert.rejects(client.connect(), (e) => e.code === 'BACKEND_UNAVAILABLE');
  await assert.rejects(client.listWindows(), (e) => e.code === 'NOT_CONNECTED');
});

test('requests before connect fail with NOT_CONNECTED', async () => {
  const { client } = makeClient();
  await assert.rejects(client.listTools(), (e) => e.code === 'NOT_CONNECTED');
  await assert.rejects(client.listWindows(), (e) => e.code === 'NOT_CONNECTED');
  await assert.rejects(client.getForegroundWindow(), (e) => e.code === 'NOT_CONNECTED');
});

// ------------------------------------------------------------------ tools/list

test('listTools returns only safe bounded descriptors', async () => {
  const long = 'x'.repeat(1000);
  const { client } = makeClient({
    tools: [
      { name: 'window_management', description: long, inputSchema: { secret: 1 } },
      { name: 'bad name with spaces', description: 'dropped' },
      { name: 42 },
      'nonsense',
    ],
  });
  await client.connect();
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.deepEqual(Object.keys(tools[0]).sort(), ['description', 'name']);
  assert.equal(tools[0].name, 'window_management');
  assert.ok(tools[0].description.length <= 300);
  await client.disconnect();
});

// ------------------------------------------------------------------ correlation / concurrency

test('request ids are unique and responses correlate even when answered out of order', async () => {
  const { client, transports } = makeClient();
  await client.connect();
  const t = transports[0];
  t.hold = true;

  const pList = client.listWindows();
  const pFg = client.getForegroundWindow();
  const pList2 = client.listWindows();
  await until(() => t.held.length === 3, 'three held calls');

  const ids = t.sent.filter((m) => m.id !== undefined).map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, 'ids unique');

  const [a, b, c] = t.held;
  assert.equal(a.params.arguments.action, 'list');
  assert.equal(b.params.arguments.action, 'get_foreground');
  // answer in reverse order, with distinguishable payloads
  t.reply(c, toolResult({ success: true, windows: [{ handle: '3', title: 'third', processName: 'p3' }] }));
  t.reply(b, toolResult({ success: true, window: { handle: '2', title: 'fg', processName: 'p2' } }));
  t.reply(a, toolResult({ success: true, windows: [{ handle: '1', title: 'first', processName: 'p1' }] }));

  assert.equal((await pList)[0].handle, '1');
  assert.equal((await pFg).handle, '2');
  assert.equal((await pList2)[0].handle, '3');
  await client.disconnect();
});

test('many concurrent calls never cross responses', async () => {
  const { client } = makeClient({
    respond: (msg, t) => {
      if (msg.method !== 'tools/call') return t.defaultRespond(msg);
      // echo the request id into the title so a crossed response is detectable
      return { result: toolResult({ success: true, windows: [{ handle: String(msg.id), title: `req-${msg.id}`, processName: 'p' }] }) };
    },
  });
  await client.connect();
  const results = await Promise.all(Array.from({ length: 25 }, () => client.listWindows()));
  for (const windows of results) assert.equal(`req-${windows[0].handle}`, windows[0].title);
  assert.equal(new Set(results.map((w) => w[0].handle)).size, 25);
  await client.disconnect();
});

test('unknown / duplicate response ids are ignored', async () => {
  const { client, transports } = makeClient();
  await client.connect();
  transports[0].emit({ jsonrpc: '2.0', id: 9999, result: toolResult({ success: true, windows: [] }) });
  transports[0].emit('not json at all');
  transports[0].emit({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } });
  assert.equal((await client.listWindows()).length, 1);
  await client.disconnect();
});

test('server-initiated requests are answered with method-not-found', async () => {
  const { client, transports } = makeClient();
  await client.connect();
  transports[0].emit({ jsonrpc: '2.0', id: 'srv-1', method: 'roots/list' });
  const reply = transports[0].sent.find((m) => m.id === 'srv-1');
  assert.equal(reply.error.code, -32601);
  await client.disconnect();
});

// ------------------------------------------------------------------ timeout / crash

test('a request that never gets answered rejects with TIMEOUT within bounds, and the bridge survives', async () => {
  let silent = true;
  const { client, transports } = makeClient(
    { respond: (msg, t) => (msg.method === 'tools/call' && silent ? undefined : t.defaultRespond(msg)) },
    { requestTimeoutMs: 60 },
  );
  await client.connect();
  const started = Date.now();
  await assert.rejects(client.listWindows(), (e) => e instanceof WindowsBridgeError && e.code === 'TIMEOUT');
  assert.ok(Date.now() - started < 1000, 'bounded');
  const cancelled = transports[0].sent.find((m) => m.method === 'notifications/cancelled');
  assert.ok(cancelled, 'backend told the request was cancelled');

  // a late reply for the timed-out id must not resolve or break anything
  const timedOutId = transports[0].sent.filter((m) => m.method === 'tools/call')[0].id;
  transports[0].emit({ jsonrpc: '2.0', id: timedOutId, result: toolResult({ success: true, windows: [] }) });

  silent = false;
  assert.equal((await client.listWindows()).length, 1, 'next call still works');
  await client.disconnect();
});

test('handshake timeout fails connect with TIMEOUT and cleans up', async () => {
  const { client, transports } = makeClient({ respond: () => undefined }, { connectTimeoutMs: 50 });
  const started = Date.now();
  await assert.rejects(client.connect(), (e) => e.code === 'TIMEOUT');
  assert.ok(Date.now() - started < 1000);
  assert.equal(transports[0].closeCalls, 1);
});

test('unexpected backend exit fails every pending request and marks the bridge disconnected', async () => {
  const { client, transports, logs } = makeClient();
  await client.connect();
  const t = transports[0];
  t.hold = true;
  const p1 = client.listWindows();
  const p2 = client.getForegroundWindow();
  await until(() => t.held.length === 2, 'two held');
  t.crash();
  await assert.rejects(p1, (e) => e.code === 'BACKEND_EXITED');
  await assert.rejects(p2, (e) => e.code === 'BACKEND_EXITED');
  await assert.rejects(client.listWindows(), (e) => e.code === 'NOT_CONNECTED');
  assert.ok(logs.includes('[WINDOWS BRIDGE] error code=BACKEND_EXITED'));
  assert.ok(logs.includes('[WINDOWS BRIDGE] disconnected'));
  // recoverable with a fresh connect
  await client.connect();
  assert.equal((await client.listWindows()).length, 1);
  await client.disconnect();
});

test('backend exit during the handshake fails connect with BACKEND_EXITED', async () => {
  const { client } = makeClient({ respond: (msg, t) => { setImmediate(() => t.crash()); return undefined; } });
  await assert.rejects(client.connect(), (e) => e.code === 'BACKEND_EXITED');
});

test('oversized frame is a protocol error that fails pending requests and closes the transport', async () => {
  const { client, transports } = makeClient();
  await client.connect();
  const t = transports[0];
  t.hold = true;
  const p = client.listWindows();
  await until(() => t.held.length === 1, 'held');
  t.oversizedHandler();
  await assert.rejects(p, (e) => e.code === 'PROTOCOL_ERROR');
  await until(() => t.closeCalls === 1, 'transport closed');
});

test('a failing tool call does not disturb the connection', async () => {
  let fail = true;
  const { client } = makeClient({
    callResult: (msg) => (fail ? toolResult({ success: false, errorCode: 'WindowNotFound' }) : toolResult({ success: true, windows: [] })),
  });
  await client.connect();
  await assert.rejects(client.listWindows(), (e) => e.code === 'TOOL_FAILED' && /WindowNotFound/.test(e.message));
  fail = false;
  assert.deepEqual(await client.listWindows(), []);
  await client.disconnect();
});

test('JSON-RPC error responses propagate as BACKEND_ERROR', async () => {
  const { client } = makeClient({
    respond: (msg, t) => (msg.method === 'tools/call' ? { error: { code: -32602, message: "Unknown tool: 'x'" } } : t.defaultRespond(msg)),
  });
  await client.connect();
  await assert.rejects(client.listWindows(), (e) => e.code === 'BACKEND_ERROR');
  await client.disconnect();
});

// ------------------------------------------------------------------ disconnect

test('disconnect closes the transport once, is idempotent, and resolves cleanly', async () => {
  const { client, transports, logs } = makeClient();
  await client.connect();
  await Promise.all([client.disconnect(), client.disconnect()]);
  await client.disconnect();
  assert.equal(transports[0].closeCalls, 1);
  assert.equal(logs.filter((l) => l.endsWith('disconnected')).length, 1);
  await assert.rejects(client.listWindows(), (e) => e.code === 'NOT_CONNECTED');
});

test('disconnect without ever connecting resolves', async () => {
  const { client } = makeClient();
  await client.disconnect();
});

test('disconnect rejects in-flight requests with NOT_CONNECTED', async () => {
  const { client, transports } = makeClient();
  await client.connect();
  transports[0].hold = true;
  const p = client.listWindows();
  await until(() => transports[0].held.length === 1, 'held');
  await client.disconnect();
  await assert.rejects(p, (e) => e.code === 'NOT_CONNECTED');
});

// ------------------------------------------------------------------ mapping

test('listWindows maps backend windows to bounded SafeWindowInfo and drops junk', async () => {
  const rawWindows = [
    { handle: '133638', title: 'Chrome tab', className: 'Chrome_WidgetWin_1', processName: 'chrome', pid: 4242, bounds: [0, 0, 1152, 1020], state: 'maximized', monitorIndex: 0, secretField: 'nope' },
    { handle: 777, title: 'numeric handle', processName: 'code' },
    { handle: 'abc', title: 'bad handle' },
    { title: 'no handle' },
    { handle: '5', title: 'evil\u001b[31m\ntitle\u0007' + 'y'.repeat(500), processName: 'p'.repeat(500), pid: -3, bounds: [1, 2, 3], state: 'exploded' },
    null,
    'str',
  ];
  const { client } = makeClient({ callResult: () => toolResult({ success: true, windows: rawWindows }) });
  await client.connect();
  const windows = await client.listWindows();
  assert.equal(windows.length, 3);

  assert.deepEqual(windows[0], {
    handle: '133638', title: 'Chrome tab', processName: 'chrome', pid: 4242,
    bounds: { x: 0, y: 0, width: 1152, height: 1020 }, state: 'maximized',
  });
  assert.equal(windows[1].handle, '777');
  assert.equal(windows[1].pid, null);
  assert.equal(windows[1].bounds, null);

  const evil = windows[2];
  assert.equal(evil.pid, null);
  assert.equal(evil.bounds, null);
  assert.equal(evil.state, null);
  assert.ok(evil.title.length <= 200 && evil.processName.length <= 128);
  assert.ok(!/[\u0000-\u001f]/.test(evil.title));
  for (const w of windows) assert.deepEqual(Object.keys(w).sort(), ['bounds', 'handle', 'pid', 'processName', 'state', 'title']);
  await client.disconnect();
});

test('listWindows caps the number of windows', async () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ handle: String(i + 1), title: 't', processName: 'p' }));
  const { client } = makeClient({ callResult: () => toolResult({ success: true, windows: many }) });
  await client.connect();
  assert.equal((await client.listWindows()).length, 200);
  await client.disconnect();
});

test('listWindows rejects a payload that is not structured JSON', async () => {
  const { client } = makeClient({ callResult: () => ({ content: [{ type: 'text', text: 'Here are your windows: chrome, code' }], isError: false }) });
  await client.connect();
  await assert.rejects(client.listWindows(), (e) => e.code === 'INVALID_RESPONSE');
  await client.disconnect();
});

test('getForegroundWindow maps the foreground window and preserves the backend handle', async () => {
  const { client, logs } = makeClient();
  await client.connect();
  const fg = await client.getForegroundWindow();
  assert.deepEqual(fg, {
    handle: '11', title: 'One', processName: 'chrome', pid: 5,
    bounds: { x: 1, y: 2, width: 3, height: 4 }, state: 'normal',
  });
  assert.ok(logs.includes('[WINDOWS BRIDGE] foreground process=chrome title=One'));
  await client.disconnect();
});

test('getForegroundWindow returns null when the backend reports no window', async () => {
  const { client } = makeClient({ callResult: () => toolResult({ success: true, window: null }) });
  await client.connect();
  assert.equal(await client.getForegroundWindow(), null);
  await client.disconnect();
});

test('logs never contain accessibility trees, raw payload fields or full titles', async () => {
  const secretTitle = 'T'.repeat(400);
  const { client, logs } = makeClient({
    callResult: () => toolResult({ success: true, window: { handle: '9', title: secretTitle, processName: 'p', className: 'SECRET_CLASS', tree: 'SECRET_TREE' } }),
  });
  await client.connect();
  await client.getForegroundWindow();
  const joined = logs.join('\n');
  assert.ok(!joined.includes('SECRET_CLASS') && !joined.includes('SECRET_TREE'));
  assert.ok(!joined.includes(secretTitle));
  for (const line of logs) assert.ok(line.startsWith('[WINDOWS BRIDGE] '));
  await client.disconnect();
});

// ------------------------------------------------------------------ authority / surface

test('WindowsBackendClient exposes no raw tool, request or transport access', async () => {
  const proto = Object.getOwnPropertyNames(WindowsBackendClient.prototype).filter((n) => n !== 'constructor').sort();
  // v0.5.0A surface + v0.5.0B safe window actions + v0.5.0C1 UI read + v0.5.0C2 UI act
  // + v0.5.3 keyboard-path typing for Chromium editors (foreground-proven, single-line)
  // (addressed by appId / opaque targetId / opaque elementId / enum key only).
  assert.deepEqual(proto, [
    'clickUiElement', 'closeWindow', 'connect', 'disconnect', 'findUiElements', 'focusWindow', 'getForegroundWindow',
    'getUiDiagnosticSnapshot', 'getUiSnapshot', 'listTools', 'listWindows', 'openApplication', 'readUiElement', 'resolveApplicationWindow',
    'sendUiKey', 'typeIntoUiElement', 'typeIntoUiElementByKeyboard',
  ]);

  const { client } = makeClient();
  assert.deepEqual(Object.keys(client), [], 'no own enumerable state');
  assert.deepEqual(Object.getOwnPropertyNames(client), []);
  for (const forbidden of ['callTool', 'call', 'request', 'send', 'transport', 'invoke', 'execute']) {
    assert.equal(client[forbidden], undefined, forbidden);
  }
});

test('the only backend tool call ever sent is window_management list/get_foreground', async () => {
  const { client, transports } = makeClient();
  await client.connect();
  await client.listTools();
  await client.listWindows();
  await client.getForegroundWindow();
  await client.disconnect();
  const calls = transports[0].sent.filter((m) => m.method === 'tools/call');
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.params.name, 'window_management');
    assert.deepEqual(Object.keys(c.params.arguments), ['action']);
    assert.ok(['list', 'get_foreground'].includes(c.params.arguments.action));
  }
  const allowedMethods = new Set(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  for (const m of transports[0].sent) assert.ok(allowedMethods.has(m.method), m.method);
});

test('bridge is not wired into Gemini, the Action Engine, or main (no execution authority)', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  for (const file of ['electron/geminiLiveService.ts', 'electron/actionTools.ts', 'electron/main.ts', 'electron/preload.ts']) {
    assert.ok(!/windowsBridge/i.test(read(file)), `${file} must not reference the bridge`);
  }
  for (const file of fs.readdirSync(path.join(ROOT, 'electron/actions'), { recursive: true }).filter((f) => String(f).endsWith('.ts'))) {
    const src = read(path.join('electron/actions', String(file)));
    assert.ok(!/windowsBridge/i.test(src), `${file} must not reference the bridge`);
    assert.ok(!/['"`]windows\./.test(src), `${file} must not register windows.* skills`);
  }
  const { ACTION_TOOLS } = require('../dist-electron/electron/actionTools.js');
  assert.ok(!JSON.stringify(ACTION_TOOLS).includes('windows.'), 'no windows.* in Gemini tools');

  // and the bridge itself imports nothing from the action/Gemini/renderer layers
  const bridgeDir = path.join(ROOT, 'electron/windowsBridge');
  for (const file of fs.readdirSync(bridgeDir)) {
    const src = fs.readFileSync(path.join(bridgeDir, file), 'utf8');
    assert.ok(!/from ['"]\.\.\/(actions|geminiLiveService|actionTools|main|preload)/.test(src), `${file} imports a forbidden layer`);
    assert.ok(!/from ['"]electron['"]/.test(src), `${file} must not import electron`);
  }
});

test('no machine-specific user path is committed in source', () => {
  const dirs = ['electron/windowsBridge', 'scripts/windowsProbe.cjs', 'tests/windowsBridge.test.cjs'];
  const files = [];
  for (const d of dirs) {
    const full = path.join(ROOT, d);
    if (fs.statSync(full).isDirectory()) for (const f of fs.readdirSync(full)) files.push(path.join(full, f));
    else files.push(full);
  }
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!/C:\\+Users\\+/i.test(src) && !/C:\/Users\//i.test(src), `${path.basename(f)} contains a user path`);
  }
});

// ------------------------------------------------------------------ config

test('backend path resolves from ARVEX_WINDOWS_BACKEND_PATH and fails cleanly otherwise', () => {
  const exe = path.join(path.parse(process.cwd()).root, 'backend', 'Sbroenne.WindowsMcp.exe');
  const isFile = (p) => p === exe;
  assert.equal(resolveWindowsBackendPath({ env: { ARVEX_WINDOWS_BACKEND_PATH: exe }, isFile }), exe);
  assert.equal(resolveWindowsBackendPath({ env: { ARVEX_WINDOWS_BACKEND_PATH: `"${exe}"` }, isFile }), exe);

  const unavailable = (opts) => assert.throws(
    () => resolveWindowsBackendPath(opts),
    (e) => e instanceof WindowsBridgeError && e.code === 'BACKEND_UNAVAILABLE' && e.message === 'Windows backend unavailable.',
  );
  unavailable({ env: {}, isFile });
  unavailable({ env: { ARVEX_WINDOWS_BACKEND_PATH: exe + 'x' }, isFile });
  unavailable({ env: { ARVEX_WINDOWS_BACKEND_PATH: 'relative.exe' }, isFile: () => true });
  unavailable({ env: { ARVEX_WINDOWS_BACKEND_PATH: path.join(path.dirname(exe), 'tool.bat') }, isFile: () => true });
});

test('dev fallback is opt-in and built from the home directory', () => {
  const home = path.join(path.parse(process.cwd()).root, 'home');
  const expected = path.join(home, 'Tools', 'ARVEX-Windows-Backend', 'server', 'Sbroenne.WindowsMcp.exe');
  const isFile = (p) => p === expected;
  assert.throws(() => resolveWindowsBackendPath({ env: {}, homeDir: home, isFile }), (e) => e.code === 'BACKEND_UNAVAILABLE');
  assert.equal(resolveWindowsBackendPath({ env: {}, homeDir: home, isFile, allowDevFallback: true }), expected);
});

test('backend allowlist is exactly window_management + app + ui_snapshot and the child env carries no secrets', () => {
  assert.deepEqual([...WINDOWS_BACKEND_ARGS], ['--tools', 'window_management,app,ui_snapshot']);
  const env = buildBackendEnv({ PATH: 'p', SystemRoot: 'r', GEMINI_API_KEY: 'k', GOOGLE_API_KEY: 'k2', ARVEX_SECRET: 's', TEMP: 't' });
  assert.deepEqual(Object.keys(env).sort(), ['PATH', 'SystemRoot', 'TEMP']);
});

// ------------------------------------------------------------------ real process transport (stub MCP server, no real backend)

const STUB_SERVER = `
const rl = require('readline').createInterface({ input: process.stdin });
let calls = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\r\\n');
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'stub' }, capabilities: {} } });
  if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'window_management', description: 'stub' }] } });
  if (m.method === 'tools/call') {
    calls++;
    if (process.env.STUB_CRASH_ON === String(calls)) process.exit(3);
    const body = JSON.stringify(m.params.arguments.action === 'list'
      ? { success: true, windows: [{ handle: '1', title: 'Ünïcode başlık', processName: 'stub' }] }
      : { success: true, window: { handle: '1', title: 'fg', processName: 'stub', pid: process.pid } });
    const frame = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: body }], isError: false } }) + '\\n';
    const cut = Math.floor(frame.length / 2); // split a frame across two writes
    process.stdout.write(frame.slice(0, cut));
    setTimeout(() => process.stdout.write(frame.slice(cut)), 15);
  }
});
`;

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function stubClient(extraEnv = {}, opts = {}) {
  return new WindowsBackendClient({
    transportFactory: () => createProcessTransport({
      executablePath: process.execPath,
      args: ['-e', STUB_SERVER],
      env: { ...buildBackendEnv(process.env), ...extraEnv },
    }),
    log: () => {},
    requestTimeoutMs: 3000,
    connectTimeoutMs: 5000,
    shutdownGraceMs: 1500,
    ...opts,
  });
}

test('real process transport: handshake, split frames, CRLF, unicode, and no orphan after disconnect', async () => {
  const client = stubClient();
  await client.connect();
  const windows = await client.listWindows();
  assert.equal(windows[0].title, 'Ünïcode başlık');
  const fg = await client.getForegroundWindow();
  assert.ok(fg.pid > 0 && isAlive(fg.pid), 'stub backend is running');
  await client.disconnect();
  await until(() => !isAlive(fg.pid), 'stub backend exited after disconnect', 3000);
});

test('real process transport: a crashing backend rejects the pending request', async () => {
  const client = stubClient({ STUB_CRASH_ON: '1' });
  await client.connect();
  await assert.rejects(client.listWindows(), (e) => e.code === 'BACKEND_EXITED');
  await assert.rejects(client.listWindows(), (e) => e.code === 'NOT_CONNECTED');
  await client.disconnect();
});

test('real process transport: a missing executable fails connect cleanly', async () => {
  const client = new WindowsBackendClient({
    transportFactory: () => createProcessTransport({ executablePath: path.join(ROOT, 'definitely-not-here.exe'), args: [], env: {} }),
    log: () => {},
    connectTimeoutMs: 3000,
  });
  await assert.rejects(client.connect(), (e) => e instanceof WindowsBridgeError && ['BACKEND_EXITED', 'SPAWN_FAILED'].includes(e.code));
  await client.disconnect();
});
