import micProcessorUrl from './mic-processor.worklet.ts?worker&url';

export interface MicrophoneCaptureOptions {
  context?: AudioContext;
  onPcm: (buffer: ArrayBuffer) => void;
  onRms: (value: number) => void;
}

type WorkletMessage =
  | { type: 'pcm'; buffer: ArrayBuffer }
  | { type: 'rms'; value: number };

export class MicrophoneCapture {
  private context: AudioContext | null = null;
  private readonly ownContext: boolean = false;
  private moduleLoaded = false;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private silentSink: MediaStreamAudioDestinationNode | null = null;
  private readonly options: MicrophoneCaptureOptions;

  constructor(options: MicrophoneCaptureOptions) {
    this.options = options;
    if (options.context) {
      this.context = options.context;
      this.ownContext = false;
    } else {
      this.ownContext = true;
    }
  }

  get active(): boolean {
    return Boolean(this.stream);
  }

  async start(): Promise<void> {
    if (this.stream) return;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
      video: false,
    });

    try {
      const context = this.context ?? new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });
      if (!this.moduleLoaded) {
        await context.audioWorklet.addModule(micProcessorUrl);
        this.moduleLoaded = true;
      }
      if (context.state === 'suspended') {
        await context.resume();
      }

      const source = context.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(context, 'arvex-mic-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const silentSink = context.createMediaStreamDestination();

      worklet.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
        if (event.data.type === 'pcm') {
          this.options.onPcm(event.data.buffer);
        }
        if (event.data.type === 'rms') {
          this.options.onRms(event.data.value);
        }
      };

      source.connect(worklet);
      // Keep the capture graph running without ever routing microphone audio
      // to the physical output device.
      worklet.connect(silentSink);

      this.context = context;
      this.stream = stream;
      this.source = source;
      this.worklet = worklet;
      this.silentSink = silentSink;
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.worklet?.disconnect();
    this.source?.disconnect();
    this.silentSink?.disconnect();
    for (const track of this.stream?.getTracks() ?? []) track.stop();

    if (this.ownContext) {
      await this.context?.close();
      this.context = null;
      this.moduleLoaded = false;
    }

    this.stream = null;
    this.source = null;
    this.worklet = null;
    this.silentSink = null;
    this.options.onRms(0);
  }
}
