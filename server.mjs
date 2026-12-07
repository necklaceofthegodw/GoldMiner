// Gold Miner server launcher - one entry point for start.bat, start.sh, systemd and other programs (e.g. C#).
//
//   node server.mjs [--port 4173] [--host [address]] [--build]
//
//   --port <n>      port to listen on (default 4173; fails if it is taken)
//   --host [addr]   address to listen on; without a value: all interfaces (LAN access).
//                   Default: localhost. Behind a reverse proxy on Linux use --host 127.0.0.1.
//   --build         rebuild the app before starting (development repository only - needs Vite)
//
// Runs on plain Node.js (20+) on Windows and Linux: it serves the ready build from dist/ and the
// /api routes. Vite is NOT needed and nothing is built in the published package.
// When BASE_PATH (.env) differs from the prefix the build was made for, the prefix is adapted
// at startup without a rebuild.
//
// Works from any working directory: .env, dist and logs are always taken from this file's folder.
// No prompts and no pauses, so it can run without a console. Exit code 0 = stopped normally.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGoldMinerServer, loadEnv } from "./api/_productionServer.js";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODE = "production";
const MIN_NODE_MAJOR = 20;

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

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor < MIN_NODE_MAJOR) fail(`Node.js ${MIN_NODE_MAJOR}+ is required (found ${process.versions.node}).`);

const options = parseArgs(process.argv.slice(2));
process.chdir(APP_DIR);

// Only in the development repository (Vite installed): build on request or when dist is missing.
// The published package never builds - it ships a ready dist/.
if (options.build || !existsSync(path.join(APP_DIR, "dist", "index.html"))) {
  let vite = null;
  try {
    vite = await import("vite");
  } catch { /* published package: no Vite */ }
  if (vite) {
    console.log(`Building the app (${options.build ? "--build" : "no build found"})...`);
    try {
      await vite.build({ root: APP_DIR, mode: MODE, logLevel: "warn" });
    } catch (error) {
      fail(`Build failed: ${error?.message ?? error}`);
    }
  } else if (options.build) {
    fail("--build works only in the development repository (Vite is not installed here). Build with publish.bat and copy the new package.");
  }
}

// Same rule as before: real environment variables win over .env.
const env = loadEnv(APP_DIR, MODE);
let server, base, rewriteFrom;
try {
  ({ server, base, rewriteFrom } = await createGoldMinerServer({ appDir: APP_DIR, env }));
} catch (error) {
  fail(`Server did not start: ${error?.message ?? error}`);
}
if (rewriteFrom) {
  console.log(`  Build made for "${rewriteFrom}" - served under "${base}" (prefix adapted at startup, no rebuild).`);
}

const listenHost = options.host === true ? undefined : options.host ?? "localhost";
server.on("error", (error) => {
  fail(error?.code === "EADDRINUSE"
    ? `Port ${options.port} is already in use. Use another one: --port <n>`
    : `Server did not start: ${error?.message ?? error}`);
});
server.listen(options.port, listenHost, () => {
  const urls = [];
  if (options.host === true) {
    urls.push(["Local", `http://localhost:${options.port}${base}`]);
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const address of addresses ?? []) {
        if (address.family === "IPv4" || address.family === 4) {
          if (!address.internal) urls.push(["Network", `http://${address.address}:${options.port}${base}`]);
        }
      }
    }
  } else {
    const host = listenHost.includes(":") ? `[${listenHost}]` : listenHost;
    urls.push([listenHost === "localhost" || listenHost.startsWith("127.") ? "Local" : "Network", `http://${host}:${options.port}${base}`]);
  }
  for (const [label, url] of urls) console.log(`  ->  ${label}:   ${url}`);
  console.log(`Gold Miner ready (app folder: ${APP_DIR}, Node.js ${process.versions.node}).`);
});

let stopping = false;
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`Stopping Gold Miner (${signal})...`);
  const timer = setTimeout(() => process.exit(0), 3000);
  timer.unref();
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
  try { process.on(signal, () => void stop(signal)); } catch { /* signal not supported on this OS */ }
}
