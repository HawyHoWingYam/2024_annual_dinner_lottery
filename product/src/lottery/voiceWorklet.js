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
    // Time playout from the last sample of the FIRST microphone block. Starting
    // a fresh delay timer on every packet arrival permanently adds latency on
    // an isolated late reply. Full-body tracking produced a 62 ms tail
    // locally. Include two 128-sample quanta for worklet/worker hand-off.
    this.reserve = Math.round(sampleRate * (this.blockSize >= 800 ? 0.040 : 0.068));
    this.prebuffer = -1;
    this.excess = 0;
    this.quietSamples = 0;
    this.notified = false;
    this.underruns = 0;
    this.gap = 0;
    this.maxGap = 0;
    this.queueDrops = 0;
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
        if (!this.running) return;
        if (this.queue.length >= Math.max(4, Math.ceil(1600 / this.blockSize))) {
          this.excess = Math.max(0, this.excess - (this.blockSize - this.outPos) * this.factor);
          this.queue.shift();
          this.outPos = 0;
          this.underruns++;
          this.queueDrops++;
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
            if (this.prebuffer < 0) this.prebuffer = this.reserve + 1;
            const buffer = this.block.buffer;
            this.link.postMessage({ buffer, underruns: this.underruns, queueDrops: this.queueDrops,
              maxGapMs: this.maxGap * 1000 / sampleRate, reserveMs: this.reserve * 1000 / sampleRate }, [buffer]);
            this.block = new Float32Array(this.blockSize);
            this.pos = 0;
          }
        }
      }
      if (this.prebuffer !== 0) {
        if (this.prebuffer > 0) --this.prebuffer;
        dest[i] = 0;
        continue;
      }
      if (!this.queue.length) {
        if (this.playing) this.underruns++;
        if (this.playing || this.gap) this.maxGap = Math.max(this.maxGap, ++this.gap);
        this.excess++;
        this.quietSamples = 0;
        this.playing = false;
        this.last *= 0.9;
        dest[i] = this.last;
        continue;
      }
      this.playing = true;
      this.gap = 0;
      const next = this.queue[0][this.outPos];
      dest[i] = this.last + (next - this.last) * ((this.outPhase + 1) / this.factor);
      if (++this.outPhase === this.factor) {
        this.last = next;
        this.outPhase = 0;
        if (++this.outPos === this.blockSize) {
          this.outPos = 0;
          this.queue.shift();
        }
        // Only shrink confirmed silence in converted output. Never skip an
        // attack or tap the microphone to fill missing samples. Leave a
        // small cushion against recurring scheduling jitter.
        this.quietSamples = Math.abs(next) < 0.00006 ? this.quietSamples + 1 : 0;
        if (this.excess >= this.factor && this.quietSamples > 128 &&
            this.queue.length && this.outPos + 1 < this.blockSize &&
            Math.abs(this.queue[0][this.outPos]) < 0.00006 &&
            Math.abs(this.queue[0][this.outPos + 1]) < 0.00006) {
          this.outPos++;
          this.excess -= this.factor;
        }
      }
    }
    return true;
  }
}
registerProcessor("onigiri-converter", OnigiriVoice);
