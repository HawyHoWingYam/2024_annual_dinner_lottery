const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mcShortcut, cueAllowed, MODES, ACTIONS, SPEECH_KEYS, REACTIONS } = require("./mcKeys.cjs");

const press = (code, overrides) => mcShortcut({ code, shiftKey:true, ...overrides });
const stage = { avatar:{enabled:true}, director:{mode:"manual"} };
const admin = { avatar:{enabled:true}, director:{mode:"auto", stage:{connected:true}, live:"off"} };

test("each mode, reaction and card gets one non-overlapping shortcut", () => {
  const keys = [...Object.keys(ACTIONS), ...Object.values(SPEECH_KEYS).map(k=>"Key"+k),
    ...Object.values(REACTIONS).map(r=>"Key"+r.key)];
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.length, 15);
  assert.deepEqual(MODES.map(([mode]) => mode), ["face", "upper", "full", "manual", "auto", "audio", "video", "human"]);
  for (const code of ["Digit9", "Numpad9", "KeyM", "KeyB"]) assert.equal(press(code), null);
  for (const [i,[mode]] of MODES.entries()) {
    for (const prefix of ["Digit","Numpad"]) assert.deepEqual(press(prefix+(i+1)),{action:"set-mode",mode});
  }
  for (const [code,action] of Object.entries(ACTIONS)) assert.deepEqual(press(code),{action});
  for (const [presetId,key] of Object.entries(SPEECH_KEYS)) {
    assert.deepEqual(press("Key"+key),{action:"speak-preset",presetId});
  }
  assert.deepEqual(press("KeyV"),{action:"speak-preset",presetId:"void_redraw"});
  assert.deepEqual(press("KeyO"),{action:"set-expression",expression:"happy",motionPreset:"photo",
    props:["arm_L_finger_heart","arm_R"]});
  assert.deepEqual(press("KeyN"),{action:"set-expression",expression:"focused",motionPreset:"name_nod",props:[]});
});

test("composition, typing, other modifiers and key repeats cannot send an MC command", () => {
  for (const code of ["KeyP","Digit1","KeyV","KeyC","KeyX","KeyN","KeyD"]) {
    for (const override of [{shiftKey:false},{ctrlKey:true},{altKey:true},{metaKey:true},{repeat:true},
      {isComposing:true},{keyCode:229},{defaultPrevented:true},{target:{isContentEditable:true}},
      ...["TEXTAREA","INPUT","SELECT"].map(tagName=>({target:{tagName}})),
      ...["text","search","email","password","url","tel","number"].map(type=>({target:{tagName:"INPUT",type}}))]) {
      assert.equal(press(code,override),null);
    }
  }
  for (const type of ["range","checkbox","radio","button","submit","reset","file","color"]) {
    assert.deepEqual(press("KeyX",{target:{tagName:"INPUT",type}}),{action:"panic-hide"});
    assert.deepEqual(press("KeyP",{target:{tagName:"INPUT",type}}),{action:"pause"});
  }
  for (const code of ["Space","ArrowRight","ArrowLeft","Escape","Enter","Digit0"]) assert.equal(press(code),null);
});

test("silent modes, panic, film and live conversion keep shortcuts within the current route", () => {
  const card = press("KeyW"), pose = press("KeyI");
  for (const s of [stage,admin]) {
    assert.ok(cueAllowed(s,card));
    assert.ok(cueAllowed(s,pose));
  }
  for (const s of [null,{...stage,avatar:{enabled:false}},{...stage,video:{active:true}},
    {...admin,videos:{active:{active:true}}},{...admin,director:{stage:{connected:false}}},
    ...["video","human"].map(mode=>({...stage,director:{noRig:true,mode}}))]) {
    assert.equal(cueAllowed(s,card),false);
    assert.equal(cueAllowed(s,pose),false);
    assert.ok(cueAllowed(s,press("KeyX")));
  }
  const mic = {...admin,director:{mode:"live",live:"on"}};
  assert.ok(!cueAllowed(mic,card) && cueAllowed(mic,pose));
  for (const s of [{...admin, director:{active:{kind:"name"}}}, {...stage, director:{readingName:true}}]) {
    assert.ok(cueAllowed(s,card)); // Queue it at the sentence boundary.
    assert.ok(!cueAllowed(s,pose));
    assert.ok(cueAllowed(s,press("KeyX")));
  }
  for (const mode of ["audio", "video", "human"]) {
    const s = {...stage,director:{mode,noRig:true}};
    assert.ok(cueAllowed(s,press("Digit4")) && cueAllowed(s,press("KeyX")));
  }
  const fallback = {...stage,director:{mode:"audio",noRig:true}};
  assert.ok(cueAllowed(fallback,card) && !cueAllowed(fallback,pose));
});
