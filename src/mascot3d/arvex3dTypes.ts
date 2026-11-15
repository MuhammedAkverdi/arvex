import type { ArvexStatus } from '../../shared/arvexConfig';

export type ArvexMode = 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING';
export const VISEMES = ['sil', 'A', 'E', 'I', 'O', 'U', 'MBP', 'FV', 'L', 'SZ', 'CH'] as const;
export type ArvexViseme = typeof VISEMES[number];
export interface ArvexVisualState {
  mode: ArvexMode;
  mouthAmplitude: number;
  gazeX: number;
  gazeY: number;
  blinkLeft: number;
  blinkRight: number;
  emotion: 'neutral' | 'happy' | 'thinking';
}
export interface ArvexDebugOverride {
  mode: ArvexMode | 'AUTO';
  gazeX: number;
  gazeY: number;
  mouthAmplitude: number | null;
  emotion: ArvexVisualState['emotion'];
  viseme: ArvexViseme | null;
  blinkProgress: number | null;
  blinkRequest: { id: number; double: boolean } | null;
  acknowledgeRequest: number;
}
export interface ArvexDiagnostics {
  model: 'LOADING' | 'READY' | 'ERROR' | '2D';
  fps: number;
  state: ArvexMode;
  animation: string;
  lastBlink: string;
  gaze: string;
  viseme: string;
  mouthAmplitude: number;
  loadTimeMs: number;
  drawCalls: number;
  triangles: number;
  error?: string;
}
export const STATE_CLIPS: Record<ArvexMode, string> = {
  IDLE: 'ARVEX_Idle', LISTENING: 'ARVEX_Listening',
  THINKING: 'ARVEX_Thinking', SPEAKING: 'ARVEX_SpeakingBase',
};
export const DEFAULT_DEBUG: ArvexDebugOverride = {
  mode: 'AUTO', gazeX: 0, gazeY: 0, mouthAmplitude: null, emotion: 'neutral',
  viseme: null, blinkProgress: null, blinkRequest: null, acknowledgeRequest: 0,
};
export const clamp01 = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
export const damp = (current: number, target: number, speed: number, dt: number): number =>
  current + (target - current) * (1 - Math.exp(-speed * Math.max(0, dt)));
export function visualMode(status: ArvexStatus): ArvexMode {
  return status === 'ERROR' ? 'IDLE' : status;
}

export type ArvexModelState = 'LOADING' | 'READY' | 'ERROR';

export interface ArvexPresentationMode {
  show2DFallback: boolean;
  show3DContainer: boolean;
}

export function resolvePresentationMode(enabled: boolean, modelState: ArvexModelState): ArvexPresentationMode {
  if (!enabled || modelState === 'ERROR') {
    return { show2DFallback: true, show3DContainer: false };
  }
  return { show2DFallback: false, show3DContainer: true };
}
