import { contextBridge, ipcRenderer } from 'electron';
import type { ArvexStatus } from '../shared/arvexConfig';
import { IPC, type AudioChunkMessage, type ErrorMessage, type RuntimeInfo, type TranscriptMessage, type MemoryStats, type ActionHudMessage } from '../shared/ipcChannels';

type Cleanup = () => void;

function subscribe<T>(channel: string, listener: (value: T) => void): Cleanup {
  const handler = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('arvex', {
  getRuntimeInfo: (): Promise<RuntimeInfo> => ipcRenderer.invoke(IPC.getRuntimeInfo),
  connect: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC.connect),
  disconnect: (): Promise<void> => ipcRenderer.invoke(IPC.disconnect),
  sendMicAudio: (pcm: ArrayBuffer): void => ipcRenderer.send(IPC.micAudio, pcm),
  sendPlaybackState: (playing: boolean): void => ipcRenderer.send(IPC.playbackState, playing),
  getMemoryStats: (): Promise<MemoryStats> => ipcRenderer.invoke(IPC.getMemoryStats),
  onStatus: (listener: (status: ArvexStatus) => void): Cleanup => subscribe(IPC.status, listener),
  onAudioChunk: (listener: (chunk: AudioChunkMessage) => void): Cleanup => subscribe(IPC.audioChunk, listener),
  onClearAudio: (listener: () => void): Cleanup => subscribe<void>(IPC.clearAudio, listener),
  onTranscript: (listener: (transcript: TranscriptMessage) => void): Cleanup => subscribe(IPC.transcript, listener),
  onError: (listener: (error: ErrorMessage) => void): Cleanup => subscribe(IPC.error, listener),
  onMemoryStats: (listener: (stats: MemoryStats) => void): Cleanup => subscribe(IPC.memoryStats, listener),
  onActionHud: (listener: (hud: ActionHudMessage | null) => void): Cleanup => subscribe(IPC.actionHud, listener),
});
