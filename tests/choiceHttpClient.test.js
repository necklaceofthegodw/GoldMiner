import assert from "node:assert/strict";
import { test } from "node:test";
import { CHOICE_OUTBOX_PREFIX, ChoiceHttpClient } from "../src/game/choiceHttpClient.js";
import { isChoiceHttpConfigured, readChoiceHttpConfig } from "../src/game/choiceHttpConfig.js";

const config = {
  endpoint: "https://arm.example/custom/arm/",
  gameId: "goldminer", playerId: "portal-player", apiKey: "test-only-secret",
};
const session = "37b948a6-607f-4260-8333-46577275e847";
const generatedAt = "2026-10-08T16:20:15.123Z";
const choice = { decision: 1, elapsedMs: 42500, timestampGeneration: generatedAt };

class MemoryStorage {
  values = new Map();
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index] ?? null; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

async function settle() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function fixture(t, { storage = new MemoryStorage(), response = async () => ({ status: 204 }), configuration = config } = {}) {
  let time = Date.parse(generatedAt);
  let nextTimer = 0;
  const timers = new Map();
  const calls = [];
  const errors = [];
  const client = new ChoiceHttpClient(configuration, {
    storage,
    now: () => time,
    setTimer: (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { callback, at: time + delay });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    reportError: (message) => errors.push(message),
    fetchImpl: (endpoint, options) => {
      calls.push({ endpoint, options });
      return response(endpoint, options, calls.length);
    },
  });
  t.after(() => client.stop());
  return {
    client, storage, calls, errors, timers,
    async advance(milliseconds) {
      time += milliseconds;
      for (const [id, timer] of [...timers.entries()].filter(([, timer]) => timer.at <= time)) {
        if (timers.delete(id)) timer.callback();
      }
      await settle();
    },
  };
}

test("each decision is POSTed immediately and in parallel, with the exact Batyskaf contract", async (t) => {
  const f = fixture(t, { response: () => new Promise(() => {}) }); // Responses never arrive.
  f.client.startSession(session);
  f.client.enqueue(choice);
  f.client.enqueue({ ...choice, decision: 0, elapsedMs: 44001 });
  assert.equal(f.calls.length, 2); // No waiting for the previous response.
  const request = f.calls[0];
  assert.equal(request.endpoint, config.endpoint);
  assert.equal(request.options.method, "POST");
  assert.deepEqual(request.options.headers, {
    "Content-Type": "application/json", "X-Game-ID": "goldminer",
    "X-Player-ID": "portal-player", "X-API-Key": "test-only-secret",
  });
  assert.deepEqual(JSON.parse(request.options.body), {
    bit: 1, timestamp_generation: generatedAt,
    metadata: { session_id: session, game_time: 42.5, dummy_bit: false },
  });
  const second = JSON.parse(f.calls[1].options.body);
  assert.equal(second.bit, 0);
  assert.equal("sequence" in second.metadata, false); // Order does not matter.
  assert.equal(second.metadata.game_time, 44.001);
  assert.equal(f.storage.length, 0); // Nothing is written to localStorage.
  // No keepalive: its 64 KiB browser budget stopped all bits after ~92 bits with game_state.
  assert.equal("keepalive" in request.options, false);
});

test("game_state goes to metadata; the final bit is random and carries game_final", async (t) => {
  const f = fixture(t);
  f.client.randomBit = () => 1;
  f.client.startSession(session);
  const gameState = { cause: "rock", item: { kind: "rock", value: 20 }, hook: { angle_deg: -30.25 } };
  f.client.enqueue({ ...choice, decision: 0, gameState });
  assert.deepEqual(JSON.parse(f.calls[0].options.body).metadata, { session_id: session, game_time: 42.5, dummy_bit: false, game_state: gameState });
  assert.equal(f.client.sendFinal({ elapsedMs: 90000, summary: { reason: "slot_end" } }), true);
  const final = JSON.parse(f.calls[1].options.body);
  assert.equal(final.bit, 1);
  assert.equal(final.timestamp_generation, generatedAt);
  assert.deepEqual(final.metadata, { session_id: session, game_time: 90, dummy_bit: true, final: true, game_final: { reason: "slot_end" } });
  assert.equal(f.client.sendFinal({ elapsedMs: 1, summary: null }), false);
  assert.equal(f.calls.length, 2);
});

test("the reason of a rejected bit is shown in the console", async (t) => {
  const f = fixture(t, { response: async () => ({ status: 502, text: async () => "Arm request failed (http://localhost:8000/Data): connect ECONNREFUSED" }) });
  f.client.startSession(session);
  f.client.enqueue(choice);
  await settle();
  await settle();
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /HTTP 502 \(not resent\): Arm request failed \(http:\/\/localhost:8000\/Data\): connect ECONNREFUSED/);
  assert.equal(f.calls.length, 1);
});

test("2xx responses are accepted silently", async (t) => {
  for (const status of [200, 201, 202, 204, 299]) {
    const f = fixture(t, { response: async () => ({ status }) });
    f.client.startSession();
    f.client.enqueue(choice);
    await settle();
    assert.equal(f.errors.length, 0);
  }
});

test("network errors and any non-2xx status are reported once and never resent", async (t) => {
  for (const result of [new Error("offline"), 400, 401, 408, 429, 500, 502, 503]) {
    const f = fixture(t, { response: async () => {
      if (result instanceof Error) throw result;
      return { status: result };
    } });
    f.client.startSession(session);
    f.client.enqueue(choice);
    await settle();
    assert.equal(f.errors.length, 1);
    await f.advance(60000);
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
    assert.equal(f.storage.length, 0);
  }
});

test("timeout aborts the request after 5 seconds without resending", async (t) => {
  const f = fixture(t, { response: (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  }) });
  f.client.startSession(session);
  f.client.enqueue(choice);
  await f.advance(4999);
  assert.equal(f.calls[0].options.signal.aborted, false);
  await f.advance(1);
  assert.equal(f.calls[0].options.signal.aborted, true);
  assert.match(f.errors[0], /timeout/);
  await f.advance(60000);
  assert.equal(f.calls.length, 1);
});

test("leftover records of the old outbox are removed and never sent; local decision log is kept", async (t) => {
  const storage = new MemoryStorage();
  storage.setItem(`${CHOICE_OUTBOX_PREFIX}${session}_1`, JSON.stringify({ endpoint: config.endpoint, payload: { bit: 1 } }));
  storage.setItem(CHOICE_OUTBOX_PREFIX + "bad", "{");
  storage.setItem("goldminer:decision-detail:v1", "[]");
  const f = fixture(t, { storage });
  await settle();
  assert.equal(f.calls.length, 0);
  assert.deepEqual([...storage.values.keys()], ["goldminer:decision-detail:v1"]);
});

test("invalid decisions are not sent", async (t) => {
  const f = fixture(t);
  f.client.startSession(session);
  f.client.enqueue({ ...choice, decision: 2 });
  f.client.enqueue({ ...choice, elapsedMs: NaN });
  f.client.enqueue({ ...choice, elapsedMs: -1 });
  f.client.enqueue({ ...choice, timestampGeneration: "nope" });
  await settle();
  assert.equal(f.calls.length, 0);
});

test("a new session changes session_id of later bits", async (t) => {
  const f = fixture(t);
  f.client.startSession(session);
  f.client.enqueue(choice);
  f.client.startSession("11111111-2222-4333-8444-555555555555");
  f.client.enqueue(choice);
  const second = JSON.parse(f.calls[1].options.body).metadata;
  assert.equal(second.session_id, "11111111-2222-4333-8444-555555555555");
});

test("missing API configuration sends nothing, with no fallback to Vercel Blob", async (t) => {
  for (const missing of ["endpoint", "gameId", "playerId", "apiKey"]) {
    const f = fixture(t, { configuration: { ...config, [missing]: "" } });
    f.client.startSession(session);
    f.client.enqueue(choice);
    await settle();
    assert.equal(f.calls.length, 0);
    assert.equal(f.storage.length, 0);
    assert.equal(f.errors.length, 1);
  }
});

test("legacy portal query and fragment parameters are ignored", () => {
  const config = readChoiceHttpConfig({location:new URL("https://game.example/?ChoicePlayerId=old&ChoiceUrl=https://old.example/#ChoiceApiKey=old"),launch:null,runtime:{}});
  assert.equal(config.endpoint,"");
  assert.equal(config.playerId,"");
  assert.equal(config.apiKey,"");
});

test("launch validation rejects public HTTP and invalid headers; no API key from build/query", () => {
  for (const endpoint of ["http://arm.example/", "https://user:password@arm.example/", "javascript:alert(1)"]) {
    assert.equal(readChoiceHttpConfig({ location: new URL("https://game.example/"), runtime: { ...config, endpoint }, env: {} }).endpoint, "");
  }
  const local = readChoiceHttpConfig({ location: new URL("http://localhost:5173/"), runtime: { ...config, endpoint: "http://127.0.0.1:8088/" }, env: {} });
  assert.equal(local.endpoint, "http://127.0.0.1:8088/");
  assert.equal(isChoiceHttpConfigured({ ...config, playerId: "bad\r\nHeader" }), false);
  const missing = readChoiceHttpConfig({ location: new URL("https://game.example/?ChoiceApiKey=query-secret"), runtime: {}, env: { VITE_GOLDMINER_CHOICE_API_KEY: "build-secret" } });
  assert.equal(missing.apiKey, "");
  assert.equal(missing.playerId, ""); // Nick/session never silently replaces portal identity.
});
