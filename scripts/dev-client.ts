import { spawn } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginsDir = path.join(rootDir, "base");
const watchExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".json"]);

let pluginQueueActive = false;
const pluginBuildQueue = new Set<string>();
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
        const pluginName = pluginBuildQueue.values().next().value as string;
        pluginBuildQueue.delete(pluginName);

        try {
            console.log(`[client-dev] building base/${pluginName}`);
            await runPnpm(["--filter", `./base/${pluginName}`, "build"], `build:${pluginName}`);
            console.log(`[client-dev] built base/${pluginName}`);
        } catch (err) {
            console.error(`[client-dev] build failed for base/${pluginName}:`, err);
        }
    }

    pluginQueueActive = false;
}

function queuePluginBuild(pluginName: string): void {
    pluginBuildQueue.add(pluginName);
    void drainPluginQueue();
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

    await new Promise<void>(resolve => {
        processToStop.once("close", () => resolve());
        processToStop.kill("SIGTERM");
    });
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
