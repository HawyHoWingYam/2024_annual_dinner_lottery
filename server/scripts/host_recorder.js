// The only connection into this recorder is the output of onigiri-converter.
// Leave the Web Audio destination silent. The fixed 48 -> 16 kHz path sends
// at most twenty seconds to this page, including across delayed UI frames.
class HostTake extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(16000 * 20);
    this.ended = false;
    this.captured = this.phase = this.level = 0;
    this.port.onmessage = ({ data }) => {
      if (data === "finish") this.finish();
      if (data === "abort") {
        this.ended = true;
        this.samples = null;
      }
    };
  }

  finish() {
    if (this.ended) return;
    this.ended = true;
    const pcm = this.samples.slice(0, this.captured);
    this.samples = null;
    this.port.postMessage({ type:"take", pcm }, [pcm.buffer]);
  }

  invalid() {
    this.ended = true;
    this.samples = null;
    this.port.postMessage({ type:"invalid" });
    return false;
  }

  process(inputs, outputs) {
    outputs[0]?.[0]?.fill(0);
    if (this.ended) return false;
    if (sampleRate !== 48000) return this.invalid();
    const source = inputs[0]?.[0];
    if (!source) return true;
    for (let i=0; i<source.length; i++) {
      // The stage interpolator completes one converted sample every three
      // output frames. Decimate only this stream, never the mic node.
      const v = source[i];
      if (!Number.isFinite(v)) return this.invalid();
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
