import type { ArvexStatus } from '../../shared/arvexConfig';
import type { RuntimeInfo, MemoryStats } from '../../shared/ipcChannels';

interface DebugOverlayProps {
  status: ArvexStatus;
  runtime: RuntimeInfo | null;
  inputTranscript: string;
  outputTranscript: string;
  microphoneRms: number;
  outputRms: number;
  mouthValue: number;
  memoryStats: MemoryStats | null;
}

export function DebugOverlay(props: DebugOverlayProps) {
  const mem = props.memoryStats;
  const lastIds = mem?.lastMemoryIds && mem.lastMemoryIds.length > 0
    ? mem.lastMemoryIds.slice(0, 2).join(', ')
    : '—';

  return (
    <aside className="debug-overlay" aria-label="Developer diagnostics">
      <div><span>Connection</span><strong>{props.status}</strong></div>
      <div><span>Model</span><strong>{props.runtime?.model ?? '—'}</strong></div>
      <div><span>Voice</span><strong>{props.runtime?.voice ?? '—'}</strong></div>
      <div><span>Input</span><strong>{props.inputTranscript || '—'}</strong></div>
      <div><span>Output</span><strong>{props.outputTranscript || '—'}</strong></div>
      <div><span>Mic RMS</span><strong>{props.microphoneRms.toFixed(3)}</strong></div>
      <div><span>Output RMS</span><strong>{props.outputRms.toFixed(3)}</strong></div>
      <div><span>Mouth</span><strong>{props.mouthValue.toFixed(3)}</strong></div>
      <div style={{ borderTop: '1px solid rgba(255, 255, 255, 0.1)', marginTop: '4px', paddingTop: '4px' }}>
        <span>Memory Vault</span><strong>{mem?.status ?? 'READY'}</strong>
      </div>
      <div><span>Last Op</span><strong>{mem?.lastOperation ?? 'NONE'}</strong></div>
      <div><span>Recalled</span><strong>{mem?.recalledCount ?? 0}</strong></div>
      <div><span>Last IDs</span><strong style={{ fontSize: '10px' }}>{lastIds}</strong></div>
    </aside>
  );
}
