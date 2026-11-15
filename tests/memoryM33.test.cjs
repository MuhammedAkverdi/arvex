const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');

const { runManualCompile } = require('../scripts/memoryCompile.cjs');
const {
  KnowledgeCompiler,
  KnowledgeStore,
  MemoryStore,
  MemoryShutdownCoordinator,
  ensureVaultStructure,
} = require('../dist-electron/electron/memory/index.js');

function tempVault() {
  const vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m33-'));
  return vaultPath;
}

async function writeArvexEvidence(vaultPath) {
  await ensureVaultStructure(vaultPath);
  await new MemoryStore(vaultPath).writeMemory({
    id: 'mem_m33_arvex', type: 'project', subject: 'ARVEX M3',
    content: 'ARVEX Knowledge Compiler is active.', createdAt: '2026-09-17T18:00:00.000Z',
    updatedAt: '2026-09-17T18:00:00.000Z', status: 'active', confidence: 1,
    tags: ['project:ARVEX'], source: 'manual',
  });
}

function payload() {
  return JSON.stringify({
    entity: { name: 'ARVEX', type: 'PROJECT' },
    sections: [{ name: 'Active Work', items: [{ text: 'ARVEX Knowledge Compiler is active.', status: 'active', sourceIds: ['mem_m33_arvex'] }] }],
    connections: [],
  });
}

function compiler(vaultPath, state) {
  return new KnowledgeCompiler({
    vaultPath,
    providerConfig: { project: 'm33-test-project', location: 'global', thinkingLevel: 'MEDIUM' },
    clientFactory: () => ({
      models: {
        async generateContent() {
          state.calls += 1;
          await wait(30);
          return { text: payload() };
        },
      },
    }),
  });
}

test('M3.3 CLI lease waits for a dirty compile and its manifest write', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m33-cli-'));
  const manifestPath = path.join(directory, 'knowledge-compiler.json');
  let released = 0;
  const result = await runManualCompile({
    compiler: {
      async compileAll() {
        await wait(25);
        fs.writeFileSync(manifestPath, '{"persisted":true}\n', 'utf8');
        return {
          results: [{ dirty: true, written: true, failure: undefined }],
          manifestWritten: true,
        };
      },
    },
    retainProcess: () => () => { released += 1; },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(released, 1);
});

test('M3.3 CLI reports a failed compile with a non-zero result', async () => {
  const result = await runManualCompile({
    compiler: {
      async compileAll() {
        return { results: [{ dirty: true, written: false, failure: 'SERVER_ERROR' }], manifestWritten: false };
      },
    },
    retainProcess: () => () => {},
  });
  assert.equal(result.exitCode, 1);
});

test('M3.3 simultaneous manual and background compiles serialize and second run skips Vertex', async () => {
  const vaultPath = tempVault();
  try {
    await writeArvexEvidence(vaultPath);
    const state = { calls: 0 };
    const manual = compiler(vaultPath, state);
    const background = compiler(vaultPath, state);
    const [first, second] = await Promise.all([manual.compileAll(), background.compileAll()]);
    assert.equal(state.calls, 1);
    assert.equal(first.results[0].requestAttempted || second.results[0].requestAttempted, true);
    assert.equal(first.results[0].skipped || second.results[0].skipped, true);
    assert.equal(fs.existsSync(KnowledgeStore.manifestPath(vaultPath)), true);
  } finally {
    fs.rmSync(vaultPath, { recursive: true, force: true });
  }
});

test('M3.3 recovers a compiler lock only after its recorded owner has exited', async () => {
  const vaultPath = tempVault();
  try {
    await writeArvexEvidence(vaultPath);
    const lockPath = KnowledgeStore.compilerLockPath(vaultPath);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAt: '2026-09-17T18:00:00.000Z' }), 'utf8');
    const state = { calls: 0 };
    const run = await compiler(vaultPath, state).compileAll();
    assert.equal(state.calls, 1);
    assert.equal(run.results[0].written, true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(vaultPath, { recursive: true, force: true });
  }
});

test('M3.3 graceful shutdown awaits a completed M2 flush once', async () => {
  let flushes = 0;
  let completed = false;
  const coordinator = new MemoryShutdownCoordinator({
    stopVoice() {},
    beginSessionShutdown() {},
    drainAutomatic: async () => {},
    flushDaily: async () => { flushes += 1; await wait(30); completed = true; },
    disposeCompiler() {},
  }, 500, 100);
  await coordinator.shutdown();
  assert.equal(completed, true);
  assert.equal(flushes, 1);
});

test('M3.3 stuck M2 shutdown remains bounded and does not write a canonical vault', async () => {
  const vaultPath = tempVault();
  const started = Date.now();
  try {
    const coordinator = new MemoryShutdownCoordinator({
      stopVoice() {}, beginSessionShutdown() {}, drainAutomatic: async () => {},
      flushDaily: () => new Promise(() => {}), disposeCompiler() {},
    }, 70, 20);
    await coordinator.shutdown();
    assert.ok(Date.now() - started < 400);
    assert.equal(fs.existsSync(path.join(vaultPath, '70 Daily')), false);
  } finally {
    fs.rmSync(vaultPath, { recursive: true, force: true });
  }
});
