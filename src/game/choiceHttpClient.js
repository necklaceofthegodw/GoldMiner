import { isChoiceHttpConfigured } from "./choiceHttpConfig.js";
import { randomUuid } from "./minerIdentity.js";

// Prefix of the old localStorage outbox (no longer used). Leftover records are removed at startup.
export const CHOICE_OUTBOX_PREFIX = "goldminer:choice-http:outbox:v1:";
const REQUEST_TIMEOUT_MS = 5000;

function cryptoRandomBit() {
  return globalThis.crypto.getRandomValues(new Uint8Array(1))[0] & 1;
}

function browserStorage() {
  try { return globalThis.localStorage; } catch { return null; }
}

/** Removes records left by the old outbox so they are never sent and do not occupy storage. */
export function clearLegacyOutbox(storage = browserStorage()) {
  try {
    if (!storage) return;
    const keys = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(CHOICE_OUTBOX_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch { /* Cleanup is best-effort. */ }
}

/**
 * Batyskaf arm protocol, "fire and forget": every decision is sent immediately as its own POST.
 * Requests run in parallel, nothing is buffered, persisted or retried. A failed bit is lost
 * (the error goes to the console). Order does not matter, so no sequence number is sent.
 */
export class ChoiceHttpClient {
  constructor(config, {
    storage = browserStorage(),
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = () => Date.now(),
    setTimer = (...args) => globalThis.setTimeout(...args),
    clearTimer = (id) => globalThis.clearTimeout(id),
    reportError = (message) => console.error(message),
    randomBit = cryptoRandomBit,
  } = {}) {
    this.config = { ...config };
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.reportError = reportError;
    this.randomBit = randomBit;
    this.configured = isChoiceHttpConfigured(this.config);
    this.headers = {
      "Content-Type": "application/json",
      "X-Game-ID": this.config.gameId,
      "X-Player-ID": this.config.playerId,
      ...(this.config.apiKey ? { "X-API-Key": this.config.apiKey } : {}),
    };
    this.sessionId = "";
    this.stopped = false;
    this.controllers = new Set();
    clearLegacyOutbox(storage);
  }

  startSession(sessionId = randomUuid()) {
    this.sessionId = sessionId;
    if (!this.configured) {
      this.reportError("Gold Miner: HTTP decisions unavailable. Configure ChoiceUrl, ChoicePlayerId and a runtime API key. Decisions are still logged locally.");
    }
    return sessionId;
  }

  /**
   * Sends one decision right away. Name kept for compatibility with decisionLogClient.
   * gameState (optional) goes to metadata.game_state.
   */
  enqueue({ decision, elapsedMs, timestampGeneration, gameState }) {
    if (this.stopped || !this.sessionId || !this.configured) return;
    if ((decision !== 0 && decision !== 1) || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
    const timestamp = timestampGeneration ?? new Date(this.now()).toISOString();
    if (!Number.isFinite(Date.parse(timestamp))) return;
    // dummy_bit: false = a real bit from the game (true only for the final summary bit).
    const metadata = { session_id: this.sessionId, game_time: elapsedMs / 1000, dummy_bit: false };
    if (gameState && typeof gameState === "object") metadata.game_state = gameState;
    void this.send(JSON.stringify({ bit: decision, timestamp_generation: timestamp, metadata }));
  }

  /**
   * The last bit of a game: a random bit (crypto) carrying the whole game summary in
   * metadata.game_final. metadata.dummy_bit = true (and final = true) lets the receiver tell it
   * apart from game bits and ignore its bit value.
   * Sent once, like every other bit - no retries.
   */
  sendFinal({ elapsedMs, summary }) {
    if (this.stopped || !this.sessionId || !this.configured) return false;
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !summary || typeof summary !== "object") return false;
    void this.send(JSON.stringify({
      bit: this.randomBit(),
      timestamp_generation: new Date(this.now()).toISOString(),
      metadata: { session_id: this.sessionId, game_time: elapsedMs / 1000, dummy_bit: true, final: true, game_final: summary },
    }));
    return true;
  }

  async send(body) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timeout = this.setTimer(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(this.config.endpoint, {
        method: "POST",
        headers: this.headers,
        body,
        signal: controller.signal,
        // No keepalive: browsers give keepalive requests a shared budget of 64 KiB of request
        // bodies, and with game_state (~0.7 KB per bit) it ran out after ~92 bits (level 4-5),
        // after which every fetch failed at once. Bits are sent while the page is open anyway.
        credentials: "omit",
        redirect: "error",
      });
      if (response.status >= 200 && response.status < 300) {
        // Release the connection right away; the body of a success answer is not needed.
        try { await response.body?.cancel?.(); } catch { /* already closed */ }
      } else if (!this.stopped) {
        // The relay passes on the arm's reply or the reason it could not reach the arm.
        let detail = "";
        try { detail = typeof response.text === "function" ? (await response.text()).slice(0, 400) : ""; } catch { /* no body */ }
        this.reportError(`Gold Miner: bit rejected with HTTP ${response.status} (not resent)${detail ? `: ${detail}` : "."}`);
      }
    } catch (error) {
      if (!this.stopped) {
        this.reportError(`Gold Miner: bit not delivered (${error?.name === "AbortError" ? "timeout" : error?.message ?? error}); not resent.`);
      }
    } finally {
      this.clearTimer(timeout);
      this.controllers.delete(controller);
    }
  }

  stop() {
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}
