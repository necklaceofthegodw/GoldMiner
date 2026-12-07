// Production HTTP server of Gold Miner on plain Node.js - no Vite, no build step.
// Serves the built app from dist/ under the URL prefix and the /api routes from api/_routes.js.
// Used by server.mjs. Files starting with "_" are not Vercel functions.

import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { normalizeBasePath } from "./_basePath.js";
import { BASE_MARKER_FILENAME, mountServerRoutes } from "./_routes.js";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};
// Text files that may contain the build's URL prefix (rewritten when BASE_PATH differs).
const REWRITABLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest"]);

// ---------------------------------------------------------------------------------------------
// .env loading - same files and precedence as Vite's loadEnv(mode, dir, ""):
// .env < .env.local < .env.<mode> < .env.<mode>.local; real environment variables win over all.

export function parseEnvFile(text) {
  const result = {};
  for (const rawLine of String(text).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2];
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && value.indexOf(quote, 1) > 0) {
      value = value.slice(1, value.indexOf(quote, 1));
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    result[match[1]] = value;
  }
  return result;
}

export function loadEnv(appDir, mode = "production", processEnv = process.env) {
  const fileEnv = {};
  for (const name of [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`]) {
    const file = path.join(appDir, name);
    if (existsSync(file)) Object.assign(fileEnv, parseEnvFile(readFileSync(file, "utf8")));
  }
  return { ...fileEnv, ...processEnv };
}

// ---------------------------------------------------------------------------------------------
// Minimal connect-compatible app (same mount semantics as Vite's middleware stack).

export function createApp() {
  const stack = [];
  const app = (req, res, done) => {
    req.originalUrl ??= req.url;
    let index = 0;
    let removed = "";
    let slashAdded = false;
    const next = (error) => {
      // Undo only what this router changed (the mount path); keep rewrites made by middlewares.
      if (slashAdded) {
        req.url = req.url.slice(1);
        slashAdded = false;
      }
      if (removed) {
        req.url = removed + req.url;
        removed = "";
      }
      const layer = stack[index++];
      if (!layer) {
        done?.(error);
        return;
      }
      const pathname = (req.url || "/").split("?")[0];
      if (layer.route) {
        if (pathname.toLowerCase().slice(0, layer.route.length) !== layer.route.toLowerCase()) return next(error);
        const boundary = pathname[layer.route.length];
        if (boundary && boundary !== "/" && boundary !== ".") return next(error);
        removed = layer.route;
        req.url = req.url.slice(removed.length);
        if (!req.url.startsWith("/")) {
          req.url = `/${req.url}`;
          slashAdded = true;
        }
      }
      if (error) return next(error); // No error-handling middlewares here.
      try {
        const result = layer.handle(req, res, next);
        if (result && typeof result.catch === "function") result.catch((failure) => next(failure));
      } catch (failure) {
        next(failure);
      }
    };
    next();
  };
  app.use = (route, handle) => {
    if (typeof route === "function") {
      handle = route;
      route = "";
    }
    stack.push({ route: route.endsWith("/") ? route.slice(0, -1) : route, handle });
    return app;
  };
  return app;
}

// ---------------------------------------------------------------------------------------------
// Static files from dist/.

export function readBuiltBase(distDir) {
  try {
    return readFileSync(path.join(distDir, BASE_MARKER_FILENAME), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Checks that dist/ can be served under `base`.
 * Returns { rewriteFrom } - the prefix to replace in text files, or null when the build matches.
 * Throws with a clear message when the build is missing or cannot be adapted.
 */
export function checkBuild(distDir, base) {
  if (!existsSync(path.join(distDir, "index.html"))) {
    throw new Error(`No build found in ${distDir} (dist/index.html is missing). Build the app with "npm run build" or publish.bat on the development machine.`);
  }
  const builtBase = readBuiltBase(distDir);
  if (!builtBase) {
    throw new Error(`dist/${BASE_MARKER_FILENAME} is missing - the build is too old. Build the app again with "npm run build" or publish.bat.`);
  }
  if (builtBase === base) return { builtBase, rewriteFrom: null };
  if (builtBase === "/") {
    throw new Error(`The build was made for the root "/" and cannot be moved to "${base}" without a rebuild. Build it again with BASE_PATH=${base}.`);
  }
  return { builtBase, rewriteFrom: builtBase };
}

function cacheControl(relativePath) {
  // Vite emits bundled files straight into assets/ with an 8-character content hash in the name.
  // Files copied from public/ (e.g. assets/icons/...) keep their names, so they revalidate.
  if (/^assets\/[^/]+-[\w-]{8}\.\w+$/.test(relativePath)) return "public, max-age=31536000, immutable";
  return "no-cache";
}

function etagOf(size, mtimeMs) {
  return `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

function acceptsHtml(req) {
  return String(req.headers.accept ?? "").includes("text/html");
}

/** Static handler for dist/ under `base`, with SPA fallback to index.html (like vite preview). */
export function createStaticHandler(distDir, base, { rewriteFrom = null } = {}) {
  const root = path.resolve(distDir);
  const rewritten = new Map(); // relative path -> { body, etag } (only when the prefix is rewritten)

  if (rewriteFrom) {
    const walk = (dir) => {
      for (const entry of readdirSafe(dir)) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && REWRITABLE.has(path.extname(entry.name).toLowerCase())) {
          const text = readFileSync(full, "utf8");
          if (!text.includes(rewriteFrom)) continue;
          const body = Buffer.from(text.split(rewriteFrom).join(base), "utf8");
          const relative = path.relative(root, full).split(path.sep).join("/");
          rewritten.set(relative, { body, etag: `W/"rw-${body.length.toString(16)}-${Math.floor(statSync(full).mtimeMs).toString(16)}"` });
        }
      }
    };
    walk(root);
  }

  const resolveFile = (relativePath) => {
    if (!relativePath || relativePath.split("/").some((part) => part.startsWith("."))) return null; // dotfiles, ".."
    const full = path.resolve(root, relativePath);
    if (!full.startsWith(root + path.sep)) return null;
    try {
      const stats = statSync(full);
      if (stats.isFile()) return { full, stats };
      if (stats.isDirectory()) {
        const index = path.join(full, "index.html");
        const indexStats = statSync(index);
        if (indexStats.isFile()) return { full: index, stats: indexStats, relative: `${relativePath.replace(/\/$/, "")}/index.html` };
      }
    } catch { /* not found */ }
    return null;
  };

  const send = (req, res, relativePath, file) => {
    const extension = path.extname(file.full).toLowerCase();
    const cached = rewritten.get(relativePath);
    const etag = cached ? cached.etag : etagOf(file.stats.size, file.stats.mtimeMs);
    res.setHeader("Content-Type", MIME_TYPES[extension] ?? "application/octet-stream");
    res.setHeader("Cache-Control", cacheControl(relativePath));
    res.setHeader("ETag", etag);
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.headers["if-none-match"] === etag) {
      res.statusCode = 304;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Length", cached ? cached.body.length : file.stats.size);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    if (cached) {
      res.end(cached.body);
      return;
    }
    const stream = createReadStream(file.full);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };

  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let pathname;
    try {
      pathname = decodeURIComponent((req.url || "/").split("?")[0]);
    } catch {
      res.statusCode = 400;
      res.end("Bad request");
      return;
    }
    if (pathname.includes("\0")) {
      res.statusCode = 400;
      res.end("Bad request");
      return;
    }
    if (!pathname.startsWith(base)) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(`Not found. The game is served under ${base}`);
      return;
    }
    const relative = pathname.slice(base.length);
    const file = resolveFile(relative || "index.html");
    if (file) return send(req, res, file.relative ?? (relative || "index.html"), file);
    // SPA fallback: page navigations without a matching file get index.html.
    if (!path.extname(relative) || acceptsHtml(req)) {
      const index = resolveFile("index.html");
      if (index) return send(req, res, "index.html", index);
    }
    next();
  };
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * Creates (does not start) the Gold Miner HTTP server.
 * @returns {Promise<{ server: http.Server, base: string, rewriteFrom: string|null }>}
 */
export async function createGoldMinerServer({ appDir, env, logger = console, fetchImpl = globalThis.fetch }) {
  const base = normalizeBasePath(env.BASE_PATH);
  const distDir = path.join(appDir, "dist");
  const { rewriteFrom } = checkBuild(distDir, base);
  const app = createApp();
  await mountServerRoutes(app, { base, env, rootPath: appDir, logger, fetchImpl });
  app.use(createStaticHandler(distDir, base, { rewriteFrom }));
  const server = http.createServer((req, res) => {
    app(req, res, (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error) {
        logger.error(`[server] ${req.method} ${req.url}: ${error?.stack ?? error}`);
        res.statusCode = 500;
        res.end("Internal server error");
        return;
      }
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not found");
    });
  });
  return { server, base, rewriteFrom };
}
