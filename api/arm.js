// Relay for decisions: browser -> game server -> arm.
// The arm address comes only from the portal launch (armEndpoint); nothing is preconfigured here.
// The game key (ARM_API_KEY, the same for every arm) stays on the server and is never sent to the browser.

const MAX_BODY_BYTES = 16384;
const MAX_DETAIL_CHARS = 1000;
const HEADER_VALUE = /^[\x20-\x7e]+$/;

export function parseArmEndpoint(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing armEndpoint");
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Invalid armEndpoint");
  }
  return url;
}

function send(res, status, text) {
  res.statusCode = status;
  if (text !== undefined) res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(text);
}

async function readBody(req) {
  // Vercel parses JSON bodies; Vite supplies a raw Node request stream.
  if (req.body !== undefined) return typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) break;
  }
  return body;
}

export function createArmHandler(fetchImpl = globalThis.fetch, env = process.env, log = console) {
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const query = new URL(req.url, "http://localhost").searchParams;
    const health = query.get("resource") === "health";

    let target;
    try {
      target = parseArmEndpoint(query.get("armEndpoint"));
    } catch {
      send(res, 400, "Missing or invalid armEndpoint (it must come from the portal launch)");
      return;
    }
    if (req.method !== (health ? "GET" : "POST")) {
      res.setHeader("Allow", health ? "GET" : "POST");
      send(res, 405);
      return;
    }

    let endpoint = target.href;
    const headers = {};
    let body;
    if (health) {
      if (!/\/data\/?$/.test(target.pathname)) {
        send(res, 400, "armEndpoint must end with /data to derive /health");
        return;
      }
      endpoint = endpoint.replace(/\/data\/?$/, "/health");
    } else {
      const apiKey = String(env.ARM_API_KEY ?? "").trim();
      if (!apiKey) {
        // 503: the browser keeps the decision and retries, so it is delivered once the key is set.
        log.error("[arm] ARM_API_KEY is not set on the game server - decision not sent.");
        send(res, 503, "ARM_API_KEY is not configured on the game server");
        return;
      }
      for (const name of ["x-game-id", "x-player-id"]) {
        const value = req.headers?.[name];
        if (typeof value !== "string" || !HEADER_VALUE.test(value)) {
          send(res, 400, "Missing or invalid experiment headers");
          return;
        }
        headers[name] = value;
      }
      headers["x-api-key"] = apiKey;
      headers["content-type"] = "application/json";
      try {
        body = await readBody(req);
        if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
          send(res, 413);
          return;
        }
        const payload = JSON.parse(body);
        if (payload?.bit !== 0 && payload?.bit !== 1) {
          send(res, 400, "Invalid bit");
          return;
        }
      } catch {
        send(res, 400, "Invalid JSON body");
        return;
      }
    }

    try {
      const upstream = await fetchImpl(endpoint, {
        method: req.method, headers, ...(health ? {} : { body }),
        redirect: "error", signal: AbortSignal.timeout(4000),
      });
      // No retries here: the browser client owns retries and decision order.
      const detail = typeof upstream.text === "function" ? (await upstream.text()).slice(0, MAX_DETAIL_CHARS) : "";
      if (!health && (upstream.status < 200 || upstream.status >= 300)) {
        log.warn(`[arm] ${target.origin} answered HTTP ${upstream.status}: ${detail || "(no details)"}`);
      }
      // The arm's reply (e.g. {"detail":"Invalid API key"}) is passed on so it is visible in the browser too.
      send(res, upstream.status, detail || undefined);
    } catch (error) {
      log.warn(`[arm] request to ${target.origin} failed: ${error?.message ?? error}`);
      send(res, 502, "Arm request failed");
    }
  };
}

export default createArmHandler();
