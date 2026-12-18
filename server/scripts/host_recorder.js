// The only connection into this recorder is the output of onigiri-converter.
// Leave the Web Audio destination silent. The fixed 48 -> 16 kHz path sends
// at most twenty seconds to this page, including across delayed UI frames.
class HostTake extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(16000 * 20);
    this.ended = false;
    this.captured = this.phase = this.level = 0;
    this.port.onmessage = event => {
      const data = event?.data;
      if (data === "finish") this.finish();
      else if (data === "abort") this.abort();
    };
  }

  abort() {
    if (this.ended) return;
    this.ended = true;
    this.samples = null;
    this.level = 0;
  }

  finish() {
    if (this.ended) return;
    this.ended = true;
    const pcm = this.samples ? this.samples.slice(0, this.captured) : new Int16Array(0);
    this.samples = null;
    this.level = 0;
    this.port.postMessage({ type:"take", pcm }, [pcm.buffer]);
  }

  invalid() {
    if (this.ended) return false;
    this.abort();
    this.port.postMessage({ type:"invalid" });
    return false;
  }

  process(inputs, outputs) {
    if (outputs) {
      for (let b=0; b<outputs.length; b++) {
        const bus = outputs[b];
        if (!bus) continue;
        for (let c=0; c<bus.length; c++) bus[c]?.fill(0);
      }
    }
    if (this.ended) return false;
    if (sampleRate !== 48000) return this.invalid();
    const source = inputs?.[0]?.[0];
    if (!source) return true;
    const length = source.length;
    if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || !this.samples)
      return this.invalid();
    for (let i=0; i<length; i++) {
      // The stage interpolator completes one converted sample every three
      // output frames. Decimate only this stream, never the mic node.
      const v = source[i];
      if (typeof v !== "number" || !Number.isFinite(v)) return this.invalid();
      if (++this.phase < 3) continue;
      this.phase = 0;
      this.level = Math.max(this.level, Math.abs(v));
      this.samples[this.captured++] = Math.max(-32768, Math.min(32767, Math.round(v*32768)));
      if (!(this.captured%800)) {
        this.port.postMessage({ type:"level", seconds:this.captured/16000, level:this.level });
        this.level = 0;
      }
      if (this.captured === this.samples.length) {
        this.finish();
        return false;
      }
    }
    return true;
  }
}
registerProcessor("host-take", HostTake);
