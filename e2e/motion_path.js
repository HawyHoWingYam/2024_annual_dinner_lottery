// Served only by motion_path.py inside its temporary Playwright context.
// The real stage worker owns the VideoFrame and calls the unmodified step().
// Only the three model objects installed by prepareModels are synthetic.
const point = (x, y) => ({x, y, z: 0, visibility: 1});

function frameDims(input) {
  return [input?.displayWidth || input?.videoWidth || input?.width || 1280,
          input?.displayHeight || input?.videoHeight || input?.height || 720];
}

export function buildPoseLandmarks(pulseName, frameW = 1280, frameH = 720) {
  const is = (...names) => names.includes(pulseName);
  // Studio normalizes vertical motion by the shoulder span in pixels.
  const spanPx = .20 * Math.min(frameW, frameH);
  const ux = spanPx / frameW, uy = spanPx / frameH;
  const baseShY = .56, baseAnkleY = .94;
  const shY = baseShY - (is('rise') ? .40 * uy : 0);
  const noseY = shY - .72 * uy;
  const liftL = is('armL', 'maskedL', 'limbs', 'return');
  const liftR = is('armR', 'limbs');
  const armLift = 1.30 * uy, ankleLift = .40 * uy;
  const pts = Array.from({length: 33}, () => point(.5, noseY));
  pts[2] = point(.5 + .10 * ux, noseY - .10 * uy);
  pts[5] = point(.5 - .10 * ux, noseY - .10 * uy);
  pts[7] = point(.5 + .20 * ux, noseY);
  pts[8] = point(.5 - .20 * ux, noseY);
  pts[11] = point(.5 + .50 * ux, shY);
  pts[12] = point(.5 - .50 * ux, shY);
  pts[15] = point(.5 + .90 * ux, shY - (liftR ? armLift : 0));
  pts[16] = point(.5 - .90 * ux, shY - (liftL ? armLift : 0));
  pts[23] = point(.5 + .25 * ux, shY + 1.30 * uy);
  pts[24] = point(.5 - .25 * ux, shY + 1.30 * uy);
  pts[27] = point(.5 + .25 * ux, baseAnkleY - (is('stepR', 'feet', 'limbs') ? ankleLift : 0));
  pts[28] = point(.5 - .25 * ux, baseAnkleY - (is('stepL', 'feet', 'limbs', 'return') ? ankleLift : 0));
  return pts;
}

export function buildHandLandmarks(pulseName, frameW = 1280, frameH = 720) {
  const pose = buildPoseLandmarks(pulseName, frameW, frameH);
  const sides = pulseName === 'blank' ? [] : ['noL', 'maskedL', 'armR'].includes(pulseName)
    ? ['Right'] : pulseName === 'armL' ? ['Left'] : ['Left', 'Right'];
  return {
    handedness: sides.map(categoryName => [{categoryName, score: 1}]),
    landmarks: sides.map(side => Array.from({length: 21}, () => ({...pose[side === 'Left' ? 16 : 15]}))),
  };
}

export function installModels(Tracker) {
  let pulse = {id: 0, name: 'rest'}, reported = -1;
  self.addEventListener('message', e => {
    if (e.data?.type === 'test-motion-input') pulse = e.data.pulse;
  }, true);
  const blank = () => pulse.name === 'blank';
  const is = (...names) => names.includes(pulse.name);
  // Labels denote the character's anatomical side. In the mirrored view
  // L is screen-right: raw right blendshapes, wrist 16 and ankle 28.
  function face() {
    if (blank()) return {faceLandmarks: []};
    const theta = (is('yawPos') ? -14 : is('yawNeg') ? 14 : 0) * Math.PI / 180;
    const s = Math.sin(theta), c = Math.cos(theta);
    const blend = {
      eyeBlinkRight: +is('blinkL', 'return'), eyeBlinkLeft: +is('blinkR'),
      jawOpen: +is('limbs', 'feet', 'return'),
    };
    return {
      faceLandmarks: [[point(.5, .5)]],
      facialTransformationMatrixes: [{data: [c,0,s,0, 0,1,0,0, -s,0,c,0, 0,0,0,1]}],
      faceBlendshapes: [{categories: Object.entries(blend).map(([categoryName, score]) => ({categoryName, score}))}],
    };
  }
  function pose(input) {
    return {landmarks: blank() ? [] : [buildPoseLandmarks(pulse.name, ...frameDims(input))]};
  }
  function hands(input) {
    return buildHandLandmarks(pulse.name, ...frameDims(input));
  }
  Tracker.prototype.prepareModels = async function(_session, options = {}) {
    const detector = this.detector;
    const reportedBy = { face: -1, hand: -1, pose: -1 };
    const delegate = 'synthetic';
    const model = (which, method, produce) => ({
      close() {},
      [method](input) {
        const result = produce(input);
        if (reportedBy[which] !== pulse.id) {
          reportedBy[which] = pulse.id;
          // Separate clocks share an epoch. No synthetic tracking result is
          // posted here. The real worker sends its own filtered measurements.
          self.postMessage({type:'test-motion-sampled', synthetic:true, delegateSource:delegate, id:pulse.id, detector:which,
            at:performance.timeOrigin + performance.now()});
        }
        return result;
      },
    });
    if (!detector) {
      if (!this.faceLandmarker) {
        this.faceLandmarker = model('face', 'detectForVideo', face);
        if (this.delegates) this.delegates.face = delegate;
      }
      if (!options?.faceOnly) {
        if (!this.gestureRecognizer) {
          this.gestureRecognizer = model('hand', 'recognizeForVideo', hands);
          if (this.delegates) this.delegates.hand = delegate;
        }
        if (!this.poseLandmarker) {
          this.poseLandmarker = model('pose', 'detectForVideo', pose);
          if (this.delegates) this.delegates.pose = delegate;
        }
      }
    } else if (detector === 'face') {
      this.faceLandmarker = model('face', 'detectForVideo', face);
      if (this.delegates) this.delegates.face = delegate;
    } else if (detector === 'hand') {
      this.gestureRecognizer = model('hand', 'recognizeForVideo', hands);
      if (this.delegates) this.delegates.hand = delegate;
    } else if (detector === 'pose') {
      this.poseLandmarker = model('pose', 'detectForVideo', pose);
      if (this.delegates) this.delegates.pose = delegate;
    } else throw Error('Unexpected detector worker: ' + detector);
  };
}

export async function observe() {
  if (window.motionPath || captureLog.length) throw Error('Start with the synthetic camera closed');
  const workers = new Set(), marks = [], samples = [], frames = [], configurations = [];
  const initial = {id:0, name:'rest', at:performance.now()};
  const pulses = [initial];
  const send = (worker, pulse) => worker.postMessage({type:'test-motion-input', pulse});
  const native = window.Worker;
  window.Worker = new Proxy(native, {construct(ctor, args) {
    const entry = new URL(args[0], location.href);
    if (entry.origin !== location.origin || entry.pathname !== '/src/engine/stageInference.worker.ts')
      return Reflect.construct(ctor, args);
    if (args[1]?.type !== 'module') throw Error('Expected module worker');
    const wrapper = new URL(import.meta.url);
    wrapper.searchParams.set('entry', entry.href);
    const worker = Reflect.construct(ctor, [wrapper, args[1]]);
    workers.add(worker);
    let current = -1;
    worker.addEventListener('message', ({data}) => {
      if (data.type === 'test-motion-sampled') {
        current = data.id;
        marks.push({synthetic:true, delegateSource:data.delegateSource, id:current, detector:data.detector, at:data.at-performance.timeOrigin});
      }
      if (data.type === 'result' && data.measurements) {
        const m = data.measurements;
        const detectors = m.detector && m.detector !== 'all'
          ? [m.detector]
          : [
              ...(m.face != null ? ['face'] : []),
              ...(m.hands != null ? ['hand'] : []),
              ...(m.pose != null ? ['pose'] : [])
            ];
        const received = performance.now();
        for (const det of detectors) {
          samples.push({synthetic:true, delegateSource:"synthetic", id:current, detector:det, at:data.at, received,
            face:m.face, pose:m.pose, hands:m.hands, guided:m.focused===true,
            armL:m.params.ParamArmL, armR:m.params.ParamArmR, legL:m.params.ParamLegL, legR:m.params.ParamLegR});
        }
      }
    });
    const post = worker.postMessage, terminate = worker.terminate;
    worker.postMessage = function(data, ...args) {
      if (data.type === 'configure') {
        const {mirror, poseMode, enablePoseTracking, enableHandTracking} = data.config;
        configurations.push({mirror, poseMode, enablePoseTracking, enableHandTracking});
      }
      return post.call(this, data, ...args);
    };
    worker.terminate = function() {
      workers.delete(worker);
      return terminate.call(this);
    };
    send(worker, pulses.at(-1));
    return worker;
  }});

  const path = '/src/engine/webglRenderer.ts';
  const asset = performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname===path);
  const {Live2DWebGLRenderer} = await import(asset?.name || new URL(path, location.href).href);
  const proto = Live2DWebGLRenderer.prototype, render = proto.render;
  const round = v => Math.round(v*1000)/1000;
  function mesh(part) {
    const a = part.deformedPositions, i = a.length-2;
    let x = 0, y = 0;
    for (let n=0;n<a.length;n+=2) { x+=a[n]; y+=a[n+1]; }
    return {x:round(2*x/a.length), y:round(2*y/a.length),
      angle:round(Math.atan2(a[i+1]-a[1],a[i]-a[0])*180/Math.PI),
      opacity:part.meta.visible ? round(part.liveOpacity) : 0};
  }
  proto.render = function(p, options) {
    const result = render.call(this,p,options);
    if (!this.contextLost && this.parts.length) {
      const at = performance.now();
      const parts = this.partMap;
      frames.push({at, id:pulses.at(-1).id, yaw:round(p.ParamAngleX), mouth:round(p.ParamMouthOpenY),
        body:round(p.ParamBodyY), armL:round(p.ParamArmL), armR:round(p.ParamArmR),
        legL:round(p.ParamLegL), legR:round(p.ParamLegR), eyeL:round(p.ParamEyeLOpen), eyeR:round(p.ParamEyeROpen),
        left:mesh(parts.get('arm_L')), right:mesh(parts.get('arm_R')),
        footL:mesh(parts.get('shoe_L')), footR:mesh(parts.get('shoe_R')),
        whiteL:mesh(parts.get('eye_L_sclera')), whiteR:mesh(parts.get('eye_R_sclera'))});
    }
    return result;
  };
  const trigger = name => {
    const pulse = {id:pulses.length, name, at:performance.now()};
    pulses.push(pulse);
    for (const worker of workers) send(worker,pulse);
    return pulse.id;
  };
  const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
  window.motionPath = {
    trigger, frames, pulses, samples, configurations, marks,
    async run(mode, names, rounds) {
      trigger('rest');
      await wait(700);
      for (let n=0;n<rounds;n++) for (const name of names) {
        if (name === 'maskedL') { trigger('noL'); await wait(400); }
        const id = trigger(name);
        Object.assign(pulses[id], {mode, round:n+1});
        await wait(700);
        trigger(name === 'maskedL' ? 'noL' : 'rest');
        await wait(600);
        if (name === 'maskedL') { trigger('rest'); await wait(400); }
      }
    },
    finish() {
      proto.render = render;
      window.Worker = native;
      return {frames,pulses,samples,configurations,marks};
    },
  };
}
