// Server routes of Gold Miner, shared by the production server (server.mjs, plain Node.js)
// and by Vite during development (vite.config.js, "npm run dev" / "npm run preview").
// Files starting with "_" are not Vercel functions.
//
// Routes are mounted on a connect-style app: use(path, handler) strips the mount path from
// req.url, exactly like Vite's own middleware stack, so handlers behave the same everywhere.

import { promises as fs } from "node:fs";
import path from "node:path";
import { createArmHandler } from "./arm.js";
import launchHandler from "./launch.js";
import {
  createPrefixRestoreMiddleware,
  createRootRedirectMiddleware,
  isTruthyFlag,
} from "./_basePath.js";

export const CSV_LOG_DIRECTORY = "logs";
const DECISION_CSV_LOG_FILENAME = "decisions.csv";
const RUN_SUMMARY_CSV_LOG_FILENAME = "run-summaries.csv";
// Written into the build output (dist/.base-path) - the URL prefix the build was made for.
export const BASE_MARKER_FILENAME = ".base-path";
const DECISION_CSV_HEADER = "czas_zdarzenia_s,decyzja\n";
const RUN_SUMMARY_CSV_HEADER =
  "nick,session_id,started_at,finished_at,result,last_level,completed_levels,total_decisions,ones,zeros,total_earned,bank\n";

function escapeCsv(value) {
  const text = String(value ?? "");
  if (!/[",\n\r]/.test(text)) return text;
  return `"${text.replace(/"/g, "\"\"")}"`;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error("payload-too-large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

export function createDecisionLogMiddleware(rootPath) {
  const logDirectory = path.join(rootPath, CSV_LOG_DIRECTORY);
  const decisionsLogPath = path.join(logDirectory, DECISION_CSV_LOG_FILENAME);
  const summariesLogPath = path.join(logDirectory, RUN_SUMMARY_CSV_LOG_FILENAME);

  return async (req, res) => {
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      res.end();
      return;
    }

    try {
      const rawBody = await readRequestBody(req);
      const payload = rawBody ? JSON.parse(rawBody) : {};
      const runSummary =
        payload?.runSummary && typeof payload.runSummary === "object" ? payload.runSummary : null;
      const entries = Array.isArray(payload?.entries) ? payload.entries : [];

      if (!runSummary && entries.length === 0) {
        res.statusCode = 204;
        res.end();
        return;
      }

      await fs.mkdir(logDirectory, { recursive: true });

      if (runSummary) {
        const row = [
          escapeCsv(String(runSummary.nick ?? "").trim()),
          escapeCsv(String(runSummary.sessionId ?? "").trim()),
          escapeCsv(String(runSummary.startedAt ?? "").trim()),
          escapeCsv(String(runSummary.finishedAt ?? "").trim()),
          escapeCsv(runSummary.success ? "win" : "fail"),
          Math.max(0, Number(runSummary.lastLevel) || 0),
          Math.max(0, Number(runSummary.completedLevels) || 0),
          Math.max(0, Number(runSummary.totalDecisions) || 0),
          Math.max(0, Number(runSummary.ones) || 0),
          Math.max(0, Number(runSummary.zeros) || 0),
          Math.max(0, Number(runSummary.totalEarned) || 0),
          Math.max(0, Number(runSummary.bank) || 0),
        ].join(",");

        try {
          await fs.access(summariesLogPath);
        } catch {
          await fs.writeFile(summariesLogPath, RUN_SUMMARY_CSV_HEADER, "utf8");
        }
        await fs.appendFile(summariesLogPath, `${row}\n`, "utf8");

        res.statusCode = 204;
        res.end();
        return;
      }

      const rows = entries.map((entry) => {
        if (entry?.type === "nick") {
          const nick = String(entry?.nick ?? "").trim();
          return `nick,${escapeCsv(nick)}`;
        }

        const elapsedMs = Math.max(0, Number(entry?.elapsedMs) || 0);
        const elapsedSeconds = (elapsedMs / 1000).toFixed(1);
        const decision = Number(entry?.decision) === 1 ? 1 : 0;
        return `${elapsedSeconds},${decision}`;
      });

      try {
        await fs.access(decisionsLogPath);
      } catch {
        await fs.writeFile(decisionsLogPath, DECISION_CSV_HEADER, "utf8");
      }
      await fs.appendFile(decisionsLogPath, `${rows.join("\n")}\n`, "utf8");

      res.statusCode = 204;
      res.end();
    } catch {
      res.statusCode = 400;
      res.end("Invalid decision log payload.");
    }
  };
}

export function createDecisionLogCsvReadMiddleware(rootPath) {
  const logPath = path.join(rootPath, CSV_LOG_DIRECTORY, RUN_SUMMARY_CSV_LOG_FILENAME);

  return async (req, res) => {
    if (req.method !== "GET") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET");
      res.end();
      return;
    }

    try {
      let csvText;
      try {
        csvText = await fs.readFile(logPath, "utf8");
      } catch {
        csvText = RUN_SUMMARY_CSV_HEADER;
      }

      res.statusCode = 200;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(csvText);
    } catch {
      res.statusCode = 500;
      res.end("Failed to read decision CSV.");
    }
  };
}

/**
 * The miner-nick route (Vercel Blob counter) is not used by the game itself - nicks are created in
 * the browser. It needs @vercel/blob, which the published package does not contain, so it is
 * loaded lazily: without the module (or the file) the route answers 503 and everything else works.
 */
async function loadMinerNickHandler(token, logger) {
  try {
    const { createMinerNickHandler } = await import("./miner-nick.js");
    return createMinerNickHandler(token);
  } catch {
    logger.info("  /api/miner-nick: off in this package (not used by the game)");
    return (_req, res) => {
      res.statusCode = 503;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ error: "Miner identity service is not available" }));
    };
  }
}

/**
 * Registers the prefix handling and all /api routes on a connect-style app.
 * @param {{ use: Function }} app       Vite's server.middlewares or the app from createApp()
 * @param {object} options
 * @param {string} options.base         normalized URL prefix, e.g. "/game/goldminer/"
 * @param {object} options.env          environment (.env merged with process.env)
 * @param {string} options.rootPath     app folder - logs/ is created here
 * @param {object} [options.logger]     { info, warn, error }
 * @param {Function} [options.fetchImpl]
 */
export async function mountServerRoutes(app, { base, env, rootPath, logger = console, fetchImpl = globalThis.fetch }) {
  const stripped = isTruthyFlag(env.BASE_PATH_STRIPPED);
  const armKeyConfigured = Boolean(String(env.ARM_API_KEY ?? "").trim());
  const minerNickHandler = await loadMinerNickHandler(env.BLOB_READ_WRITE_TOKEN, logger);
  if (base !== "/") {
    // Stripping proxy: "/x" -> "<prefix>/x" first, so "/" is the game root and is not redirected.
    if (stripped) app.use(createPrefixRestoreMiddleware(base));
    app.use(createRootRedirectMiddleware(base));
  }
  const api = `${base}api`;
  app.use(`${api}/launch`, launchHandler);
  app.use(`${api}/arm`, createArmHandler(fetchImpl, env));
  app.use(`${api}/miner-nick`, minerNickHandler);
  app.use(`${api}/decision-log`, createDecisionLogMiddleware(rootPath));
  app.use(`${api}/decision-log-csv`, createDecisionLogCsvReadMiddleware(rootPath));
  logger.info(`  Gold Miner base: ${base} (proxy strips prefix: ${stripped ? "yes" : "no"})`);
  if (armKeyConfigured) {
    logger.info("  Arm API key (ARM_API_KEY): set");
  } else {
    logger.warn(`  [WARNING] ARM_API_KEY is not set (.env in ${rootPath} or the environment) - decisions will not reach the arm.`);
  }
}
