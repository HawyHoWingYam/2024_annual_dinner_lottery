// Loaded with AudioWorklet.addModule. Input and output never share a buffer.
// Collect a 16 kHz mono block from a 48 kHz (3:1) or 44.1 kHz (160/441 rational)
// device via windowed-sinc polyphase FIR. The only audible samples come from the
// conversion worker, never from getUserMedia.
const FIR_BETA = 6.5;
const FIR_CUTOFF_HZ = 6800;

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const half = x * 0.5;
  for (let k = 1; k <= 20; k++) {
    const r = half / k;
    term *= r * r;
    sum += term;
    if (term < 1e-15 * sum) break;
  }
  return sum;
}

function buildPolyphaseBank(numPhases, tapsPerPhase, cutoffPerInputSample, beta = FIR_BETA) {
  const bank = new Float32Array(numPhases * tapsPerPhase);
  const center = (tapsPerPhase - 1) * 0.5;
  const halfWidth = (tapsPerPhase + 1) * 0.5;
  const i0Beta = besselI0(beta);
  for (let p = 0; p < numPhases; p++) {
    const frac = p / numPhases;
    const base = p * tapsPerPhase;
    let sum = 0;
    for (let k = 0; k < tapsPerPhase; k++) {
      const dist = k - center - frac;
      const arg = 2 * cutoffPerInputSample * dist;
      const sinc = Math.abs(arg) < 1e-12 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg);
      const u = dist / halfWidth;
      const win = Math.abs(u) < 1 ? besselI0(beta * Math.sqrt(1 - u * u)) / i0Beta : 0;
      const h = sinc * win;
      bank[base + k] = h;
      sum += h;
    }
    const inv = Math.abs(sum) > 1e-12 ? 1 / sum : 1;
    for (let k = 0; k < tapsPerPhase; k++) bank[base + k] *= inv;
  }
  return bank;
}

function boundedSample(s, limit) {
  return Number.isFinite(s) ? (s > limit ? limit : s < -limit ? -limit : s) : 0;
}

class OnigiriVoice extends AudioWorkletProcessor {
  constructor({ processorOptions: options = {} } = {}) {
    super();
    const valid = Number.isInteger(options.blockSize) && options.blockSize >= 1 && options.blockSize <= 3200;
    this.blockSize = valid ? options.blockSize : 1;
    this.txTransfer = [null];
    this.sessionId = options.sessionId;
    // Freeze the trim at handover. Only converted samples sent to the
    // existing compressor are adjusted. The dry stream is never audible.
    const db = options.trimDb;
    this.gain = Number.isFinite(db) && Math.abs(db) <= 6 && Number.isInteger(db * 2) ? 10 ** (db / 20) : 1;
    this.block = new Float32Array(this.blockSize);
    this.pos = 0;
    this.factor = sampleRate / 16000;
    this.supportedRate = valid && (sampleRate === 48000 || sampleRate === 44100);
    // Exact integer rational ratios: 48 kHz -> 1/3 down, 3/1 up; 44.1 kHz -> 160/441 down, 441/160 up.
    if (sampleRate === 48000) {
      this.inUp = 1;
      this.inDown = 3;
      this.outUp = 3;
      this.outDown = 1;
      this.inTaps = 72;
      this.outTaps = 24;
    } else if (sampleRate === 44100) {
      this.inUp = 160;
      this.inDown = 441;
      this.outUp = 441;
      this.outDown = 160;
      this.inTaps = 66;
      this.outTaps = 24;
    } else {
      this.inUp = 1;
      this.inDown = 3;
      this.outUp = 3;
      this.outDown = 1;
      this.inTaps = 1;
      this.outTaps = 1;
    }
    this.inCoeffs = this.supportedRate
      ? buildPolyphaseBank(this.inUp, this.inTaps, FIR_CUTOFF_HZ / sampleRate)
      : new Float32Array(1);
    this.outCoeffs = this.supportedRate
      ? buildPolyphaseBank(this.outUp, this.outTaps, FIR_CUTOFF_HZ / 16000)
      : new Float32Array(1);
    this.inHist = new Float32Array(this.inTaps);
    this.outHist = new Float32Array(this.outTaps);
    this.inHead = 0;
    this.outHead = 0;
    this.inAcc = 0;
    this.queue = [];
    this.outPos = 0;
    this.outPhase = this.outUp;
    this.last = 0;
    this.running = true;
    // Time playout from the last sample of the FIRST microphone block. Starting
    // a fresh delay timer on every packet arrival permanently adds latency on
    // an isolated late reply. Full-body tracking produced a 62 ms tail
    // locally. Include two 128-sample quanta for worklet/worker hand-off.
    this.reserve = Math.round(sampleRate * (this.blockSize >= 800 ? 0.040 : 0.068));
    this.prebuffer = -1;
    this.excess = 0;
    this.excessSub = 0;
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
          const droppedSub = (this.blockSize - this.outPos) * this.outUp;
          this.excessSub = Math.max(0, this.excessSub - droppedSub);
          this.excess = Math.floor(this.excessSub / this.outDown);
          this.queue.shift();
          this.outPos = 0;
          this.underruns++;
          this.queueDrops++;
        }
        const wet = new Float32Array(event.data);
        for (let i = 0; i < wet.length; i++) wet[i] = boundedSample(wet[i], 1.01);
        this.queue.push(wet);
        this.starved = 0;
        if (!this.notified) {
          this.notified = true;
          this.port.postMessage("primed");
        }
      }
    };
    this.port.onmessage = handle;
  }

  evalInFir(phase) {
    let acc = 0;
    const base = phase * this.inTaps;
    let idx = this.inHead;
    for (let k = 0; k < this.inTaps; k++) {
      acc += this.inHist[idx] * this.inCoeffs[base + k];
      if (--idx < 0) idx = this.inTaps - 1;
    }
    return acc;
  }

  evalOutFir(phase) {
    let acc = 0;
    const base = phase * this.outTaps;
    let idx = this.outHead;
    for (let k = 0; k < this.outTaps; k++) {
      acc += this.outHist[idx] * this.outCoeffs[base + k];
      if (--idx < 0) idx = this.outTaps - 1;
    }
    return acc;
  }

  blockMessage(clockFrame, buffer) {
    return {
      buffer, underruns: this.underruns,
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
    const { buffer, underruns, ...event } = this.blockMessage(frame);
    event.type = "playout";
    event.reason = reason;
    event.final = reason === "final";
    event.glitches = underruns;
    this.port.postMessage(event);
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    for (const block of this.queue) block.fill(0);
    this.queue.length = this.inFlight.length = 0;
    this.block.fill(0);
    this.inHist.fill(0);
    this.outHist.fill(0);
    this.inHead = this.outHead = 0;
    this.inAcc = 0;
    this.outPhase = this.outUp;
    this.pos = this.outPos = 0;
    this.last = 0;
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
    if (!dest) return false;
    if (!this.running || !this.supportedRate || !this.link) {
      dest.fill(0);
      return this.running && this.supportedRate;
    }
    if ((this.starved += dest.length) > sampleRate * 0.6) {
      dest.fill(0);
      this.port.postMessage("starved");
      this.stop();
      return false;
    }
    const start = currentFrame;
    for (let i = 0; i < dest.length; i++) {
      if (source) {
        if (++this.inHead >= this.inTaps) this.inHead = 0;
        this.inHist[this.inHead] = boundedSample(source[i], 1);
        this.inAcc += this.inUp;
        if (this.inAcc >= this.inDown) {
          this.inAcc -= this.inDown;
          this.block[this.pos++] = this.evalInFir(this.inAcc);
          if (this.pos === this.blockSize) {
            if (this.prebuffer < 0) this.prebuffer = this.reserve + 1;
            const buffer = this.block.buffer;
            this.sentSeq++;
            this.sentFrame = start + i + 1;
            if (this.inFlight.length >= 64) this.inFlight.shift();
            this.inFlight.push(this.sentFrame);
            this.txTransfer[0] = buffer;
            try {
              this.link.postMessage(this.blockMessage(this.sentFrame, buffer), this.txTransfer);
            } finally {
              this.txTransfer[0] = null;
            }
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
      const nextPhase = this.outPhase + this.outDown;
      if (nextPhase > this.outUp) {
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
          this.excessSub += this.outDown;
          this.excess = Math.floor(this.excessSub / this.outDown);
          this.quietSamples = 0;
          this.playing = false;
          this.last *= 0.9;
          if (Math.abs(this.last) < 1e-24) this.last = 0;
          for (let k = 0; k < this.outTaps; k++) {
            this.outHist[k] *= 0.9;
            if (Math.abs(this.outHist[k]) < 1e-24) this.outHist[k] = 0;
          }
          dest[i] = boundedSample(this.last * this.gain, 4);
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
        if (++this.outHead >= this.outTaps) this.outHead = 0;
        this.outHist[this.outHead] = next;
        this.last = next;
        this.outPhase = nextPhase - this.outUp;
        if (++this.outPos === this.blockSize) {
          this.outPos = 0;
          this.queue.shift();
        }
        // Only shrink confirmed silence in converted output. Never skip an
        // attack or tap the microphone to fill missing samples. Leave a
        // small cushion against recurring scheduling jitter.
        this.quietSamples = Math.abs(next) < 0.00006 ? this.quietSamples + 1 : 0;
        if (this.excessSub >= this.outUp && this.quietSamples > 128 &&
            this.queue.length && this.outPos + 1 < this.blockSize &&
            Math.abs(this.queue[0][this.outPos]) < 0.00006 &&
            Math.abs(this.queue[0][this.outPos + 1]) < 0.00006) {
          this.outPos++;
          this.excessSub -= this.outUp;
          this.excess = Math.floor(this.excessSub / this.outDown);
        }
      } else {
        this.outPhase = nextPhase;
      }
      const d = this.outUp - this.outPhase;
      dest[i] = boundedSample(this.evalOutFir(d) * this.gain, 4);
    }
    this.renderedThrough = start + dest.length;
    return true;
  }
}
registerProcessor("onigiri-converter", OnigiriVoice);
