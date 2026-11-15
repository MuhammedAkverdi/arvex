import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import mascotImage from '../assets/arvex.png';
import type { LipSyncDriver } from '../mascot/LipSyncDriver';
import { mascotRig, type FaceRegion } from '../mascot/mascotRig';

interface MascotProps {
  lipSyncDriver: LipSyncDriver;
  onMouthValue?: (value: number) => void;
}

function regionStyle(region: FaceRegion): CSSProperties {
  return {
    left: `${region.x}%`,
    top: `${region.y}%`,
    width: `${region.width}%`,
    height: `${region.height}%`,
  };
}

export function Mascot({ lipSyncDriver, onMouthValue }: MascotProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const leftLidRef = useRef<HTMLDivElement>(null);
  const rightLidRef = useRef<HTMLDivElement>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const lastDebugUpdate = useRef(0);

  const previewMouth = useMemo(() => {
    if (!import.meta.env.DEV) return Number.NaN;
    const parameter = new URLSearchParams(window.location.search).get('mouthPreview');
    if (parameter === null) return Number.NaN;
    const requested = Number(parameter);
    return Number.isFinite(requested) ? Math.max(0, Math.min(mascotRig.mouthDynamics.maxOpenness, requested)) : Number.NaN;
  }, []);

  useEffect(() => {
    let frame = 0;
    const animate = (now: number) => {
      const drivenMouth = lipSyncDriver.getMouthState(now).openness;
      const mouth = Number.isFinite(previewMouth) ? previewMouth : drivenMouth;
      stageRef.current?.style.setProperty('--mouth', mouth.toFixed(4));
      if (onMouthValue && now - lastDebugUpdate.current > 90) {
        lastDebugUpdate.current = now;
        onMouthValue(mouth);
      }
      frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [lipSyncDriver, onMouthValue, previewMouth]);

  useEffect(() => {
    let timer = 0;
    let cancelled = false;
    const schedule = () => {
      const range = mascotRig.blinkIntervalMax - mascotRig.blinkIntervalMin;
      timer = window.setTimeout(() => {
        if (cancelled) return;
        const keyframes: Keyframe[] = [
          { transform: 'scaleY(0)', opacity: 0, offset: 0 },
          { transform: 'scaleY(1)', opacity: 1, offset: 0.42 },
          { transform: 'scaleY(1)', opacity: 1, offset: 0.58 },
          { transform: 'scaleY(0)', opacity: 0, offset: 1 },
        ];
        const timing: KeyframeAnimationOptions = { duration: 155, easing: 'ease-in-out' };
        leftLidRef.current?.animate(keyframes, timing);
        rightLidRef.current?.animate(keyframes, timing);
        schedule();
      }, mascotRig.blinkIntervalMin + Math.random() * range);
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  if (imageFailed) {
    return <div className="mascot-placeholder">Place ARVEX mascot at src/assets/arvex.png</div>;
  }

  return (
    <div
      ref={stageRef}
      className="mascot-stage"
      style={{ '--idle-strength': mascotRig.idleStrength } as CSSProperties}
      aria-label="ARVEX strawberry mascot"
    >
      <img className="mascot-base" src={mascotImage} alt="ARVEX" onError={() => setImageFailed(true)} />
      <svg
        className="mouth-deformation"
        style={{
          ...regionStyle(mascotRig.mouth),
          '--mouth-max-scale': mascotRig.mouthInteriorMaxScale,
          '--mouth-lower-travel': mascotRig.mouthLowerEdgeTravel,
        } as CSSProperties}
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="mouth-depth" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#240504" />
            <stop offset="0.58" stopColor="#3a0908" />
            <stop offset="1" stopColor="#120202" />
          </linearGradient>
        </defs>
        <path className="mouth-interior" d={mascotRig.mouthInteriorPath} fill="url(#mouth-depth)" />
        <path className="mouth-lower-edge" d={mascotRig.mouthLowerEdgePath} />
      </svg>
      <div ref={leftLidRef} className="eyelid" style={regionStyle(mascotRig.leftEye)} />
      <div ref={rightLidRef} className="eyelid right" style={regionStyle(mascotRig.rightEye)} />
    </div>
  );
}
