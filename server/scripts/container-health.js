"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_TIMEOUT_MS = 4000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 4500;

function parseLoopbackBaseUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/" || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname.toLowerCase())) {
    throw new Error("Expected a loopback HTTP origin without credentials, path, query or fragment");
  }
  return url.origin;
}

function parsePort(rawPort = "18888") {
  if (typeof rawPort !== "string" || !/^\d{1,5}$/.test(rawPort) || +rawPort < 1 || +rawPort > 65535) {
    throw new Error("Invalid PORT (expected digits from 1 to 65535)");
  }
  return Number(rawPort);
}

function parseTimeoutMs(timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("Expected a timeout between 50 and 4500 ms");
  }
  return timeoutMs;
}

function assertWritableDirectory(dirPath, label) {
  if (typeof dirPath !== "string" || !dirPath || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(label + " must be a directory");
  }
  fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
}

async function check(baseUrl, dataDir, cacheDir, options = {}) {
  const origin = parseLoopbackBaseUrl(baseUrl);
  const timeoutMs = parseTimeoutMs(options.timeoutMs);
  assertWritableDirectory(dataDir, "dataDir");
  assertWritableDirectory(cacheDir, "cacheDir");

  // AbortSignal.timeout takes whole milliseconds. Share one deadline across all requests.
  const signal = AbortSignal.timeout(Math.floor(timeoutMs));
  async function request(route, type, method = "GET") {
    const response = await fetch(origin + route, { method, signal, redirect: "error" });
    if (response.status !== 200 || !response.headers.get("content-type")?.toLowerCase().includes(type)) {
      await response.body?.cancel();
      throw new Error("Expected HTTP 200 and " + type + " for " + route);
    }
    return response;
  }

  for (const [route, bundle] of [["/", "lottery.js"], ["/admin.html", "admin.js"]]) {
    const page = await request(route, "text/html");
    if (!(await page.text()).includes(bundle)) throw new Error("Missing client bundle " + bundle);
    await request("/" + bundle, "javascript", "HEAD");
  }
  const response = await request("/api/state?view=stage", "application/json");
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error("Invalid stage state JSON", { cause: error });
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload) || payload.healthOk !== true) {
    throw new Error("Lottery data not ready");
  }
}

if (require.main === module) {
  const port = parsePort(process.env.PORT || "18888");
  check("http://127.0.0.1:" + port,
    path.resolve(__dirname, "../data"), path.resolve(__dirname, "../cache"))
    .catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = {
  check, parseLoopbackBaseUrl, parsePort, parseTimeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS
};
