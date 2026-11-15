import type { AudioChunkMessage } from '../../shared/ipcChannels';
import outputWorkletUrl from './output-pcm-processor.worklet.ts?worker&url';
import { ContinuousResampler } from './ContinuousResampler';
import type { OutputCommand, OutputEvent } from './outputStreamCore';

const DEVELOPMENT_AUDIO_DIAGNOSTICS = import.meta.env.DEV;
const OUTPUT_PROCESSOR = 'arvex-output-processor';
const LIVENESS_MS = 400;
const INPUT_SEAM_LOG_DELTA = 0.08;

export interface StreamingPcmPlayerOptions {
  context?: AudioContext;
  defaultSampleRate: number;
  onRms: (value: number) => void;
  onPlaybackChange: (playing: boolean) => void;
  diagnostics?: boolean;
  muteOutput?: boolean;
  disableLivenessRecovery?: boolean;
}

interface PendingPcm {
  generation: number;
  samples: Float32Array;
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function sampleRateFromMimeType(mimeType: string, fallback: number): number {
  const match = /(?:rate|samplerate)=(\d+)/i.exec(mimeType);
  const parsed = match ? Number(match[1]) : fallback;
  return Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000 ? parsed : fallback;
}

/**
 * Plays Gemini Live PCM through ONE persistent AudioWorkletNode:
 *
 *   PCM16 -> Float32 -> persistent resampler -> worklet FIFO (jitter pre-roll)
 *   -> masterGain -> analyser -> muteGain -> destination
 *
 * Network chunk boundaries never become Web Audio source/render boundaries.
 * The node, the graph and the AudioContext survive every response and
 * interruption; a generation number keeps interrupted PCM from re-entering.
 */
export class StreamingPcmPlayer {
  private context: AudioContext | null = null;
  private readonly ownContext: boolean;
  private workletNode: AudioWorkletNode | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private muteGain: GainNode | null = null;
  private resampler: ContinuousResampler | null = null;
  private graphInit: Promise<void> | null = null;
  private resumePending: Promise<void> | null = null;

  private muteOutput: boolean;
  private disableLivenessRecovery: boolean;
  private generation = 0;
  private interruptedGeneration: number | null = null;
  private turnId: number | undefined;
  private closed = false;
  private playbackAnnounced = false;
  private outputNodesCreated = 0;

  // Main-thread order-preserving outbox: filled synchronously in enqueue(),
  // posted to the worklet once the graph is ready and the context running.
  private outbox: PendingPcm[] = [];
  private drainRequested = false;
  private gainRestorePending = true;
  private gainReadyAt = 0;
  private leftoverByte: number | null = null;
  private lastInputEndSample: number | null = null;
  private responseLogged = false;
  private streamConfigLogged = false;
  private pushedFrames = 0;
  private renderedFrames = 0;
  private queuedFrames = 0;
  private underrunCount = 0;

  private livenessTimer: number | null = null;
  private progressEvents = 0;
  private recoveryUsed = false;
  private analyserFrame = 0;
  public readonly options: StreamingPcmPlayerOptions;

  constructor(options: StreamingPcmPlayerOptions) {
    this.options = options;
    this.muteOutput = Boolean(options.muteOutput);
    this.disableLivenessRecovery = Boolean(options.disableLivenessRecovery);
    this.ownContext = !options.context;
    if (options.context) {
      this.context = options.context;
      void this.ensureGraph().catch(() => {});
    }
  }

  setMuteOutput(muted: boolean): void {
    this.muteOutput = muted;
    if (this.muteGain && this.context) this.muteGain.gain.setValueAtTime(muted ? 0 : 1, this.context.currentTime);
    this.log(`mute-changed muted=${muted}`);
  }

  setDisableLivenessRecovery(disabled: boolean): void {
    this.disableLivenessRecovery = disabled;
    this.log(`liveness-recovery-disabled disabled=${disabled}`);
  }

  get playing(): boolean {
    return this.playbackAnnounced;
  }

  getSnapshot() {
    const rate = this.context?.sampleRate || this.options.defaultSampleRate;
    return {
      contextState: this.context?.state,
      queuedSources: this.playbackAnnounced ? 1 : 0,
      outputNodes: this.outputNodesCreated,
      queuedFrames: this.queuedFrames,
      pushedFrames: this.pushedFrames,
      renderedFrames: this.renderedFrames,
      scheduledUntil: (this.context?.currentTime ?? 0) + this.queuedFrames / rate,
      currentTime: this.context?.currentTime ?? 0,
      generation: this.generation,
      interruptedGeneration: this.interruptedGeneration,
      gain: this.masterGain?.gain.value,
      recoveryUsed: this.recoveryUsed,
      playing: this.playing,
    };
  }

  async enqueue(chunk: AudioChunkMessage): Promise<void> {
    if (this.closed) return;
    if (chunk.turnId !== undefined && chunk.turnId !== this.turnId) {
      if (this.turnId !== undefined) this.clear('new-response');
      this.turnId = chunk.turnId;
      this.recoveryUsed = false;
    }
    const context = this.ensureContext();
    if (context.state === 'closed') throw new Error('Audio output context is closed.');

    // Everything stateful happens synchronously here, in arrival order.
    const samples = this.decode(chunk, context.sampleRate || this.options.defaultSampleRate);
    if (samples && samples.length > 0) {
      this.outbox.push({ generation: this.generation, samples });
    }
    if (!samples && this.outbox.length === 0) return;

    await this.ensureGraph();
    await this.ensureRunning();
    if (this.closed) return;
    this.postOutbox();
  }

  finishTurn(): void {
    if (this.closed) return;
    const tail = this.resampler?.flush();
    if (tail && tail.length > 0) this.outbox.push({ generation: this.generation, samples: tail });
    this.lastInputEndSample = null;
    this.drainRequested = true;
    if (this.workletNode) this.postOutbox();
  }

  clear(reason = 'interruption'): void {
    this.interruptedGeneration = this.generation;
    this.generation += 1;
    if (this.livenessTimer !== null) window.clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
    const droppedPending = this.outbox.reduce((total, item) => total + item.samples.length, 0);
    this.outbox = [];
    this.drainRequested = false;
    this.leftoverByte = null;
    this.lastInputEndSample = null;
    this.responseLogged = false;
    this.streamConfigLogged = false;
    this.resampler?.reset();
    const queued = this.queuedFrames;
    this.pushedFrames = 0;
    this.renderedFrames = 0;
    this.queuedFrames = 0;
    this.underrunCount = 0;

    const context = this.context;
    const gain = this.masterGain?.gain;
    if (context && gain && context.state !== 'closed') {
      const now = context.currentTime;
      const current = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(current, now);
      gain.linearRampToValueAtTime(0, now + 0.008);
      // Strictly after the ramp's end event, so a restore cannot cancel it.
      this.gainReadyAt = now + 0.01;
      this.log(`gain-ramp reason=${reason} from=${current.toFixed(3)} to=0 duration_ms=8`);
    }
    this.gainRestorePending = true;
    // The worklet fades out its own queued audio over 8 ms and drops the rest.
    this.post({ type: 'flush', generation: this.generation });

    const wasPlaying = this.playbackAnnounced;
    this.playbackAnnounced = false;
    this.options.onRms(0);
    this.options.onPlaybackChange(false);
    this.log(`interruption-flush reason=${reason} generation=${this.generation} queued_frames=${queued} pending_frames=${droppedPending} was_playing=${wasPlaying}`);
    this.log('idle output_nodes=1 queued_frames=0');
  }

  async close(): Promise<void> {
    this.clear('close');
    this.closed = true;
    if (this.analyserFrame) cancelAnimationFrame(this.analyserFrame);
    this.analyserFrame = 0;
    if (this.workletNode) this.workletNode.port.onmessage = null;
    this.workletNode?.disconnect();
    this.workletNode = null;
    this.masterGain?.disconnect();
    this.masterGain = null;
    this.analyser?.disconnect();
    this.analyser = null;
    this.muteGain?.disconnect();
    this.muteGain = null;
    if (this.ownContext) {
      await this.context?.close();
      this.context = null;
    }
  }

  /** PCM16 (odd byte carried over) -> Float32 -> persistent resampler. */
  private decode(chunk: AudioChunkMessage, contextRate: number): Float32Array | null {
    const raw = decodeBase64(chunk.data);
    if (raw.byteLength === 0) return null;
    let bytes = raw;
    if (this.leftoverByte !== null) {
      bytes = new Uint8Array(raw.byteLength + 1);
      bytes[0] = this.leftoverByte;
      bytes.set(raw, 1);
      this.leftoverByte = null;
    }
    if (bytes.byteLength % 2 !== 0) {
      this.leftoverByte = bytes[bytes.byteLength - 1] ?? null;
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    if (bytes.byteLength === 0) return null;

    const frames = bytes.byteLength / 2;
    const inputRate = sampleRateFromMimeType(chunk.mimeType, this.options.defaultSampleRate);
    const input = new Float32Array(frames);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let squareSum = 0;
    let peak = 0;
    for (let index = 0; index < frames; index += 1) {
      const value = view.getInt16(index * 2, true) / 0x8000;
      input[index] = value;
      squareSum += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
    const rms = Math.sqrt(squareSum / frames);

    if (!this.responseLogged) {
      this.responseLogged = true;
      this.log(`response-start turn=${this.turnId ?? 'local'} generation=${this.generation} rate=${inputRate} rms=${rms.toFixed(5)} peak=${peak.toFixed(5)}`);
    } else if (this.options.diagnostics) {
      this.log(`chunk received: turn=${this.turnId ?? 'local'} bytes=${bytes.byteLength} rms=${rms.toFixed(5)} peak=${peak.toFixed(5)}`);
    }
    // Incoming network observation only: this boundary is NOT a physical
    // output boundary any more, the samples go into one continuous stream.
    const first = input[0] ?? 0;
    if (this.lastInputEndSample !== null && Math.abs(first - this.lastInputEndSample) >= INPUT_SEAM_LOG_DELTA) {
      this.log(`input-seam previous_end=${this.lastInputEndSample.toFixed(4)} next_start=${first.toFixed(4)} delta=${Math.abs(first - this.lastInputEndSample).toFixed(4)} sample_rate=${inputRate}`);
    }
    this.lastInputEndSample = input[frames - 1] ?? 0;

    if (!this.resampler || this.resampler.inputRate !== inputRate || this.resampler.outputRate !== contextRate) {
      if (this.resampler) {
        const tail = this.resampler.flush();
        if (tail.length > 0) this.outbox.push({ generation: this.generation, samples: tail });
        this.log(`sample-rate-change input_rate=${inputRate} context_rate=${contextRate}`);
      }
      this.resampler = new ContinuousResampler(inputRate, contextRate);
      this.streamConfigLogged = false;
    }
    if (!this.streamConfigLogged) {
      this.streamConfigLogged = true;
      this.log(`stream-config input_rate=${inputRate} context_rate=${contextRate} mode=${this.resampler.passthrough ? 'passthrough' : 'cubic-stream'}`);
    }
    return this.resampler.resample(input);
  }

  private postOutbox(): void {
    if (!this.workletNode) return;
    const pending = this.outbox;
    this.outbox = [];
    let audible = false;
    for (const item of pending) {
      if (item.generation !== this.generation) continue;
      if (this.gainRestorePending) this.restoreGain();
      this.pushedFrames += item.samples.length;
      if (!audible) audible = item.samples.some((sample) => Math.abs(sample) > 0.001);
      this.post({ type: 'push', generation: item.generation, samples: item.samples }, [item.samples.buffer]);
    }
    if (this.drainRequested) {
      this.drainRequested = false;
      this.post({ type: 'drain', generation: this.generation });
    }
    if (audible) this.armLiveness();
  }

  private post(command: OutputCommand, transfer: Transferable[] = []): void {
    if (!this.workletNode || this.closed) return;
    this.workletNode.port.postMessage(command, transfer);
  }

  private handleOutputEvent(event: OutputEvent): void {
    if (!event || this.closed) return;
    // Events of an interrupted response cannot change the current one.
    if (event.generation !== this.generation) return;
    const turn = this.turnId ?? 'local';
    switch (event.type) {
      case 'queue-start':
        this.log(`queue-start turn=${turn} queued_frames=${event.queued}`);
        break;
      case 'playback-start':
        this.progressEvents += 1;
        this.queuedFrames = event.queued;
        if (!this.playbackAnnounced) {
          this.playbackAnnounced = true;
          this.options.onPlaybackChange(true);
          this.log(`playback-start turn=${turn} queued_frames=${event.queued} underruns=${this.underrunCount}`);
        }
        break;
      case 'progress':
        this.progressEvents += 1;
        this.renderedFrames = event.rendered;
        this.queuedFrames = event.queued;
        break;
      case 'underrun':
        this.underrunCount += 1;
        this.renderedFrames = event.rendered;
        this.queuedFrames = 0;
        this.log(`underrun turn=${turn} count=${this.underrunCount} rendered_frames=${event.rendered}`);
        this.endPlayback();
        break;
      case 'drained':
        this.renderedFrames = event.rendered;
        this.queuedFrames = 0;
        this.log(`queue-drained turn=${turn} rendered_frames=${event.rendered} pushed_frames=${this.pushedFrames} underruns=${this.underrunCount}`);
        this.endPlayback();
        this.log('idle output_nodes=1 queued_frames=0');
        break;
      case 'overflow':
        this.log(`overflow turn=${turn} dropped_frames=${event.dropped}`);
        break;
    }
  }

  private endPlayback(): void {
    if (this.livenessTimer !== null) window.clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
    if (!this.playbackAnnounced) return;
    this.playbackAnnounced = false;
    this.options.onRms(0);
    this.options.onPlaybackChange(false);
    this.log(`playback-end turn=${this.turnId ?? 'local'}`);
  }

  private ensureContext(): AudioContext {
    if (!this.context) this.context = new AudioContext({ latencyHint: 'interactive' });
    return this.context;
  }

  private async ensureRunning(force = false): Promise<void> {
    const context = this.context;
    if (!context || (context.state === 'running' && !force)) return;
    if (!this.resumePending) {
      const resume = context.resume();
      const pending = new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('Audio output resume exceeded 500 ms.')), 500);
        resume.then(
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          (error: unknown) => {
            window.clearTimeout(timer);
            reject(error);
          },
        );
      });
      this.resumePending = pending;
      const release = () => {
        if (this.resumePending === pending) this.resumePending = null;
      };
      void pending.then(release, release);
    }
    await this.resumePending;
  }

  /** Called only when the current response has playable PCM for the worklet. */
  private restoreGain(): void {
    this.gainRestorePending = false;
    const context = this.context;
    const gain = this.masterGain?.gain;
    if (!context || !gain) return;
    const now = context.currentTime;
    const startAt = Math.max(now, this.gainReadyAt);
    const from = startAt > now ? 0 : gain.value;
    gain.cancelScheduledValues(startAt);
    gain.setValueAtTime(from, startAt);
    gain.linearRampToValueAtTime(1, startAt + 0.02);
    this.log(`gain-restore from=${from.toFixed(3)} to=1 duration_ms=20`);
  }

  /**
   * One bounded self-heal per response when the audio clock stops consuming
   * queued PCM. It only resumes the existing context; the worklet keeps its
   * unplayed samples, so nothing is replayed or duplicated.
   */
  private armLiveness(): void {
    if (this.disableLivenessRecovery || this.livenessTimer !== null || this.recoveryUsed) return;
    const generation = this.generation;
    const progress = this.progressEvents;
    const clock = this.context?.currentTime ?? 0;
    this.livenessTimer = window.setTimeout(() => {
      this.livenessTimer = null;
      const context = this.context;
      if (!context || this.closed || generation !== this.generation || this.recoveryUsed) return;
      const clockAdvanced = context.state === 'running' && context.currentTime > clock + 0.05;
      if (this.progressEvents > progress || clockAdvanced) {
        // Healthy: keep watching while this response is still playing.
        if (this.playbackAnnounced) this.armLiveness();
        return;
      }
      this.recoveryUsed = true;
      this.log(`liveness-recovery begin recovery=1/1 context_state=${context.state} queued_frames=${this.pushedFrames - this.renderedFrames}`);
      void this.ensureRunning(true).then(
        () => this.log('liveness-recovery end'),
        () => this.log('liveness-recovery failed; awaiting next response'),
      );
    }, LIVENESS_MS);
  }

  private log(message: string): void {
    if (!(this.options.diagnostics ?? DEVELOPMENT_AUDIO_DIAGNOSTICS)) return;
    const t = typeof performance !== 'undefined' ? performance.now().toFixed(1) : String(Date.now());
    // console.info is what the dev terminal forwards (see vite.config.mts).
    console.info(`[AUDIO OUT t=${t}] ${message}`);
  }

  private async ensureGraph(): Promise<void> {
    if (this.workletNode) return;
    if (!this.graphInit) {
      this.graphInit = this.buildGraph().catch((error: unknown) => {
        // Allow a later chunk to retry instead of staying silent forever.
        this.graphInit = null;
        this.log(`worklet-failed ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      });
    }
    await this.graphInit;
  }

  private async buildGraph(): Promise<void> {
    const context = this.ensureContext();
    await context.audioWorklet.addModule(outputWorkletUrl);
    if (this.closed) return;
    const node = new AudioWorkletNode(context, OUTPUT_PROCESSOR, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    this.outputNodesCreated += 1;
    const masterGain = context.createGain();
    const analyser = context.createAnalyser();
    const muteGain = context.createGain();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.35;
    masterGain.gain.value = 0;
    muteGain.gain.value = this.muteOutput ? 0 : 1;
    node.port.onmessage = (event: MessageEvent<OutputEvent>) => this.handleOutputEvent(event.data);
    node.connect(masterGain);
    masterGain.connect(analyser);
    analyser.connect(muteGain);
    muteGain.connect(context.destination);
    this.workletNode = node;
    this.masterGain = masterGain;
    this.analyser = analyser;
    this.muteGain = muteGain;
    // A flush before the graph existed must still set the worklet generation.
    this.post({ type: 'flush', generation: this.generation });
    this.startAnalyserLoop();
    this.log(`worklet-ready context_rate=${context.sampleRate} output_nodes=${this.outputNodesCreated} muted=${this.muteOutput}`);
  }

  private startAnalyserLoop(): void {
    const samples = new Float32Array(512);
    const tick = () => {
      const analyser = this.analyser;
      if (!analyser) return;
      analyser.getFloatTimeDomainData(samples);
      let squareSum = 0;
      for (const sample of samples) squareSum += sample * sample;
      const rms = this.playbackAnnounced ? Math.sqrt(squareSum / samples.length) : 0;
      this.options.onRms(Math.min(1, rms * 4.5));
      this.analyserFrame = requestAnimationFrame(tick);
    };
    this.analyserFrame = requestAnimationFrame(tick);
  }
}
