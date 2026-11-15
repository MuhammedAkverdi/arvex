import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { MAX_FRAME_BYTES } from './windowsBackendProtocol';
import {
  WindowsBridgeError,
  type WindowsBackendExitInfo,
  type WindowsBackendTransport,
} from './windowsBackendTypes';

export interface ProcessTransportConfig {
  executablePath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

const KILL_WAIT_MS = 1_000;

/** Real newline-delimited stdio transport over a spawned backend process. */
export function createProcessTransport(config: ProcessTransportConfig): WindowsBackendTransport {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(config.executablePath, [...config.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      env: config.env,
    });
  } catch {
    throw new WindowsBridgeError('SPAWN_FAILED', 'Windows backend could not be started.');
  }

  let lineHandler: (line: string) => void = () => undefined;
  let exitHandler: (info: WindowsBackendExitInfo) => void = () => undefined;
  let oversizedHandler: () => void = () => undefined;
  let exited = false;
  let buffer = '';
  const decoder = new StringDecoder('utf8');
  const exitWaiters: Array<() => void> = [];

  const markExited = (info: WindowsBackendExitInfo): void => {
    if (exited) return;
    exited = true;
    for (const waiter of exitWaiters.splice(0)) waiter();
    exitHandler(info);
  };

  child.stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) lineHandler(line);
      newline = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_FRAME_BYTES) {
      buffer = '';
      oversizedHandler();
    }
  });
  // Drain stderr so the backend can never block on a full pipe. Content is intentionally discarded.
  child.stderr.on('data', () => undefined);
  child.stdin.on('error', () => undefined); // a broken pipe surfaces as process exit
  child.on('error', () => markExited({ code: null, signal: 'spawn_error' }));
  child.on('exit', (code, signal) => markExited({ code, signal }));

  const waitForExit = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (exited) return resolve(true);
      const timer = setTimeout(() => {
        const index = exitWaiters.indexOf(done);
        if (index >= 0) exitWaiters.splice(index, 1);
        resolve(false);
      }, ms);
      const done = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      exitWaiters.push(done);
    });

  return {
    send(message: string): void {
      if (exited || !child.stdin.writable) {
        throw new WindowsBridgeError('BACKEND_EXITED', 'Windows backend connection is closed.');
      }
      child.stdin.write(`${message}\n`);
    },
    onMessageLine(handler) {
      lineHandler = handler;
    },
    onExit(handler) {
      exitHandler = handler;
    },
    onOversizedFrame(handler) {
      oversizedHandler = handler;
    },
    async close(graceMs: number): Promise<void> {
      if (exited) return;
      // Detach handlers first: an intentional shutdown must not look like a crash.
      lineHandler = () => undefined;
      exitHandler = () => undefined;
      oversizedHandler = () => undefined;
      try {
        child.stdin.end();
      } catch {
        // ignored
      }
      if (graceMs > 0 && (await waitForExit(graceMs))) return;
      try {
        child.kill();
      } catch {
        // ignored
      }
      await waitForExit(KILL_WAIT_MS);
    },
  };
}
