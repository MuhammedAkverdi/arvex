import { DEFAULT_DEBUG, VISEMES, type ArvexDebugOverride, type ArvexDiagnostics } from './arvex3dTypes';

interface Props {
  debug: ArvexDebugOverride; onChange: (value: ArvexDebugOverride) => void;
  diagnostics: ArvexDiagnostics; enabled: boolean; onEnabled: (value: boolean) => void;
}
export function ArvexTestPanel({ debug, onChange, diagnostics: d, enabled, onEnabled }: Props) {
  const patch = (value: Partial<ArvexDebugOverride>) => onChange({ ...debug, ...value });
  return <section className="arvex-3d-tests" aria-label="3D developer tests">
    <label><input type="checkbox" checked={enabled} onChange={(e) => onEnabled(e.target.checked)} /> Use 3D (2D fallback retained)</label>
    <p>3D MODEL: {enabled ? d.model : '2D'} · FPS: {d.fps.toFixed(0)} · LOAD: {d.loadTimeMs.toFixed(0)} ms<br />
      STATE: {d.state} · ACTIVE: {d.animation}<br />LAST BLINK: {d.lastBlink}<br />
      GAZE: {d.gaze} · VISEME: {d.viseme} · MOUTH AMP: {d.mouthAmplitude.toFixed(3)}<br />
      DRAWS: {d.drawCalls} · TRIANGLES: {d.triangles.toLocaleString()}{d.error && <><br />ERROR: {d.error}</>}</p>
    <label>State <select value={debug.mode} onChange={(e) => patch({ mode: e.target.value as ArvexDebugOverride['mode'] })}>
      {['AUTO','IDLE','LISTENING','THINKING','SPEAKING'].map((s) => <option key={s}>{s}</option>)}
    </select></label>
    <label>Gaze X <input aria-label="Gaze X" type="range" min="-1" max="1" step="0.05" value={debug.gazeX} onChange={(e) => patch({ gazeX: Number(e.target.value) })} /></label>
    <label>Gaze Y <input aria-label="Gaze Y" type="range" min="-1" max="1" step="0.05" value={debug.gazeY} onChange={(e) => patch({ gazeY: Number(e.target.value) })} /></label>
    <label>Viseme <select value={debug.viseme ?? 'AUTO'} onChange={(e) => patch({ viseme: e.target.value === 'AUTO' ? null : e.target.value as ArvexDebugOverride['viseme'] })}>
      <option>AUTO</option>{VISEMES.map((v) => <option key={v}>{v}</option>)}
    </select></label>
    <label><input type="checkbox" checked={debug.mouthAmplitude !== null} onChange={(e) => patch({ mouthAmplitude: e.target.checked ? 0 : null })} /> Test amplitude</label>
    <input aria-label="Mouth amplitude" type="range" min="0" max="1" step="0.01" disabled={debug.mouthAmplitude === null} value={debug.mouthAmplitude ?? 0} onChange={(e) => patch({ mouthAmplitude: Number(e.target.value) })} />
    <label>Emotion <select value={debug.emotion} onChange={(e) => patch({ emotion: e.target.value as ArvexDebugOverride['emotion'] })}>
      {['neutral','happy','thinking'].map((e) => <option key={e}>{e}</option>)}
    </select></label>
    <label><input type="checkbox" checked={debug.blinkProgress !== null} onChange={(e) => patch({ blinkProgress: e.target.checked ? 0 : null })} /> Freeze blink stage</label>
    <input aria-label="Blink progress" type="range" min="0" max="1" step="0.25" disabled={debug.blinkProgress === null} value={debug.blinkProgress ?? 0} onChange={(e) => patch({ blinkProgress: Number(e.target.value) })} />
    <button type="button" onClick={() => patch({ blinkProgress: null, blinkRequest: { id: Date.now(), double: false } })}>Single blink</button>
    <button type="button" onClick={() => patch({ blinkProgress: null, blinkRequest: { id: Date.now(), double: true } })}>Double blink</button>
    <button type="button" onClick={() => patch({ acknowledgeRequest: Date.now() })}>Acknowledge</button>
    <button type="button" onClick={() => onChange({ ...DEFAULT_DEBUG })}>Reset tests / real state</button>
  </section>;
}
