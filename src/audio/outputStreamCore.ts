/**
 * Render core of ARVEX's single persistent output sink.
 *
 * It runs inside the AudioWorklet (see output-pcm-processor.worklet.ts) and is
 * DOM-free so tests can drive the exact same code. Network PCM chunks only
 * append to one bounded Float32 FIFO; they never create an audio node or a
 * render boundary of their own.
 *
 * Every transition between sound and silence is a sample-accurate raised
 * cosine: response start (fade-in), underrun (decay of the last sample),
 * natural end (decay to exact zero) and interruption flush (release fade).
 */

export type OutputCommand =
  | { type: 'push'; generation: number; samples: Float32Array }
  | { type: 'drain'; generation: number }
  | { type: 'flush'; generation: number };

export type OutputEvent =
  | { type: 'queue-start'; generation: number; queued: number }
  | { type: 'playback-start'; generation: number; queued: number }
  | { type: 'underrun'; generation: number; rendered: number }
  | { type: 'drained'; generation: number; rendered: number }
  | { type: 'progress'; generation: number; rendered: number; queued: number }
  | { type: 'overflow'; generation: number; dropped: number };

type StreamState = 'idle' | 'priming' | 'playing';

const ms = (rate: number, value: number) => Math.max(1, Math.round((rate * value) / 1000));
/** Raised cosine rising 0 -> 1 as t goes 0 -> 1. */
const rise = (t: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));

export class OutputStreamCore {
  readonly sampleRate: number;
  /** Start as soon as this much audio is queued (jitter pre-roll). */
  readonly primeFrames: number;
  /** ...or after waiting this long for more audio. */
  readonly primeWaitFrames: number;
  readonly startFadeFrames: number;
  readonly resumeFadeFrames: number;
  readonly decayFrames: number;
  readonly releaseFrames: number;
  readonly maxCapacity: number;
  readonly progressIntervalFrames: number;

  private ring: Float32Array;
  private readIndex = 0;
  private available = 0;

  private generation = 0;
  private state: StreamState = 'idle';
  private draining = false;
  private announced = false;
  private waitedFrames = 0;
  private rendered = 0;
  private sinceProgress = 0;
  private overflowReported = false;

  private fadeInLength = 0;
  private fadeInPosition = 0;
  private lastOutput = 0;

  // Decay of the last emitted sample when real audio stops (underrun / end).
  private decayValue = 0;
  private decayPosition = 0;
  private decayActive = false;
  private pendingDrained = false;

  // Release fade of already-queued audio on interruption flush.
  private readonly releaseBuffer: Float32Array;
  private releaseLength = 0;
  private releasePosition = 0;

  constructor(sampleRate: number, private readonly emit: (event: OutputEvent) => void) {
    this.sampleRate = sampleRate;
    this.primeFrames = ms(sampleRate, 100);
    this.primeWaitFrames = ms(sampleRate, 70);
    this.startFadeFrames = ms(sampleRate, 10);
    this.resumeFadeFrames = ms(sampleRate, 3);
    this.decayFrames = ms(sampleRate, 4);
    this.releaseFrames = ms(sampleRate, 8);
    this.maxCapacity = sampleRate * 180;
    this.progressIntervalFrames = ms(sampleRate, 100);
    this.ring = new Float32Array(sampleRate * 4);
    this.releaseBuffer = new Float32Array(this.releaseFrames);
  }

  get queuedFrames(): number {
    return this.available;
  }

  get capacity(): number {
    return this.ring.length;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  handle(command: OutputCommand): void {
    if (command.type === 'flush') {
      this.flush(command.generation);
      return;
    }
    // Stale PCM or drain from an interrupted response can never re-enter.
    if (command.generation !== this.generation) return;
    if (command.type === 'push') this.push(command.samples);
    else this.drain();
  }

  /** Fills one render quantum. Never repeats consumed samples; silence is exact zero. */
  render(out: Float32Array): void {
    const frames = out.length;
    if (this.state === 'priming') this.maybeStart(frames);

    for (let index = 0; index < frames; index += 1) {
      let sample = 0;

      if (this.state === 'playing') {
        if (this.available > 0) {
          let value = this.ring[this.readIndex]!;
          this.readIndex = (this.readIndex + 1) % this.ring.length;
          this.available -= 1;
          if (this.fadeInPosition < this.fadeInLength) {
            this.fadeInPosition += 1;
            value *= rise(this.fadeInPosition / this.fadeInLength);
          }
          this.lastOutput = value;
          this.rendered += 1;
          this.sinceProgress += 1;
          sample += value;
        } else {
          // Starts the decay, which contributes from this very sample on.
          this.stopWithDecay();
        }
      }

      if (this.releasePosition < this.releaseLength) {
        const k = this.releasePosition;
        sample += this.releaseBuffer[k]! * (1 - rise((k + 1) / this.releaseLength));
        this.releasePosition += 1;
      }

      if (this.decayActive) {
        this.decayPosition += 1;
        sample += this.decayValue * (1 - rise(this.decayPosition / this.decayFrames));
        if (this.decayPosition >= this.decayFrames) this.decayActive = false;
      }

      out[index] = sample;
    }

    if (this.pendingDrained && !this.decayActive) {
      this.pendingDrained = false;
      this.emit({ type: 'drained', generation: this.generation, rendered: this.rendered });
    }
    if (this.state === 'playing' && this.sinceProgress >= this.progressIntervalFrames) {
      this.sinceProgress = 0;
      this.emit({ type: 'progress', generation: this.generation, rendered: this.rendered, queued: this.available });
    }
  }

  private push(samples: Float32Array): void {
    if (samples.length === 0) return;
    if (!this.reserve(samples.length)) {
      if (!this.overflowReported) {
        this.overflowReported = true;
        this.emit({ type: 'overflow', generation: this.generation, dropped: samples.length });
      }
      return;
    }
    const write = (this.readIndex + this.available) % this.ring.length;
    const first = Math.min(samples.length, this.ring.length - write);
    this.ring.set(samples.subarray(0, first), write);
    if (first < samples.length) this.ring.set(samples.subarray(first), 0);
    this.available += samples.length;

    if (this.state === 'idle') {
      this.state = 'priming';
      this.waitedFrames = 0;
      this.pendingDrained = false;
      this.emit({ type: 'queue-start', generation: this.generation, queued: this.available });
    }
  }

  /** Grows the FIFO (never overwriting unplayed audio) up to a hard bound. */
  private reserve(extra: number): boolean {
    const needed = this.available + extra;
    if (needed <= this.ring.length) return true;
    if (needed > this.maxCapacity) return false;
    let size = this.ring.length;
    while (size < needed) size *= 2;
    size = Math.min(size, this.maxCapacity);
    const next = new Float32Array(size);
    const first = Math.min(this.available, this.ring.length - this.readIndex);
    next.set(this.ring.subarray(this.readIndex, this.readIndex + first), 0);
    if (first < this.available) next.set(this.ring.subarray(0, this.available - first), first);
    this.ring = next;
    this.readIndex = 0;
    return true;
  }

  private drain(): void {
    if (this.state !== 'idle') {
      // Queued audio still plays out completely; the end decays to zero.
      this.draining = true;
      return;
    }
    this.announced = false;
    if (this.decayActive) this.pendingDrained = true;
    else this.emit({ type: 'drained', generation: this.generation, rendered: this.rendered });
  }

  private flush(generation: number): void {
    if (this.state === 'playing' && this.available > 0) {
      // Fade the next few ms of the old response out instead of cutting it.
      const envelope = this.fadeInPosition < this.fadeInLength
        ? rise(this.fadeInPosition / this.fadeInLength)
        : 1;
      const take = Math.min(this.available, this.releaseFrames);
      for (let index = 0; index < this.releaseFrames; index += 1) {
        const source = index < take ? this.ring[(this.readIndex + index) % this.ring.length]! : this.releaseBuffer[take - 1]!;
        this.releaseBuffer[index] = index < take ? source * envelope : source;
      }
      this.releaseLength = this.releaseFrames;
      this.releasePosition = 0;
    } else if (this.state === 'playing') {
      this.startDecay(this.lastOutput);
    }
    this.generation = generation;
    this.readIndex = 0;
    this.available = 0;
    this.state = 'idle';
    this.draining = false;
    this.announced = false;
    this.pendingDrained = false;
    this.waitedFrames = 0;
    this.rendered = 0;
    this.sinceProgress = 0;
    this.overflowReported = false;
    this.fadeInLength = 0;
    this.fadeInPosition = 0;
    this.lastOutput = 0;
  }

  private maybeStart(frames: number): void {
    const ready = this.available >= this.primeFrames
      || this.waitedFrames >= this.primeWaitFrames
      || this.draining;
    if (!ready) {
      this.waitedFrames += frames;
      return;
    }
    this.state = 'playing';
    this.fadeInLength = this.announced ? this.resumeFadeFrames : this.startFadeFrames;
    this.fadeInPosition = 0;
    this.sinceProgress = 0;
    this.announced = true;
    this.emit({ type: 'playback-start', generation: this.generation, queued: this.available });
  }

  private stopWithDecay(): void {
    this.startDecay(this.lastOutput);
    this.lastOutput = 0;
    this.fadeInLength = 0;
    this.fadeInPosition = 0;
    if (this.draining) {
      this.draining = false;
      this.state = 'idle';
      this.announced = false;
      this.pendingDrained = true;
    } else {
      // Rebuffer: wait for the jitter threshold again instead of stuttering.
      this.state = 'idle';
      this.emit({ type: 'underrun', generation: this.generation, rendered: this.rendered });
    }
  }

  private startDecay(value: number): void {
    const current = this.decayActive ? this.decayValue * (1 - rise(this.decayPosition / this.decayFrames)) : 0;
    const total = current + value;
    if (Math.abs(total) < 1e-6) {
      this.decayActive = false;
      return;
    }
    this.decayValue = total;
    this.decayPosition = 0;
    this.decayActive = true;
  }
}
