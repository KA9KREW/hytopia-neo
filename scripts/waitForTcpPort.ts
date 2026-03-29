import * as net from "node:net";

/** Resolves when something accepts plain TCP on host:port (HTTPS game server still listens on the port first). */
export function waitForTcpPort(host: string, port: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return (async () => {
        while (Date.now() < deadline) {
            const ok = await new Promise<boolean>(resolve => {
                const s = net.createConnection({ host, port }, () => {
                    s.end();
                    resolve(true);
                });
                s.setTimeout(2500);
                s.on("error", () => {
                    s.destroy();
                    resolve(false);
                });
                s.on("timeout", () => {
                    s.destroy();
                    resolve(false);
                });
            });
            if (ok) {
                return;
            }
            await new Promise<void>(r => setTimeout(r, 400));
        }
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${host}:${port} (is the game server running?)`);
    })();
}
