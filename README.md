# Gold Miner

Gold Miner is a React 19 + Vite canvas game packaged as a Progressive Web App and deployable on Vercel.

## Stack

- React 19
- JavaScript
- Canvas 2D
- Vite
- Manual PWA setup (manifest + service worker)
- Vercel SPA rewrite config

## Gameplay

- 12 levels, each 60 seconds
- Goal-based progression per level
- Classic swinging hook controls
- Resource groups:
  - `1`: Gold
  - `0`: Diamond + Mystery
- Balanced economy: Gold total is matched against Diamond + Mystery total every level
- Mystery outcomes:
  - Big payout
  - Small payout
  - Time bonus + payout
  - Empty crate
- Binary decisions are inferred and logged while playing
- Between-level upgrade shop with permanent upgrades and consumables
- Vault currency earned from successful level clears
- Built-in sound effects via Web Audio API
- Persistent save data in `localStorage` (progress, upgrades, vault, stats, settings)

## Development

```bash
npm install
npm run dev
```

## Production Build

```bash
npm run build
node server.mjs            # or: npm run preview
```

## Offline Deployment (Windows laptops without internet)

The game runs fully offline from `vite preview`: all assets are bundled locally and
the local API routes (`<prefix>/api/launch`, `<prefix>/api/arm`, `<prefix>/api/decision-log`) are served by
the preview server. Decisions are sent once, without buffering or retries: a decision sent to an
unreachable arm is lost (an error is logged in the browser console).

### 1. Prepare (on a machine with internet)

- Install Node.js (20.19+ or 22.12+, required by Vite 8) on the preparing machine.
- Double-click **`publish.bat`** (or run `scripts\publish.ps1`). It:
  - builds the app (`npm run build`),
  - downloads the portable Node.js 26 zip (`win-x64`) from nodejs.org, verifies its
    SHA256 and caches it in `.cache/node/`,
  - creates `publish/` with `dist/`, the API files needed by `vite preview`,
    `server.mjs`, `start.bat`, `portal_launch_test.html`, `.env.example`, the portable Node.js in
    `publish/node/` and all modules installed by `npm ci` with that Node.js.
  Existing `publish/logs/` are kept. Options: `-NodeMajor 26 -Arch win-x64 -OutDir publish`.
- `.env` is **not** copied. Create `publish/.env` from `.env.example` on the target and set
  `ARM_API_KEY` - without it no decision reaches the arm (the server logs a warning at start).
- Copy the **whole `publish` folder** to each laptop. Nothing has to be installed there.

### 2. Run (on the offline laptop)

Double-click **`start.bat`** in the copied folder. It uses the bundled `node\node.exe`
(falling back to a system Node.js) and runs `server.mjs`, which builds `dist` if it is missing
or was built for another `BASE_PATH`, and starts the server at `http://localhost:4173/game/goldminer/`
(it does not open a browser). Close the window or press Ctrl+C to stop it.
Decision CSV logs are written to the `logs/` folder next to `start.bat`.

Arguments are passed on: `start.bat --port 4180`, `start.bat --build` (force a rebuild).
To let another computer in the local network connect, run `start.bat --host`, open
`http://<server-IP>:4173/game/goldminer/` on the other computer, and allow Node.js in
Windows Firewall (private network) when prompted.

### Running the server (start.bat, systemd, another program)

`server.mjs` is the single entry point:

```
node server.mjs [--port 4173] [--host [address]] [--build]
```

- It works from any working directory: `.env`, `dist` and `logs` are always taken from the
  folder of `server.mjs`. Real environment variables take precedence over `.env`.
- It never waits for a key press and logs to stdout/stderr. Exit code 0 = normal stop,
  1 = error (missing Vite, failed build, port taken). SIGINT/SIGTERM stop it cleanly.
- From another program (e.g. the C# portal) start `node\node.exe` (or `node`) with arguments
  `server.mjs --port 4173` and the game folder as the working directory. Do not use `npm`
  or `start.bat` for that - they add an extra process. If `start.bat` must be used, set
  `GOLDMINER_NO_PAUSE=1` so it does not wait for a key after an error.
- Linux / systemd (example; `npm ci` must install dev dependencies, as Vite is one of them):

  ```ini
  [Service]
  WorkingDirectory=/opt/bell-experiment-game-goldminer/app
  ExecStart=/usr/bin/node /opt/bell-experiment-game-goldminer/app/server.mjs --port 4173 --host 127.0.0.1
  # ARM_API_KEY from .env in the app folder, or from a separate file:
  # EnvironmentFile=/etc/bell-experiment-game-goldminer.env
  Restart=on-failure
  ```

  Use `--host 127.0.0.1` behind Apache: the default `localhost` may bind to IPv6 (`::1`) only.

### 3. Test a portal launch

Open **`portal_launch_test.html`** in a browser (directly from disk). It is a minimal
form that POSTs the five launch fields to `<server>/api/launch`:

- `server` – game address including the prefix (default `http://localhost:4173/game/goldminer`;
  through a proxy e.g. `https://host/game/goldminer`), not sent in the POST.
- `startAt` / `endAt` – prefilled to now +1 min / now +3 min (a 2-minute slot starting
  in 1 minute). Click **now +1 / +3 min** to recalculate before submitting.
- `playerId`, `armEndpoint`, `returnEndpoint` – editable test values.

Without a portal launch, opening the game URL directly starts standalone play
after a five-second countdown.

## URL prefix and reverse proxy

The whole app (page, assets, service worker, manifest and `/api/*` routes) lives under a
configurable prefix, by default **`/game/goldminer`** – e.g. `http://localhost:4173/game/goldminer/`
and `http://localhost:4173/game/goldminer/api/launch`. Set it in `.env` (or the environment):

```dotenv
BASE_PATH=/game/goldminer   # "/" = no prefix (old behaviour)
BASE_PATH_STRIPPED=false    # true = the proxy removes the prefix before forwarding
```

- `BASE_PATH` is baked into the build. After changing it, delete `dist` (start.bat rebuilds it)
  or run `npm run build`. `vite preview` refuses to start with a build made for another prefix.
- `BASE_PATH_STRIPPED` only affects the server; change it and restart, no rebuild needed.
  Browsers always see prefixed URLs, so the build is the same for both proxy modes.

| Proxy behaviour | Example (nginx) | `BASE_PATH_STRIPPED` |
| --- | --- | --- |
| Keeps the prefix: `/game/goldminer/x` → backend `/game/goldminer/x` | `location /game/goldminer/ { proxy_pass http://127.0.0.1:4173; }` | `false` (default) |
| Strips the prefix: `/game/goldminer/x` → backend `/x` | `location /game/goldminer/ { proxy_pass http://127.0.0.1:4173/; }` | `true` |

With `false`, a bare `/` redirects to the prefix and unprefixed paths return 404. With `true`,
the server adds the prefix back to every incoming path that lacks it. The launch response
navigates relatively (`../` from `<prefix>/api/launch`), so it works in both modes.
The startup log prints `Gold Miner base: /game/goldminer/ (proxy strips prefix: no)`.

## Portal launch and decision API

The portal navigates the participant browser by **POST to `<prefix>/api/launch`**
(default `https://GAME/game/goldminer/api/launch`).
The body contains only these five fields:

```json
{
  "playerId": "participant-123",
  "armEndpoint": "http://<arm-address>:<port>/api/v1/data",
  "returnEndpoint": "https://portal.example/",
  "startAt": "2026-11-13T12:00:00Z",
  "endAt": "2026-11-13T12:10:00Z"
}
```

Dates use ISO 8601 with a timezone (UTC `Z` recommended). The interval must exceed
10 seconds. JSON and `application/x-www-form-urlencoded` are accepted. For browser
navigation, submit an HTML form with `method="post"`, `action="https://GAME/game/goldminer/api/launch"`
and five hidden inputs. A background server-to-server POST or fetch alone will
not open the participant's game: the returned HTML must run in their browser.
The response stores the launch in this tab's sessionStorage and navigates to `<prefix>/`.
Invalid launches return HTTP 400. Old `Choice*` URL parameters are no longer read.

The waiting room blocks controls before `startAt`, then starts automatically.
Joining an active slot starts immediately.
At **`endAt - 10 seconds`**, gameplay and generation of new decisions stop and a
summary shows the maximum level reached and total money collected during this
slot, including unfinished levels and runs before a restart. Shop purchases do
not subtract from the amount earned. At **`endAt`**, the browser automatically
navigates to `returnEndpoint`; no results POST is sent to the portal.
Opening an expired slot immediately returns to the portal. Checks also run in
input handlers and the game loop to prevent play after a background tab resumes.
Timing uses the participant computer's clock; clocks must be synchronized.
Bits generated before the cutoff are sent immediately; there are no retries afterward.
Without a portal launch, standalone play keeps its five-second automatic start.

### Backend `.env`

```dotenv
ARM_API_KEY=
BLOB_READ_WRITE_TOKEN=
```

`.env` (next to `server.mjs`) is ignored by Git. `.env.example` is the template. Restart the
server after edits; on Vercel set these variables in project settings and deploy.

- **Arm address**: there is no preconfigured arm. The address comes only from the portal launch
  (`armEndpoint`); the browser forwards decisions through `<prefix>/api/arm?armEndpoint=...`
  and the game server sends them there. Only `http`/`https` addresses without user/password are accepted.
- **Key**: `ARM_API_KEY` is the game key, the same for every arm; it must equal `api_key` in
  `/etc/experiment/clients/goldminer.json` on the arms. It stays on the server and is sent as
  `X-API-Key`; a key sent by the browser is ignored. Without it the relay answers 503 (the decision
  is lost, not resent) and the arm is not contacted.
- **Errors**: the arm's status and reply (e.g. `{"detail":"Invalid API key"}`) are passed on to
  the browser and logged by the server, without the key.
- The game ID is `goldminer`. The backend must have network access to the arms. The relay is
  supported in `server.mjs`/Vite dev/preview and Vercel functions and does not store bits.

Each decision is a separate POST, with `X-Game-ID`, `X-Player-ID`,
`X-API-Key` (added by the game server), and `Content-Type: application/json`:

```json
{
  "bit": 1,
  "timestamp_generation": "2026-11-13T12:00:15.123Z",
  "metadata": {
    "session_id": "37b948a6-607f-4260-8333-46577275e847",
    "game_time": 15.1
  }
}
```

Every HTTP 2xx acknowledges receipt. Each decision is sent immediately as its own
request ("fire and forget"); requests run in parallel, with a 5-second timeout.
Nothing is buffered, persisted or retried: on a timeout, network error or non-2xx
status the bit is lost and an error is logged in the console. Order is not
guaranteed and not tracked: there is no sequence number, parallel requests may arrive
in any order. Leftover
records of the old localStorage outbox (`goldminer:choice-http:outbox:v1:*`) are
deleted when the game starts. Nicknames are local log metadata, not portal player IDs.

### Nicknames

No nickname input is shown. Each run gets a random UUID nickname generated in the
browser (`src/game/minerIdentity.js`), with a `crypto.getRandomValues` fallback so it
also works over plain HTTP. It is only used in the local decision log. The
`/api/miner-nick` counter endpoint still exists but is no longer used by the client.

### Verification

`npm test`, `npm run lint`, `npm run build`.
Manual arm health checks (no experimental bits sent):
`GET <prefix>/api/arm?armEndpoint=<url-encoded arm address ending with /data>&resource=health`.
Tests use mocked receivers and never send bits to production arms.

## PWA Notes

- Manifest: `public/manifest.webmanifest`
- Service worker: `public/service-worker.js`
- Install prompt handled in `src/App.jsx`
- Service worker registration: `src/registerServiceWorker.js`

## Deploy To Vercel

This repo includes `vercel.json` with:

- SPA rewrites to `index.html`
- No-cache header for `service-worker.js`

On Vercel:

1. Import the repository. Set `BASE_PATH=/` in the project environment variables
   (`vercel.json` routes and the functions in `api/` serve the app at the root).
2. Build command: `npm run build`
3. Output directory: `dist`
4. Deploy.

## Icon Attribution

The gameplay/shop icons use these Flaticon assets (free use with attribution), bundled locally in `public/assets/icons/`:

- Gold Nugget: https://www.flaticon.com/free-icon/gold-nugget_7969089
- Stone: https://www.flaticon.com/free-icon/stone_4746599
- Diamond: https://www.flaticon.com/free-icon/diamond_408472
- Mystery Item: https://www.flaticon.com/free-icon/money_15614073
- Time Boost (Clock): https://www.flaticon.com/free-icon/clock_17742561
- Turbo Winch (Strength): https://www.flaticon.com/free-icon/arm-muscle_4721089

Additional local assets used:

- Hook icon: `public/assets/icons/claw-machine.png` (provided in-project)
- Mystery Scanner shop icon: `public/assets/icons/mystery-crate.svg` (project-created)
