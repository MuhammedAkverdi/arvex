import { Component, lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { Mascot } from '../components/Mascot';
import type { LipSyncDriver } from '../mascot/LipSyncDriver';
import type { ArvexDebugOverride, ArvexDiagnostics, ArvexModelState, ArvexVisualState } from './arvex3dTypes';
import { resolvePresentationMode } from './arvex3dTypes';

const Scene = lazy(() => import('./ArvexScene').then((module) => ({ default: module.ArvexScene })));
class RendererBoundary extends Component<{ children: ReactNode; onError: (message: string) => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { this.props.onError(error.message); }
  render() { return this.state.failed ? null : this.props.children; }
}
interface Props {
  enabled: boolean; visual: ArvexVisualState; debug: ArvexDebugOverride;
  lipSyncDriver: LipSyncDriver;
  onMouthValue: (value: number) => void;
  onDiagnostics: (value: ArvexDiagnostics) => void;
}
export function Arvex3D(props: Props) {
  const [modelState, setModelState] = useState<ArvexModelState>('LOADING');
  useEffect(() => { if (props.enabled) setModelState('LOADING'); }, [props.enabled]);
  const ready = useCallback(() => setModelState('READY'), []);
  const error = useCallback((message: string) => {
    setModelState('ERROR');
    props.onDiagnostics({ model: 'ERROR', fps: 0, state: props.visual.mode, animation: '2D fallback',
      lastBlink: '—', gaze: '0,0', viseme: '—', mouthAmplitude: 0, loadTimeMs: 0,
      drawCalls: 0, triangles: 0, error: message });
  }, [props.onDiagnostics, props.visual.mode]);
  const { show2DFallback, show3DContainer } = resolvePresentationMode(props.enabled, modelState);
  return <>
    {show2DFallback && <Mascot lipSyncDriver={props.lipSyncDriver} onMouthValue={props.onMouthValue} />}
    {show3DContainer && <div className="mascot-3d" aria-label="ARVEX 3D companion">
      <RendererBoundary onError={error}><Suspense fallback={null}>
        <Scene {...props} onReady={ready} onError={error} />
      </Suspense></RendererBoundary>
    </div>}
  </>;
}
