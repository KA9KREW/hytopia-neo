import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { TLS_CERT, TLS_KEY } from "@hytopia.com/neo-core/shared/cert";

/**
 * TLS certs in neo-core match this hostname (see base/core/src/shared/SSL.ts), not `localhost`.
 * Use this host in the browser + optional hosts-file line, or HTTPS/WebSocket and /assets calls break.
 */
export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), "");
    const gamePort = env.PORT || env.VITE_COLYSEUS_PORT || "8181";
    const devHost = env.HYTOPIA_DEV_HOST ?? "local.hytopiahosting.com";

    return {
        server: {
            host: true,
            port: 8180,
            strictPort: true,
            https: {
                cert: TLS_CERT,
                key: TLS_KEY,
            },
            /** Full URL so the browser opens a hostname that matches the dev certificate. */
            open: `https://${devHost}:8180/?serverPort=${gamePort}`,
            hmr: {
                host: devHost,
                protocol: "wss",
                port: 8180,
            },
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
    };
});
