const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { MODES, ACTIONS, SPEECH_KEYS, REACTIONS, mcShortcut, cueAllowed, isEditableTarget } = require("./mcKeys.cjs");
const { discoverTestFiles, runTests } = require("../../scripts/run-tests.cjs");

const press = (code, target) => mcShortcut({ shiftKey: true, code, target });

test("shortcuts reject malformed events and inherited action names", () => {
  for (const event of [null, undefined, true, 1, "KeyX", Symbol(), 1n, { shiftKey: true }]) {
    assert.equal(mcShortcut(event), null);
  }
  for (const code of [null, 1, Symbol(), ["KeyX"], "toString", "constructor", "valueOf", "__proto__", "hasOwnProperty"]) {
    assert.equal(press(code), null);
  }
});

test("shortcut metadata is frozen and each reaction owns its props", () => {
  for (const value of [MODES, ...MODES, ACTIONS, SPEECH_KEYS, REACTIONS, ...Object.values(REACTIONS)]) {
    assert.ok(Object.isFrozen(value));
  }
  for (const code of ["KeyO", "KeyL"]) {
    const { props } = press(code);
    const original = [...props];
    props.push("changed");
    assert.deepEqual(press(code).props, original);
  }
});

test("cue guards reject malformed commands and prevent fallback gestures without blocking panic", () => {
  const state = { avatar: { enabled: true }, director: {} };
  for (const cmd of [null, undefined, {}, { action: 1 }]) assert.equal(cueAllowed(state, cmd), false);
  assert.equal(cueAllowed(state, press("KeyO")), true);
  for (const mode of ["video", "human"]) {
    for (const director of [{ mode }, { mode, noRig: false }]) {
      assert.equal(cueAllowed({ ...state, director }, press("KeyO")), false);
      assert.equal(cueAllowed({ ...state, director }, press("KeyX")), true);
    }
  }
  assert.equal(cueAllowed(state, press("KeyW")), true);
  assert.equal(cueAllowed({ ...state, director: { pendingLive: true } }, press("KeyW")), false);
  const suppressed = { ...state, avatar: { enabled: true, suppressedByVideo: true } };
  for (const code of ["KeyW", "KeyO"]) assert.equal(cueAllowed(suppressed, press(code)), false);
});

test("editable inputs suppress shortcuts while non-text controls retain panic and takeover", () => {
  for (const type of ["", " TEXT ", "search", "EMAIL", "password", "url", "tel", "number",
    "date", "time", "datetime-local", "month", "week"]) {
    const target = { tagName: "input", type };
    assert.equal(isEditableTarget(target), true, type);
    assert.equal(press("KeyX", target), null);
  }
  for (const type of ["range", "checkbox", "radio", "button", "submit", "reset", "file", "color"]) {
    const target = { tagName: "INPUT", type };
    assert.equal(isEditableTarget(target), false, type);
    assert.equal(press("KeyX", target).action, "panic-hide");
    assert.equal(press("KeyM", target).action, "takeover");
  }
});

test("boolean editability takes precedence over synthetic contentEditable", () => {
  for (const contentEditable of ["", "true", "TRUE", "plaintext-only", "PlainText-Only"]) {
    assert.equal(isEditableTarget({ contentEditable }), true);
    assert.equal(isEditableTarget({ isContentEditable: false, contentEditable }), false);
  }
  assert.equal(isEditableTarget({ contentEditable: "false" }), false);
  assert.equal(isEditableTarget({ isContentEditable: true, contentEditable: "false" }), true);
});

test("animation timings are frozen positive finite seconds", () => {
  const config = require("./animationConfig.cjs");
  assert.ok(Object.isFrozen(config));
  assert.deepEqual(Reflect.ownKeys(config).sort(), ["fullScreenRainDuration", "roofBurstDuration"]);
  for (const seconds of Object.values(config)) assert.ok(Number.isFinite(seconds) && seconds > 0);
});

function workspace(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "product tests "));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  return rootDir;
}

function write(rootDir, file, source) {
  const dest = path.join(rootDir, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, source);
}

for (const includeTest of [false, true]) {
  test(`runner discovers and executes files ${includeTest ? "with" : "without"} test/`, t => {
    const rootDir = workspace(t);
    const files = [path.join("src", "lottery", "a.test.cjs"), path.join("src", "lottery", "z.test.cjs")];
    write(rootDir, "src/lottery/nested/ignored.test.cjs", "throw Error()");
    if (includeTest) {
      files.push(path.join("test", "basic.test.cjs"), path.join("test", "nested", "extra.test.cjs"));
      write(rootDir, "test/helper.cjs", "throw Error()");
    }
    for (const file of [...files].reverse()) {
      write(rootDir, file, `require("node:test")("marker", () =>
        require("node:fs").writeFileSync(__filename + ".ran", "ok"));`);
    }
    assert.deepEqual(discoverTestFiles(rootDir), files);
    // Start an independent test run outside the parent test worker's protocol.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const spawn = (exe, args, options) => {
      const result = spawnSync(exe, args, { ...options, env, stdio: "pipe", encoding: "utf8" });
      assert.equal(result.status, 0, String(result.error || result.stderr + result.stdout));
      return result;
    };
    assert.equal(runTests({ rootDir, spawn }), 0);
    for (const file of files) assert.equal(fs.readFileSync(path.join(rootDir, file + ".ran"), "utf8"), "ok");
  });
}

test("runner fails closed on empty discovery, spawn errors and missing status", t => {
  const rootDir = workspace(t);
  const error = t.mock.method(console, "error", () => {});
  try {
    assert.equal(runTests({ rootDir, spawn: assert.fail }), 1);
    assert.match(error.mock.calls[0].arguments[0], /No .*test/);
    write(rootDir, "src/lottery/a.test.cjs", "");
    const failure = new Error("spawn failed");
    assert.equal(runTests({ rootDir, spawn: () => ({ error: failure, status: 0 }) }), 1);
    assert.equal(error.mock.calls[1].arguments[0], failure);
    assert.equal(runTests({ rootDir, spawn: () => ({ status: null }) }), 1);
  } finally {
    error.mock.restore();
  }
});

test("runner forwards options before paths and propagates the child status", t => {
  const rootDir = workspace(t);
  const file = path.join("src", "lottery", "a.test.cjs");
  write(rootDir, file, "");
  const extraArgs = ["--test-name-pattern", "two words"];
  const spawn = (exe, args, options) => {
    assert.equal(exe, process.execPath);
    assert.deepEqual(args, ["--test", ...extraArgs, file]);
    assert.deepEqual(options, { cwd: rootDir, stdio: "inherit", windowsHide: true });
    return { status: 7 };
  };
  assert.equal(runTests({ rootDir, extraArgs, spawn }), 7);
});
