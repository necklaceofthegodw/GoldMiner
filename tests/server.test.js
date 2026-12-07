import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkBuild, createApp, createGoldMinerServer, loadEnv, parseEnvFile } from "../api/_productionServer.js";

const quiet = { info() {}, warn() {}, error() {} };

function makeApp(t, builtBase = "/game/goldminer/") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "goldminer-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "dist", "assets", "icons"), { recursive: true });
  writeFileSync(path.join(dir, "dist", "index.html"),
    `<script type="module" src="${builtBase}assets/index-C8dUz_az.js"></script><link rel="manifest" href="${builtBase}manifest.webmanifest">`);
  writeFileSync(path.join(dir, "dist", "assets", "index-C8dUz_az.js"), `var ne=\`${builtBase}\`;console.log(ne);`);
  writeFileSync(path.join(dir, "dist", "assets", "icons", "gold.png"), "PNG");
  writeFileSync(path.join(dir, "dist", "manifest.webmanifest"), '{"start_url":"./"}');
  writeFileSync(path.join(dir, "dist", ".base-path"), builtBase);
  return dir;
}

async function start(t, appDir, env = {}) {
  const { server, base, rewriteFrom } = await createGoldMinerServer({ appDir, env, logger: quiet });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const get = (pathname, init = {}) => fetch(url + pathname, { redirect: "manual", ...init });
  return { base, rewriteFrom, get };
}

test(".env parsing and precedence match Vite (real environment wins)", (t) => {
  assert.deepEqual(parseEnvFile("# c\nA=1\nexport B = 'two words'\nC=\"x\\ny\"\nD=value # comment\n\nbad line\nE="),
    { A: "1", B: "two words", C: "x\ny", D: "value", E: "" });
  const dir = mkdtempSync(path.join(os.tmpdir(), "goldminer-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, ".env"), "﻿BASE_PATH=/a\nARM_API_KEY=file\nX=1");
  writeFileSync(path.join(dir, ".env.production"), "BASE_PATH=/b");
  assert.deepEqual(loadEnv(dir, "production", { ARM_API_KEY: "real" }), { BASE_PATH: "/b", ARM_API_KEY: "real", X: "1" });
});

test("serves the build under the prefix, with SPA fallback, redirects and cache headers", async (t) => {
  const s = await start(t, makeApp(t));
  let res = await s.get("/");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/game/goldminer/");
  res = await s.get("/game/goldminer");
  assert.equal(res.status, 302);
  res = await s.get("/game/goldminer/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/html/);
  assert.match(await res.text(), /\/game\/goldminer\/assets\/index-C8dUz_az\.js/);
  res = await s.get("/game/goldminer/assets/index-C8dUz_az.js");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/javascript/);
  assert.match(res.headers.get("cache-control"), /immutable/);
  const etag = res.headers.get("etag");
  res = await s.get("/game/goldminer/assets/index-C8dUz_az.js", { headers: { "if-none-match": etag } });
  assert.equal(res.status, 304);
  res = await s.get("/game/goldminer/assets/icons/gold.png");
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("cache-control"), "no-cache");
  res = await s.get("/game/goldminer/manifest.webmanifest");
  assert.match(res.headers.get("content-type"), /manifest\+json/);
  res = await s.get("/game/goldminer/some/page", { headers: { accept: "text/html" } });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /index-C8dUz_az/);
  res = await s.get("/game/goldminer/missing.js");
  assert.equal(res.status, 404);
  res = await s.get("/other/");
  assert.equal(res.status, 404);
  res = await s.get("/game/goldminer/", { method: "HEAD" });
  assert.equal(res.status, 200);
});

test("dotfiles and paths outside dist are never served", async (t) => {
  const dir = makeApp(t);
  writeFileSync(path.join(dir, ".env"), "ARM_API_KEY=secret-value");
  const s = await start(t, dir);
  for (const pathname of ["/game/goldminer/.base-path", "/game/goldminer/%2e%2e/.env", "/game/goldminer/..%2f.env", "/game/goldminer/%2e%2e/server.mjs"]) {
    const res = await s.get(pathname);
    const body = await res.text();
    assert.ok(!body.includes("secret-value"), pathname);
    assert.ok(!body.startsWith("/game/goldminer/"), pathname); // .base-path content
  }
});

test("API routes work without Vite: launch, arm relay, decision log", async (t) => {
  const dir = makeApp(t);
  const s = await start(t, dir);
  let res = await s.get("/game/goldminer/api/launch", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      playerId: "p", armEndpoint: "http://arm.test/api/v1/data", returnEndpoint: "https://portal.test/r",
      startAt: "2026-12-05T10:00:00Z", endAt: "2026-12-05T11:00:00Z",
    }),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /sessionStorage\.setItem/);
  res = await s.get("/game/goldminer/api/arm?armEndpoint=http%3A%2F%2Farm.test%2Fapi%2Fv1%2Fdata", {
    method: "POST", headers: { "x-game-id": "goldminer", "x-player-id": "p" }, body: '{"bit":1}',
  });
  assert.equal(res.status, 503); // No ARM_API_KEY in this test - the arm is not contacted.
  res = await s.get("/game/goldminer/api/decision-log", { method: "POST", body: '{"entries":[{"elapsedMs":2500,"decision":1}]}' });
  assert.equal(res.status, 204);
  assert.equal(readFileSync(path.join(dir, "logs", "decisions.csv"), "utf8"), "czas_zdarzenia_s,decyzja\n2.5,1\n");
  res = await s.get("/game/goldminer/api/decision-log-csv");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/csv/);
});

test("arm relay passes the request through with the server key", async (t) => {
  const dir = makeApp(t);
  const calls = [];
  const { server } = await createGoldMinerServer({
    appDir: dir, env: { ARM_API_KEY: "game-key" }, logger: quiet,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { status: 200, text: async () => "ok" }; },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/game/goldminer/api/arm?armEndpoint=${encodeURIComponent("http://arm.test/api/v1/data")}`, {
    method: "POST", headers: { "x-game-id": "goldminer", "x-player-id": "p" }, body: '{"bit":0}',
  });
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, "http://arm.test/api/v1/data");
  assert.equal(calls[0].init.headers["x-api-key"], "game-key");
});

test("a different BASE_PATH is adapted at startup without a rebuild", async (t) => {
  const s = await start(t, makeApp(t), { BASE_PATH: "/lab/gm" });
  assert.equal(s.base, "/lab/gm/");
  assert.equal(s.rewriteFrom, "/game/goldminer/");
  let res = await s.get("/lab/gm/");
  assert.match(await res.text(), /src="\/lab\/gm\/assets\/index-C8dUz_az\.js"/);
  res = await s.get("/lab/gm/assets/index-C8dUz_az.js");
  const body = await res.text();
  assert.equal(body, "var ne=`/lab/gm/`;console.log(ne);");
  assert.equal(Number(res.headers.get("content-length")), Buffer.byteLength(body));
  res = await s.get("/game/goldminer/");
  assert.equal(res.status, 404);
});

test("stripping proxy: requests without the prefix reach files and API", async (t) => {
  const s = await start(t, makeApp(t), { BASE_PATH_STRIPPED: "true" });
  assert.equal((await s.get("/")).status, 200);
  assert.equal((await s.get("/assets/index-C8dUz_az.js")).status, 200);
  assert.equal((await s.get("/api/decision-log-csv")).status, 200);
  assert.equal((await s.get("/game/goldminer/assets/index-C8dUz_az.js")).status, 200);
});

test("missing or unusable builds fail with a clear message", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "goldminer-nobuild-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => checkBuild(path.join(dir, "dist"), "/game/goldminer/"), /No build found/);
  const rootBuild = makeApp(t, "/");
  assert.throws(() => checkBuild(path.join(rootBuild, "dist"), "/game/goldminer/"), /cannot be moved/);
  assert.equal(checkBuild(path.join(rootBuild, "dist"), "/").rewriteFrom, null);
  const old = makeApp(t);
  rmSync(path.join(old, "dist", ".base-path"));
  assert.throws(() => checkBuild(path.join(old, "dist"), "/game/goldminer/"), /too old/);
});

test("router mount semantics match connect", async () => {
  const app = createApp();
  const seen = [];
  app.use((req, _res, next) => { req.url = `/p${req.url}`; next(); });
  app.use("/p/api/decision-log", (req, _res, next) => { seen.push(["log", req.url]); next(); });
  app.use("/p/api/decision-log-csv", (req, res) => { seen.push(["csv", req.url, req.originalUrl]); res.end(); });
  await new Promise((resolve) => app({ url: "/api/decision-log-csv?x=1" }, { end: resolve }, resolve));
  assert.deepEqual(seen, [["csv", "/?x=1", "/api/decision-log-csv?x=1"]]);
});
