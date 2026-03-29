/**
 * Static GLTF and textures are served by the game server (HTTPS + `/assets/…`),
 * not the Vite dev client on 8180. Use the same host/port resolution as the Colyseus WebSocket.
 */

function parseValidPort(value: string | null): string | null {
    if (!value) {
        return null;
    }
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return null;
    }
    return `${parsed}`;
}

function colyseusPortFromViteEnv(): string | null {
    const raw = import.meta.env.VITE_COLYSEUS_PORT;
    if (raw === undefined || raw === "") {
        return null;
    }
    return parseValidPort(String(raw));
}

function resolveRequestedServerPort(): string | null {
    const fromSearch = parseValidPort(new URLSearchParams(window.location.search).get("serverPort"));
    if (fromSearch) {
        return fromSearch;
    }
    const hash = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : window.location.hash;
    const fromHash = parseValidPort(new URLSearchParams(hash).get("serverPort"));
    if (fromHash) {
        return fromHash;
    }
    const nestedClientUrl = new URLSearchParams(window.location.search).get("clientUrl");
    if (!nestedClientUrl) {
        return null;
    }
    try {
        const nested = new URL(nestedClientUrl);
        return parseValidPort(nested.searchParams.get("serverPort"));
    }
    catch {
        return null;
    }
}

/** Origin (https://host:port) where `express.static` serves `/assets`. */
export function resolveGameStaticAssetOrigin(): string {
    const protocol = window.location.protocol === "https:" ? "https:" : "http:";
    const requestedPort = resolveRequestedServerPort();
    /** If URL specifies serverPort, do not let Vite env override it. */
    const envPort = requestedPort ? null : colyseusPortFromViteEnv();
    const pagePort = window.location.port;
    const fallbackPort = (() => {
        if (window.location.hostname === "local.hytopiahosting.com") {
            return "8181";
        }
        if (pagePort === "8180") {
            return "8181";
        }
        return pagePort || (window.location.protocol === "https:" ? "443" : "80");
    })();
    const port = requestedPort ?? envPort ?? fallbackPort;
    return `${protocol}//${window.location.hostname}:${port}`;
}

/** Browser URL for GLTF paths like `/assets/models/...` (map sidecars, markers, etc.). */
export function resolveGltfAssetUrl(modelUrl: string): string {
    const t = modelUrl.trim();
    if (t.startsWith("http://") || t.startsWith("https://")) {
        return t;
    }
    const origin = resolveGameStaticAssetOrigin();
    const pathPart = t.startsWith("/") ? t : `/${t.replace(/^\/+/, "")}`;
    try {
        return new URL(pathPart, `${origin}/`).href;
    }
    catch {
        return `${origin}${pathPart}`;
    }
}
