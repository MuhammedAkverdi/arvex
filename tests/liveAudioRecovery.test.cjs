const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

// Load renderer TypeScript directly. The Vite worklet URL import becomes a
// stub; the worklet's render logic itself is exercised through outputStreamCore.
require.extensions['.ts'] = function(m, filename) {
  const code = fs.readFileSync(filename, 'utf8')
    .replace('import.meta.env.DEV', 'false')
    .replace(/import\s+outputWorkletUrl\s+from\s+['"][^'"]*worklet[^'"]*['"];?/g, 'const outputWorkletUrl = "mock-worklet-url";');
  const compiled = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  m._compile(compiled.outputText, filename);
};

const load = (file) => require(path.resolve(__dirname, file));
const { StreamingPcmPlayer } = load('../src/audio/StreamingPcmPlayer.ts');
const { ContinuousResampler } = load('../src/audio/ContinuousResampler.ts');
const { OutputStreamCore } = load('../src/audio/outputStreamCore.ts');
const { outputStatus } = load('../src/audio/outputState.ts');
const { MemoryShutdownCoordinator, AutomaticMemoryWorker } = require('../dist-electron/electron/memory/index.js');
const { GeminiLiveService } = require('../dist-electron/electron/geminiLiveService.js');

const RENDER_QUANTUM = 128;

function pcmValues(values, turnId = 1, sampleRate = 24000) {
  const bytes = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, values[i])) * 32767), i * 2);
  }
  return { data: bytes.toString('base64'), mimeType: `audio/pcm;rate=${sampleRate}`, turnId };
}

function pcm(seconds = 0.5, turnId = 1, amplitude = 0.4) {
  return pcmValues(new Array(Math.floor(seconds * 24000)).fill(amplitude), turnId);
}

/** Deterministic speech-like waveform at 24 kHz (sum of partials + envelope). */
function voice(samples, offset = 0) {
  const out = new Array(samples);
  for (let i = 0; i < samples; i++) {
    const n = i + offset;
    const env = 0.55 + 0.35 * Math.sin((2 * Math.PI * 3 * n) / 24000);
    out[i] = env * (0.5 * Math.sin((2 * Math.PI * 180 * n) / 24000)
      + 0.3 * Math.sin((2 * Math.PI * 740 * n) / 24000 + 0.4)
      + 0.15 * Math.sin((2 * Math.PI * 2310 * n) / 24000 + 1.1));
  }
  return out;
}

/** Deterministic pseudo random generator for chunk sizes. */
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function splitInto(values, sizes) {
  const chunks = [];
  let offset = 0;
  let index = 0;
  while (offset < values.length) {
    const size = Math.max(1, sizes[index % sizes.length]);
    chunks.push(values.slice(offset, offset + size));
    offset += size;
    index += 1;
  }
  return chunks;
}

function maxStep(samples, from = 0, to = samples.length) {
  let max = 0;
  for (let i = Math.max(1, from); i < to; i++) max = Math.max(max, Math.abs(samples[i] - samples[i - 1]));
  return max;
}

// The mock node runs the REAL worklet render core (outputStreamCore.ts).
class MockAudioWorkletNode {
  constructor(context, name, options) {
    this.context = context;
    this.name = name;
    this.options = options;
    this.connected = false;
    this.port = { onmessage: null, postMessage: (command) => this.core.handle(command) };
    this.core = new OutputStreamCore(context.sampleRate, (event) => this.port.onmessage?.({ data: event }));
    context.workletNodes.push(this);
  }
  connect() { this.connected = true; }
  disconnect() { this.connected = false; }
}
global.AudioWorkletNode = MockAudioWorkletNode;

function fixture({ suspended = false, deferredResume = false, muteOutput = false, disableLivenessRecovery = false, sampleRate = 24000 } = {}) {
  let wall = 0;
  let nextTimer = 1;
  let nextFrame = 1;
  let framesOwed = 0;
  const timers = new Map();
  const frames = new Map();
  const changes = [];
  const rms = [];
  global.window = {
    setTimeout(callback, delay) { const id = nextTimer++; timers.set(id, { callback, due: wall + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  global.requestAnimationFrame = (callback) => { const id = nextFrame++; frames.set(id, callback); return id; };
  global.cancelAnimationFrame = (id) => frames.delete(id);

  const context = {
    currentTime: 0,
    sampleRate,
    state: suspended ? 'suspended' : 'running',
    destination: {},
    workletNodes: [],
    gains: [],
    modules: [],
    resumes: 0,
    closes: 0,
    stalled: false,
    silent: false,
    resolveResume: null,
    /** Worklet output (pre-gain), every rendered sample. */
    recorded: [],
    /** Physical destination output (after masterGain and muteGain). */
    physical: [],
    lastBlock: new Float32Array(RENDER_QUANTUM),
    audioWorklet: { addModule: async (url) => { context.modules.push(url); } },
    resume() {
      this.resumes++;
      if (deferredResume) return new Promise((resolve) => {
        this.resolveResume = () => { this.state = 'running'; this.stalled = false; resolve(); };
      });
      this.state = 'running'; this.stalled = false; return Promise.resolve();
    },
    close() { this.closes++; this.state = 'closed'; return Promise.resolve(); },
    createGain() {
      let initial = 1;
      const events = [];
      const node = { connected: false, connect() { this.connected = true; }, disconnect() { this.connected = false; } };
      node.gain = {
        get value() {
          const sorted = [...events].sort((a, b) => a.time - b.time);
          const last = sorted.filter((e) => e.time <= context.currentTime).at(-1);
          const next = sorted.find((e) => e.time > context.currentTime);
          if (next && next.type === 'linearRamp') {
            const fromTime = last?.time ?? 0;
            const fromValue = last?.value ?? initial;
            const progress = Math.min(1, Math.max(0, (context.currentTime - fromTime) / (next.time - fromTime)));
            return fromValue + (next.value - fromValue) * progress;
          }
          return last?.value ?? initial;
        },
        set value(value) { initial = value; },
        events,
        setValueAtTime(value, time) { events.push({ value, time, type: 'setValue' }); },
        linearRampToValueAtTime(value, time) { events.push({ value, time, type: 'linearRamp' }); },
        cancelScheduledValues(time) { for (let i = events.length - 1; i >= 0; i--) if (events[i].time >= time) events.splice(i, 1); },
      };
      this.gains.push(node);
      return node;
    },
    createAnalyser() {
      const node = {
        connected: false,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
        // Analyser taps masterGain output, before the physical mute gain.
        getFloatTimeDomainData(samples) {
          const gain = context.masterGain()?.gain.value ?? 1;
          const level = context.silent ? 0 : Math.max(...context.lastBlock.map(Math.abs)) * gain;
          samples.fill(level);
        },
      };
      this.analyser = node;
      return node;
    },
    masterGain() { return this.gains[0]; },
    muteGain() { return this.gains[1]; },
    /** Current physical amplitude reaching the destination. */
    amplitude() {
      if (this.silent || this.state !== 'running') return 0;
      const master = this.masterGain()?.gain.value ?? 1;
      const mute = this.muteGain()?.gain.value ?? 1;
      return Math.max(...this.lastBlock.map(Math.abs)) * master * mute;
    },
  };

  function render(elapsedSeconds) {
    if (context.state !== 'running' || context.stalled) return;
    framesOwed += elapsedSeconds * sampleRate;
    const block = new Float32Array(RENDER_QUANTUM);
    while (framesOwed >= RENDER_QUANTUM) {
      framesOwed -= RENDER_QUANTUM;
      context.currentTime += RENDER_QUANTUM / sampleRate;
      block.fill(0);
      for (const node of context.workletNodes) if (node.connected) node.core.render(block);
      const master = context.masterGain()?.gain.value ?? 1;
      const mute = context.muteGain()?.gain.value ?? 1;
      for (const sample of block) {
        context.recorded.push(sample);
        context.physical.push(sample * master * mute);
      }
      context.lastBlock = Float32Array.from(block);
    }
  }

  function tickTo(nextWall) {
    render((nextWall - wall) / 1000);
    wall = nextWall;
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback();
  }

  function advance(ms) {
    const end = wall + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      timers.delete(next[0]);
      tickTo(next[1].due);
      next[1].callback();
    }
    tickTo(end);
  }

  const player = new StreamingPcmPlayer({
    context,
    diagnostics: false,
    defaultSampleRate: 24000,
    muteOutput,
    disableLivenessRecovery,
    onRms: (value) => rms.push(value),
    onPlaybackChange: (value) => changes.push(value),
  });

  return {
    context,
    player,
    changes,
    rms,
    advance,
    node: () => context.workletNodes[0],
    pauseFrames() { frames.clear(); },
    async close() { await player.close(); },
  };
}

async function playAll(f, chunks, turnId = 1) {
  for (const chunk of chunks) await f.player.enqueue(pcmValues(chunk, turnId));
}

/** Renders until the response drained (playing false) or the limit elapses. */
function runUntilIdle(f, limitMs = 20000) {
  for (let elapsed = 0; elapsed < limitMs; elapsed += 20) {
    f.advance(20);
    if (!f.player.playing && f.node().core.queuedFrames === 0 && elapsed > 100) return;
  }
}

// ==============================================================================
// Section 1: M3.4 lifecycle and recovery (adapted to the persistent sink)
// ==============================================================================

test('M3.4 normal nonzero PCM is streamed and produces output amplitude', async () => {
  const f = fixture();
  await f.player.enqueue(pcm());
  f.advance(120);
  assert.ok(f.context.amplitude() > 0.1);
  assert.equal(f.player.playing, true);
  assert.ok(f.rms.some((value) => value > 0));
  await f.close();
});

test('M3.4 interruption flushes old audio and next response is audible on the same node', async () => {
  const f = fixture();
  await f.player.enqueue(pcm());
  f.advance(120);
  assert.ok(f.node().core.queuedFrames > 0);
  f.player.clear();
  assert.equal(f.node().core.queuedFrames, 0, 'worklet FIFO must be flushed on interruption');
  await f.player.enqueue(pcm(0.5, 2));
  f.advance(120);
  assert.equal(f.context.workletNodes.length, 1, 'persistent worklet node reused');
  assert.ok(f.context.amplitude() > 0.1);
  await f.close();
});

test('M3.4 stale worklet events from an interrupted generation cannot end the new response', async () => {
  const f = fixture();
  await f.player.enqueue(pcm());
  f.advance(120);
  const old = f.player.getSnapshot().generation;
  f.player.clear();
  await f.player.enqueue(pcm(0.5, 2));
  f.advance(120);
  assert.equal(f.player.playing, true);
  f.node().port.onmessage({ data: { type: 'drained', generation: old, rendered: 0 } });
  f.node().port.onmessage({ data: { type: 'underrun', generation: old, rendered: 0 } });
  assert.equal(f.player.playing, true, 'stale events are ignored');
  assert.ok(f.context.amplitude() > 0.1);
  await f.close();
});

test('M3.4 interruption restores gain only when the next response has PCM', async () => {
  const f = fixture();
  await f.player.enqueue(pcm(4));
  f.advance(120);
  f.player.clear();
  assert.equal(f.node().core.queuedFrames, 0);
  f.advance(100);
  assert.equal(f.player.getSnapshot().gain, 0, 'gain stays down while idle');
  await f.player.enqueue(pcm(0.5, 2));
  f.advance(120);
  assert.equal(f.player.getSnapshot().gain, 1);
  assert.ok(f.context.amplitude() > 0.1);
  await f.close();
});

test('M3.4 suspended context resumes before streaming without closing or recreating it', async () => {
  const f = fixture({ suspended: true });
  await f.player.enqueue(pcm());
  f.advance(120);
  assert.equal(f.context.resumes, 1);
  assert.ok(f.context.amplitude() > 0);
  f.player.clear();
  await f.player.enqueue(pcm(0.5, 2));
  assert.equal(f.context.closes, 0);
  assert.equal(f.context.resumes, 1);
  await f.close();
  assert.equal(f.context.closes, 0, 'shared context is never closed by the player');
});

test('M3.4 old enqueue awaiting resume is invalidated by interruption', async () => {
  const f = fixture({ suspended: true, deferredResume: true });
  const old = f.player.enqueue(pcmValues(new Array(12000).fill(0.9), 1));
  f.player.clear();
  const next = f.player.enqueue(pcmValues(new Array(12000).fill(0.3), 2));
  await wait(0); // worklet module loads before resume() is requested
  f.context.resolveResume();
  await Promise.all([old, next]);
  f.advance(200);
  assert.equal(f.context.workletNodes.length, 1);
  assert.equal(f.context.resumes, 1);
  assert.ok(f.context.amplitude() > 0);
  assert.ok(f.context.recorded.every((sample) => sample < 0.31), 'no PCM of the interrupted response was played');
  await f.close();
});

test('M3.4 stuck resume is bounded and does not lock subsequent output forever', async () => {
  const f = fixture({ suspended: true, deferredResume: true });
  const rejected = assert.rejects(f.player.enqueue(pcm()), /resume exceeded 500 ms/u);
  await wait(0); // worklet module loads before resume() is requested
  f.advance(500);
  await rejected;
  f.context.resolveResume();
  await f.player.enqueue(pcm(0.5, 2));
  f.advance(120);
  assert.ok(f.context.amplitude() > 0);
  await f.close();
});

test('M3.4 throttled animation frames do not trigger a recovery while the clock runs', async () => {
  const f = fixture();
  f.pauseFrames();
  await f.player.enqueue(pcm(1));
  f.advance(900);
  assert.ok(f.context.amplitude() > 0);
  assert.equal(f.player.getSnapshot().recoveryUsed, false);
  assert.equal(f.context.resumes, 0);
  await f.close();
});

test('M3.4 stalled playback clock performs one local self-heal without replaying audio', async () => {
  const f = fixture();
  f.context.stalled = true;
  const values = voice(24000);
  await f.player.enqueue(pcmValues(values));
  f.advance(400);
  await wait(0);
  assert.equal(f.player.getSnapshot().recoveryUsed, true);
  assert.equal(f.context.resumes, 1);
  f.player.finishTurn();
  runUntilIdle(f);
  assert.equal(f.context.closes, 0);
  const snapshot = f.player.getSnapshot();
  assert.equal(snapshot.renderedFrames, snapshot.pushedFrames, 'every queued frame rendered exactly once');
  assert.equal(f.context.recorded.length >= values.length, true);
  await f.close();
});

test('M3.4 persistent stall cannot cause an infinite self-heal loop (max 1 per response)', async () => {
  const f = fixture();
  f.context.stalled = true;
  f.context.resume = function resume() { this.resumes++; return Promise.resolve(); }; // never heals
  await f.player.enqueue(pcm(1));
  f.advance(400);
  await wait(0);
  await f.player.enqueue(pcm(1));
  f.advance(3000);
  await wait(0);
  assert.equal(f.context.resumes, 1, 'one recovery for the response');
  assert.equal(f.player.getSnapshot().recoveryUsed, true);
  await f.player.enqueue(pcm(0.5, 2));
  f.advance(3000);
  await wait(0);
  assert.equal(f.context.resumes, 2, 'a new response gets its own single attempt');
  await f.close();
});

test('M3.4 playing state follows actual output start rather than receipt or pre-roll', async () => {
  const f = fixture();
  await f.player.enqueue(pcm(0.05)); // 50 ms < 100 ms pre-roll
  assert.equal(f.player.playing, false);
  assert.equal(outputStatus('SPEAKING', f.player.playing), 'THINKING');
  f.advance(40);
  assert.equal(f.player.playing, false, 'still priming');
  f.advance(60); // 70 ms pre-roll wait elapsed
  assert.equal(f.player.playing, true);
  assert.equal(outputStatus('IDLE', f.player.playing), 'SPEAKING');
  f.player.clear();
  assert.equal(outputStatus('LISTENING', f.player.playing), 'LISTENING');
  await f.close();
});

test('M3.4 diagnostics are console.info, distinguish silent chunks and never print PCM', async () => {
  const f = fixture();
  const output = [];
  const info = console.info;
  console.info = (line) => output.push(line);
  try {
    f.player.options.diagnostics = true;
    await f.player.enqueue(pcm(0.5, 1, 0));
    await f.player.enqueue(pcm(0.5, 1, 0.4));
    f.advance(120);
    assert.ok(output.every((line) => /^\[AUDIO OUT t=\d+(\.\d)?\] /u.test(line)));
    assert.ok(output.some((line) => /response-start .*rms=0\.00000 peak=0\.00000/u.test(line)));
    assert.ok(output.some((line) => /rms=0\.3999\d peak=0\.3999\d/u.test(line)));
    assert.ok(output.some((line) => /stream-config input_rate=24000 context_rate=24000/u.test(line)));
    assert.ok(output.some((line) => /worklet-ready/u.test(line)));
    assert.ok(output.some((line) => /playback-start/u.test(line)));
    assert.ok(output.some((line) => /input-seam previous_end=0\.0000 next_start=0\.(3999|4000)/u.test(line)));
    assert.equal(output.some((line) => line.includes(pcm().data)), false);
  } finally {
    console.info = info;
    await f.close();
  }
});

test('M3.4 interrupted completion packet cannot emit cancelled PCM or a phantom speaking response', () => {
  const chunks = [];
  const statuses = [];
  const service = new GeminiLiveService('', {
    onAudio: (chunk) => chunks.push(chunk),
    onStatus: (status) => statuses.push(status),
    onClearAudio() {},
    onTranscript() {},
    onError() {},
  }, {});
  service.handleMessage({ serverContent: { interrupted: true, turnComplete: true,
    modelTurn: { parts: [{ inlineData: pcm() }] }, outputTranscription: { text: 'cancelled' },
  } });
  assert.equal(chunks.length, 0);
  assert.deepEqual(statuses, ['LISTENING']);
  service.handleMessage({ serverContent: { turnComplete: true } });
  assert.deepEqual(statuses, ['LISTENING']);
  service.handleMessage({ serverContent: { modelTurn: { parts: [{ inlineData: pcm() }] } } });
  assert.equal(chunks.length, 1);
  assert.equal(statuses.at(-1), 'SPEAKING');
});

test('M3.4 background memory provider failure cannot mute live PCM output', async () => {
  const f = fixture();
  await f.player.enqueue(pcm());
  f.advance(60);
  const before = f.player.getSnapshot();
  const worker = new AutomaticMemoryWorker(async () => { throw { status: 429, message: 'quota exhausted' }; }, { maxAttempts: 1 });
  worker.enqueue({ key: 'isolated', userText: 'ARVEX work continues.', assistantText: '' });
  await worker.waitForIdle();
  assert.deepEqual(f.player.getSnapshot(), before);
  assert.ok(f.context.amplitude() > 0);
  await worker.close();
  await f.close();
});

test('M3.4 M2 bounded shutdown emits terminal timeout before resolving', async () => {
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(line);
  try {
    const coordinator = new MemoryShutdownCoordinator({
      stopVoice() {}, beginSessionShutdown() {}, drainAutomatic: async () => {},
      flushDaily: () => new Promise(() => {}), disposeCompiler() {},
    }, 30, 10);
    await coordinator.shutdown();
    assert.ok(lines.includes('[MEMORY M2] consolidation failed safely'));
    assert.ok(lines.some((line) => line.includes('TIME_BUDGET_EXCEEDED')));
  } finally {
    console.warn = original;
  }
});

test('M3.4 dev shutdown requests app.quit via IPC and waits for completion without kill', async () => {
  const { DevelopmentShutdown } = await import('../scripts/devLifecycle.mjs');
  const child = new EventEmitter();
  child.connected = true;
  const sent = [];
  const killed = [];
  const lines = [];
  child.send = (message, callback) => { sent.push(message); callback(); };
  child.kill = (signal) => killed.push(signal);
  const lifecycle = new DevelopmentShutdown(child, { budgetMs: 100, warn: (line) => lines.push(line) });
  lifecycle.request();
  lifecycle.request();
  await wait(10);
  assert.equal(sent.length, 1);
  assert.equal(killed.length, 0);
  child.emit('message', { type: 'arvex:shutdown-complete' });
  lifecycle.exited();
  assert.deepEqual(lines, []);
});

test('M3.4 dev parent prints a terminal M2 failure before forced bounded exit', async () => {
  const { DevelopmentShutdown } = await import('../scripts/devLifecycle.mjs');
  const child = new EventEmitter();
  child.connected = true;
  const order = [];
  child.send = (_, callback) => callback();
  child.kill = () => order.push('kill');
  const lifecycle = new DevelopmentShutdown(child, { budgetMs: 15, warn: (line) => order.push(line), forceExit: () => order.push('exit') });
  lifecycle.request();
  await wait(35);
  assert.ok(order.indexOf('[MEMORY M2] consolidation failed safely') < order.indexOf('kill'));
  assert.equal(order.at(-1), 'exit');
  lifecycle.exited();
});

// ==============================================================================
// Section 2: Continuous output sink regressions (random "dit / click" fix)
// ==============================================================================

test('CONTINUOUS 1: hundreds of tiny network chunks feed ONE persistent physical output node', async () => {
  const f = fixture({ sampleRate: 48000 });
  const chunks = splitInto(voice(48000), [120, 7, 240, 33, 480, 1, 96]);
  assert.ok(chunks.length > 300);
  await playAll(f, chunks);
  f.player.finishTurn();
  runUntilIdle(f);
  await f.player.enqueue(pcm(0.3, 2));
  f.advance(300);
  assert.equal(f.context.workletNodes.length, 1, 'exactly one AudioWorkletNode for all chunks and responses');
  assert.equal(f.player.getSnapshot().outputNodes, 1);
  assert.equal(f.context.modules.length, 1, 'worklet module loaded once');
  assert.deepEqual(f.node().options, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
  const source = fs.readFileSync(path.resolve(__dirname, '../src/audio/StreamingPcmPlayer.ts'), 'utf8');
  assert.equal(/createBufferSource|createBuffer\(/u.test(source), false, 'no per-chunk AudioBufferSourceNode path remains');
  await f.close();
});

test('CONTINUOUS 2: split vs unsplit input produce the same physical waveform (24k -> 48k)', async () => {
  const values = voice(36000);
  const render = async (chunks) => {
    const f = fixture({ sampleRate: 48000 });
    await playAll(f, chunks);
    f.player.finishTurn();
    runUntilIdle(f);
    const out = Float32Array.from(f.context.recorded);
    await f.close();
    return out;
  };
  const whole = await render([values]);
  const random = lcg(7);
  const sizes = Array.from({ length: 2000 }, () => 1 + Math.floor(random() * 700));
  const split = await render(splitInto(values, sizes));
  assert.ok(splitInto(values, sizes).length > 100);
  assert.equal(split.length, whole.length);
  let maxDiff = 0;
  for (let i = 0; i < whole.length; i++) maxDiff = Math.max(maxDiff, Math.abs(whole[i] - split[i]));
  assert.ok(maxDiff < 1e-6, `split output must match unsplit output, max diff ${maxDiff}`);
  assert.ok(whole.some((sample) => Math.abs(sample) > 0.3));
});

test('CONTINUOUS 3: a +0.8 -> -0.8 network boundary adds no impulse and no node boundary', async () => {
  const values = [...new Array(4800).fill(0.8), ...new Array(4800).fill(-0.8)];
  const run = async (chunks) => {
    const f = fixture({ sampleRate: 48000 });
    await playAll(f, chunks);
    f.player.finishTurn();
    runUntilIdle(f);
    const out = Float32Array.from(f.context.recorded);
    assert.equal(f.context.workletNodes.length, 1);
    await f.close();
    return out;
  };
  const continuous = await run([values]);
  const packetized = await run([values.slice(0, 4800), values.slice(4800)]);
  assert.equal(packetized.length, continuous.length);
  for (let i = 0; i < continuous.length; i++) assert.ok(Math.abs(packetized[i] - continuous[i]) < 1e-6, `sample ${i}`);
  // The only large movement is the signal's own 1.6 step, interpolated over
  // several output samples; nothing exceeds the source edge.
  assert.ok(maxStep(packetized) < 1.0, `max output step ${maxStep(packetized)}`);
  assert.ok(Math.max(...packetized.map(Math.abs)) < 0.8 * 1.15, 'no overshoot impulse');
});

test('CONTINUOUS 4: persistent resampler is chunk-invariant for 24k -> 48k / 44.1k / 16k / 8k / 96k', () => {
  const values = Float32Array.from(voice(9600));
  for (const outputRate of [48000, 44100, 16000, 8000, 96000, 22050]) {
    const single = new ContinuousResampler(24000, outputRate);
    const a = [...single.resample(values), ...single.flush()];
    for (const seed of [1, 2, 3]) {
      const random = lcg(seed);
      const chunked = new ContinuousResampler(24000, outputRate);
      const b = [];
      for (let offset = 0; offset < values.length;) {
        const size = 1 + Math.floor(random() * (seed === 1 ? 3 : 900));
        b.push(...chunked.resample(values.subarray(offset, offset + size)));
        offset += size;
      }
      b.push(...chunked.flush());
      assert.equal(b.length, a.length, `length at ${outputRate}`);
      for (let i = 0; i < a.length; i++) assert.equal(b[i], a[i], `rate ${outputRate} seed ${seed} sample ${i}`);
    }
    const expected = values.length * outputRate / 24000;
    assert.ok(Math.abs(a.length - expected) <= 2, `rate ${outputRate}: ${a.length} vs ${expected}`);
    assert.equal(a[0], values[0], 'stream starts on the first input sample');
  }
  const same = new ContinuousResampler(24000, 24000);
  assert.equal(same.passthrough, true);
  assert.deepEqual([...same.resample(values.subarray(0, 5))], [...values.subarray(0, 5)]);
});

test('CONTINUOUS 5: variable 20/50/100/250 ms and mixed chunk sizes play with no timing drift', async () => {
  const patterns = {
    '20ms': [480], '50ms': [1200], '100ms': [2400], '250ms': [6000],
    mixed: [480, 6000, 1200, 131, 2400, 999, 480, 1, 4800],
  };
  for (const [name, sizes] of Object.entries(patterns)) {
    const f = fixture({ sampleRate: 48000 });
    const values = voice(24000 * 2);
    await playAll(f, splitInto(values, sizes));
    f.player.finishTurn();
    runUntilIdle(f);
    const snapshot = f.player.getSnapshot();
    assert.ok(Math.abs(snapshot.pushedFrames - values.length * 2) <= 2, `${name}: pushed ${snapshot.pushedFrames}`);
    assert.equal(snapshot.renderedFrames, snapshot.pushedFrames, `${name}: rendered exactly what was pushed`);
    const firstSound = f.context.recorded.findIndex((sample) => sample !== 0);
    let lastSound = f.context.recorded.length - 1;
    while (lastSound > 0 && f.context.recorded[lastSound] === 0) lastSound -= 1;
    const played = lastSound - firstSound + 1;
    assert.ok(Math.abs(played - values.length * 2) < 48000 * 0.006, `${name}: played ${played} frames, expected ${values.length * 2}`);
    await f.close();
  }
});

test('CONTINUOUS 6: underrun emits exact silence, never repeats stale samples, resumes smoothly', async () => {
  const f = fixture();
  const ramp = Array.from({ length: 1200 }, (_, i) => 0.2 + (i / 1200) * 0.3); // unique values
  await f.player.enqueue(pcmValues(ramp));
  f.advance(80);
  assert.equal(f.player.playing, true);
  f.advance(150); // FIFO empties: underrun
  assert.equal(f.player.playing, false, 'underrun reports playback end');
  assert.equal(f.context.amplitude(), 0);
  const underrunAt = f.context.recorded.length;
  f.advance(100);
  const silence = f.context.recorded.slice(underrunAt);
  assert.ok(silence.length > 0 && silence.every((sample) => sample === 0), 'underrun output is exact zero');
  const nonzero = f.context.recorded.filter((sample) => sample !== 0);
  const decayFrames = f.node().core.decayFrames;
  assert.ok(nonzero.length <= ramp.length + decayFrames, 'no stale sample was played twice');

  const before = f.context.recorded.length;
  await f.player.enqueue(pcmValues(new Array(4800).fill(0.6)));
  f.advance(120);
  assert.equal(f.player.playing, true);
  assert.ok(f.context.amplitude() > 0.3);
  f.advance(200);
  const resumed = f.context.recorded.slice(before);
  assert.ok(maxStep(resumed) < 0.03, `resume is ramped, max step ${maxStep(resumed)}`);
  assert.equal(f.context.workletNodes.length, 1);
  assert.deepEqual(f.changes, [true, false, true, false], "underrun ends playback, resume restarts it");
  await f.close();
});

test('CONTINUOUS 7: natural end drains all queued PCM and converges to exact zero', async () => {
  const f = fixture({ sampleRate: 48000 });
  await f.player.enqueue(pcmValues(new Array(4800).fill(0.6)));
  f.advance(50);
  f.player.finishTurn();
  assert.equal(f.player.playing, true, 'finishTurn does not cut queued audio');
  runUntilIdle(f);
  const snapshot = f.player.getSnapshot();
  assert.equal(snapshot.renderedFrames, snapshot.pushedFrames, 'all queued audio played');
  assert.equal(f.player.playing, false);
  const out = f.context.recorded;
  let last = out.length - 1;
  while (last > 0 && out[last] === 0) last -= 1;
  const tail = out.slice(last - 400, last + 2);
  assert.ok(maxStep(tail) < 0.02, `terminal edge is smooth, max step ${maxStep(tail)}`);
  assert.equal(out[last + 1], 0);
  assert.ok(Math.abs(out[last]) < 0.01, 'last nonzero sample is already near zero');
  assert.equal(f.context.amplitude(), 0);
  assert.deepEqual(f.changes, [true, false]);
  await f.close();
});

test('CONTINUOUS 8: interruption fades out, flushes FIFO, rejects stale PCM and starts next response cleanly', async () => {
  const f = fixture({ sampleRate: 48000 });
  await f.player.enqueue(pcm(2.0, 1, 0.7));
  f.advance(150);
  assert.equal(f.player.playing, true);
  assert.ok(f.node().core.queuedFrames > 10000);
  const oldGeneration = f.player.getSnapshot().generation;
  const cutAt = f.context.recorded.length;

  f.player.clear('user_interruption');
  assert.equal(f.node().core.queuedFrames, 0, 'FIFO flushed immediately');
  assert.equal(f.player.playing, false);
  f.node().port.postMessage({ type: 'push', generation: oldGeneration, samples: new Float32Array(4800).fill(0.7) });
  assert.equal(f.node().core.queuedFrames, 0, 'stale generation PCM rejected by the worklet');
  f.advance(30);
  const release = f.context.recorded.slice(cutAt - 1);
  assert.ok(maxStep(release) < 0.02, `interruption release is a fade, max step ${maxStep(release)}`);
  assert.ok(release.slice(-400).every((sample) => sample === 0), 'old response silent after release');
  assert.ok(f.context.masterGain().gain.value <= 1e-9);

  await f.player.enqueue(pcm(0.5, 2, 0.4));
  f.advance(150);
  assert.equal(f.player.playing, true);
  assert.ok(f.context.amplitude() > 0.1);
  assert.ok(f.context.recorded.slice(cutAt + 800).every((sample) => sample < 0.41), 'no old PCM after interruption');
  await f.close();
});

test('CONTINUOUS 9: six alternating interrupted responses produce no stale or duplicate output', async () => {
  const f = fixture({ sampleRate: 48000 });
  const marks = [];
  for (let turnId = 1; turnId <= 6; turnId++) {
    const amplitude = 0.1 * turnId;
    const start = f.context.recorded.length;
    await f.player.enqueue(pcm(0.5, turnId, amplitude));
    f.advance(150);
    assert.ok(f.context.amplitude() > 0, `response ${turnId} audible`);
    f.player.clear('interruption');
    assert.equal(f.node().core.queuedFrames, 0);
    f.advance(20);
    marks.push({ start, end: f.context.recorded.length, amplitude });
  }
  for (const { start, end, amplitude } of marks) {
    const segment = f.context.recorded.slice(start, end);
    assert.ok(segment.every((sample) => sample <= amplitude + 1e-3), `segment of ${amplitude} contains no newer/older PCM`);
    assert.ok(segment.some((sample) => Math.abs(sample - amplitude) < 1e-3));
  }
  assert.equal(f.context.closes, 0);
  assert.equal(f.context.workletNodes.length, 1, 'one persistent node across six interruptions');
  await f.close();
});

test('CONTINUOUS 10: mute mode keeps the full pipeline and lip-sync while physical output is zero', async () => {
  const f = fixture({ muteOutput: true });
  await f.player.enqueue(pcm(0.5, 1, 0.6));
  f.advance(150);
  assert.equal(f.player.playing, true);
  assert.ok(f.context.recorded.some((sample) => sample > 0.5), 'worklet renders PCM');
  assert.ok(f.rms.some((value) => value > 0), 'analyser RMS still feeds lip-sync');
  assert.equal(f.context.muteGain().gain.value, 0);
  assert.ok(f.context.physical.every((sample) => sample === 0), 'destination receives only zeros');
  f.player.setMuteOutput(false);
  f.advance(20);
  assert.ok(f.context.amplitude() > 0.1, 'unmuting restores destination amplitude');
  await f.close();
});

test('CONTINUOUS 11: playback callbacks fire on actual start and on drain / interruption', async () => {
  const f = fixture();
  await f.player.enqueue(pcm(0.04, 1, 0.4));
  assert.deepEqual(f.changes, []);
  f.advance(100);
  assert.deepEqual(f.changes, [true]);
  f.player.finishTurn();
  f.advance(100);
  assert.deepEqual(f.changes, [true, false]);
  assert.equal(outputStatus('IDLE', f.player.playing), 'IDLE');
  await f.player.enqueue(pcm(0.5, 2, 0.4));
  f.advance(120);
  assert.equal(f.changes.at(-1), true);
  f.player.clear();
  assert.equal(f.changes.at(-1), false);
  assert.equal(f.player.playing, false);
  await f.close();
});

test('CONTINUOUS 12: RMS / lip-sync follows masterGain output, bounded and zero when idle', async () => {
  const f = fixture();
  await f.player.enqueue(pcm(0.5, 1, 0.4));
  f.advance(150);
  assert.ok(f.rms.length > 0);
  assert.ok(f.rms.every((value) => value >= 0 && value <= 1));
  assert.ok(f.rms.some((value) => value > 0.1));
  f.player.clear();
  f.advance(20);
  assert.equal(f.rms.at(-1), 0, 'RMS returns to 0 on clear');
  await f.close();
});

test('CONTINUOUS 13: odd byte payloads stay 16-bit aligned before float conversion', async () => {
  const f = fixture();
  await f.player.enqueue({ data: Buffer.from([0x00, 0x20, 0x55]).toString('base64'), mimeType: 'audio/pcm;rate=24000', turnId: 1 });
  await f.player.enqueue({ data: Buffer.from([0x30, 0x00, 0x40]).toString('base64'), mimeType: 'audio/pcm;rate=24000', turnId: 1 });
  f.player.finishTurn();
  f.advance(100);
  assert.equal(f.player.getSnapshot().pushedFrames, 3);
  const played = f.context.recorded.filter((sample) => sample !== 0);
  assert.ok(played.length >= 1);
  assert.ok(Math.max(...played) <= 0.5 + 1e-6, 'samples are 0x2000, 0x3055, 0x4000 (<= 0.5)');
  await f.close();
});

test('CONTINUOUS 14: empty PCM payloads are ignored safely', async () => {
  const f = fixture();
  await f.player.enqueue({ data: '', mimeType: 'audio/pcm;rate=24000', turnId: 1 });
  await f.player.enqueue({ data: Buffer.from([0x11]).toString('base64'), mimeType: 'audio/pcm;rate=24000', turnId: 1 });
  f.advance(200);
  assert.equal(f.player.getSnapshot().pushedFrames, 0);
  assert.equal(f.player.playing, false);
  assert.deepEqual(f.changes, []);
  assert.ok(f.context.recorded.every((sample) => sample === 0));
  await f.close();
});

// ==============================================================================
// Section 3: Worklet render core and processor wiring
// ==============================================================================

test('output core: FIFO grows without dropping unplayed audio and stays bounded', () => {
  const events = [];
  const core = new OutputStreamCore(8000, (event) => events.push(event));
  const initial = core.capacity;
  const second = new Float32Array(initial).fill(0.25);
  core.handle({ type: 'push', generation: 0, samples: new Float32Array(initial).fill(0.5) });
  core.handle({ type: 'push', generation: 0, samples: second });
  assert.equal(core.queuedFrames, initial * 2, 'nothing overwritten');
  assert.ok(core.capacity >= initial * 2 && core.capacity <= core.maxCapacity);
  core.handle({ type: 'push', generation: 0, samples: new Float32Array(core.maxCapacity) });
  assert.equal(core.queuedFrames, initial * 2, 'beyond the hard bound new PCM is refused, queue intact');
  assert.equal(events.filter((event) => event.type === 'overflow').length, 1);
  const block = new Float32Array(RENDER_QUANTUM);
  let total = 0;
  const seen = [];
  while (core.queuedFrames > 0) {
    core.render(block);
    for (const sample of block) if (sample !== 0) { total += 1; seen.push(sample); }
  }
  assert.equal(total, initial * 2);
  assert.equal(seen.at(-1), 0.25, 'FIFO order preserved across growth');
});

test('output core: no output before prime threshold and drain before audio reports drained', () => {
  const events = [];
  const core = new OutputStreamCore(48000, (event) => events.push(event));
  core.handle({ type: 'drain', generation: 0 });
  assert.deepEqual(events.map((event) => event.type), ['drained']);
  core.handle({ type: 'push', generation: 0, samples: new Float32Array(480).fill(0.5) });
  const block = new Float32Array(RENDER_QUANTUM);
  core.render(block);
  assert.ok(block.every((sample) => sample === 0), 'priming outputs silence');
  core.handle({ type: 'drain', generation: 0 });
  core.render(block);
  assert.ok(block.some((sample) => sample !== 0), 'drain starts short responses immediately');
  assert.ok(block[0] < 0.01, 'response start is faded in');
});

test('output worklet registers the persistent processor that renders via the core', () => {
  const registered = {};
  global.sampleRate = 48000;
  global.AudioWorkletProcessor = class { constructor() { this.port = { postMessage() {}, onmessage: null }; } };
  global.registerProcessor = (name, ctor) => { registered[name] = ctor; };
  try {
    load('../src/audio/output-pcm-processor.worklet.ts');
    const Processor = registered['arvex-output-processor'];
    assert.equal(typeof Processor, 'function');
    const processor = new Processor();
    processor.port.onmessage({ data: { type: 'push', generation: 0, samples: new Float32Array(9600).fill(0.5) } });
    const left = new Float32Array(RENDER_QUANTUM);
    const right = new Float32Array(RENDER_QUANTUM);
    for (let i = 0; i < 60; i++) assert.equal(processor.process([], [[left, right]]), true);
    assert.ok(left.some((sample) => sample > 0.49));
    assert.deepEqual([...right], [...left]);
  } finally {
    delete global.sampleRate;
    delete global.AudioWorkletProcessor;
    delete global.registerProcessor;
  }
});
