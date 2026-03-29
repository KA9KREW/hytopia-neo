import { createRequire } from "node:module";
import type { ChildProcess } from "node:child_process";

const require = createRequire(import.meta.url);
const treeKill = require("tree-kill") as (
    pid: number,
    signal?: string | number,
    callback?: (error?: Error) => void,
) => void;

const STOP_WAIT_MS = 12_000;
const STOP_FORCE_WAIT_MS = 4000;

export function killProcessTree(pid: number | undefined, signal: string = "SIGTERM"): Promise<void> {
    if (pid === undefined || pid < 1) {
        return Promise.resolve();
    }

    return new Promise(resolve => {
        treeKill(pid, signal, () => resolve());
    });
}

/** Stop a `shell: true` spawn and every descendant (avoids orphan pnpm/tsx/vite on Windows). */
export async function stopSpawnedProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }

    const pid = child.pid;
    if (pid === undefined || pid < 1) {
        return;
    }

    const settled = new Promise<void>(resolve => {
        const done = () => resolve();
        child.once("exit", done);
        child.once("close", done);
    });

    await killProcessTree(pid, "SIGTERM");

    await Promise.race([
        settled,
        new Promise<void>(resolve => setTimeout(resolve, STOP_WAIT_MS)),
    ]);

    if (child.exitCode === null && child.signalCode === null) {
        await killProcessTree(pid, "SIGKILL");
        await Promise.race([
            settled,
            new Promise<void>(resolve => setTimeout(resolve, STOP_FORCE_WAIT_MS)),
        ]);
    }
}
