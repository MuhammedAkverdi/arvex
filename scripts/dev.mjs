import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { DevelopmentShutdown } from './devLifecycle.mjs';

const viteEntry = 'node_modules/vite/bin/vite.js';
const typescriptEntry = 'node_modules/typescript/bin/tsc';
const electronExecutable = createRequire(import.meta.url)('electron');

const children = [];
let shuttingDown = false;
let finished = false;
let electronChild = null;
let electronExited = false;
let electronShutdown = null;

function stopNonElectronChildren() {
  for (const child of children) {
    if (child !== electronChild && !child.killed) child.kill();
  }
}

function finish(code = 0) {
  if (finished) return;
  finished = true;
  stopNonElectronChildren();
  process.exitCode = code;
  setTimeout(() => process.exit(code), 250).unref();
}

function run(command, args, options = {}, kind = 'tool') {
  const child = spawn(command, args, {
    stdio: 'inherit',
    shell: false,
    ...options,
  });
  children.push(child);
  child.on('exit', (code) => {
    if (child === electronChild || kind === 'electron') {
      electronExited = true;
      electronShutdown?.exited();
      if (!shuttingDown) shuttingDown = true;
      finish(code ?? 0);
      return;
    }
    if (!shuttingDown && code && code !== 0) shutdown(code);
  });
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!electronChild || electronExited || electronChild.killed) {
    finish(code);
    return;
  }
  console.log('[dev.mjs] Waiting for bounded Electron memory shutdown...');
  electronShutdown?.request();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
if (process.send) {
  process.on('message', (message) => {
    if (message?.type === 'arvex:request-shutdown') shutdown(0);
  });
}

// 1. Initial synchronous compile to guarantee fresh dist-electron before spawning Electron
console.log('[dev.mjs] Compiling Electron TypeScript files...');
execFileSync(process.execPath, [typescriptEntry, '-p', 'tsconfig.electron.json'], { stdio: 'inherit' });

// 2. Start Vite dev server and background tsc watch
run(process.execPath, [viteEntry, '--host', '127.0.0.1']);
run(process.execPath, [typescriptEntry, '-p', 'tsconfig.electron.json', '--watch', '--preserveWatchOutput']);

for (let attempt = 0; attempt < 100; attempt += 1) {
  if (existsSync('dist-electron/electron/main.js')) break;
  await wait(100);
}

if (!existsSync('dist-electron/electron/main.js')) {
  console.error('Electron main process did not compile.');
  shutdown(1);
} else {
  electronChild = run(electronExecutable, ['.'], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, VITE_DEV_SERVER_URL: 'http://127.0.0.1:5173' },
  }, 'electron');
  electronShutdown = new DevelopmentShutdown(electronChild, { forceExit: () => finish(1) });
}
