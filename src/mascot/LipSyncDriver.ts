export interface MouthState {
  openness: number;
}

export interface LipSyncDriver {
  getMouthState(now: number): MouthState;
  reset(): void;
}
