import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ARVEX_CONFIG, type ArvexStatus } from '../shared/arvexConfig';
import type { RuntimeInfo, MemoryStats, ActionHudMessage } from '../shared/ipcChannels';
import { MicrophoneCapture } from './audio/MicrophoneCapture';
import { StreamingPcmPlayer } from './audio/StreamingPcmPlayer';
import { outputStatus } from './audio/outputState';
import { Arvex3D } from './mascot3d/Arvex3D';
import { ArvexTestPanel } from './mascot3d/ArvexTestPanel';
import { DEFAULT_DEBUG, visualMode, type ArvexDiagnostics } from './mascot3d/arvex3dTypes';
import { StatusIndicator } from './components/StatusIndicator';
import { DebugOverlay } from './components/DebugOverlay';
import { AudioAmplitudeLipSyncDriver } from './mascot/AudioAmplitudeLipSyncDriver';

function microphoneErrorMessage(error: unknown): string {
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
    return 'Mikrofon izni verilmedi. Windows ayarlarından izni açıp mikrofon simgesine tekrar dokunun.';
  }
  if (error instanceof DOMException && error.name === 'NotFoundError') {
    return 'Kullanılabilir bir mikrofon bulunamadı.';
  }
  return error instanceof Error ? error.message : 'Mikrofon başlatılamadı.';
}

export default function App() {
  const [status, setStatus] = useState<ArvexStatus>('IDLE');
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [memoryStats, setMemoryStats] = useState<MemoryStats | null>(null);
  const [debugOpen, setDebugOpen] = useState(false);
  const [inputTranscript, setInputTranscript] = useState('');
  const [outputTranscript, setOutputTranscript] = useState('');
  const [microphoneRms, setMicrophoneRms] = useState(0);
  const [outputRms, setOutputRms] = useState(0);
  const [mouthValue, setMouthValue] = useState(0);
  const [use3D, setUse3D] = useState(import.meta.env.VITE_USE_3D_MASCOT !== 'false');
  const [visualDebug, setVisualDebug] = useState({ ...DEFAULT_DEBUG });
  const [diagnostics, setDiagnostics] = useState<ArvexDiagnostics>({
    model: 'LOADING', fps: 0, state: 'IDLE', animation: '—', lastBlink: '—', gaze: '0,0',
    viseme: 'amplitude', mouthAmplitude: 0, loadTimeMs: 0, drawCalls: 0, triangles: 0,
  });
  const [actionHud, setActionHud] = useState<ActionHudMessage | null>(null);
  useEffect(() => { if (!debugOpen) setVisualDebug({ ...DEFAULT_DEBUG }); }, [debugOpen]);
  useEffect(() => {
    if (actionHud && (actionHud.state === 'SUCCESS' || actionHud.state === 'FAILED')) {
      const timer = window.setTimeout(() => setActionHud(null), 4000);
      return () => clearTimeout(timer);
    }
  }, [actionHud]);

  const remoteStatusRef = useRef<ArvexStatus>('IDLE');
  const activeRef = useRef(false);
  const startingRef = useRef(false);
  const lipSyncDriver = useMemo(() => new AudioAmplitudeLipSyncDriver(), []);
  const microphoneRef = useRef<MicrophoneCapture | null>(null);
  const playerRef = useRef<StreamingPcmPlayer | null>(null);

  const stop = useCallback(async () => {
    activeRef.current = false;
    setActive(false);
    await window.arvex.disconnect();
    await microphoneRef.current?.stop();
    playerRef.current?.clear();
    lipSyncDriver.reset();
    setStatus('IDLE');
  }, [lipSyncDriver]);

  const start = useCallback(async () => {
    if (startingRef.current || activeRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError('');
    setStatus('IDLE');

    try {
      await microphoneRef.current?.start();
      activeRef.current = true;
      setActive(true);
      setStatus('THINKING');
      const result = await window.arvex.connect();
      if (!result.ok) throw new Error(result.error || 'Gemini Live bağlantısı kurulamadı.');
    } catch (startError) {
      activeRef.current = false;
      setActive(false);
      await microphoneRef.current?.stop();
      const message = microphoneRef.current?.active ? String(startError) : microphoneErrorMessage(startError);
      setError(message);
      setStatus('ERROR');
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, []);

  useEffect(() => {
    const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const isDev = import.meta.env.DEV;
    const urlMute = isDev && (urlParams?.get('muteArvexOutput') === '1' || urlParams?.has('mute'));
    const urlNoLiveness = isDev && (urlParams?.get('disableLiveness') === '1');

    const sharedContext = new AudioContext({ latencyHint: 'interactive' });
    const player = new StreamingPcmPlayer({
      context: sharedContext,
      defaultSampleRate: ARVEX_CONFIG.defaultOutputSampleRate,
      muteOutput: urlMute,
      disableLivenessRecovery: urlNoLiveness,
      onRms: (value) => {
        setOutputRms(value);
        lipSyncDriver.setAmplitude(value);
      },
      onPlaybackChange: (playing) => {
        window.arvex.sendPlaybackState?.(playing);
        setStatus(outputStatus(remoteStatusRef.current, playing));
      },
    });
    const microphone = new MicrophoneCapture({
      onPcm: (pcm) => window.arvex.sendMicAudio(pcm),
      onRms: setMicrophoneRms,
    });
    playerRef.current = player;
    microphoneRef.current = microphone;

    const cleanups = [
      window.arvex.onStatus((nextStatus) => {
        remoteStatusRef.current = nextStatus;
        if (nextStatus === 'IDLE') player.finishTurn();
        setStatus(outputStatus(nextStatus, player.playing));
      }),
      window.arvex.onAudioChunk((chunk) => {
        void player.enqueue(chunk).catch((playbackError) => {
          setError(playbackError instanceof Error ? playbackError.message : String(playbackError));
          setStatus('ERROR');
        });
      }),
      window.arvex.onClearAudio(() => player.clear()),
      window.arvex.onTranscript((transcript) => {
        if (transcript.direction === 'input') setInputTranscript(transcript.text);
        else setOutputTranscript(transcript.text);
      }),
      window.arvex.onError((nextError) => {
        setError(nextError.message);
        setStatus('ERROR');
      }),
      window.arvex.onMemoryStats((stats) => {
        setMemoryStats(stats);
      }),
      window.arvex.onActionHud((hud) => {
        setActionHud(hud);
      }),
    ];

    void window.arvex.getMemoryStats().then(setMemoryStats).catch(() => {});

    let autoStartTimer = 0;
    void window.arvex.getRuntimeInfo().then((info) => {
      setRuntime(info);
      if (info.muteOutput) player.setMuteOutput(true);
      if (info.disableLiveness) player.setDisableLivenessRecovery(true);
      if (!info.hasApiKey) {
        setError('GEMINI_API_KEY bulunamadı. .env.example dosyasını .env olarak kopyalayıp anahtarınızı ekleyin.');
        setStatus('ERROR');
        return;
      }
      autoStartTimer = window.setTimeout(() => void start(), 250);
    });

    return () => {
      clearTimeout(autoStartTimer);
      for (const cleanup of cleanups) cleanup();
      void microphone.stop();
      void player.close();
      void sharedContext.close();
      void window.arvex.disconnect();
    };
  }, [lipSyncDriver, start]);

  const toggle = useCallback(() => {
    if (starting) return;
    if (active) void stop();
    else void start();
  }, [active, start, starting, stop]);

  return (
    <main className="app-shell">
      <div className="ambient-glow" />
      <header className="brand">ARVEX <span>v0.3B</span></header>
      <button className="debug-toggle" type="button" onClick={() => setDebugOpen((open) => !open)}>
        {debugOpen ? '×' : 'DEV'}
      </button>

      <section className="companion-stage">
        <Arvex3D enabled={use3D} lipSyncDriver={lipSyncDriver} onMouthValue={setMouthValue}
          onDiagnostics={setDiagnostics} debug={import.meta.env.DEV ? visualDebug : DEFAULT_DEBUG}
          visual={{ mode: visualMode(starting ? 'THINKING' : status), mouthAmplitude: mouthValue,
            gazeX: 0, gazeY: 0, blinkLeft: 0, blinkRight: 0, emotion: 'neutral' }} />
      </section>

      <div className="bottom-controls">
        {actionHud && (
          <div className={`action-hud-badge action-state-${actionHud.state.toLowerCase()}`} role="status">
            <span className="action-badge-tag">
              {actionHud.state === 'WAITING_CONFIRMATION' && 'ONAY BEKLİYOR'}
              {actionHud.state === 'APPROVED' && 'ONAYLANDI'}
              {actionHud.state === 'RUNNING' && 'ÇALIŞIYOR'}
              {actionHud.state === 'SUCCESS' && 'BAŞARILI'}
              {actionHud.state === 'FAILED' && 'İPTAL / BAŞARISIZ'}
            </span>
            <span className="action-badge-preview">{actionHud.preview}</span>
          </div>
        )}
        {error && <div className="error-message" role="alert">{error}</div>}
        <StatusIndicator
          status={starting ? 'THINKING' : status}
          microphoneRms={microphoneRms}
          active={active}
          onToggle={toggle}
        />
      </div>

      {debugOpen && (<>
        <DebugOverlay
          status={status}
          runtime={runtime}
          inputTranscript={inputTranscript}
          outputTranscript={outputTranscript}
          microphoneRms={microphoneRms}
          outputRms={outputRms}
          mouthValue={mouthValue}
          memoryStats={memoryStats}
        />
        {import.meta.env.DEV && <ArvexTestPanel debug={visualDebug} onChange={setVisualDebug}
          diagnostics={diagnostics} enabled={use3D} onEnabled={setUse3D} />}
      </>)}
    </main>
  );
}
