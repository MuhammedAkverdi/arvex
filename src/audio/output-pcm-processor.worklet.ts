import { OutputStreamCore, type OutputCommand } from './outputStreamCore';

declare const sampleRate: number;

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  abstract process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters?: Record<string, Float32Array>,
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor,
): void;

/**
 * The one persistent physical output source of ARVEX. It lives for the whole
 * app session; network chunks and responses only feed its FIFO.
 */
class ArvexOutputProcessor extends AudioWorkletProcessor {
  private readonly core = new OutputStreamCore(sampleRate, (event) => this.port.postMessage(event));

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<OutputCommand>) => {
      if (event.data) this.core.handle(event.data);
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    const channel = output?.[0];
    if (!output || !channel) return true;
    this.core.render(channel);
    for (let index = 1; index < output.length; index += 1) output[index]!.set(channel);
    return true;
  }
}

registerProcessor('arvex-output-processor', ArvexOutputProcessor);
