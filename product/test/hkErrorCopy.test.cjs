const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

function entry(name) {
  const source = readFileSync(join(__dirname, "..", "src", name, "index.js"), "utf8").replace(/\r\n/g, "\n");
  // Top-level functions and their closing braces start in column one.
  const functions = new Map();
  for (const match of source.matchAll(/^(?:async )?function (\w+)\(/gm)) {
    const end = source.indexOf("\n}", match.index);
    assert.notEqual(end, -1, match[1]);
    functions.set(match[1], source.slice(match.index, end + 2));
  }
  function load(names, globals) {
    const body = names.map(name => functions.get(name)).join("\n");
    return Function(...Object.keys(globals), `"use strict";\n${body}\nreturn {${names.join(",")}};`)(...Object.values(globals));
  }
  return { source, load };
}

const stage = entry("lottery");
const admin = entry("admin");

test("both entry points parse as ES modules", () => {
  for (const { source } of [stage, admin]) {
    execFileSync(process.execPath, ["--input-type=module", "--check"], { input: source });
  }
});

for (const error of [
  new Error("Request failed: /api/state?view=stage"),
  new TypeError("Failed to fetch"),
  new Error("Grand FT ticketNo:123")
]) {
  test("Stage keeps startup details in the console and allows retry: " + error.message, async () => {
    const logs = [];
    const message = {};
    let click;
    let reloads = 0;
    const button = {
      addEventListener(type, fn) {
        assert.equal(type, "click");
        click = fn;
      }
    };
    const shell = {
      querySelector(id) {
        if (id === "#connectionErrorMessage") return message;
        if (id === "#connectionReloadBtn") return button;
      }
    };
    const { initialize } = stage.load(["initialize"], {
      preloadWorkerSprites() { throw error; },
      console: { error: (...args) => logs.push(args) },
      document: { querySelector: selector => selector === ".app-shell" ? shell : null },
      window: { location: { reload() { reloads++; } } }
    });
    await initialize();
    assert.ok(logs.some(args => args.includes(error.message) || args.includes(error)));
    assert.match(shell.innerHTML, /class="panel-kicker">連線異常</);
    assert.match(shell.innerHTML, /id="connectionErrorMessage"/);
    assert.equal(message.textContent, "未能連接抽獎系統，請稍候或通知工作人員");
    assert.doesNotMatch(shell.innerHTML, /\/api\/state|Failed to fetch|Grand|FT|ticketNo|\bonclick\s*=/i);
    assert.match(shell.innerHTML, /<button class="primary-button" type="button" id="connectionReloadBtn">重新載入<\/button>/);
    assert.equal(reloads, 0);
    click();
    assert.equal(reloads, 1);
  });
}

const offline = "無法連線至伺服器";
const requestFunctions = ["formatAdminNetworkError", "apiRequest"];
const browserErrors = ["Failed to fetch", "NetworkError when attempting to fetch resource.", "Load failed"];

for (const [error, expected] of [
  ...browserErrors.map(msg => [new TypeError(msg), offline]),
  [new TypeError("fetch failed"), offline],
  [new TypeError("other"), offline],
  [new Error("Failed to fetch"), offline],
  [new Error("Network request failed"), offline],
  [new Error("  "), offline],
  [Object.assign(new Error("aborted"), { name: "AbortError" }), "連線已中斷，請重試"],
  [new SyntaxError("Unexpected token '<'"), "伺服器回應格式異常"],
  [new Error("自訂錯誤"), "自訂錯誤"]
]) {
  test("Admin formats rejected requests: " + error, async () => {
    const { formatAdminNetworkError, apiRequest } = admin.load(requestFunctions, {
      async fetch() { throw error; }
    });
    assert.equal(formatAdminNetworkError(error), expected);
    assert.equal((await apiRequest("/test")).networkError, expected);
  });
}

test("Admin timeout takes precedence over the abort error", async () => {
  let expire;
  const { apiRequest } = admin.load(requestFunctions, {
    setTimeout(fn) { expire = fn; },
    clearTimeout() {},
    async fetch(url, { signal }) {
      expire();
      signal.throwIfAborted();
    }
  });
  const result = await apiRequest("/test");
  assert.equal(result.timedOut, true);
  assert.equal(result.networkError, "伺服器回應逾時，請核對狀態後重試");
});

for (const msg of browserErrors) {
  test("Admin state and CSV validation show localized errors: " + msg, async () => {
    const ui = {};
    const toasts = [];
    const { fetchAdminState, handleValidateCsv } = admin.load([...requestFunctions, "fetchAdminState", "handleValidateCsv"], {
      ui,
      async fetch() { throw new TypeError(msg); },
      updateSyncPill() {},
      renderAlertBanners() {},
      updateActiveCsvCardHighlight() {},
      renderCsvValidationPanel() {},
      showToast(text) { toasts.push(text); }
    });
    assert.equal(await fetchAdminState({ showToastOnSuccess: true }), false);
    assert.equal(ui.connectionError, offline);
    await handleValidateCsv("employees", "test.csv", "name");
    assert.equal(ui.csvPreview.result.error, "無法連線至伺服器進行檢核：" + offline);
    assert.deepEqual(toasts, ["同步失敗：" + offline, "CSV 檢核連線失敗：" + offline]);
  });
}

test("HK wording preserves the audio warning used by e2e/stage_cases.py", () => {
  assert.doesNotMatch(stage.source, /CONNECTION ERROR|\bonclick\s*=/i);
  assert.doesNotMatch(admin.source, /網路|點選/);
  assert.match(admin.source, /建議先點擊「匯出稽核 CSV \/ Excel」/);
  assert.match(admin.source, /網絡錯誤，影片上傳中斷/);
  for (const suffix of ["即時狀態總覽", "切換操作", "則保持無分級顯示", "底層畫面", "正顯示", "頒獎進行中", "位於抽獎舞台", "顯示中", "切至頒獎"]) {
    assert.ok(admin.source.includes("大屏幕" + suffix), suffix);
  }
  assert.equal(admin.source.match(/螢幕/g)?.length, 1);
  assert.match(admin.source, /🔇 大螢幕尚未解鎖聲音（自動降級為靜音起播）/);
});
