// Loaded with AudioWorklet.addModule. Input and output never share a buffer.
// Collect a 16 kHz mono block from a 48 kHz device. The only audible
// samples come from the conversion worker, never from getUserMedia.
class OnigiriVoice extends AudioWorkletProcessor {
  constructor({ processorOptions: options }) {
    super();
    this.blockSize = options.blockSize;
    this.block = new Float32Array(this.blockSize);
    this.pos = 0;
    this.factor = sampleRate / 16000;
    this.inputPhase = 0;
    this.sum = 0;
    this.queue = [];
    this.outPos = 0;
    this.outPhase = 0;
    this.last = 0;
    this.running = true;
    this.prebuffer = -1;
    this.notified = false;
    this.underruns = 0;
    this.playing = false;
    this.link = null;
    this.starved = 0;
    const handle = event => {
      if (event.data?.port) {
        this.link = event.data.port;
        this.link.onmessage = handle;
      } else if (event.data === "stop") {
        this.running = false;
        this.queue.length = 0;
        this.block.fill(0);
      } else if (event.data instanceof ArrayBuffer && event.data.byteLength === this.blockSize * 4) {
        if (this.queue.length > 3) {
          this.queue.shift();
          this.outPos = 0;
          this.underruns++;
        }
        this.queue.push(new Float32Array(event.data));
        this.starved = 0;
        if (!this.notified) {
          this.notified = true;
          this.port.postMessage("primed");
        }
      }
    };
    this.port.onmessage = handle;
  }

  process(inputs, outputs) {
    const source = inputs[0]?.[0];
    const dest = outputs[0]?.[0];
    if (!this.running || !dest || this.factor !== 3) return false;
    if (!this.link) return true;
    if ((this.starved += dest.length) > sampleRate * 0.6) {
      this.port.postMessage("starved");
      return false;
    }
    for (let i = 0; i < dest.length; i++) {
      if (source) {
        this.sum += source[i];
        if (++this.inputPhase === this.factor) {
          this.block[this.pos++] = this.sum / this.factor;
          this.sum = 0;
          this.inputPhase = 0;
          if (this.pos === this.blockSize) {
            const buffer = this.block.buffer;
            this.link.postMessage({ buffer, underruns: this.underruns }, [buffer]);
            this.block = new Float32Array(this.blockSize);
            this.pos = 0;
          }
        }
      }
      // Reserve 18 ms for inference jitter, not a full extra 52 ms frame.
      if (!this.playing && this.queue.length) {
        if (this.prebuffer < 0) this.prebuffer = Math.round(0.018 * sampleRate);
        if (--this.prebuffer <= 0) {
          this.playing = true;
        }
      }
      if (!this.playing || !this.queue.length) {
        if (this.playing) this.underruns++;
        if (this.playing) this.prebuffer = -1;
        this.playing = false;
        this.last *= 0.9;
        dest[i] = this.last;
        continue;
      }
      const next = this.queue[0][this.outPos];
      dest[i] = this.last + (next - this.last) * ((this.outPhase + 1) / this.factor);
      if (++this.outPhase === this.factor) {
        this.last = next;
        this.outPhase = 0;
        if (++this.outPos === this.blockSize) {
          this.outPos = 0;
          this.queue.shift();
        }
      }
    }
    return true;
  }
}
registerProcessor("onigiri-converter", OnigiriVoice);
