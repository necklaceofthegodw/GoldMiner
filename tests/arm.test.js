import { test } from "node:test";
import assert from "node:assert/strict";
import { createArmHandler } from "../api/arm.js";
import { readChoiceHttpConfig, isChoiceHttpConfigured } from "../src/game/choiceHttpConfig.js";

// Test-only addresses; real arm addresses come from the portal launch.
const ALICE = "http://arm-alice.test:8000/api/v1/data";
const BOB = "http://arm-bob.test:8000/api/v1/data";
const quietLog = { error() {}, warn() {} };

function response() {
  return { headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(body) { this.body = body; } };
}
function upstream(status, text = "") {
  return { status, text: async () => text };
}
function decision(armEndpoint, bit = 1) {
  return {
    url: `/api/arm?armEndpoint=${encodeURIComponent(armEndpoint)}`, method: "POST",
    headers: { "x-game-id": "goldminer", "x-player-id": "portal-player" },
    body: JSON.stringify({ bit, timestamp_generation: "2026-11-12T10:00:00.000Z", metadata: { game_time: 1 } }),
  };
}

test("portal body selects a server relay without exposing a key", () => {
  const launch = { playerId: "p", armEndpoint: BOB };
  const config = readChoiceHttpConfig({ location: new URL("https://game.example/"), launch });
  assert.equal(config.endpoint, `https://game.example/api/arm?armEndpoint=${encodeURIComponent(BOB)}`);
  assert.equal(config.playerId, "p");
  assert.equal(config.gameId, "goldminer");
  assert.equal(config.apiKey, "");
});

test("relay launches need portal identity but no browser API key", (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: new URL("https://game.example/"), configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else delete globalThis.location;
  });
  const config = readChoiceHttpConfig({ location: new URL("https://game.example/"), launch: { playerId: "participant", armEndpoint: ALICE } });
  assert.equal(config.apiKey, "");
  assert.equal(isChoiceHttpConfigured(config), true);
  assert.equal(isChoiceHttpConfigured({ ...config, playerId: "" }), false);
  assert.equal(isChoiceHttpConfigured({ ...config, endpoint: "https://other.example/api/arm?arm=alice" }), false);
});

test("relay sends to whatever arm the portal gave, with the one server key", async () => {
  for (const arm of [ALICE, BOB, "https://any-other-arm.example/api/v1/data"]) {
    let calls = 0;
    const handler = createArmHandler(async (url, options) => {
      calls++;
      assert.equal(url, arm);
      assert.equal(options.headers["x-api-key"], "game-key");
      assert.equal(options.headers["x-game-id"], "goldminer");
      assert.equal(options.headers["x-player-id"], "portal-player");
      assert.equal(JSON.parse(options.body).bit, 1);
      return upstream(200, '{"status":"Used in experiment"}');
    }, { ARM_API_KEY: "  game-key  " }, quietLog);
    const res = response();
    await handler(decision(arm), res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls, 1);
  }
});

test("a browser-supplied X-API-Key is never forwarded; only the server key is", async () => {
  const handler = createArmHandler(async (_url, options) => {
    assert.equal(options.headers["x-api-key"], "game-key");
    return upstream(200);
  }, { ARM_API_KEY: "game-key" }, quietLog);
  const req = decision(ALICE);
  req.headers["x-api-key"] = "from-browser";
  const res = response();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
});

test("missing ARM_API_KEY: 503 and the arm is not contacted", async () => {
  const errors = [];
  for (const env of [{}, { ARM_API_KEY: "   " }]) {
    const handler = createArmHandler(() => assert.fail("No upstream call expected"), env, { error: (m) => errors.push(m), warn() {} });
    const res = response();
    await handler(decision(ALICE), res);
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /ARM_API_KEY/);
  }
  assert.equal(errors.length, 2);
});

test("arm status and its error detail are passed on and logged, without retry", async () => {
  for (const [status, detail] of [[401, '{"detail":"Invalid API key"}'], [429, '{"detail":"full"}'], [503, ""]]) {
    let calls = 0;
    const warnings = [];
    const handler = createArmHandler(async () => { calls++; return upstream(status, detail); },
      { ARM_API_KEY: "game-key" }, { error() {}, warn: (m) => warnings.push(m) });
    const res = response();
    await handler(decision(BOB), res);
    assert.equal(res.statusCode, status);
    assert.equal(res.body, detail || undefined);
    assert.equal(calls, 1);
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0].includes("game-key"), "the key must never be logged");
  }
});

test("health uses the portal arm address and needs no key", async () => {
  const handler = createArmHandler(async (url, options) => {
    assert.equal(url, ALICE.replace(/\/data$/, "/health"));
    assert.equal(Object.hasOwn(options.headers, "x-api-key"), false);
    return upstream(200, "ok");
  }, {}, quietLog);
  const res = response();
  await handler({ url: `/?armEndpoint=${encodeURIComponent(ALICE)}&resource=health`, method: "GET" }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, "ok");
});

test("invalid targets, methods, headers and bodies never contact the arm", async () => {
  const noFetch = createArmHandler(() => assert.fail("No upstream call expected"), { ARM_API_KEY: "game-key" }, quietLog);
  const enc = encodeURIComponent;
  const cases = [
    ["/?arm=alice", "POST", {}, undefined, 400],
    [`/?armEndpoint=${enc("ftp://arm.test/data")}`, "POST", {}, undefined, 400],
    [`/?armEndpoint=${enc("http://user:pw@arm.test/data")}`, "POST", {}, undefined, 400],
    [`/?armEndpoint=${enc("not a url")}`, "POST", {}, undefined, 400],
    [`/?armEndpoint=${enc(ALICE)}`, "GET", {}, undefined, 405],
    [`/?armEndpoint=${enc(ALICE)}`, "POST", {}, '{"bit":1}', 400],
    [`/?armEndpoint=${enc(ALICE)}`, "POST", { "x-game-id": "goldminer", "x-player-id": "p" }, '{"bit":2}', 400],
    [`/?armEndpoint=${enc(ALICE)}`, "POST", { "x-game-id": "goldminer", "x-player-id": "p" }, "{bad", 400],
    [`/?armEndpoint=${enc("http://arm.test/other")}&resource=health`, "GET", {}, undefined, 400],
  ];
  for (const [url, method, headers, body, expected] of cases) {
    const res = response();
    await noFetch({ url, method, headers, body }, res);
    assert.equal(res.statusCode, expected, `${method} ${url}`);
  }
});

test("network failure answers 502", async () => {
  const handler = createArmHandler(async () => { throw new Error("ECONNREFUSED"); }, { ARM_API_KEY: "game-key" }, quietLog);
  const res = response();
  await handler(decision(ALICE), res);
  assert.equal(res.statusCode, 502);
});

test("502 says why the arm could not be reached (log and answer)", async () => {
  const failures = [
    [Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8000"), { code: "ECONNREFUSED" }) }),
      "http://localhost:8000/Data", /ECONNREFUSED 127\.0\.0\.1:8000 \(connection refused.*points at the game server itself/],
    [Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ETIMEDOUT 10.0.0.5:8002"), { code: "ETIMEDOUT" }) }),
      ALICE, /ETIMEDOUT 10\.0\.0\.5:8002 \(connection timed out/],
    [Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") }), ALICE, /redirect - check the armEndpoint path/],
    [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), ALICE, /no answer within 4 s/],
  ];
  for (const [error, endpoint, expected] of failures) {
    const logged = [];
    const handler = createArmHandler(async () => { throw error; }, { ARM_API_KEY: "game-key" }, { error() {}, warn: (line) => logged.push(line) });
    const res = response();
    await handler(decision(endpoint), res);
    assert.equal(res.statusCode, 502);
    assert.match(res.body, expected);
    assert.match(res.body, /^Arm request failed \(http/);
    assert.match(logged[0], expected);
    assert.ok(!res.body.includes("game-key") && !logged[0].includes("game-key"));
  }
});

test("relay endpoint and check follow the app base path", (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const location = new URL("https://host.example/game/goldminer/");
  Object.defineProperty(globalThis, "location", { value: location, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else delete globalThis.location;
  });
  const base = "/game/goldminer/";
  const config = readChoiceHttpConfig({ location, base, launch: { playerId: "p", armEndpoint: ALICE } });
  assert.equal(config.endpoint, `https://host.example/game/goldminer/api/arm?armEndpoint=${encodeURIComponent(ALICE)}`);
  assert.equal(isChoiceHttpConfigured(config, base), true);
  assert.equal(isChoiceHttpConfigured(config, "/"), false);
});
