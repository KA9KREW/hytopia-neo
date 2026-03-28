import { spawn, type ChildProcess } from "node:child_process";
import process from "node:process";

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

    await Promise.all(
        runners.map(async runner => {
            if (runner.child.killed) {
                return;
            }

            await new Promise<void>(resolve => {
                runner.child.once("close", () => resolve());
                runner.child.kill("SIGTERM");
            });
        }),
    );

    process.exit(exitCode);
}

function setupSignalHandlers(): void {
    const handleSignal = () => {
        void shutdown(0);
    };

    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
}

setupSignalHandlers();

runners.push(
    { label: "server", child: runTask("server", "server") },
    { label: "client", child: runTask("client", "client") },
);
