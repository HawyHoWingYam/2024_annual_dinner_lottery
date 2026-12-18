const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("SEC-F2 server does not register the URL-encoded parser", () => {
  const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  assert.doesNotMatch(source, /\bbodyParser\s*\.\s*urlencoded\s*\(/);
});

test("standalone server", async t => {
  const { createApp } = require("./server");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "standalone-headers-"));
  const dataDir = path.join(root, "data");
  const staticDir = path.join(root, "static");
  const cacheDir = path.join(root, "cache");
  let app, server;
  try {
    for (const dir of [dataDir, staticDir, cacheDir]) fs.mkdirSync(dir);
    for (const name of ["participants.csv", "prizes.csv", "pool_quotas.csv", "awards.csv"]) {
      fs.copyFileSync(path.join(__dirname, "data", name), path.join(dataDir, name));
    }
    for (const name of ["index.html", "admin.html", "app.js"]) {
      fs.writeFileSync(path.join(staticDir, name), name);
    }
    const media = ["img/sample.png", "videos/sample.mp4"];
    for (const name of media) {
      const file = path.join(dataDir, name);
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, name);
    }

    app = createApp({ dataDir, staticDir, cacheDir, watchFiles: false });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    async function get(route, expected) {
      const res = await fetch(base + route);
      assert.equal(res.status, 200, route);
      assert.equal(await res.text(), expected, route);
      assert.equal(res.headers.has("x-powered-by"), false, route);
      return res.headers;
    }

    await t.test("SEC-F1 protects HTML and serves JavaScript", async () => {
      for (const route of ["/", "/index.html", "/admin.html"]) {
        const headers = await get(route, route.slice(1) || "index.html");
        assert.equal(headers.get("x-content-type-options"), "nosniff", route);
        assert.equal(headers.get("referrer-policy"), "no-referrer", route);
        assert.equal(headers.get("x-frame-options"), "SAMEORIGIN", route);
      }
      await get("/app.js", "app.js");
    });

    await t.test("SEC-F1 prevents MIME sniffing for images and videos", async () => {
      for (const name of media) {
        const headers = await get("/server/data/" + name, name);
        assert.equal(headers.get("x-content-type-options"), "nosniff", name);
      }
    });

    await t.test("SEC-F2 rejects form submissions and parses JSON prize selections", async () => {
      const select = (type, body) => fetch(base + "/api/admin/select-prize", {
        method: "POST", headers: { "Content-Type": type }, body
      });
      const form = await select("application/x-www-form-urlencoded", "prizeId=P01");
      assert.equal(form.status, 415);
      assert.equal(form.headers.get("x-content-type-options"), "nosniff");
      assert.equal((await form.json()).code, "UNSUPPORTED_MEDIA_TYPE");

      const json = await select("application/json", JSON.stringify({ prizeId: "P01" }));
      assert.equal(json.status, 200);
      assert.equal((await json.json()).state.selectedPrizeId, "P01");
    });
  } finally {
    if (app) await app.closeWatcher();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
