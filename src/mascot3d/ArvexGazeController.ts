import { Bone, Quaternion, Vector3, type Object3D } from 'three';
import { damp } from './arvex3dTypes';

export class ArvexGazeController {
  private eyes: Bone[] = [];
  private x = 0;
  private y = 0;
  private offset = new Quaternion();
  private horizontal = new Vector3(0, 1, 0);
  private vertical = new Vector3(1, 0, 0);
  private second = new Quaternion();
  private parentRotation = new Quaternion();
  private localOffset = new Quaternion();
  constructor(root: Object3D) {
    root.traverse((o) => { if (o instanceof Bone && /^DEF_Eye_[LR]$/.test(o.name)) this.eyes.push(o); });
  }
  update(x: number, y: number, dt: number): void {
    this.x = damp(this.x, Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0, 9, dt);
    this.y = damp(this.y, Number.isFinite(y) ? Math.max(-1, Math.min(1, y)) : 0, 9, dt);
    // Very small world-space gaze offset. Mixer restores baked pose every frame first.
    this.offset.setFromAxisAngle(this.horizontal, this.x * 0.055);
    this.second.setFromAxisAngle(this.vertical, -this.y * 0.045);
    this.offset.multiply(this.second);
    for (const eye of this.eyes) {
      // Convert the common character-space offset into each bone parent's frame.
      if (eye.parent) eye.parent.getWorldQuaternion(this.parentRotation);
      else this.parentRotation.identity();
      this.localOffset.copy(this.parentRotation).invert().multiply(this.offset).multiply(this.parentRotation);
      eye.quaternion.premultiply(this.localOffset);
    }
  }
}
