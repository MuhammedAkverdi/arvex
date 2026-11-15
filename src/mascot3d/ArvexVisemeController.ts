import { VISEMES, clamp01, damp, type ArvexViseme } from './arvex3dTypes';
import type { ArvexFaceController } from './ArvexFaceController';

/** Phoneme recognition deliberately not included. Runtime/test callers supply names. */
export class ArvexVisemeController {
  private active: ArvexViseme | null = null;
  private weight = 1;
  private authority = 0;
  readonly weights = new Map<ArvexViseme, number>(VISEMES.map((name) => [name, 0]));
  setViseme(name: ArvexViseme | null, weight = 1): void {
    this.active = name && VISEMES.includes(name) ? name : null;
    this.weight = clamp01(weight);
  }
  get name(): string { return this.active ?? 'amplitude'; }
  update(dt: number, amplitude: number, face: ArvexFaceController): void {
    this.authority = damp(this.authority, this.active === null ? 0 : 1, 24, dt);
    // Intensity enriches an existing open articulation, never a second jaw shape.
    // Closed/constricted MBP/FV and neutral sil must not be opened by loud audio.
    const permitsIntensity = this.active !== null && !['sil', 'MBP', 'FV'].includes(this.active);
    const strength = clamp01(this.weight + (permitsIntensity ? clamp01(amplitude) * 0.08 : 0));
    for (const name of VISEMES) {
      const value = damp(this.weights.get(name) ?? 0, name === this.active ? strength : 0, 24, dt);
      this.weights.set(name, value);
      face.set(`viseme_${name}`, value);
    }
    // Even a low-confidence viseme owns articulation; do not double-open the jaw.
    face.smooth('mouth_open', clamp01(amplitude) * (1 - clamp01(this.authority)), dt);
  }
}
