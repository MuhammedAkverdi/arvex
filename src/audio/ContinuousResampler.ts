/**
 * Deterministic streaming resampler (Catmull-Rom cubic) for one continuous
 * PCM stream, e.g. Gemini 24 kHz -> AudioContext rate.
 *
 * The read position is an integer input index plus a fractional phase that
 * advance identically no matter how the input is packetized, and the
 * interpolation window carries over between calls. Feeding one large block or
 * the same samples split into arbitrary network chunks therefore yields the
 * same output, sample for sample. The stream starts from a virtual zero sample
 * and ends by holding its last sample; the output sink owns the fades.
 */
export class ContinuousResampler {
  readonly inputRate: number;
  readonly outputRate: number;
  private readonly step: number;

  /** Pending input; pending[0] is the sample before the current read index. */
  private pending = new Float32Array(1);
  private index = 1;
  private phase = 0;
  /** Input samples still to discard when a downsampling step overshot the data. */
  private skip = 0;

  constructor(inputRate: number, outputRate: number) {
    this.inputRate = Math.max(1, inputRate);
    this.outputRate = Math.max(1, outputRate);
    this.step = this.inputRate / this.outputRate;
  }

  get passthrough(): boolean {
    return this.inputRate === this.outputRate;
  }

  reset(): void {
    this.pending = new Float32Array(1);
    this.index = 1;
    this.phase = 0;
    this.skip = 0;
  }

  resample(chunk: Float32Array): Float32Array {
    if (chunk.length === 0) return new Float32Array(0);
    if (this.passthrough) return chunk.slice();
    this.append(chunk);
    // Needs pending[index - 1 .. index + 2].
    return this.render(this.pending.length - 3);
  }

  /** Emits the rest of the stream (end of response). */
  flush(): Float32Array {
    if (this.passthrough) {
      this.reset();
      return new Float32Array(0);
    }
    const lastReal = this.pending.length - 1;
    if (lastReal < this.index) {
      this.reset();
      return new Float32Array(0);
    }
    // Hold the last sample instead of interpolating into zeros: the output
    // sink fades the true end out, so the resampler must not add a step.
    this.append(new Float32Array(2).fill(this.pending[lastReal]!));
    const output = this.render(lastReal);
    this.reset();
    return output;
  }

  private append(samples: Float32Array): void {
    let chunk = samples;
    if (this.skip > 0) {
      const drop = Math.min(this.skip, chunk.length);
      chunk = chunk.subarray(drop);
      this.skip -= drop;
    }
    const next = new Float32Array(this.pending.length + chunk.length);
    next.set(this.pending, 0);
    next.set(chunk, this.pending.length);
    this.pending = next;
  }

  /** Renders every output position whose integer index is <= lastIndex. */
  private render(lastIndex: number): Float32Array {
    const input = this.pending;
    const count = lastIndex >= this.index
      ? Math.ceil((lastIndex - this.index + 1 - this.phase) / this.step) + 2
      : 0;
    const output = new Float32Array(Math.max(0, count));
    let written = 0;
    let index = this.index;
    let phase = this.phase;
    while (index <= lastIndex) {
      const s0 = input[index - 1]!;
      const s1 = input[index]!;
      const s2 = input[index + 1]!;
      const s3 = input[index + 2]!;
      const c1 = 0.5 * (s2 - s0);
      const c2 = s0 - 2.5 * s1 + 2 * s2 - 0.5 * s3;
      const c3 = 0.5 * (s3 - s0) + 1.5 * (s1 - s2);
      output[written] = ((c3 * phase + c2) * phase + c1) * phase + s1;
      written += 1;
      phase += this.step;
      const whole = Math.floor(phase);
      index += whole;
      phase -= whole;
    }
    // Keep one sample of history before the next read index.
    const keepFrom = index - 1;
    this.skip = Math.max(0, keepFrom - input.length);
    this.pending = input.slice(Math.min(keepFrom, input.length));
    this.index = 1;
    this.phase = phase;
    return written === output.length ? output : output.slice(0, written);
  }
}
