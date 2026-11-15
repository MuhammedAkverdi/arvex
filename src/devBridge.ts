import type { ArvexStatus } from '../shared/arvexConfig';
import type { AudioChunkMessage, ErrorMessage, TranscriptMessage } from '../shared/ipcChannels';

export function installBrowserDevelopmentBridge(): void {
  if (window.arvex) return;

  const noop = () => () => undefined;
  window.arvex = {
    getRuntimeInfo: async () => ({ hasApiKey: false, model: 'gemini-3.8-live', voice: 'Achird' }),
    connect: async () => ({ ok: false, error: 'Electron preload bridge is not available in a browser preview.' }),
    disconnect: async () => undefined,
    sendMicAudio: () => undefined,
    sendPlaybackState: () => undefined,
    getMemoryStats: async () => ({
      vaultPath: '',
      status: 'READY',
      totalCount: 0,
      lastOperation: 'NONE',
      recalledCount: 0,
      lastMemoryIds: [],
    }),
    onStatus: noop as (listener: (status: ArvexStatus) => void) => () => void,
    onAudioChunk: noop as (listener: (chunk: AudioChunkMessage) => void) => () => void,
    onClearAudio: noop,
    onTranscript: noop as (listener: (transcript: TranscriptMessage) => void) => () => void,
    onError: noop as (listener: (error: ErrorMessage) => void) => () => void,
    onMemoryStats: noop as (listener: (stats: import('../shared/ipcChannels').MemoryStats) => void) => () => void,
    onActionHud: noop as (listener: (hud: import('../shared/ipcChannels').ActionHudMessage | null) => void) => () => void,
  };
}
