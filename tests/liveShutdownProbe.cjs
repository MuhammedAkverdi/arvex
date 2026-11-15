/* Isolated real Electron lifecycle probe. No Live API or canonical writes. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'arvex-m34-shutdown-'));
const started = Date.now();
let output = '';
let requested = false;
const child = spawn(process.execPath, ['scripts/dev.mjs'], {
  cwd: path.resolve(__dirname, '..'),
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: { ...process.env, ARVEX_VAULT_PATH: vaultPath, GEMINI_API_KEY: '', GOOGLE_API_KEY: '' },
});
let requestTimer;
const deadline = setTimeout(() => {
  console.error('[SHUTDOWN PROBE] bounded lifecycle probe timed out');
  child.kill();
  process.exitCode = 1;
}, 65_000);

function receive(chunk) {
  const text = chunk.toString();
  output += text;
  process.stdout.write(text);
  if (!requested && output.includes('[REAL MEMORY] indexed memories:')) {
    requested = true;
    requestTimer = setTimeout(() => child.send({ type: 'arvex:request-shutdown' }), 1000);
  }
}
child.stdout.on('data', receive);
child.stderr.on('data', receive);
child.on('exit', (code) => {
  clearTimeout(deadline);
  if (requestTimer) clearTimeout(requestTimer);
  const terminal = /\[MEMORY M2\] (?:shouldWrite=false|write success|consolidation failed safely)/u.test(output);
  const completed = output.includes('[MEMORY] shutdown completed');
  const success = code === 0 && requested && terminal && completed;
  console.log(JSON.stringify({ probe: 'real-electron-shutdown', success, exitCode: code,
    m2TerminalBeforeExit: terminal, coordinatedShutdownCompleted: completed,
    latencyMs: Date.now() - started, liveRequestAttempted: false, canonicalVaultModified: false,
  }, null, 2));
  fs.rmSync(vaultPath, { recursive: true, force: true });
  if (!success) process.exitCode = 1;
});
