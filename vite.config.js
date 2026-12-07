import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { normalizeBasePath } from "./api/_basePath.js";
import { BASE_MARKER_FILENAME, mountServerRoutes } from "./api/_routes.js";

// Folder of this file = the app folder. .env, dist and logs are always resolved from here.
// Vite is used only on the development machine ("npm run dev", "npm run build", "npm run preview").
// The published package runs server.mjs on plain Node.js, with the same routes from api/_routes.js.
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));

function decisionCsvPlugin(env) {
  let resolvedConfig;
  const outDir = () => path.resolve(resolvedConfig.root, resolvedConfig.build.outDir);
  return {
    name: "decision-csv-plugin",
    configResolved(config) {
      resolvedConfig = config;
    },
    async closeBundle() {
      if (resolvedConfig.command !== "build") return;
      await fs.writeFile(path.join(outDir(), BASE_MARKER_FILENAME), resolvedConfig.base, "utf8");
    },
    async configureServer(server) {
      // Registered directly in the hook, so the routes run before Vite's own middlewares.
      await mountServerRoutes(server.middlewares, {
        base: server.config.base, env, rootPath: server.config.root, logger: server.config.logger,
      });
    },
    async configurePreviewServer(server) {
      let builtBase = null;
      try {
        builtBase = (await fs.readFile(path.join(outDir(), BASE_MARKER_FILENAME), "utf8")).trim();
      } catch { /* Build made before the marker existed. */ }
      if (builtBase !== server.config.base) {
        throw new Error(
          `The build in "${resolvedConfig.build.outDir}" was made for base path "${builtBase ?? "unknown"}", ` +
          `but BASE_PATH is now "${server.config.base}". Delete the "${resolvedConfig.build.outDir}" folder ` +
          "and run the build again.",
        );
      }
      await mountServerRoutes(server.middlewares, {
        base: server.config.base, env, rootPath: server.config.root, logger: server.config.logger,
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Real environment variables (systemd Environment=/EnvironmentFile=, Vercel, a parent process) win over .env.
  const env = { ...loadEnv(mode, APP_DIR, ""), ...process.env };
  return {
    root: APP_DIR,
    envDir: APP_DIR,
    // Public URL prefix (reverse proxy), e.g. /game/goldminer/. "/" serves the game at the root.
    base: normalizeBasePath(env.BASE_PATH),
    plugins: [react(), decisionCsvPlugin(env)],
  };
});
