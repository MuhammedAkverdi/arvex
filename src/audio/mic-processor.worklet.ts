declare const sampleRate: number;

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  abstract process(inputs: Float32Array[][]): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor,
): void;

class ArvexMicProcessor extends AudioWorkletProcessor {
  private readonly targetRate = 16_000;
  private readonly chunkFrames = 320;
  private readonly pcmChunk = new Int16Array(this.chunkFrames);
  private chunkIndex = 0;
  private phase = 0;
  private sampleAccumulator = 0;
  private sampleCount = 0;
  private rmsSquareSum = 0;
  private rmsSampleCount = 0;
  private rmsFramesUntilReport = Math.max(1, Math.round(sampleRate / 10));

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    if (sampleRate === this.targetRate) {
      // Direct 1:1 capture at 16,000 Hz — zero downsampling artifacts or aliasing
      for (let index = 0; index < channel.length; index += 1) {
        const sample = Math.max(-1, Math.min(1, channel[index] ?? 0));
        this.rmsSquareSum += sample * sample;
        this.rmsSampleCount += 1;
        this.rmsFramesUntilReport -= 1;

        this.pcmChunk[this.chunkIndex] = sample < 0
          ? Math.round(sample * 0x8000)
          : Math.round(sample * 0x7fff);
        this.chunkIndex += 1;

        if (this.chunkIndex === this.chunkFrames) {
          const buffer = this.pcmChunk.slice().buffer;
          this.port.postMessage({ type: 'pcm', buffer }, [buffer]);
          this.chunkIndex = 0;
        }

        if (this.rmsFramesUntilReport <= 0) {
          const rms = Math.sqrt(this.rmsSquareSum / Math.max(1, this.rmsSampleCount));
          this.port.postMessage({ type: 'rms', value: Math.min(1, rms * 4) });
          this.rmsSquareSum = 0;
          this.rmsSampleCount = 0;
          this.rmsFramesUntilReport = Math.max(1, Math.round(sampleRate / 10));
        }
      }
      return true;
    }

    // Fallback path for non-16kHz context rates
    for (let index = 0; index < channel.length; index += 1) {
      const sample = Math.max(-1, Math.min(1, channel[index] ?? 0));
      this.rmsSquareSum += sample * sample;
      this.rmsSampleCount += 1;
      this.rmsFramesUntilReport -= 1;

      this.sampleAccumulator += sample;
      this.sampleCount += 1;
      this.phase += this.targetRate;

      if (this.phase >= sampleRate) {
        const averagedSample = this.sampleAccumulator / this.sampleCount;
        this.pcmChunk[this.chunkIndex] = averagedSample < 0
          ? Math.round(averagedSample * 0x8000)
          : Math.round(averagedSample * 0x7fff);
        this.chunkIndex += 1;
        this.phase -= sampleRate;
        this.sampleAccumulator = 0;
        this.sampleCount = 0;

        if (this.chunkIndex === this.chunkFrames) {
          const buffer = this.pcmChunk.slice().buffer;
          this.port.postMessage({ type: 'pcm', buffer }, [buffer]);
          this.chunkIndex = 0;
        }
      }

      if (this.rmsFramesUntilReport <= 0) {
        const rms = Math.sqrt(this.rmsSquareSum / Math.max(1, this.rmsSampleCount));
        this.port.postMessage({ type: 'rms', value: Math.min(1, rms * 4) });
        this.rmsSquareSum = 0;
        this.rmsSampleCount = 0;
        this.rmsFramesUntilReport = Math.max(1, Math.round(sampleRate / 10));
      }
    }

    return true;
  }
}

registerProcessor('arvex-mic-processor', ArvexMicProcessor);
