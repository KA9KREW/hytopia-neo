import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { stopSpawnedProcess } from "./processTreeKill";
import { waitForTcpPort } from "./waitForTcpPort";

function viteDevHostFromEnvFiles(): string {
    for (const name of [".env.development.local", ".env.development", ".env"]) {
        const p = path.join(process.cwd(), name);
        if (!existsSync(p)) {
            continue;
        }
        try {
            const text = readFileSync(p, "utf8");
            for (const line of text.split(/\r?\n/)) {
                const m = /^\s*HYTOPIA_DEV_HOST\s*=\s*(\S+)/.exec(line);
                if (m && m[1]) {
                    return m[1].replace(/^["']|["']$/g, "");
                }
            }
        }
        catch {
            /* ignore */
        }
    }
    return "local.hytopiahosting.com";
}

function printBrowserInstructions(clientPort: number, gamePort: number): void {
    const host = process.env.HYTOPIA_DEV_HOST ?? viteDevHostFromEnvFiles();
    const url = `https://${host}:${clientPort}/?serverPort=${gamePort}`;
    console.log(
        "\n[dev] ── Browser (HTTPS on this hostname, not localhost) ───────────────────────",
    );
    console.log(`[dev]   ${url}`);
    console.log("[dev]   If the host does not resolve, add this line to your hosts file:");
    console.log(`[dev]   127.0.0.1 ${host}`);
    console.log("[dev] ----------------------------------------------------------------------\n");
}

type Runner = {
    label: "client" | "server";
    child: ChildProcess;
};

const runners: Runner[] = [];
let isShuttingDown = false;

function runTask(label: Runner["label"], script: string): ChildProcess {
    const child = spawn("pnpm", ["run", script], {
        stdio: "inherit",
        shell: true,
    });

    child.on("error", err => {
        console.error(`[dev:${label}] failed to start`, err);
        void shutdown(1);
    });

    child.on("close", code => {
        if (isShuttingDown) {
            return;
        }

        if (code !== 0) {
            console.error(`[dev:${label}] exited with code ${code}`);
            void shutdown(code ?? 1);
            return;
        }

        console.log(`[dev:${label}] exited`);
        void shutdown(0);
    });

    return child;
}

async function shutdown(exitCode: number): Promise<void> {
    if (isShuttingDown) {
        return;
    }

    isShuttingDown = true;

    await Promise.all(runners.map(runner => stopSpawnedProcess(runner.child)));

    process.exit(exitCode);
}

function setupSignalHandlers(): void {
    const handleSignal = () => {
        void shutdown(0);
    };

    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
}

function gameServerPort(): number {
    const raw = process.env.PORT?.trim();
    if (raw) {
        const n = Number.parseInt(raw, 10);
        if (Number.isInteger(n) && n >= 1 && n <= 65535) {
            return n;
        }
    }
    return 8181;
}

setupSignalHandlers();

async function main(): Promise<void> {
    const port = gameServerPort();
    runners.push({ label: "server", child: runTask("server", "server") });

    console.log(
        `[dev] waiting for game server on 127.0.0.1:${port} (first run may take a while while base plugins build)…`,
    );
    try {
        await waitForTcpPort("127.0.0.1", port, 240_000);
    }
    catch (err) {
        console.error("[dev] game server never became reachable:", err);
        await shutdown(1);
        return;
    }
    console.log(`[dev] game server is up — starting Vite client on 8180`);
    printBrowserInstructions(8180, port);

    runners.push({ label: "client", child: runTask("client", "client") });
}

void main();
