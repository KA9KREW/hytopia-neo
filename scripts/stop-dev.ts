/**
 * Frees dev ports so `pnpm run dev` does not stack duplicate servers/watchers.
 * Run manually: `pnpm run dev:stop` (also runs automatically as `predev`).
 */
import { execFileSync } from "node:child_process";
import process from "node:process";

const PORTS = [8180, 8181];

function stopWindows(): void {
    const ps = `
$set = New-Object 'System.Collections.Generic.HashSet[int]'
$ports = @(8180, 8181)
foreach ($port in $ports) {
  Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object {
    $id = [int]$_.OwningProcess
    if ($id -gt 0) { [void]$set.Add($id) }
  }
}
foreach ($procId in $set) {
  taskkill /PID $procId /T /F 2>$null
}
`.trim();

    try {
        execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
            stdio: "inherit",
            windowsHide: true,
        });
    } catch {
        /* taskkill / no listeners → non-zero */
    }
}

function stopUnix(): void {
    for (const port of PORTS) {
        try {
            execFileSync(
                "sh",
                [
                    "-c",
                    `pids=$(lsof -ti tcp:${port} -sTCP:LISTEN 2>/dev/null) || true; if [ -n "$pids" ]; then kill -TERM $pids 2>/dev/null || true; sleep 0.5; kill -KILL $pids 2>/dev/null || true; fi`,
                ],
                { stdio: "inherit" },
            );
        } catch {
            /* ignore */
        }
    }
}

console.log("[stop-dev] clearing listeners on ports", PORTS.join(", "));
if (process.platform === "win32") {
    stopWindows();
}
else {
    stopUnix();
}
console.log("[stop-dev] done.");
