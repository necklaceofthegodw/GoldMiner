import assert from "node:assert/strict";
import { test } from "node:test";

test("game event bridge sends each bit immediately, keeping portal ID separate from nickname", async (t) => {
  const values = new Map();
  const requests = [];
  const overrides = {
    GOLDMINER_CHOICE_CONFIG: {
      endpoint: "https://arm.example/exact/path/", gameId: "goldminer",
      playerId: "portal-participant", apiKey: "test-only-secret",
    },
    location: new URL("https://game.example/"),
    localStorage: {
      get length() { return values.size; },
      key: (index) => [...values.keys()][index] ?? null,
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { status: 204 };
    },
  };
  for (const [name, value] of Object.entries(overrides)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const log = await import("../src/game/decisionLogClient.js");
  log.startDecisionSession("Nickname different from portal ID");
  const timestampGeneration = "2026-10-13T10:20:15.123Z";
  const gameState = { cause: "gold", level: 3, hook: { state: "retracting", angle_deg: 12.5 } };
  log.appendDecisionEntries([
    { elapsedMs: 2501, decision: 1, timestampGeneration, gameState },
    { elapsedMs: 5000, decision: 0, timestampGeneration },
  ]);
  assert.equal(requests.length, 2); // Both bits sent at once, without waiting for responses.
  assert.ok(requests.every((request) => request.url === "https://arm.example/exact/path/"));
  assert.ok(requests.every((request) => request.options.headers["X-Player-ID"] === "portal-participant"));
  const payloads = requests.map((request) => JSON.parse(request.options.body));
  assert.deepEqual(payloads.map((payload) => payload.bit), [1, 0]);
  assert.ok(payloads.every((payload) => !("sequence" in payload.metadata)));
  assert.equal(payloads[0].metadata.game_time, 2.501);
  assert.equal(payloads[0].timestamp_generation, timestampGeneration);
  assert.deepEqual(payloads[0].metadata.game_state, gameState);
  assert.equal("game_state" in payloads[1].metadata, false);
  const saved = JSON.parse(values.get("goldminer:decision-detail:v1"));
  assert.equal(saved.length, 2);
  assert.equal(saved[0].nick, "Nickname different from portal ID");
  assert.equal(saved[0].sessionId, payloads[0].metadata.session_id);
  assert.equal(saved[0].loggedAt, timestampGeneration);
  assert.equal("gameState" in saved[0], false); // Local log keeps its small format.
  assert.equal(values.size, 1); // No HTTP outbox; only the local decision log is stored.
  assert.ok([...values.values()].every((value) => !value.includes("test-only-secret")));

  // Final bit: once per session, with the whole summary.
  const game = { level: 4, bank: 300, stats: { totalEarned: 900 }, history: [{ level: 1, success: true }, { level: 2, success: false }] };
  assert.equal(log.sendGameFinal({ reason: "run_complete", elapsedMs: 61000, game }), true);
  assert.equal(log.sendGameFinal({ reason: "slot_end", elapsedMs: 62000, game }), false);
  assert.equal(requests.length, 3);
  const final = JSON.parse(requests[2].options.body);
  assert.ok(final.bit === 0 || final.bit === 1);
  assert.equal(final.metadata.final, true);
  assert.equal(final.metadata.dummy_bit, true);
  assert.ok(payloads.every((payload) => payload.metadata.dummy_bit === false));
  assert.equal(final.metadata.game_time, 61);
  assert.equal(final.metadata.session_id, payloads[0].metadata.session_id);
  const summary = final.metadata.game_final;
  assert.equal(summary.reason, "run_complete");
  assert.equal(summary.nick, "Nickname different from portal ID");
  assert.deepEqual(summary.score, { money_earned: 900, max_level: 4, bank: 300, levels_completed: 1 });
  assert.deepEqual(summary.bits, { total: 2, ones: 1, zeros: 1 });
  assert.deepEqual(summary.game, game);
  assert.ok(Date.parse(summary.started_at) <= Date.parse(summary.finished_at));
  // A new session may send its own final bit.
  log.startDecisionSession("Second run");
  assert.equal(log.sendGameFinal({ reason: "slot_end", elapsedMs: 1000, game, experiment: { maxLevel: 7, money: 4200 } }), true);
  const second = JSON.parse(requests[3].options.body).metadata.game_final;
  assert.deepEqual(second.score, { money_earned: 4200, max_level: 7, bank: 300, levels_completed: 1 });
  assert.deepEqual(second.bits, { total: 0, ones: 0, zeros: 0 });
});
