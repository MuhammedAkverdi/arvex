import type { ArvexStatus } from '../../shared/arvexConfig';

interface StatusIndicatorProps {
  status: ArvexStatus;
  microphoneRms: number;
  active: boolean;
  onToggle: () => void;
}

export function StatusIndicator({ status, microphoneRms, active, onToggle }: StatusIndicatorProps) {
  const scale = 1 + microphoneRms * 0.42;
  return (
    <div className="status-area">
      <button
        className={`mic-orb ${active ? 'active' : ''}`}
        type="button"
        onClick={onToggle}
        aria-label={active ? 'Mikrofonu kapat' : 'Mikrofonu aç'}
        title={active ? 'Mikrofonu kapat' : 'Mikrofonu aç'}
      >
        <span className="mic-ripple" style={{ transform: `scale(${scale})`, opacity: 0.16 + microphoneRms * 0.44 }} />
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 14.35a3.15 3.15 0 0 0 3.15-3.15V6.15a3.15 3.15 0 1 0-6.3 0v5.05A3.15 3.15 0 0 0 12 14.35Z" />
          <path d="M6.9 10.8v.55a5.1 5.1 0 0 0 10.2 0v-.55M12 16.45v3M9.5 19.45h5" />
        </svg>
      </button>
      <div className={`status-label status-${status.toLowerCase()}`}>
        <span className="status-dot" />
        {status}
      </div>
    </div>
  );
}
