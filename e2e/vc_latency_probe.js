// Test page only. A pre-scheduled source has one destination, the virtual mic.
// No microphone tap, second output or dry reference track is created.
async ({wav, count, warmup, threshold}) => {
  const monitor = window.masterMonitor;
  const ctx = monitor?.context;
  if (!ctx || ctx.state !== "running" || ctx.sampleRate !== 48000 || monitor.fftSize !== 512)
    throw Error("Missing production 48 kHz output graph");
  const rate = ctx.sampleRate, size = monitor.fftSize;
  const ms = samples => Math.round(samples*1000000/rate)/1000;
  const bytes = Uint8Array.from(atob(wav), c=>c.charCodeAt(0));
  const decoded = await ctx.decodeAudioData(bytes.buffer);
  if (decoded.numberOfChannels !== 1 || decoded.sampleRate !== rate)
    throw Error("Expected a mono test WAV");
  const pcm = decoded.getChannelData(0);

  // Isolate the first clear syllable. Keep 30 ms before the initial attack
  // and taper only the end, after energy has dropped or 300 ms have elapsed.
  const hop = rate/100;
  const envelope = [];
  for (let i=0; i+hop<=pcm.length; i+=hop) {
    let power = 0;
    for (let j=0; j<hop; j++) power += pcm[i+j]**2;
    envelope.push(Math.sqrt(power/hop));
  }
  const first = envelope.findIndex((v,i)=>v>.03 && envelope[i+1]>.03 && envelope[i+2]>.03);
  if (first<0) throw Error("No clear syllable in test WAV");
  const begin = Math.max(0,first-3)*hop;
  let end = first+12;
  while (end<first+30 && envelope[end]>.01) end++;
  const clip = pcm.slice(begin, (end+1)*hop);
  if (clip.length<12*hop) throw Error("Test syllable too short");
  for (let i=0; i<hop; i++) clip[clip.length-1-i] *= i/hop;

  // Exact first threshold crossing of the same trailing RMS window used at
  // output. The injected signal itself needs no separate audio connection.
  let power = 0, onset = null;
  for (let i=0; i<clip.length; i++) {
    power += clip[i]**2 - (i>=size ? clip[i-size]**2 : 0);
    if (power >= threshold*threshold*size) { onset = i+1; break; }
  }
  if (onset===null) throw Error("No input onset");
  const positions = [];
  let cursor = 0;
  for (let i=0; i<count+warmup; i++) {
    positions.push(cursor);
    // Vary the phase against the converter's block size and browser callbacks.
    cursor += Math.round(rate*(.84 + (i*37%103)/1000));
  }
  const buffer = ctx.createBuffer(1, cursor, rate);
  for (const position of positions) buffer.copyToChannel(clip,0,position);

  // A zero-output audio-thread meter avoids event-loop gaps while the other
  // windows paint. Only aggregate power leaves the worklet. No PCM is saved.
  const meterSource = `
    class OutputPower extends AudioWorkletProcessor {
      constructor() {
        super();
        this.ring = new Float64Array(512);
        this.pos = this.sum = 0;
        this.active = true;
        this.port.onmessage = () => { this.active = false; };
      }
      process(inputs) {
        if (!this.active) return false;
        const input = inputs[0]?.[0];
        if (!input) return true;
        for (let i = 0; i < input.length; i++) {
          const p = input[i] * input[i];
          this.sum += p - this.ring[this.pos];
          this.ring[this.pos] = p;
          this.pos = (this.pos + 1) % this.ring.length;
        }
        this.port.postMessage([currentFrame + input.length, Math.sqrt(Math.max(0,this.sum) / this.ring.length)]);
        return true;
      }
    }
    registerProcessor("post-gain-power", OutputPower);
  `;
  const url = URL.createObjectURL(new Blob([meterSource], {type:"text/javascript"}));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }

  const issued = [];
  let sink, source, active;
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(dest, ...rest) {
    if (this instanceof AudioBufferSourceNode && (this!==source || dest!==sink))
      throw Error("Unexpected direct playback in latency test");
    if (this instanceof MediaStreamAudioSourceNode) {
      if (this.mediaStream!==sink?.stream) throw Error("Unexpected microphone");
      issued.at(-1).workletInputs++;
    }
    if (dest instanceof DynamicsCompressorNode) {
      if (!(this instanceof AudioWorkletNode)) throw Error("Unconverted audio at limiter");
      issued.at(-1).limiterInputs++;
    }
    // Preserve the rehearsal's existing raw microphone bypass guard.
    return connect.call(this,dest,...rest);
  };
  const virtual = async options => {
    if (!options.audio || options.video || sink?.stream.active)
      throw Error("Only one virtual audio input may be active");
    sink = ctx.createMediaStreamDestination();
    sink.channelCount = 1;
    issued.push({workletInputs:0, limiterInputs:0, stream:sink.stream});
    window.testTracks = sink.stream.getTracks();
    measurements.media.push("virtual-mic");
    return sink.stream;
  };
  navigator.mediaDevices.getUserMedia = virtual;

  function start() {
    const path = issued.at(-1);
    if (active || !sink?.stream.active || path.workletInputs!==1 || path.limiterInputs!==1)
      throw Error("Missing exclusive conversion route");
    const samples = [];
    const meter = new AudioWorkletNode(ctx,"post-gain-power",{numberOfOutputs:0,channelCount:1,channelCountMode:"explicit"});
    meter.port.onmessage = ({data:[frame,rms]}) => samples.push([ms(frame), Math.round(rms*1e7)/1e7]);
    monitor.connect(meter);
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(sink);
    const base = Math.ceil(ctx.currentTime*rate)+Math.round(.7*rate);
    active = {meter, samples, ended:false, markers:positions.map(p=>ms(base+p+onset))};
    source.onended = () => { if (active) active.ended = true; };
    source.start(base/rate);
    return Math.ceil(ms(cursor)+700);
  }

  function finish() {
    if (!active) return null;
    const {meter, samples, markers, ended} = active;
    monitor.disconnect(meter);
    meter.port.postMessage("stop");
    meter.port.onmessage = null;
    meter.port.close();
    source.onended = null;
    if (!ended) source.stop();
    source.disconnect();
    active = source = null;
    return {samples, markers, ended, state:ctx.state,
      baseLatencyMs:Number.isFinite(ctx.baseLatency) ? ctx.baseLatency*1000 : null,
      outputLatencyMs:Number.isFinite(ctx.outputLatency) ? ctx.outputLatency*1000 : null};
  }
  window.virtualMic = {
    start, finish,
    installed:()=>navigator.mediaDevices.getUserMedia===virtual,
    ended:()=>!!active?.ended,
    routes:()=>issued.map(({workletInputs,limiterInputs,stream})=>
      ({workletInputs,limiterInputs,active:stream.active}))
  };
  return {rate, meter:"post-gain-worklet", windowSamples:size, threshold, clipStartMs:ms(begin),
          clipDurationMs:ms(clip.length), inputOnsetMs:ms(onset)};
}
