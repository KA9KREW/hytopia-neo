import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ClientPlugin, type ClientRuntime } from "@hytopia.com/neo-core/client";
import type { PluginState } from "@hytopia.com/neo-core/shared";
import {
    SANDBOX_EXIT_TO_MENU_MESSAGE,
    SANDBOX_LOAD_SAVE_MESSAGE,
    SANDBOX_MENU_NOTIFY_MESSAGE,
    SANDBOX_SAVE_NOW_MESSAGE,
    SANDBOX_WORLD_SELECT_MESSAGE,
    SandboxWorldSelectState,
} from "../shared/sandboxWorldSelectState.ts";

const BUILTIN_MAP_ID = "__builtin__";

/** While pointer lock is on the canvas, clicks go to the canvas — UI buttons never receive them. */
function exitPointerLockIfActive(): void {
    document.exitPointerLock();
}

function mapDisplayName(mapId: string): string {
    if (mapId === BUILTIN_MAP_ID) {
        return "Default — assets/map.json";
    }
    return mapId;
}

type ConnectionLike = {
    room: {
        onStateChange(cb: () => void): (() => void) | undefined;
        onMessage?(type: string, cb: (payload: unknown) => void): (() => void) | undefined;
    };
};

const dirtStyle: CSSProperties = {
    position: "fixed",
    inset: 0,
    zIndex: 50000,
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    backgroundColor: "#3d2914",
    backgroundImage: `
        repeating-linear-gradient(0deg, transparent, transparent 3px, rgba(0,0,0,0.07) 3px, rgba(0,0,0,0.07) 6px),
        repeating-linear-gradient(90deg, transparent, transparent 3px, rgba(0,0,0,0.05) 3px, rgba(0,0,0,0.05) 6px),
        linear-gradient(185deg, #6b5344 0%, #4a3528 35%, #2d1f14 100%)
    `,
    fontFamily: '"Courier New", Courier, ui-monospace, monospace',
};

function WorldSelectOverlay(props: { runtime: ClientRuntime; selectState: SandboxWorldSelectState }) {
    const { runtime, selectState } = props;
    const [, bump] = useState(0);
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [localLoadPending, setLocalLoadPending] = useState(false);

    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;

    useEffect(() => {
        if (!room) {
            return;
        }
        const maybeUnsub = room.onStateChange(() => {
            bump(n => n + 1);
        });
        return () => {
            maybeUnsub?.();
        };
    }, [room]);

    useEffect(() => {
        if (selectState.worldReady || selectState.mapLoadError) {
            setLocalLoadPending(false);
        }
    }, [selectState.worldReady, selectState.mapLoadError]);

    const count = selectState.availableMaps.length;
    const ready = selectState.worldReady;
    const loading = !ready && (selectState.mapLoading || localLoadPending);
    const loadPct = Math.max(0, Math.min(100, Math.round(Number(selectState.mapLoadPercent) || 0)));

    useEffect(() => {
        if (selectedIndex >= count && count > 0) {
            setSelectedIndex(count - 1);
        }
    }, [count, selectedIndex]);

    useEffect(() => {
        if (selectState.worldReady) {
            return;
        }
        exitPointerLockIfActive();
    }, [selectState.worldReady]);

    useEffect(() => {
        if (ready || count === 0 || loading) {
            return;
        }
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIndex(i => Math.min(i + 1, count - 1));
            }
            else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIndex(i => Math.max(i - 1, 0));
            }
            else if (e.key === "Enter") {
                e.preventDefault();
                const id = selectState.availableMaps[selectedIndex];
                if (id) {
                    setLocalLoadPending(true);
                    runtime.sendMessage(SANDBOX_WORLD_SELECT_MESSAGE, { mapId: id });
                }
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [count, loading, ready, runtime, selectState.availableMaps, selectedIndex]);

    const play = useCallback(() => {
        const id = selectState.availableMaps[selectedIndex];
        if (id && !ready && !loading) {
            setLocalLoadPending(true);
            runtime.sendMessage(SANDBOX_WORLD_SELECT_MESSAGE, { mapId: id });
        }
    }, [loading, ready, runtime, selectState.availableMaps, selectedIndex]);

    if (ready) {
        return null;
    }

    return (
        <div style={dirtStyle}>
            <div
                style={{
                    position: "relative",
                    width: "min(520px, 100%)",
                    maxHeight: "min(420px, 85vh)",
                    display: "flex",
                    flexDirection: "column",
                    background: "rgba(0,0,0,0.72)",
                    border: "4px solid #2a2a2a",
                    boxShadow: "inset 3px 3px 0 #5a5a5a, inset -3px -3px 0 #0a0a0a, 8px 8px 0 rgba(0,0,0,0.45)",
                    color: "#e0e0e0",
                }}
            >
                {loading ? (
                    <div
                        style={{
                            position: "absolute",
                            inset: 0,
                            zIndex: 2,
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: 16,
                            padding: 24,
                            background: "rgba(0,0,0,0.88)",
                            borderRadius: 2,
                        }}
                    >
                        <div
                            style={{
                                width: 44,
                                height: 44,
                                border: "4px solid rgba(255,255,255,0.2)",
                                borderTopColor: "#55ff55",
                                borderRadius: "50%",
                                animation: "sandbox-map-spin 0.85s linear infinite",
                            }}
                        />
                        <style
                            dangerouslySetInnerHTML={{
                                __html: "@keyframes sandbox-map-spin { to { transform: rotate(360deg); } }",
                            }}
                        />
                        <div style={{ textAlign: "center", maxWidth: 380, width: "100%" }}>
                            <div style={{ fontSize: 16, fontWeight: "bold", color: "#ffff55", marginBottom: 8 }}>
                                Loading world…
                            </div>
                            <div style={{ fontSize: 13, color: "#ccc", lineHeight: 1.5, marginBottom: 14 }}>
                                {selectState.currentMapId
                                    ? `“${mapDisplayName(selectState.currentMapId)}”`
                                    : "Preparing map"}
                            </div>

                            <div
                                style={{
                                    width: "100%",
                                    maxWidth: 320,
                                    margin: "0 auto 8px",
                                    height: 18,
                                    background: "#1a1a1a",
                                    border: "3px solid #444",
                                    boxShadow: "inset 2px 2px 0 #0a0a0a",
                                    borderRadius: 2,
                                    overflow: "hidden",
                                }}
                            >
                                <div
                                    style={{
                                        width: `${loadPct}%`,
                                        height: "100%",
                                        background: "linear-gradient(180deg, #7dff7d 0%, #2d8a2d 55%, #1a5a1a 100%)",
                                        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35)",
                                        transition: "width 0.2s ease-out",
                                    }}
                                />
                            </div>
                            <div style={{ fontSize: 13, color: "#a8e8a8", fontWeight: "bold", marginBottom: 6 }}>
                                {loadPct}%
                            </div>

                            {selectState.mapLoadPhase ? (
                                <div style={{ fontSize: 12, color: "#ddd", lineHeight: 1.45, marginBottom: 4 }}>
                                    {selectState.mapLoadPhase}
                                </div>
                            ) : null}
                            {selectState.mapLoadDetail ? (
                                <div style={{ fontSize: 11, color: "#999", lineHeight: 1.4, marginBottom: 8 }}>
                                    {selectState.mapLoadDetail}
                                </div>
                            ) : null}
                            {selectState.mapLoadHeartbeat > 0 ? (
                                <div style={{ fontSize: 11, color: "#6cf", lineHeight: 1.4, marginBottom: 10 }}>
                                    Server active {selectState.mapLoadHeartbeat}s
                                    <span style={{ color: "#888" }}>
                                        {" "}
                                        — if the % stays still during JSON parse, this counter proves the server is
                                        running
                                    </span>
                                </div>
                            ) : null}

                            <div style={{ fontSize: 11, color: "#888", marginTop: 4, lineHeight: 1.5 }}>
                                Large maps can take several minutes. This screen closes when loading finishes.
                            </div>
                        </div>
                    </div>
                ) : null}

                {selectState.mapLoadError ? (
                    <div
                        style={{
                            margin: "12px 12px 0",
                            padding: "10px 12px",
                            background: "rgba(120,30,30,0.85)",
                            border: "2px solid #ff6666",
                            color: "#ffcccc",
                            fontSize: 12,
                            lineHeight: 1.5,
                        }}
                    >
                        {selectState.mapLoadError}
                    </div>
                ) : null}

                <div
                    style={{
                        padding: "20px 20px 12px",
                        textAlign: "center",
                        borderBottom: "2px solid #333",
                    }}
                >
                    <h1
                        style={{
                            margin: 0,
                            fontSize: 22,
                            letterSpacing: 2,
                            color: "#ffff55",
                            textShadow: "3px 3px 0 #3f3f00",
                            fontWeight: "bold",
                        }}
                    >
                        SELECT WORLD
                    </h1>
                    <p style={{ margin: "10px 0 0", fontSize: 12, color: "#b0b0b0", lineHeight: 1.5 }}>
                        Choose a map from{" "}
                        <span style={{ color: "#fff" }}>assets/maps/*.json</span>
                        {" "}before the world loads. Default uses{" "}
                        <span style={{ color: "#fff" }}>assets/map.json</span>.
                    </p>
                </div>

                <div
                    style={{
                        flex: 1,
                        overflowY: "auto",
                        padding: "12px 16px",
                        minHeight: 120,
                    }}
                >
                    {count === 0 ? (
                        <p style={{ margin: 0, fontSize: 13, color: "#ffaa66", lineHeight: 1.6 }}>
                            No maps found. Add one or more <code style={{ color: "#fff" }}>.json</code> files under{" "}
                            <code style={{ color: "#fff" }}>assets/maps/</code> (same format as map.json), or ensure{" "}
                            <code style={{ color: "#fff" }}>assets/map.json</code> exists for the default entry.
                        </p>
                    ) : (
                        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                            {selectState.availableMaps.map((mapId, index) => {
                                const selected = index === selectedIndex;
                                return (
                                    <li key={mapId}>
                                        <button
                                            type="button"
                                            onClick={() => setSelectedIndex(index)}
                                            onDoubleClick={play}
                                            style={{
                                                width: "100%",
                                                textAlign: "left",
                                                padding: "10px 12px",
                                                marginBottom: 6,
                                                cursor: "pointer",
                                                fontFamily: "inherit",
                                                fontSize: 14,
                                                color: selected ? "#ffffff" : "#c8c8c8",
                                                background: selected ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.04)",
                                                border: "2px solid",
                                                borderColor: selected ? "#ffffff" : "#444",
                                                borderLeftWidth: selected ? 6 : 2,
                                                borderLeftColor: selected ? "#55ff55" : "#444",
                                                boxShadow: selected ? "inset 0 0 0 1px rgba(255,255,255,0.15)" : "none",
                                            }}
                                        >
                                            {mapDisplayName(mapId)}
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>

                <div
                    style={{
                        padding: "14px 16px 18px",
                        borderTop: "2px solid #333",
                        display: "flex",
                        flexWrap: "wrap",
                        gap: 10,
                        alignItems: "center",
                    }}
                >
                    <button
                        type="button"
                        disabled={count === 0 || loading}
                        onClick={play}
                        style={{
                            padding: "10px 22px",
                            fontFamily: "inherit",
                            fontSize: 14,
                            fontWeight: "bold",
                            cursor: count === 0 || loading ? "not-allowed" : "pointer",
                            color: "#202020",
                            background: count === 0 || loading ? "#666" : "#55ff55",
                            border: "3px solid",
                            borderColor: count === 0 || loading ? "#444" : "#2a8a2a",
                            boxShadow: count === 0 || loading ? "none" : "inset -2px -2px 0 #2a8a2a, inset 2px 2px 0 #aaffaa",
                        }}
                    >
                        {loading ? "Loading…" : "Play selected world"}
                    </button>
                    <span style={{ fontSize: 11, color: "#888", flex: "1 1 140px" }}>
                        {loading ? "Please wait…" : "↑ ↓ to move · Enter to play"}
                    </span>
                </div>
            </div>
        </div>
    );
}

/** Second Esc within this window opens the menu (first Esc often exits pointer lock only). */
const GAME_MENU_DOUBLE_ESC_MS = 450;

const menuBackdropStyle: CSSProperties = {
    position: "fixed",
    inset: 0,
    zIndex: 50000,
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    backgroundColor: "rgba(0,0,0,0.55)",
    fontFamily: '"Courier New", Courier, ui-monospace, monospace',
    cursor: "default",
};

function GameMenuOverlay(props: { runtime: ClientRuntime; selectState: SandboxWorldSelectState }) {
    const { runtime, selectState } = props;
    const [open, setOpen] = useState(false);
    const [toast, setToast] = useState<string | null>(null);
    const openRef = useRef(false);
    openRef.current = open;
    const lastEscDownAtMs = useRef(0);

    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;

    useEffect(() => {
        if (!selectState.worldReady) {
            setOpen(false);
        }
    }, [selectState.worldReady]);

    useEffect(() => {
        if (!selectState.worldReady) {
            return;
        }
        const onKey = (e: KeyboardEvent) => {
            if (e.repeat) {
                return;
            }

            if (e.code === "KeyP") {
                e.preventDefault();
                setOpen(o => {
                    const next = !o;
                    if (next) {
                        exitPointerLockIfActive();
                    }
                    return next;
                });
                lastEscDownAtMs.current = 0;
                return;
            }

            if (e.key !== "Escape") {
                return;
            }

            if (openRef.current) {
                e.preventDefault();
                setOpen(false);
                lastEscDownAtMs.current = 0;
                return;
            }

            const now = performance.now();
            if (now - lastEscDownAtMs.current <= GAME_MENU_DOUBLE_ESC_MS) {
                e.preventDefault();
                exitPointerLockIfActive();
                setOpen(true);
                lastEscDownAtMs.current = 0;
            }
            else {
                lastEscDownAtMs.current = now;
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [selectState.worldReady]);

    useEffect(() => {
        if (!open) {
            return;
        }
        exitPointerLockIfActive();
    }, [open]);

    useEffect(() => {
        if (!toast) {
            return;
        }
        const t = window.setTimeout(() => setToast(null), 4500);
        return () => window.clearTimeout(t);
    }, [toast]);

    useEffect(() => {
        if (!room?.onMessage) {
            return;
        }
        const off = room.onMessage(SANDBOX_MENU_NOTIFY_MESSAGE, (payload: unknown) => {
            const text =
                payload && typeof payload === "object" && "text" in payload
                    && typeof (payload as { text: unknown }).text === "string"
                    ? (payload as { text: string }).text
                    : null;
            if (text) {
                setToast(text);
            }
        });
        return () => {
            off?.();
        };
    }, [room]);

    if (!selectState.worldReady) {
        return null;
    }

    return (
        <>
            {!open ? (
                <div
                    style={{
                        position: "fixed",
                        bottom: 12,
                        left: 12,
                        zIndex: 49990,
                        fontSize: 11,
                        color: "rgba(255,255,255,0.45)",
                        fontFamily: '"Courier New", Courier, ui-monospace, monospace',
                        pointerEvents: "none",
                        textShadow: "0 1px 2px #000",
                    }}
                >
                    P — game menu · Esc Esc — also (first Esc exits pointer lock in the browser)
                </div>
            ) : null}

            {toast ? (
                <div
                    style={{
                        position: "fixed",
                        top: 16,
                        left: "50%",
                        transform: "translateX(-50%)",
                        zIndex: 50001,
                        pointerEvents: "none",
                        maxWidth: "min(420px, 92vw)",
                        padding: "10px 16px",
                        background: "rgba(20,40,20,0.92)",
                        border: "2px solid #5a5",
                        color: "#dfd",
                        fontSize: 13,
                        fontFamily: '"Courier New", Courier, ui-monospace, monospace',
                        boxShadow: "4px 4px 0 rgba(0,0,0,0.4)",
                    }}
                >
                    {toast}
                </div>
            ) : null}

            {open ? (
                <div style={menuBackdropStyle}>
                    <div
                        style={{
                            width: "min(400px, 100%)",
                            padding: "20px 22px 22px",
                            background: "rgba(0,0,0,0.88)",
                            border: "4px solid #2a2a2a",
                            boxShadow: "inset 3px 3px 0 #5a5a5a, inset -3px -3px 0 #0a0a0a, 8px 8px 0 rgba(0,0,0,0.45)",
                            color: "#e0e0e0",
                        }}
                    >
                        <h2
                            style={{
                                margin: "0 0 8px",
                                fontSize: 18,
                                color: "#ffff55",
                                textShadow: "2px 2px 0 #3f3f00",
                            }}
                        >
                            GAME MENU
                        </h2>
                        <p style={{ margin: "0 0 16px", fontSize: 12, color: "#aaa", lineHeight: 1.5 }}>
                            Saves include your builds and player positions for this map. Files live under{" "}
                            <code style={{ color: "#fff" }}>data/world-saves/</code>. Load replaces the live world with
                            the last save for <code style={{ color: "#fff" }}>{mapDisplayName(selectState.currentMapId)}</code>.
                        </p>
                        <p style={{ margin: "0 0 16px", fontSize: 11, color: "#888", lineHeight: 1.45 }}>
                            Hotkeys: <code style={{ color: "#ccc" }}>P</code> toggles this menu.{" "}
                            <code style={{ color: "#ccc" }}>Esc</code> twice (quickly) also opens it; one{" "}
                            <code style={{ color: "#ccc" }}>Esc</code> closes the menu when it is open.
                        </p>
                        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                            <button
                                type="button"
                                onClick={() => runtime.sendMessage(SANDBOX_SAVE_NOW_MESSAGE, {})}
                                style={menuPrimaryButtonStyle}
                            >
                                Save now
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    if (
                                        !window.confirm(
                                            "Load the last save from disk? Unsaved changes since the last save will be lost.",
                                        )
                                    ) {
                                        return;
                                    }
                                    runtime.sendMessage(SANDBOX_LOAD_SAVE_MESSAGE, {});
                                }}
                                style={menuSecondaryButtonStyle}
                            >
                                Load save
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    if (
                                        !window.confirm(
                                            "Save and return to world select? You can pick this map again to keep playing.",
                                        )
                                    ) {
                                        return;
                                    }
                                    runtime.sendMessage(SANDBOX_EXIT_TO_MENU_MESSAGE, {});
                                    setOpen(false);
                                }}
                                style={menuSecondaryButtonStyle}
                            >
                                Exit to world select
                            </button>
                            <button
                                type="button"
                                onClick={() => setOpen(false)}
                                style={{ ...menuSecondaryButtonStyle, marginTop: 6 }}
                            >
                                Resume (Esc or P)
                            </button>
                        </div>
                    </div>
                </div>
            ) : null}
        </>
    );
}

const menuPrimaryButtonStyle: CSSProperties = {
    padding: "10px 16px",
    fontFamily: "inherit",
    fontSize: 14,
    fontWeight: "bold",
    cursor: "pointer",
    color: "#202020",
    background: "#55ff55",
    border: "3px solid #2a8a2a",
    boxShadow: "inset -2px -2px 0 #2a8a2a, inset 2px 2px 0 #aaffaa",
};

const menuSecondaryButtonStyle: CSSProperties = {
    padding: "10px 16px",
    fontFamily: "inherit",
    fontSize: 14,
    cursor: "pointer",
    color: "#e8e8e8",
    background: "rgba(255,255,255,0.08)",
    border: "2px solid #555",
};

export default function PluginSandboxWorldSelectClient(): ClientPlugin {
    return new ClientPlugin({
        id: "sandbox-world-select",
        name: "Sandbox world select",
        version: "0.0.1",
        description: "Minecraft-style map picker UI.",
        author: "sandbox",
        dependencies: [],
        init: async (runtime: ClientRuntime, state: PluginState) => {
            const selectState = state as SandboxWorldSelectState;
            runtime.addOverlay(
                <>
                    <WorldSelectOverlay runtime={runtime} selectState={selectState} />
                    <GameMenuOverlay runtime={runtime} selectState={selectState} />
                </>,
            );
        },
    });
}
