import { AnimationMixer, LoopRepeat, LoopOnce, AdditiveAnimationBlendMode, AnimationUtils,
  type Object3D, type AnimationAction, type AnimationClip } from 'three';
import { STATE_CLIPS, type ArvexMode } from './arvex3dTypes';

export class ArvexAnimationController {
  readonly mixer: AnimationMixer;
  private actions = new Map<string, AnimationAction>();
  private retiring = new Map<AnimationAction, number>();
  private active: AnimationAction | null = null;
  private acknowledge: AnimationAction | null = null;
  readonly crossfade = 0.24;
  constructor(private root: Object3D, clips: AnimationClip[]) {
    this.mixer = new AnimationMixer(root);
    for (const name of Object.values(STATE_CLIPS)) {
      const clip = clips.find((c) => c.name === name);
      if (!clip) throw new Error(`Required animation missing: ${name}`);
      const action = this.mixer.clipAction(clip).setLoop(LoopRepeat, Infinity);
      this.actions.set(name, action);
    }
    const ack = clips.find((c) => c.name === 'ARVEX_Acknowledge');
    if (ack) {
      const additive = AnimationUtils.makeClipAdditive(ack.clone(), 0, ack, 30);
      this.acknowledge = this.mixer.clipAction(additive).setLoop(LoopOnce, 1);
      this.acknowledge.blendMode = AdditiveAnimationBlendMode;
      this.acknowledge.clampWhenFinished = false;
    }
  }
  get activeName(): string { return this.active?.getClip().name ?? '—'; }
  setMode(mode: ArvexMode): void {
    const next = this.actions.get(STATE_CLIPS[mode])!;
    if (next === this.active) return;
    this.retiring.delete(next);
    next.stopFading().reset().setEffectiveTimeScale(1).setEffectiveWeight(1).fadeIn(this.crossfade).play();
    if (this.active) {
      this.active.stopFading().fadeOut(this.crossfade);
      this.retiring.set(this.active, this.mixer.time + this.crossfade);
    }
    this.active = next;
  }
  acknowledgeOnce(): void { this.acknowledge?.reset().setEffectiveWeight(0.65).play(); }
  update(dt: number): void {
    this.mixer.update(dt);
    for (const [action, deadline] of this.retiring) {
      if (this.mixer.time >= deadline) { action.stop(); this.retiring.delete(action); }
    }
  }
  dispose(): void {
    this.mixer.stopAllAction(); this.mixer.uncacheRoot(this.root);
    this.actions.clear(); this.retiring.clear();
  }
}
