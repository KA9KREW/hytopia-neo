import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { TLS_CERT, TLS_KEY } from "@hytopia.com/neo-core/shared/cert";

const DEV_HOST = process.env.HYTOPIA_DEV_HOST ?? "local.hytopiahosting.com";

export default defineConfig({
  server: {
    host: true,
    port: 8180,
    strictPort: true,
    https: {
      cert: TLS_CERT,
      key: TLS_KEY,
    },
    hmr: {
      host: DEV_HOST,
      protocol: "wss",
      port: 8180,
    },
    // Batched `pnpm` workspace builds touch many `base/*/dist` files in quick succession; without
    // this, Vite can full-reload once per file and Colyseus reconnects every time (new session / "player N").
    watch: {
      awaitWriteFinish: {
        stabilityThreshold: 450,
        pollInterval: 100,
      },
    },
  },
  plugins: [
    viteSingleFile(),
    tailwindcss(),
    react({
      babel: {
        parserOpts: {
          plugins: ["decorators-legacy"],
        },
        plugins: [["babel-plugin-react-compiler"]],
      },
    }),
  ],
});
