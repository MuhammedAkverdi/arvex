import type { LipSyncDriver, MouthState } from './LipSyncDriver';
import { mascotRig } from './mascotRig';

export class AudioAmplitudeLipSyncDriver implements LipSyncDriver {
  private amplitude = 0;
  private current = 0;
  private previousTime = 0;

  setAmplitude(value: number): void {
    const dynamics = mascotRig.mouthDynamics;
    if (value <= dynamics.deadZone) {
      this.amplitude = 0;
      return;
    }
    const normalized = (value - dynamics.deadZone) / (1 - dynamics.deadZone);
    const shaped = Math.pow(Math.min(1, normalized * dynamics.inputGain), dynamics.curve);
    this.amplitude = Math.min(dynamics.maxOpenness, shaped);
  }

  getMouthState(now: number): MouthState {
    const deltaSeconds = this.previousTime ? Math.min(0.05, (now - this.previousTime) / 1000) : 1 / 60;
    this.previousTime = now;
    const dynamics = mascotRig.mouthDynamics;
    const target = this.amplitude;
    const speed = target > this.current ? dynamics.attack : dynamics.release;
    const smoothing = 1 - Math.exp(-speed * deltaSeconds);
    this.current += (target - this.current) * smoothing;
    if (this.current < dynamics.neutralSnap && target === 0) this.current = 0;
    return { openness: this.current };
  }

  reset(): void {
    this.amplitude = 0;
    this.current = 0;
    this.previousTime = 0;
  }
}
