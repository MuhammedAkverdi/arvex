export const IPC = {
  getRuntimeInfo: 'arvex:get-runtime-info',
  connect: 'arvex:connect',
  disconnect: 'arvex:disconnect',
  micAudio: 'arvex:mic-audio',
  status: 'arvex:status',
  audioChunk: 'arvex:audio-chunk',
  clearAudio: 'arvex:clear-audio',
  transcript: 'arvex:transcript',
  error: 'arvex:error',
  getMemoryStats: 'arvex:get-memory-stats',
  memoryStats: 'arvex:memory-stats',
  playbackState: 'arvex:playback-state',
  actionHud: 'arvex:action-hud',
} as const;

export type { MemoryStats } from './memoryTypes';

export type ActionHudState = 'WAITING_CONFIRMATION' | 'APPROVED' | 'RUNNING' | 'SUCCESS' | 'FAILED';

export interface ActionHudMessage {
  actionId: string;
  skillId: string;
  state: ActionHudState;
  preview: string;
  confirmationRequired: boolean;
}

export interface RuntimeInfo {
  hasApiKey: boolean;
  model: string;
  voice: string;
  muteOutput?: boolean;
  disableLiveness?: boolean;
}

export interface AudioChunkMessage {
  data: string;
  mimeType: string;
  /** Response identity for local output diagnostics and recovery only. */
  turnId?: number;
}

export interface TranscriptMessage {
  direction: 'input' | 'output';
  text: string;
  finished: boolean;
}

export interface ErrorMessage {
  code: string;
  message: string;
}
