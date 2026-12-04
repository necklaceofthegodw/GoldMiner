// Gold Miner server launcher - one entry point for start.bat, systemd and other programs (e.g. C#).
//
//   node server.mjs [--port 4173] [--host [address]] [--build]
//
//   --port <n>      port to listen on (default 4173; fails if it is taken)
//   --host [addr]   address to listen on; without a value: all interfaces (LAN access).
//                   Default: localhost. Behind a reverse proxy on Linux use --host 127.0.0.1.
//   --build         rebuild the app before starting
//
// Works from any working directory: .env, dist and logs are always taken from this file's folder.
// The app is built automatically when dist is missing or was built for another BASE_PATH.
// No prompts and no pauses, so it can run without a console. Exit code 0 = stopped normally.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODE = "production";

function fail(message) {
  console.error(`[ERROR] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { port: 4173, host: undefined, build: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--port") {
      const port = Number(next);
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`Invalid --port value: ${next ?? "(missing)"}`);
      options.port = port;
      index += 1;
    } else if (arg === "--host") {
      if (next && !next.startsWith("--")) { options.host = next; index += 1; } else { options.host = true; }
    } else if (arg === "--build") {
      options.build = true;
    } else {
      fail(`Unknown argument: ${arg}\nUsage: node server.mjs [--port 4173] [--host [address]] [--build]`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
process.chdir(APP_DIR);

let vite;
try {
  vite = await import("vite");
} catch {
  fail(`Vite is not installed in ${APP_DIR}. Run "npm ci" there (Windows offline package: prepare it with publish.bat).`);
}
const { normalizeBasePath } = await import("./api/_basePath.js");

// Same rule as vite.config.js: real environment variables win over .env.
const env = { ...vite.loadEnv(MODE, APP_DIR, ""), ...process.env };
const base = normalizeBasePath(env.BASE_PATH);
const markerPath = path.join(APP_DIR, "dist", ".base-path");
const builtBase = existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : null;
const indexExists = existsSync(path.join(APP_DIR, "dist", "index.html"));

if (options.build || !indexExists || builtBase !== base) {
  const reason = options.build ? "--build" : !indexExists ? "no build found" : `build made for "${builtBase ?? "unknown"}", BASE_PATH is "${base}"`;
  console.log(`Building the app (${reason})...`);
  try {
    await vite.build({ root: APP_DIR, mode: MODE, logLevel: "warn" });
  } catch (error) {
    fail(`Build failed: ${error?.message ?? error}`);
  }
}

let server;
try {
  server = await vite.preview({
    root: APP_DIR,
    mode: MODE,
    preview: { port: options.port, strictPort: true, host: options.host, open: false },
  });
} catch (error) {
  fail(`Server did not start: ${error?.message ?? error}`);
}

server.printUrls();
console.log(`Gold Miner ready (app folder: ${APP_DIR}).`);

let stopping = false;
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`Stopping Gold Miner (${signal})...`);
  const timer = setTimeout(() => process.exit(0), 3000);
  timer.unref();
  try { await server.close(); } finally { process.exit(0); }
}
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
  try { process.on(signal, () => void stop(signal)); } catch { /* signal not supported on this OS */ }
}
