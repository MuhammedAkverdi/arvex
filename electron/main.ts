import { app, BrowserWindow, ipcMain, session } from 'electron';
import path from 'node:path';
import os from 'node:os';
import { config as loadEnv } from 'dotenv';
import { GeminiLiveService } from './geminiLiveService';
import { KnowledgeCompiler, MemoryManager, MemoryShutdownCoordinator, resolveVaultPath, SessionConsolidator } from './memory';
import { ARVEX_CONFIG, type ArvexStatus } from '../shared/arvexConfig';
import { IPC, type ErrorMessage, type RuntimeInfo, type TranscriptMessage, type AudioChunkMessage, type MemoryStats, type ActionHudMessage } from '../shared/ipcChannels';
import { createActionRuntime, createDemoSkills, demoSkillList } from './actions';

let mainWindow: BrowserWindow | null = null;
let liveService: GeminiLiveService | null = null;
let memoryManager: MemoryManager | null = null;
let sessionConsolidator: SessionConsolidator | null = null;
let knowledgeCompiler: KnowledgeCompiler | null = null;
const demoSkills = createDemoSkills();
const actionBundle = createActionRuntime({
  skills: demoSkillList(demoSkills),
});
let memoryShutdownInProgress = false;
let memoryShutdownComplete = false;
let shutdownCoordinator: MemoryShutdownCoordinator | null = null;
let authoritativeShutdownPromise: Promise<void> | null = null;

function performAuthoritativeShutdown(): Promise<void> {
  if (memoryShutdownComplete) {
    app.quit();
    return Promise.resolve();
  }
  if (authoritativeShutdownPromise) {
    return authoritativeShutdownPromise;
  }

  memoryShutdownInProgress = true;
  console.log('[MEMORY] shutdown');
  if (process.connected && process.send) {
    process.send({ type: 'arvex:shutdown-started' });
  }

  // 1. Stop new memory work
  try {
    liveService?.finalizePendingUserTurnForShutdown();
  } catch (error) {
    console.warn('[MEMORY] live turn finalization before shutdown warning:', error);
  }

  shutdownCoordinator ??= new MemoryShutdownCoordinator({
    stopVoice: () => {
      const activeLive = liveService;
      liveService = null;
      activeLive?.disconnect();
    },
    beginSessionShutdown: () => sessionConsolidator?.beginShutdown(),
    drainAutomatic: () => memoryManager?.shutdownAutomaticMemoryWorker() ?? Promise.resolve(),
    flushDaily: (budget) => sessionConsolidator?.shutdown(budget) ?? Promise.resolve(),
    disposeCompiler: () => knowledgeCompiler?.shutdown(3_000) ?? Promise.resolve(),
  });

  authoritativeShutdownPromise = (async () => {
    try {
      await shutdownCoordinator.shutdown();
    } catch (error: unknown) {
      console.warn('[MEMORY] coordinated shutdown failed safely');
      console.warn('[MEMORY M2] consolidation failed safely');
      if (error instanceof Error) console.warn(`[MEMORY] shutdown error type=${error.name}`);
    } finally {
      memoryShutdownComplete = true;
      console.log('[MEMORY] shutdown completed');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.destroy();
        mainWindow = null;
      }
      if (process.connected && process.send) {
        const quitTimer = setTimeout(() => app.quit(), 500);
        process.send({ type: 'arvex:shutdown-complete' }, () => {
          clearTimeout(quitTimer);
          setTimeout(() => app.quit(), 50);
        });
      } else {
        app.quit();
      }
    }
  })();

  return authoritativeShutdownPromise;
}

// Development parent sends an IPC request rather than force-killing Electron
// on Windows. No renderer channel or production listener is introduced.
if (process.env.VITE_DEV_SERVER_URL && process.send) {
  process.on('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'type' in message
      && message.type === 'arvex:request-shutdown') {
      void performAuthoritativeShutdown();
    }
  });
  process.on('SIGINT', () => { void performAuthoritativeShutdown(); });
  process.on('SIGTERM', () => { void performAuthoritativeShutdown(); });
}

function isTrustedUrl(url: string): boolean {
  if (url.startsWith('file://')) return true;
  return process.env.VITE_DEV_SERVER_URL ? url.startsWith(process.env.VITE_DEV_SERVER_URL) : false;
}

function loadLocalEnvironment(): void {
  const candidates = [
    path.join(process.cwd(), '.env'),
    path.join(app.getAppPath(), '.env'),
    path.join(path.dirname(process.execPath), '.env'),
  ];

  for (const envPath of [...new Set(candidates)]) {
    loadEnv({ path: envPath, override: false, quiet: true });
  }
}

function send<T>(channel: string, payload?: T): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function createLiveService(apiKey: string): GeminiLiveService {
  if (!memoryManager) {
    const errorMsg = 'MemoryManager is null when createLiveService was called';
    console.error(`[REAL MEMORY] write error: ${errorMsg}`);
    throw new Error(errorMsg);
  }
  console.log('[REAL MEMORY] memoryManager instance exists: true');
  return new GeminiLiveService(
    apiKey,
    {
      onStatus: (status: ArvexStatus) => send(IPC.status, status),
      onAudio: (chunk: AudioChunkMessage) => send(IPC.audioChunk, chunk),
      onClearAudio: () => send(IPC.clearAudio),
      onTranscript: (transcript: TranscriptMessage) => send(IPC.transcript, transcript),
      onError: (error: ErrorMessage) => send(IPC.error, error),
      onMemoryStats: (stats: MemoryStats) => send(IPC.memoryStats, stats),
      onActionHud: (hud: ActionHudMessage | null) => send(IPC.actionHud, hud),
      onUserTurnFinalized: ({ turnId, text, isRuleIntent, isActionIntent }) => {
        if (memoryShutdownInProgress) return;
        // Persistent rule commands and action commands/confirmations
        // must not be copied into M2's ordinary episodic/user-turn evidence.
        if (isRuleIntent || isActionIntent) return;
        memoryManager?.observeProjectContext(text);
        sessionConsolidator?.recordUserTurn(text, turnId);
      },
      onActionCommandTurn: ({ turnId, text }) => {
        if (turnId !== undefined) {
          sessionConsolidator?.discardTurn(turnId);
        } else if (text) {
          sessionConsolidator?.discardUserTurn(text);
        } else {
          sessionConsolidator?.discardLastTurn();
        }
      },
    },
    memoryManager,
    {
      actionRuntime: actionBundle.runtime,
    },
  );
}

async function createWindow(): Promise<void> {
  const preloadPath = path.join(__dirname, 'preload.js');
  mainWindow = new BrowserWindow({
    width: 940,
    height: 820,
    minWidth: 620,
    minHeight: 650,
    show: false,
    backgroundColor: '#080b0a',
    title: 'ARVEX',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault();
  });
  mainWindow.on('close', (event) => {
    if (!memoryShutdownComplete) {
      event.preventDefault();
      void performAuthoritativeShutdown();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const isMute = Boolean(process.env.ARVEX_MUTE_OUTPUT === '1' || process.argv.includes('--mute'));
  const isNoLiveness = Boolean(process.env.ARVEX_DISABLE_LIVENESS === '1' || process.argv.includes('--no-liveness'));
  const queryParams = new URLSearchParams();
  if (isMute) queryParams.set('muteArvexOutput', '1');
  if (isNoLiveness) queryParams.set('disableLiveness', '1');
  const searchStr = queryParams.toString();
  const searchPrefix = searchStr ? `?${searchStr}` : '';
  try {
    if (devUrl) {
      await mainWindow.loadURL(`${devUrl}${searchPrefix}`);
    } else {
      await mainWindow.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'), {
        search: searchStr || undefined,
      });
    }
  } catch (error: unknown) {
    // A normal quit may cancel a still-loading window. Keep genuine startup
    // errors visible, while avoiding a detached rejection during shutdown.
    if (!memoryShutdownInProgress) throw error;
    console.log('[APP] window load cancelled during shutdown');
  }
}

function installPermissionPolicy(): void {
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return permission === 'media' && isTrustedUrl(requestingOrigin);
  });

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission === 'media' && isTrustedUrl(webContents.getURL()));
  });
}

function installIpcHandlers(): void {
  ipcMain.handle(IPC.getRuntimeInfo, (event): RuntimeInfo => {
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) throw new Error('Untrusted IPC sender.');
    return {
      hasApiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
      model: ARVEX_CONFIG.model,
      voice: ARVEX_CONFIG.voice,
      muteOutput: Boolean(process.env.ARVEX_MUTE_OUTPUT === '1' || process.argv.includes('--mute')),
      disableLiveness: Boolean(process.env.ARVEX_DISABLE_LIVENESS === '1' || process.argv.includes('--no-liveness')),
    };
  });

  ipcMain.handle(IPC.connect, async (event): Promise<{ ok: boolean; error?: string }> => {
    if (memoryShutdownInProgress) return { ok: false, error: 'Application is shutting down.' };
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) return { ok: false, error: 'Untrusted IPC sender.' };
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      const message = 'GEMINI_API_KEY bulunamadı. Proje kökündeki .env dosyasına anahtarınızı ekleyin.';
      send(IPC.status, 'ERROR');
      send<ErrorMessage>(IPC.error, { code: 'MISSING_API_KEY', message });
      return { ok: false, error: message };
    }

    try {
      liveService ??= createLiveService(apiKey);
      memoryManager?.resetProjectContext();
      await liveService.connect();
      sessionConsolidator?.startSession();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle(IPC.disconnect, async (event) => {
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) return;
    liveService?.disconnect();
    liveService = null;
    await sessionConsolidator?.requestFlush('disconnect');
    memoryManager?.resetProjectContext();
  });

  ipcMain.handle(IPC.getMemoryStats, (event): MemoryStats => {
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) throw new Error('Untrusted IPC sender.');
    return memoryManager ? memoryManager.getStats() : {
      vaultPath: '',
      status: 'UNINITIALIZED',
      totalCount: 0,
      lastOperation: 'NONE',
      recalledCount: 0,
      lastMemoryIds: [],
    };
  });

  ipcMain.on(IPC.micAudio, (event, data: ArrayBuffer | Uint8Array) => {
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) return;
    if (!liveService) return;
    if (data instanceof ArrayBuffer) {
      liveService.sendPcm(data);
      return;
    }
    const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    liveService.sendPcm(copy);
  });

  ipcMain.on(IPC.playbackState, (event, playing: boolean) => {
    if (!isTrustedUrl(event.senderFrame?.url ?? '')) return;
    liveService?.setAudioPlaying(Boolean(playing));
  });
}

app.whenReady().then(async () => {
  loadLocalEnvironment();

  console.log(`[REAL MEMORY] process.pid: ${process.pid}`);
  console.log(`[REAL MEMORY] process.cwd(): ${process.cwd()}`);
  console.log(`[REAL MEMORY] os.homedir(): ${os.homedir()}`);
  let docPath = '';
  try { docPath = app.getPath('documents'); } catch (e) { docPath = `error: ${e}`; }
  console.log(`[REAL MEMORY] app.getPath('documents'): ${docPath}`);
  console.log(`[REAL MEMORY] ARVEX_VAULT_PATH: ${process.env.ARVEX_VAULT_PATH || 'not set'}`);

  try {
    const vaultPath = resolveVaultPath();
    knowledgeCompiler = new KnowledgeCompiler({ vaultPath });
    sessionConsolidator = new SessionConsolidator({
      vaultPath,
      onDailyWrite: () => knowledgeCompiler?.scheduleCompile('meaningful-daily-write'),
    });
    memoryManager = new MemoryManager({
      vaultPath,
      apiKey: process.env.GEMINI_API_KEY || '',
      onAutomaticMemoryStats: (stats) => send(IPC.memoryStats, stats),
      onMemoryEvent: (event) => sessionConsolidator?.recordMemoryEvent(event),
    });
    console.log('[REAL MEMORY] service initialized');
    console.log(`[REAL MEMORY] vault path: ${memoryManager.vaultPath}`);
    await memoryManager.initializeVault();
    const stats = memoryManager.getStats();
    console.log(`[REAL MEMORY] indexed memories: ${stats.totalCount} active`);
    if (stats.status !== 'READY') {
      const initErr = `Vault failed to reach READY status: ${stats.errorMessage || stats.status}`;
      console.error(`[REAL MEMORY] write error: ${initErr}`);
      throw new Error(initErr);
    }
    // A Daily write during shutdown leaves canonical fingerprints dirty. Resume
    // the debounced local scan on restart; unchanged entities make no model call.
    knowledgeCompiler?.scheduleCompile('startup-dirty-source-check');
  } catch (memInitError) {
    console.error('[REAL MEMORY] write error: initialization failed:', memInitError);
  }

  installPermissionPolicy();
  installIpcHandlers();
  await createWindow();

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) await createWindow();
  });
});

app.on('window-all-closed', () => {
  if (memoryShutdownComplete) {
    if (process.platform !== 'darwin') app.quit();
  } else {
    void performAuthoritativeShutdown();
  }
});

app.on('before-quit', (event) => {
  if (memoryShutdownComplete) return;
  event.preventDefault();
  void performAuthoritativeShutdown();
});

app.on('will-quit', (event) => {
  if (!memoryShutdownComplete) {
    event.preventDefault();
    void performAuthoritativeShutdown();
  }
});
