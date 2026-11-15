import type { ArvexFaceController } from './ArvexFaceController';
import { AnimationMixer, LoopOnce, type Object3D, type AnimationClip, type AnimationAction } from 'three';
import { clamp01, type ArvexMode } from './arvex3dTypes';

const smoothstep = (x: number) => { const t = clamp01(x); return t * t * (3 - 2 * t); };
/** Exact approved Phase5B geometric mapping. Seal lids before full-size eye recession. */
export function blinkWeights(progress: number) {
  const p = clamp01(progress);
  const lid = clamp01(p / 0.85);
  const recede = smoothstep((p - 0.85) / 0.12);
  return { upper: 1 - (1 - lid) ** 1.25, lower: lid ** 1.5,
    cover: smoothstep(p / 0.06) * (1 - recede), recede };
}
export function blinkProgress(seconds: number): number {
  if (seconds < 0 || seconds >= 0.2) return 0;
  if (seconds < 2 / 30) return smoothstep(seconds / (2 / 30));
  if (seconds <= 3 / 30) return 1;
  return 1 - smoothstep((seconds - 3 / 30) / 0.1);
}
export class ArvexBlinkController {
  private next = 0;
  private started = Number.NEGATIVE_INFINITY;
  private double = false;
  private mixer: AnimationMixer | null = null;
  private actions = new Map<boolean, AnimationAction>();
  private active: AnimationAction | null = null;
  private lastUpdate = 0;
  private pending = false;
  private wasManual = false;
  lastBlink = '—';
  constructor(private random: () => number = Math.random, private root?: Object3D, clips: AnimationClip[] = []) {
    if (root) {
      this.mixer = new AnimationMixer(root);
      for (const double of [false, true]) {
        const name = double ? 'ARVEX_BlinkDouble' : 'ARVEX_BlinkSingle';
        const clip = clips.find((c) => c.name === name);
        if (!clip) throw new Error(`Approved blink clip missing: ${name}`);
        this.actions.set(double, this.mixer.clipAction(clip).setLoop(LoopOnce, 1));
      }
    }
  }
  private schedule(now: number, mode: ArvexMode): void {
    const rareLong = this.random() < 0.08;
    const interval = rareLong ? 6 + this.random() * 2 : 2.5 + this.random() * 3.5;
    this.next = now + Math.min(8, interval * (mode === 'SPEAKING' ? 1.2 : 1));
  }
  trigger(now: number, double = false): void {
    this.started = now; this.double = double;
    this.pending = true;
    this.lastUpdate = now;
    this.lastBlink = `${double ? 'double' : 'single'} @ ${now.toFixed(1)}s`;
    this.next = 0;
  }
  update(now: number, mode: ArvexMode, face: ArvexFaceController, left = 0, right = 0, manual: number | null = null): void {
    if (!this.next) this.schedule(now, mode);
    if (manual === null && now >= this.next) {
      this.trigger(now, this.random() < 0.06); this.schedule(now, mode);
    }
    const elapsed = now - this.started;
    if (this.mixer) {
      const isManual = manual !== null || left > 0 || right > 0;
      if (isManual || this.pending || this.wasManual) {
        this.active?.stop(); this.active = null;
        for (const name of ['blink_L','blink_R','blink_both','blink_cover','blink_recede']) face.set(name, 0);
      }
      if (this.pending && !isManual) {
        this.active = this.actions.get(this.double) ?? null;
        this.active?.reset().setEffectiveWeight(1).play();
      }
      this.pending = false; this.wasManual = isManual;
      this.mixer.update(Math.min(0.1, Math.max(0, now - this.lastUpdate)));
      this.lastUpdate = now;
      // Production playback uses the exact exported approved Bezier blink tracks.
      // Manual stages/independent-eye controls use the approved Phase5B mapping.
      if (!isManual) return;
    }
    const progress = manual === null ? Math.max(blinkProgress(elapsed), this.double ? blinkProgress(elapsed - 10 / 30) : 0) : clamp01(manual);
    for (const mesh of face.meshes) {
      const side = /_L(?:_|$)/.test(mesh.name) ? 'L' : /_R(?:_|$)/.test(mesh.name) ? 'R' : null;
      if (!side) continue;
      const p = Math.max(progress, clamp01(side === 'L' ? left : right));
      const w = blinkWeights(p);
      // Reset inactive original controls explicitly to avoid additive double closure.
      face.setFor(mesh, 'blink_L', 0); face.setFor(mesh, 'blink_R', 0);
      face.setFor(mesh, 'blink_both', mesh.name.startsWith('Eyelid_Upper_') ? w.upper : mesh.name.startsWith('Eyelid_Lower_') ? w.lower : p);
      face.setFor(mesh, 'blink_cover', w.cover);
      face.setFor(mesh, 'blink_recede', w.recede);
    }
  }
  dispose(): void {
    this.mixer?.stopAllAction();
    if (this.root) this.mixer?.uncacheRoot(this.root);
    this.actions.clear(); this.active = null;
  }
}
