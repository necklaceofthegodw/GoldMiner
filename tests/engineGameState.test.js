import assert from "node:assert/strict";
import { test } from "node:test";
import {
  consumeDecisionEvents, createEngine, getGameSummary, nextLevel, purchaseShopItem, releaseHook, startLevel, updateEngine,
} from "../src/game/engine.js";

function play(engine, drops) {
  const events = [];
  for (let drop = 0; drop < drops; drop += 1) {
    for (let step = 0; step < 7; step += 1) updateEngine(engine, 0.05); // swing a little
    releaseHook(engine);
    for (let step = 0; step < 80 && engine.hook.state !== "swing"; step += 1) updateEngine(engine, 0.05);
    events.push(...consumeDecisionEvents(engine));
  }
  return events;
}

test("every bit carries the game state from the moment it was generated", () => {
  const engine = createEngine();
  startLevel(engine, 1);
  const events = play(engine, 8);
  assert.ok(events.length >= 1);
  let ones = 0;
  let zeros = 0;
  for (const event of events) {
    if (event.decision === 1) ones += 1; else zeros += 1;
    const state = event.gameState;
    assert.ok(["gold", "diamond", "mystery", "rock", "miss"].includes(state.cause));
    assert.equal(event.decision, ["rock", "miss"].includes(state.cause) ? 0 : 1);
    if (state.cause === "miss") assert.equal(state.item, null);
    else assert.equal(state.item.kind, state.cause);
    assert.equal(state.phase, "playing");
    assert.equal(state.level, 1);
    assert.equal(state.total_levels, 12);
    assert.deepEqual(state.level_decisions, { ones, zeros }); // includes this bit
    assert.ok(Number.isFinite(state.hook.angle_deg) && Number.isFinite(state.hook.tip_x));
    assert.ok(Number.isFinite(state.time_left));
    assert.deepEqual(Object.keys(state.items_left), ["gold", "diamond", "mystery", "rock"]);
    assert.ok(JSON.stringify(state).length < 1500); // small - bits must stay fast
  }
});

test("leaving the shop generates no bit; the game summary is complete", () => {
  const engine = createEngine();
  startLevel(engine, 1);
  engine.money = 99999;
  engine.timeLeft = 0;
  updateEngine(engine, 0.01); // level finished, target met
  consumeDecisionEvents(engine);
  assert.equal(engine.phase, "shop");
  engine.bank = 10000;
  assert.equal(purchaseShopItem(engine, "timeBoost").ok, true);
  nextLevel(engine);
  assert.deepEqual(consumeDecisionEvents(engine), []); // with a purchase...
  assert.equal(engine.phase, "playing");
  engine.money = 99999;
  engine.timeLeft = 0;
  updateEngine(engine, 0.01);
  assert.equal(engine.phase, "shop");
  nextLevel(engine);
  assert.deepEqual(consumeDecisionEvents(engine), []); // ...and without one
  const summary = getGameSummary(engine);
  assert.equal(summary.level, 3);
  assert.equal(summary.history.length, 2);
  assert.ok(summary.stats && summary.upgrades && summary.inventory);
  assert.equal("shopCatalog" in summary, false);
});
