import { ChoiceHttpClient } from "./choiceHttpClient.js";
import { readChoiceHttpConfig } from "./choiceHttpConfig.js";
import { readExperimentSlot, slotAllowsPlay } from "./experimentSlot.js";

const LOCAL_DECISION_LOG_STORAGE_KEY = "goldminer:decision-detail:v1";
const MAX_LOCAL_DECISION_ROWS = 12000;
const httpClient = new ChoiceHttpClient(readChoiceHttpConfig());
const experimentSlot = readExperimentSlot();
let localDecisionRows = loadLocalDecisionRows();
let activeNick = "";
let activeSessionId = "";
let activeSession = null; // { startedAt, total, ones, zeros, finalSent }

function normalizeNick(nick) {
  return String(nick ?? "").trim().replace(/[\r\n]+/g, " ").slice(0, 64);
}

function loadLocalDecisionRows() {
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(LOCAL_DECISION_LOG_STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((entry) =>
      entry?.nick && entry.sessionId && Number.isFinite(entry.elapsedMs) &&
      (entry.decision === 0 || entry.decision === 1) && Number.isFinite(Date.parse(entry.loggedAt))
    ).slice(-MAX_LOCAL_DECISION_ROWS) : [];
  } catch { return []; }
}

export function appendDecisionEntries(entries) {
  if (!slotAllowsPlay(experimentSlot)) return;
  if (!Array.isArray(entries) || !activeNick || !activeSessionId) return;
  let changed = false;
  for (const entry of entries) {
    if ((entry?.decision !== 0 && entry?.decision !== 1) ||
      !Number.isFinite(entry.elapsedMs) || entry.elapsedMs < 0) continue;
    const loggedAt = entry.timestampGeneration ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(loggedAt))) continue;
    if (!slotAllowsPlay(experimentSlot, Date.parse(loggedAt))) continue;
    localDecisionRows.push({
      nick: activeNick, sessionId: activeSessionId,
      elapsedMs: entry.elapsedMs, decision: entry.decision, loggedAt,
    });
    changed = true;
    activeSession.total += 1;
    if (entry.decision === 1) activeSession.ones += 1; else activeSession.zeros += 1;
    // game_state goes only to the arm; the local log keeps its small format.
    httpClient.enqueue({ ...entry, timestampGeneration: loggedAt });
  }
  if (!changed) return;
  localDecisionRows = localDecisionRows.slice(-MAX_LOCAL_DECISION_ROWS);
  try {
    globalThis.localStorage?.setItem(LOCAL_DECISION_LOG_STORAGE_KEY, JSON.stringify(localDecisionRows));
  } catch {
    // HTTP outbox persistence is handled separately, before sending each decision.
  }
}

export function startDecisionSession(nick) {
  const normalizedNick = normalizeNick(nick);
  if (!normalizedNick) return;
  activeNick = normalizedNick;
  activeSessionId = httpClient.startSession();
  activeSession = { startedAt: new Date().toISOString(), total: 0, ones: 0, zeros: 0, finalSent: false };
}

/**
 * Sends the final bit with the whole game summary (metadata.game_final) - once per session.
 * Allowed until the very end of the slot (the summary screen comes 10 s before it).
 * @param {object} options
 * @param {"run_complete"|"slot_end"} options.reason
 * @param {number} options.elapsedMs   game time of the session
 * @param {object} options.game        getGameSummary(engine)
 * @param {object} [options.experiment] { maxLevel, money } shown on the summary screen
 */
export function sendGameFinal({ reason, elapsedMs, game, experiment = null }) {
  if (!activeSession || activeSession.finalSent || !activeSessionId) return false;
  if (experimentSlot && (experimentSlot.invalid || Date.now() >= experimentSlot.endAt)) return false;
  const finishedAt = new Date().toISOString();
  const summary = {
    reason,
    nick: activeNick,
    started_at: activeSession.startedAt,
    finished_at: finishedAt,
    score: {
      money_earned: experiment ? experiment.money : game?.stats?.totalEarned ?? 0,
      max_level: experiment ? experiment.maxLevel : game?.level ?? 0,
      bank: game?.bank ?? 0,
      levels_completed: Array.isArray(game?.history) ? game.history.filter((entry) => entry.success).length : 0,
    },
    bits: { total: activeSession.total, ones: activeSession.ones, zeros: activeSession.zeros },
    game,
  };
  activeSession.finalSent = httpClient.sendFinal({ elapsedMs, summary });
  return activeSession.finalSent;
}

export function getLocalDecisionExportCount() {
  return localDecisionRows.length;
}

function escapeCsv(value) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

export function exportLocalDecisionCsv() {
  if (localDecisionRows.length === 0) return false;
  const header = "timestamp_iso,nick,session_id,czas_zdarzenia_s,decyzja\n";
  const rows = localDecisionRows.map((entry) => [
    escapeCsv(entry.loggedAt), escapeCsv(entry.nick), escapeCsv(entry.sessionId),
    (entry.elapsedMs / 1000).toFixed(1), entry.decision,
  ].join(","));
  const blob = new Blob([header + rows.join("\n") + "\n"], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "goldminer-local-decisions-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".csv";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
  return true;
}
