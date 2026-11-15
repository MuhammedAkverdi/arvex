/// <reference types="vite/client" />

import type { ArvexStatus } from '../shared/arvexConfig';
import type { AudioChunkMessage, ErrorMessage, RuntimeInfo, TranscriptMessage, MemoryStats, ActionHudMessage } from '../shared/ipcChannels';

interface ArvexBridge {
  getRuntimeInfo(): Promise<RuntimeInfo>;
  connect(): Promise<{ ok: boolean; error?: string }>;
  disconnect(): Promise<void>;
  sendMicAudio(pcm: ArrayBuffer): void;
  sendPlaybackState(playing: boolean): void;
  getMemoryStats(): Promise<MemoryStats>;
  onStatus(listener: (status: ArvexStatus) => void): () => void;
  onAudioChunk(listener: (chunk: AudioChunkMessage) => void): () => void;
  onClearAudio(listener: () => void): () => void;
  onTranscript(listener: (transcript: TranscriptMessage) => void): () => void;
  onError(listener: (error: ErrorMessage) => void): () => void;
  onMemoryStats(listener: (stats: MemoryStats) => void): () => void;
  onActionHud(listener: (hud: ActionHudMessage | null) => void): () => void;
}

declare global {
  interface Window {
    arvex: ArvexBridge;
  }
}

export {};
