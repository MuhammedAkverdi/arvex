import { Mesh, type Object3D } from 'three';
import { clamp01, damp } from './arvex3dTypes';

export class ArvexFaceController {
  readonly meshes: Mesh[] = [];
  readonly names = new Set<string>();
  private current = new Map<string, number>();
  constructor(root: Object3D) {
    root.traverse((o) => {
      if (o instanceof Mesh && o.morphTargetDictionary && o.morphTargetInfluences) {
        this.meshes.push(o);
        Object.keys(o.morphTargetDictionary).forEach((name) => this.names.add(name));
      }
    });
  }
  /** Safe name-based setter; each material primitive can have its own dictionary. */
  set(name: string, value: number): void {
    const weight = clamp01(value);
    for (const mesh of this.meshes) {
      const index = mesh.morphTargetDictionary?.[name];
      if (index !== undefined && mesh.morphTargetInfluences) mesh.morphTargetInfluences[index] = weight;
    }
  }
  smooth(name: string, value: number, dt: number, speed = 18): void {
    const next = damp(this.current.get(name) ?? 0, clamp01(value), speed, dt);
    this.current.set(name, next);
    this.set(name, next);
  }
  setFor(mesh: Mesh, name: string, value: number): void {
    const index = mesh.morphTargetDictionary?.[name];
    if (index !== undefined && mesh.morphTargetInfluences) mesh.morphTargetInfluences[index] = clamp01(value);
  }
  reset(): void {
    this.current.clear();
    for (const mesh of this.meshes) mesh.morphTargetInfluences?.fill(0);
  }
}
