import { spawn } from "node:child_process";
import { readFileSync, existsSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

import { stopSpawnedProcess } from "./processTreeKill";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function viteDevHostFromEnvFiles(): string {
    for (const name of [".env.development.local", ".env.development", ".env"]) {
        const p = path.join(rootDir, name);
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

function gamePortFromEnvFiles(): string {
    for (const name of [".env.development.local", ".env.development", ".env"]) {
        const p = path.join(rootDir, name);
        if (!existsSync(p)) {
            continue;
        }
        try {
            const text = readFileSync(p, "utf8");
            for (const line of text.split(/\r?\n/)) {
                const m = /^\s*VITE_COLYSEUS_PORT\s*=\s*(\S+)/.exec(line);
                if (m && m[1]) {
                    return m[1].replace(/^["']|["']$/g, "");
                }
            }
        }
        catch {
            /* ignore */
        }
    }
    return "8181";
}
const pluginsDir = path.join(rootDir, "base");
const watchExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".json"]);

let pluginQueueActive = false;
const pluginBuildQueue = new Set<string>();
/** Merge rapid fs.watch bursts (e.g. Windows) into one batched build + fewer Vite reloads. */
let buildDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const BUILD_DEBOUNCE_MS = 350;
const watchers: FSWatcher[] = [];
let viteProcess: ReturnType<typeof spawn> | undefined;

function runPnpm(args: string[], label: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn("pnpm", args, {
            cwd: rootDir,
            stdio: "inherit",
            shell: true,
        });

        child.on("error", reject);
        child.on("close", code => {
            if (code === 0) {
                resolve();
                return;
            }

            reject(new Error(`[${label}] exited with code ${code}`));
        });
    });
}

function shouldWatchFile(relativePath: string): boolean {
    const normalized = relativePath.replaceAll("\\", "/");

    if (
        !normalized ||
        normalized.includes("/dist/") ||
        normalized.includes("/node_modules/") ||
        normalized.startsWith("dist/") ||
        normalized.startsWith("node_modules/")
    ) {
        return false;
    }

    const ext = path.extname(normalized);
    return watchExtensions.has(ext);
}

async function startClient(): Promise<void> {
    const host = process.env.HYTOPIA_DEV_HOST ?? viteDevHostFromEnvFiles();
    const gp = process.env.PORT?.trim() || process.env.VITE_COLYSEUS_PORT?.trim() || gamePortFromEnvFiles();
    const url = `https://${host}:8180/?serverPort=${gp}`;
    console.log("\n[client-dev] Open in browser (HTTPS; use this host, not localhost):");
    console.log(`[client-dev]   ${url}`);
    console.log("[client-dev] If the name does not resolve, add to hosts: 127.0.0.1 " + host + "\n");

    viteProcess = spawn("pnpm", ["run", "client:once"], {
        cwd: rootDir,
        stdio: "inherit",
        shell: true,
    });

    viteProcess.on("error", err => {
        console.error("[client] failed to start:", err);
    });

    viteProcess.on("close", code => {
        if (code !== 0) {
            console.error(`[client] exited with code ${code}`);
        }

        void shutdown(code ?? 0);
    });
}

async function drainPluginQueue(): Promise<void> {
    if (pluginQueueActive) {
        return;
    }

    pluginQueueActive = true;

    while (pluginBuildQueue.size > 0) {
        const batch = Array.from(pluginBuildQueue);
        pluginBuildQueue.clear();

        try {
            const args = ["-r"];
            for (const pluginName of batch) {
                args.push("--filter", `./base/${pluginName}`);
            }
            args.push("build");
            console.log(`[client-dev] building base packages (${batch.length}): ${batch.join(", ")}`);
            await runPnpm(args, `build:${batch.join("+")}`);
            console.log(`[client-dev] built base packages (${batch.length})`);
        } catch (err) {
            console.error(`[client-dev] build failed for batch:`, err);
        }
    }

    pluginQueueActive = false;
}

function queuePluginBuild(pluginName: string): void {
    pluginBuildQueue.add(pluginName);
    if (buildDebounceTimer !== null) {
        clearTimeout(buildDebounceTimer);
    }
    buildDebounceTimer = setTimeout(() => {
        buildDebounceTimer = null;
        void drainPluginQueue();
    }, BUILD_DEBOUNCE_MS);
}

function addWatcher(
    targetPath: string,
    onChange: (relativePath: string) => void,
): void {
    const watcher = watch(targetPath, { recursive: true }, (_eventType, fileName) => {
        if (!fileName) {
            return;
        }

        const relativePath = fileName.toString();
        if (!shouldWatchFile(relativePath)) {
            return;
        }

        onChange(relativePath);
    });

    watchers.push(watcher);
}

async function stopClient(): Promise<void> {
    if (!viteProcess) {
        return;
    }

    const processToStop = viteProcess;
    viteProcess = undefined;

    await stopSpawnedProcess(processToStop);
}

async function shutdown(exitCode = 0): Promise<void> {
    for (const watcher of watchers) {
        watcher.close();
    }

    await stopClient();
    process.exit(exitCode);
}

process.on("SIGINT", () => {
    void shutdown(0);
});

process.on("SIGTERM", () => {
    void shutdown(0);
});

process.on("uncaughtException", error => {
    console.error("[client-dev] uncaught exception:", error);
    void shutdown(1);
});

process.on("unhandledRejection", reason => {
    console.error("[client-dev] unhandled rejection:", reason);
    void shutdown(1);
});

try {
    console.log("[client-dev] building all base packages before starting client");
    await runPnpm(["-r", "--filter", '"./base/*"', "build"], "build:base");
} catch (err) {
    console.error("[client-dev] initial base package build failed:", err);
}

addWatcher(pluginsDir, relativePath => {
    const normalized = relativePath.replaceAll("\\", "/");
    const [pluginName] = normalized.split("/");
    if (!pluginName) {
        return;
    }

    queuePluginBuild(pluginName);
});

console.log("[client-dev] watching base packages");
await startClient();
