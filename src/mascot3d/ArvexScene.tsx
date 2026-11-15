import { useEffect, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { AgXToneMapping, LoadingManager, Mesh, SkinnedMesh, PMREMGenerator, Texture, type Material, type Skeleton } from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import modelUrl from '../../assets/3d/runtime/arvex.glb?url';
import { ArvexAnimationController } from './ArvexAnimationController';
import { ArvexFaceController } from './ArvexFaceController';
import { ArvexVisemeController } from './ArvexVisemeController';
import { ArvexBlinkController } from './ArvexBlinkController';
import { ArvexGazeController } from './ArvexGazeController';
import type { ArvexDebugOverride, ArvexDiagnostics, ArvexVisualState } from './arvex3dTypes';
import type { LipSyncDriver } from '../mascot/LipSyncDriver';

export interface ArvexSceneProps {
  visual: ArvexVisualState;
  debug: ArvexDebugOverride;
  lipSyncDriver: LipSyncDriver;
  onDiagnostics: (value: ArvexDiagnostics) => void;
  onMouthValue?: (value: number) => void;
  onReady: () => void;
  onError: (message: string) => void;
}
function disposeAsset(asset: GLTF): void {
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<Skeleton>();
  asset.scene.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    o.geometry.dispose();
    if (o instanceof SkinnedMesh) skeletons.add(o.skeleton);
    (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => materials.add(m));
  });
  for (const skeleton of skeletons) skeleton.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    texture.dispose();
    const data = texture.source.data;
    if (typeof ImageBitmap !== 'undefined' && data instanceof ImageBitmap) data.close();
  }
}
function Studio() {
  const { gl, scene } = useThree();
  useEffect(() => {
    const generator = new PMREMGenerator(gl);
    const room = new RoomEnvironment();
    const target = generator.fromScene(room, 0.04);
    scene.environment = target.texture; scene.environmentIntensity = 0.45;
    room.dispose(); generator.dispose();
    return () => { scene.environment = null; target.dispose(); };
  }, [gl, scene]);
  return <>
    <ambientLight intensity={0.25} />
    <directionalLight position={[-3, 6, 5]} intensity={2.3} color="#fff3e5" />
    <directionalLight position={[4, 3, 5]} intensity={1.1} color="#e7efff" />
    <directionalLight position={[2, 5, -3]} intensity={1.3} />
  </>;
}
function Character(props: ArvexSceneProps) {
  const [asset, setAsset] = useState<GLTF | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const controllers = useRef<{
    animation: ArvexAnimationController; face: ArvexFaceController;
    viseme: ArvexVisemeController; blink: ArvexBlinkController; gaze: ArvexGazeController;
  } | null>(null);
  const loadTime = useRef(0);
  const metrics = useRef({ time: 0, frames: 0, lastBlinkId: 0, acknowledgeId: 0, nextLog: 3, loggedState: '' });
  const { gl, camera } = useThree();
  useEffect(() => { camera.lookAt(0, 2.22, 0); camera.updateMatrixWorld(); }, [camera]);
  useEffect(() => {
    const abort = new AbortController(); let cancelled = false; let loaded: GLTF | null = null;
    const start = performance.now();
    void (async () => {
      try {
        const forceFailure = import.meta.env.DEV && new URLSearchParams(window.location.search).has('test3dLoadFailure');
        const response = await fetch(forceFailure ? './missing-arvex-test.glb' : modelUrl, { signal: abort.signal });
        if (!response.ok && response.status !== 0) throw new Error(`GLB load failed (${response.status})`);
        const data = await response.arrayBuffer();
        const missing: string[] = [];
        const manager = new LoadingManager();
        manager.onError = (url) => missing.push(url);
        loaded = await new GLTFLoader(manager).parseAsync(data, '');
        if (missing.length) throw new Error(`GLB has ${missing.length} unavailable textures; using 2D fallback.`);
        if (cancelled) { disposeAsset(loaded); loaded = null; return; }
        const animation = new ArvexAnimationController(loaded.scene, loaded.animations);
        const face = new ArvexFaceController(loaded.scene);
        for (const required of ['mouth_open', 'blink_both', 'blink_cover', 'blink_recede', 'viseme_A']) {
          if (!face.names.has(required)) throw new Error(`Required morph missing: ${required}`);
        }
        controllers.current = { animation, face, viseme: new ArvexVisemeController(),
          blink: new ArvexBlinkController(Math.random, loaded.scene, loaded.animations), gaze: new ArvexGazeController(loaded.scene) };
        loadTime.current = performance.now() - start;
        setAsset(loaded); latest.current.onReady();
      } catch (error) {
        if (!cancelled) latest.current.onError(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => {
      cancelled = true; abort.abort();
      controllers.current?.animation.dispose(); controllers.current?.blink.dispose(); controllers.current = null;
      if (loaded) disposeAsset(loaded);
    };
  }, []);
  useEffect(() => {
    const canvas = gl.domElement;
    const lost = (event: Event) => { event.preventDefault(); latest.current.onError('WebGL context lost; switched to 2D fallback.'); };
    canvas.addEventListener('webglcontextlost', lost);
    return () => canvas.removeEventListener('webglcontextlost', lost);
  }, [gl]);
  useFrame(({ clock }, rawDt) => {
    const c = controllers.current; if (!c) return;
    const p = latest.current;
    const dt = Math.min(rawDt, 0.1);
    const state = p.debug.mode === 'AUTO' ? p.visual.mode : p.debug.mode;
    c.animation.setMode(state);
    if (p.debug.acknowledgeRequest !== metrics.current.acknowledgeId) {
      metrics.current.acknowledgeId = p.debug.acknowledgeRequest; c.animation.acknowledgeOnce();
    }
    c.animation.update(dt);
    c.gaze.update(p.visual.gazeX + p.debug.gazeX, p.visual.gazeY + p.debug.gazeY, dt);
    const driven = p.lipSyncDriver.getMouthState(performance.now()).openness;
    const amplitude = p.debug.mouthAmplitude ?? Math.min(0.6, driven);
    c.viseme.setViseme(p.debug.viseme);
    c.viseme.update(dt, amplitude, c.face);
    const emotion = p.debug.emotion === 'neutral' ? p.visual.emotion : p.debug.emotion;
    c.face.smooth('mouth_smile', emotion === 'happy' ? 0.22 : 0, dt);
    c.face.smooth('cheek_up', emotion === 'happy' ? 0.12 : 0, dt);
    c.face.smooth('brow_up_L', emotion === 'thinking' ? 0.14 : 0, dt);
    c.face.smooth('brow_up_R', emotion === 'thinking' ? 0.06 : 0, dt);
    const request = p.debug.blinkRequest;
    if (request && request.id !== metrics.current.lastBlinkId) {
      metrics.current.lastBlinkId = request.id; c.blink.trigger(clock.elapsedTime, request.double);
    }
    c.blink.update(clock.elapsedTime, state, c.face, p.visual.blinkLeft, p.visual.blinkRight, p.debug.blinkProgress);
    metrics.current.time += rawDt; metrics.current.frames++;
    if (metrics.current.time >= 0.5) {
      const fps = metrics.current.frames / metrics.current.time;
      if (import.meta.env.DEV && (clock.elapsedTime >= metrics.current.nextLog || (clock.elapsedTime >= 3 && metrics.current.loggedState !== state))) {
        metrics.current.nextLog = clock.elapsedTime + 10;
        metrics.current.loggedState = state;
        console.info('[ARVEX3D] performance', JSON.stringify({
          host: navigator.userAgent.includes('Electron/') ? 'Electron' : 'browser',
          fps: Number(fps.toFixed(1)), sampleSeconds: Number(metrics.current.time.toFixed(2)),
          state, animation: c.animation.activeName, drawCalls: gl.info.render.calls,
          triangles: gl.info.render.triangles, loadMs: Number(loadTime.current.toFixed(0)),
          mouthAmplitude: Number(amplitude.toFixed(3)), viseme: c.viseme.name,
        }));
      }
      p.onMouthValue?.(amplitude);
      p.onDiagnostics({ model: 'READY', fps,
        state, animation: c.animation.activeName, lastBlink: c.blink.lastBlink,
        gaze: `${(p.visual.gazeX + p.debug.gazeX).toFixed(2)},${(p.visual.gazeY + p.debug.gazeY).toFixed(2)}`,
        viseme: c.viseme.name, mouthAmplitude: amplitude, loadTimeMs: loadTime.current,
        drawCalls: gl.info.render.calls, triangles: gl.info.render.triangles });
      metrics.current.time = 0; metrics.current.frames = 0;
    }
  });
  return asset ? <primitive object={asset.scene} dispose={null} /> : null;
}
export function ArvexScene(props: ArvexSceneProps) {
  return <Canvas dpr={[1, 1.25]} camera={{ position: [0, 2.22, 10.4], fov: 27, near: 0.1, far: 40 }}
    gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
    onCreated={({ gl }) => { gl.setClearColor(0x000000, 0); gl.toneMapping = AgXToneMapping; gl.toneMappingExposure = 1; }}
    fallback={<span>ARVEX 3D canvas; 2D fallback available.</span>}>
    <Studio /><Character {...props} />
  </Canvas>;
}
