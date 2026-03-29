import { spawn } from "node:child_process";

import { stopSpawnedProcess } from "./processTreeKill";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginsDir = path.join(rootDir, "base");
const srcDir = path.join(rootDir, "src");
const watchExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".json"]);

let serverProcess: ReturnType<typeof spawn> | undefined;
let pluginQueueActive = false;
let restartPending = false;
const pluginBuildQueue = new Set<string>();
const watchers: FSWatcher[] = [];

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

async function stopServer(): Promise<void> {
    if (!serverProcess) {
        return;
    }

    const processToStop = serverProcess;
    serverProcess = undefined;

    await stopSpawnedProcess(processToStop);
}

async function startServer(): Promise<void> {
    const nodeOpts = process.env.NODE_OPTIONS?.trim() ?? "";
    const heapOpt = "--max-old-space-size=8192";
    const mergedNodeOpts = nodeOpts.includes("max-old-space-size")
        ? nodeOpts
        : nodeOpts
          ? `${nodeOpts} ${heapOpt}`
          : heapOpt;

    const serverEnv = { ...process.env, NODE_OPTIONS: mergedNodeOpts };
    if (serverEnv.VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN === undefined) {
        serverEnv.VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN = "1";
    }
    if (serverEnv.VOXEL_STREAM_CHUNK_RADIUS === undefined) {
        serverEnv.VOXEL_STREAM_CHUNK_RADIUS = "28";
    }

    serverProcess = spawn("pnpm", ["run", "server:once"], {
        cwd: rootDir,
        stdio: "inherit",
        shell: true,
        env: serverEnv,
    });

    serverProcess.on("error", err => {
        console.error("[server] failed to start:", err);
    });

    serverProcess.on("close", code => {
        if (serverProcess && code !== 0) {
            console.warn(`[server] exited with code ${code}`);
        }
    });
}

async function restartServer(reason: string): Promise<void> {
    if (pluginQueueActive) {
        restartPending = true;
        return;
    }

    console.log(`[dev] restarting server (${reason})`);
    await stopServer();
    await startServer();
}

async function drainPluginQueue(): Promise<void> {
    if (pluginQueueActive) {
        return;
    }

    pluginQueueActive = true;
    let builtPluginCount = 0;

    while (pluginBuildQueue.size > 0) {
        const pluginName = pluginBuildQueue.values().next().value as string;
        pluginBuildQueue.delete(pluginName);

        try {
            console.log(`[dev] building base/${pluginName}`);
            await runPnpm(["--filter", `./base/${pluginName}`, "build"], `build:${pluginName}`);
            builtPluginCount += 1;
        } catch (err) {
            console.error(`[dev] build failed for base/${pluginName}:`, err);
        }
    }

    pluginQueueActive = false;

    if (builtPluginCount > 0 || restartPending) {
        restartPending = false;
        await restartServer("plugin change");
    }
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

async function shutdown(exitCode = 0): Promise<void> {
    for (const watcher of watchers) {
        watcher.close();
    }

    await stopServer();
    process.exit(exitCode);
}

process.on("SIGINT", () => {
    void shutdown(0);
});

process.on("SIGTERM", () => {
    void shutdown(0);
});

process.on("uncaughtException", error => {
    console.error("[dev] uncaught exception:", error);
    void shutdown(1);
});

process.on("unhandledRejection", reason => {
    console.error("[dev] unhandled rejection:", reason);
    void shutdown(1);
});

try {
    console.log("[dev] building all base plugins before starting server");
    await runPnpm(["-r", "--filter", '"./base/*"', "build"], "build:base");
} catch (err) {
    console.error("[dev] initial base plugin build failed:", err);
}

await startServer();

addWatcher(pluginsDir, relativePath => {
    const normalized = relativePath.replaceAll("\\", "/");
    const [pluginName] = normalized.split("/");
    if (!pluginName) {
        return;
    }

    queuePluginBuild(pluginName);
});

addWatcher(srcDir, relativePath => {
    const normalized = relativePath.replaceAll("\\", "/");
    if (!normalized.startsWith("server")) {
        return;
    }

    void restartServer("server source change");
});

console.log("[dev] watching base + server files");
