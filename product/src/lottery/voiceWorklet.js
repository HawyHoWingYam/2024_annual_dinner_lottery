// Loaded with AudioWorklet.addModule. Input and output never share a buffer.
// Collect a 16 kHz mono block from a 48 kHz device. The only audible
// samples come from the conversion worker, never from getUserMedia.
class OnigiriVoice extends AudioWorkletProcessor {
  constructor({ processorOptions: options }) {
    super();
    this.blockSize = options.blockSize;
    this.sessionId = options.sessionId;
    // Freeze the trim at handover. Only converted samples sent to the
    // existing compressor are adjusted. The dry stream is never audible.
    const db = options.trimDb;
    this.gain = Number.isFinite(db) && Math.abs(db) <= 6 && Number.isInteger(db * 2) ? 10 ** (db / 20) : 1;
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
    this.totalGap = 0;
    this.startupLate = 0;
    this.firstPlayoutFrame = null;
    this.lastGapStartFrame = null;
    this.lastGapEndFrame = null;
    this.renderedThrough = 0;
    this.sentSeq = this.receivedSeq = 0;
    this.sentFrame = this.receivedFrame = null;
    this.maxTrip = this.slowestSeq = 0;
    this.slowestSentFrame = this.slowestReceivedFrame = null;
    // Only frame numbers cross this FIFO. The worker enforces in-order replies.
    this.inFlight = [];
    this.queueDrops = 0;
    this.playing = false;
    this.link = null;
    this.starved = 0;
    const handle = event => {
      if (!this.running) return;
      if (event.data?.port) {
        this.link = event.data.port;
        this.link.onmessage = handle;
      } else if (event.data === "stop") {
        this.stop();
      } else if (event.data instanceof ArrayBuffer && event.data.byteLength === this.blockSize * 4) {
        // A reply becomes usable at a render boundary. Include both port hops
        // and worker scheduling in the round trip measured on the audio clock.
        this.receivedFrame = Math.max(currentFrame, this.renderedThrough);
        this.receivedSeq++;
        const sent = this.inFlight.shift();
        if (sent !== undefined && this.receivedFrame - sent > this.maxTrip) {
          this.maxTrip = this.receivedFrame - sent;
          this.slowestSeq = this.receivedSeq;
          this.slowestSentFrame = sent;
          this.slowestReceivedFrame = this.receivedFrame;
        }
        // After an actual playout gap, replies can legitimately arrive in
        // a burst. A partly consumed head still occupies a slot. Keep
        // enough room for the delayed samples, never wait for extra audio.
        const extra = this.firstPlayoutFrame === null ? 0 :
          Math.min(2, Math.ceil(this.excess / (this.blockSize * this.factor)));
        if (this.queue.length >= Math.max(4, Math.ceil(1600 / this.blockSize)) + extra) {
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

  counters(clockFrame) {
    return {
      sessionId: this.sessionId, sampleRate, clockFrame,
      sentSeq: this.sentSeq, sentFrame: this.sentFrame,
      receivedSeq: this.receivedSeq, receivedFrame: this.receivedFrame,
      maxTripMs: this.maxTrip * 1000 / sampleRate, slowestSeq: this.slowestSeq,
      slowestSentFrame: this.slowestSentFrame, slowestReceivedFrame: this.slowestReceivedFrame,
      firstPlayoutFrame: this.firstPlayoutFrame, startupLateMs: this.startupLate * 1000 / sampleRate,
      gapCount: this.underruns - this.queueDrops, totalGapMs: this.totalGap * 1000 / sampleRate,
      lastGapStartFrame: this.lastGapStartFrame, lastGapEndFrame: this.lastGapEndFrame,
      maxGapMs: this.maxGap * 1000 / sampleRate, queueDrops: this.queueDrops,
      reserveMs: this.reserve * 1000 / sampleRate
    };
  }

  // These rare, metadata-only events do not require another microphone block
  // or WebSocket reply. In particular a cut may occur in the middle of a gap.
  notify(reason, frame) {
    this.port.postMessage({ type: "playout", reason, final: reason === "final",
      glitches: this.underruns, ...this.counters(frame) });
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.queue.length = this.inFlight.length = 0;
    this.block.fill(0);
    this.sum = this.last = 0;
    this.port.onmessage = null;
    if (this.link) {
      this.link.onmessage = null;
      this.link.close();
      this.link = null;
    }
    this.notify("final", this.renderedThrough || currentFrame);
  }

  process(inputs, outputs) {
    const source = inputs[0]?.[0];
    const dest = outputs[0]?.[0];
    if (!this.running || !dest || this.factor !== 3) return false;
    if (!this.link) return true;
    if ((this.starved += dest.length) > sampleRate * 0.6) {
      this.port.postMessage("starved");
      this.stop();
      return false;
    }
    const start = currentFrame;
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
            this.sentSeq++;
            this.sentFrame = start + i + 1;
            this.inFlight.push(this.sentFrame);
            this.link.postMessage({ buffer, underruns: this.underruns,
              ...this.counters(this.sentFrame) }, [buffer]);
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
        if (this.playing) {
          this.underruns++;
          this.lastGapStartFrame = start + i;
          this.lastGapEndFrame = null;
        }
        if (this.firstPlayoutFrame === null) this.startupLate++;
        else {
          this.totalGap++;
          this.maxGap = Math.max(this.maxGap, ++this.gap);
        }
        this.excess++;
        this.quietSamples = 0;
        this.playing = false;
        this.last *= 0.9;
        dest[i] = this.last * this.gain;
        continue;
      }
      if (!this.playing) {
        const frame = start + i;
        if (this.firstPlayoutFrame === null) {
          this.firstPlayoutFrame = frame;
          this.notify("started", frame);
        } else {
          this.lastGapEndFrame = frame;
          this.notify("gap", frame);
        }
        this.playing = true;
        this.gap = 0;
      }
      const next = this.queue[0][this.outPos];
      dest[i] = (this.last + (next - this.last) * ((this.outPhase + 1) / this.factor)) * this.gain;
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
    this.renderedThrough = start + dest.length;
    return true;
  }
}
registerProcessor("onigiri-converter", OnigiriVoice);
