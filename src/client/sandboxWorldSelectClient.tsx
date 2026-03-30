import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ClientPlugin, type ClientRuntime } from "@hytopia.com/neo-core/client";
import type { PluginState } from "@hytopia.com/neo-core/shared";
import {
    SANDBOX_EXIT_TO_MENU_MESSAGE,
    SANDBOX_GENERATE_SEED_MAP_MESSAGE,
    SANDBOX_LOAD_SAVE_MESSAGE,
    SANDBOX_MENU_NOTIFY_MESSAGE,
    SANDBOX_SAVE_NOW_MESSAGE,
    SANDBOX_SEED_GENERATION_PROGRESS_MESSAGE,
    SANDBOX_WORLD_SELECT_MESSAGE,
    SandboxWorldSelectState,
} from "../shared/sandboxWorldSelectState.ts";
import type { SurvivalModeState } from "../shared/survivalModeState.ts";
import { SandboxWorldEditorSeedPreview } from "./SandboxWorldEditorSeedPreview.tsx";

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

/** CRA dev server for `hyworldeditor/world-editor` (`npm start` → port 3000). Override with VITE_WORLD_EDITOR_URL. */
function getWorldEditorDevUrl(): string {
    const fromEnv = import.meta.env.VITE_WORLD_EDITOR_URL?.trim();
    return fromEnv && fromEnv.length > 0 ? fromEnv : "http://localhost:3000";
}

type ConnectionLike = {
    room?: {
        onStateChange(cb: () => void): (() => void) | undefined;
        onMessage?(type: string, cb: (payload: unknown) => void): (() => void) | undefined;
        state?: {
            plugins?: {
                get(id: string): unknown;
            };
        };
    };
};

/** Survival key hints in the game menu only when the survival ruleset is active (creative block browser hidden). */
function isSurvivalControlsContext(raw: unknown): boolean {
    if (raw == null || typeof raw !== "object") {
        return false;
    }
    return (raw as SurvivalModeState).hideCreativeInventory === true;
}

type CreateWorldTab = "seed" | "editor";

type WorldSizePreset = "small" | "medium" | "large" | "experimental" | "custom";

/** Preset X width, Z depth, Y height (blocks). Server clamps to SANDBOX_MAX_SEED_WORLD_BLOCKS / SANDBOX_MAX_SEED_BLOCK_HEIGHT. */
const WORLD_PRESETS: Record<Exclude<WorldSizePreset, "custom">, { label: string; width: number; height: number; depth: number }> = {
    small: { label: "Small", width: 300, height: 64, depth: 300 },
    medium: { label: "Medium", width: 500, height: 64, depth: 500 },
    large: { label: "Large", width: 750, height: 64, depth: 750 },
    experimental: { label: "Experimental (thin shell)", width: 1000, height: 16, depth: 1000 },
};

const DEFAULT_MAX_HORIZ_CLIENT_HINT = 2048;
const DEFAULT_MAX_HEIGHT_CLIENT_HINT = 512;

function CreateWorldEditorModal(props: { open: boolean; onClose: () => void; runtime: ClientRuntime }) {
    const { open, onClose, runtime } = props;
    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;

    const [tab, setTab] = useState<CreateWorldTab>("seed");
    const [mapNameInput, setMapNameInput] = useState("");
    const [sizePreset, setSizePreset] = useState<WorldSizePreset>("medium");
    /** Used when sizePreset === "custom" — width (X), height (Y), depth (Z) in blocks. */
    const [worldXStr, setWorldXStr] = useState("500");
    const [worldYStr, setWorldYStr] = useState("64");
    const [worldZStr, setWorldZStr] = useState("500");
    /** Optional POI pass: writes `environmentFeatures` into map JSON (empty manifest OK — uses placeholder GLTFs). */
    const [envPoiEnabled, setEnvPoiEnabled] = useState(false);
    const [envPoiCitiesStr, setEnvPoiCitiesStr] = useState("2");
    const [envPoiTownsStr, setEnvPoiTownsStr] = useState("6");
    const [envPoiFarmsStr, setEnvPoiFarmsStr] = useState("10");
    const [envPoiSpacingStr, setEnvPoiSpacingStr] = useState("96");
    const [generating, setGenerating] = useState(false);
    const [seedGenProgress, setSeedGenProgress] = useState<{ percent: number; detail: string } | null>(null);
    const [copied, setCopied] = useState(false);
    const url = getWorldEditorDevUrl();

    useEffect(() => {
        if (!open) {
            setCopied(false);
            setGenerating(false);
            setSeedGenProgress(null);
        }
    }, [open]);

    useEffect(() => {
        if (!generating) {
            return;
        }
        const t = window.setTimeout(() => {
            setGenerating(false);
            setSeedGenProgress(null);
        }, 3_600_000);
        return () => window.clearTimeout(t);
    }, [generating]);

    useEffect(() => {
        if (!open || !room?.onMessage) {
            return;
        }
        const offProgress = room.onMessage(SANDBOX_SEED_GENERATION_PROGRESS_MESSAGE, (payload: unknown) => {
            const o = payload && typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : null;
            const percent = typeof o?.percent === "number" ? Math.round(o.percent) : 0;
            const detail = typeof o?.detail === "string" ? o.detail : "";
            setSeedGenProgress({ percent, detail });
        });
        const offDone = room.onMessage(SANDBOX_MENU_NOTIFY_MESSAGE, (payload: unknown) => {
            const o = payload && typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : null;
            if (o?.seedGenerationComplete === true || o?.seedGenerationFail === true) {
                setGenerating(false);
                setSeedGenProgress(null);
            }
        });
        return () => {
            offProgress?.();
            offDone?.();
        };
    }, [open, room]);

    useEffect(() => {
        if (!open) {
            return;
        }
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                if (generating) {
                    return;
                }
                onClose();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, onClose, generating]);

    const copyUrl = useCallback(async () => {
        try {
            await navigator.clipboard.writeText(url);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
        } catch {
            setCopied(false);
        }
    }, [url]);

    const openEditor = useCallback(() => {
        window.open(url, "_blank", "noopener,noreferrer");
    }, [url]);

    const terrainSeed = mapNameInput.trim();
    const nameValid = terrainSeed.length > 0;

    const resolvedSize = (() => {
        if (sizePreset !== "custom") {
            const p = WORLD_PRESETS[sizePreset];
            return { worldWidth: p.width, worldHeight: p.height, worldDepth: p.depth, valid: true };
        }
        const w = Math.floor(Number(worldXStr.trim()));
        const h = Math.floor(Number(worldYStr.trim()));
        const d = Math.floor(Number(worldZStr.trim()));
        if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(d)) {
            return { worldWidth: 0, worldHeight: 0, worldDepth: 0, valid: false };
        }
        const valid = w >= 16 && d >= 16 && h >= 16;
        return { worldWidth: w, worldHeight: h, worldDepth: d, valid };
    })();

    const resolvedEnvPoi = (() => {
        if (!envPoiEnabled) {
            return { valid: true as const, cities: 0, towns: 0, farms: 0, minSpacingBlocks: 96 };
        }
        const cities = Math.floor(Number(envPoiCitiesStr.trim()));
        const towns = Math.floor(Number(envPoiTownsStr.trim()));
        const farms = Math.floor(Number(envPoiFarmsStr.trim()));
        const minSpacingBlocks = Math.floor(Number(envPoiSpacingStr.trim()));
        if (
            !Number.isFinite(cities) ||
            !Number.isFinite(towns) ||
            !Number.isFinite(farms) ||
            !Number.isFinite(minSpacingBlocks)
        ) {
            return { valid: false as const, cities: 0, towns: 0, farms: 0, minSpacingBlocks: 0 };
        }
        const valid =
            cities >= 0 &&
            cities <= 50 &&
            towns >= 0 &&
            towns <= 50 &&
            farms >= 0 &&
            farms <= 50 &&
            minSpacingBlocks >= 8 &&
            minSpacingBlocks <= 512;
        return { valid, cities, towns, farms, minSpacingBlocks };
    })();

    const canGenerate = nameValid && resolvedSize.valid && resolvedEnvPoi.valid;

    const onGenerateSeedMap = useCallback(() => {
        if (generating || !mapNameInput.trim()) {
            return;
        }
        let worldWidth: number;
        let worldHeight: number;
        let worldDepth: number;
        if (sizePreset !== "custom") {
            const p = WORLD_PRESETS[sizePreset];
            worldWidth = p.width;
            worldHeight = p.height;
            worldDepth = p.depth;
        }
        else {
            worldWidth = Math.floor(Number(worldXStr.trim()));
            worldHeight = Math.floor(Number(worldYStr.trim()));
            worldDepth = Math.floor(Number(worldZStr.trim()));
            if (
                !Number.isFinite(worldWidth) ||
                !Number.isFinite(worldHeight) ||
                !Number.isFinite(worldDepth) ||
                worldWidth < 16 ||
                worldDepth < 16 ||
                worldHeight < 16
            ) {
                return;
            }
        }
        const seed = mapNameInput.trim();
        setGenerating(true);
        setSeedGenProgress({ percent: 0, detail: "Sending request…" });
        runtime.sendMessage(SANDBOX_GENERATE_SEED_MAP_MESSAGE, {
            seed,
            mapName: seed,
            worldWidth,
            worldHeight,
            worldDepth,
            ...(envPoiEnabled
                ? {
                      environmentFeatures: {
                          enabled: true,
                          cities: resolvedEnvPoi.cities,
                          towns: resolvedEnvPoi.towns,
                          farms: resolvedEnvPoi.farms,
                          minSpacingBlocks: resolvedEnvPoi.minSpacingBlocks,
                      },
                  }
                : {}),
        });
    }, [
        envPoiCitiesStr,
        envPoiEnabled,
        envPoiFarmsStr,
        envPoiSpacingStr,
        envPoiTownsStr,
        generating,
        mapNameInput,
        resolvedEnvPoi.cities,
        resolvedEnvPoi.farms,
        resolvedEnvPoi.minSpacingBlocks,
        resolvedEnvPoi.towns,
        runtime,
        sizePreset,
        worldXStr,
        worldYStr,
        worldZStr,
    ]);

    if (!open) {
        return null;
    }

    const panelStyle: CSSProperties = {
        width: "min(500px, 100%)",
        maxHeight: "min(680px, 92vh)",
        overflowY: "auto",
        padding: "22px 24px 24px",
        background: "rgba(0,0,0,0.92)",
        border: "4px solid #2a2a2a",
        boxShadow: "inset 3px 3px 0 #5a5a5a, inset -3px -3px 0 #0a0a0a, 8px 8px 0 rgba(0,0,0,0.45)",
        color: "#e0e0e0",
        fontFamily: '"Courier New", Courier, ui-monospace, monospace',
    };

    const btnRow: CSSProperties = {
        display: "flex",
        flexWrap: "wrap",
        gap: 10,
        marginTop: 18,
    };

    const tabBtn = (active: boolean): CSSProperties => ({
        flex: 1,
        padding: "8px 10px",
        fontFamily: "inherit",
        fontSize: 12,
        fontWeight: "bold",
        cursor: "pointer",
        border: "2px solid",
        borderColor: active ? "#7ddbff" : "#444",
        background: active ? "rgba(125,219,255,0.2)" : "rgba(255,255,255,0.06)",
        color: active ? "#bff" : "#aaa",
    });

    const inputStyle: CSSProperties = {
        width: "100%",
        boxSizing: "border-box",
        marginTop: 6,
        padding: "8px 10px",
        fontFamily: "inherit",
        fontSize: 13,
        background: "#1a1a1a",
        border: "2px solid #444",
        color: "#eee",
    };

    return (
        <div
            role="presentation"
            title={generating ? "Map generation in progress — use the panel to stay focused" : undefined}
            style={{
                position: "fixed",
                inset: 0,
                zIndex: 50001,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 20,
                background: generating ? "rgba(0,0,0,0.78)" : "rgba(0,0,0,0.65)",
                pointerEvents: "auto",
            }}
            onClick={e => {
                if (e.target !== e.currentTarget) {
                    return;
                }
                if (generating) {
                    return;
                }
                onClose();
            }}
        >
            <div style={panelStyle} onClick={e => e.stopPropagation()}>
                <h2
                    style={{
                        margin: "0 0 12px",
                        fontSize: 18,
                        color: "#7ddbff",
                        textShadow: "2px 2px 0 #1a3a50",
                    }}
                >
                    Create world
                </h2>
                <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                    <button
                        type="button"
                        disabled={generating}
                        style={{
                            ...tabBtn(tab === "seed"),
                            opacity: generating ? 0.45 : 1,
                            cursor: generating ? "not-allowed" : "pointer",
                        }}
                        onClick={() => setTab("seed")}
                    >
                        From seed (in game)
                    </button>
                    <button
                        type="button"
                        disabled={generating}
                        style={{
                            ...tabBtn(tab === "editor"),
                            opacity: generating ? 0.45 : 1,
                            cursor: generating ? "not-allowed" : "pointer",
                        }}
                        onClick={() => setTab("editor")}
                    >
                        External editor
                    </button>
                </div>

                {tab === "seed" ? (
                    <>
                        <p style={{ margin: "0 0 10px", fontSize: 12, color: "#bbb", lineHeight: 1.55 }}>
                            Full <strong style={{ color: "#fff" }}>HYTOPIA World Editor</strong> terrain pipeline (heightmap,
                            biomes, water, caves, ores, trees) on the server. Saved under{" "}
                            <code style={{ color: "#fff" }}>assets/maps/</code>.{" "}
                            <strong style={{ color: "#aaa" }}>Experimental (thin)</strong> still uses on-demand columns only.
                        </p>
                        <p style={{ margin: "0 0 12px", fontSize: 11, color: "#9a9", lineHeight: 1.5 }}>
                            <strong style={{ color: "#ccc" }}>Map name</strong> is the terrain seed.{" "}
                            <strong style={{ color: "#ccc" }}>World size</strong> is in blocks: X/Z = ground width/depth (map
                            centered on origin), Y = height (block columns run 0 … Y−1).                             Worlds larger than 1000×1000×16 (any axis) stream to disk on the server. Beyond ~20k column
                            chunks, creation switches to on-demand columns (thin procedural) so the browser/server does not
                            OOM — override with <code style={{ color: "#aaf" }}>SANDBOX_SEED_FULL_BAKE_MAX_CHUNKS</code>.
                            Larger maps take longer to generate.
                            Server default max ≈{DEFAULT_MAX_HORIZ_CLIENT_HINT}×{DEFAULT_MAX_HORIZ_CLIENT_HINT} horizontal and Y
                            ≤{DEFAULT_MAX_HEIGHT_CLIENT_HINT} — tune with{" "}
                            <code style={{ color: "#aaf" }}>SANDBOX_MAX_SEED_WORLD_BLOCKS</code> and{" "}
                            <code style={{ color: "#aaf" }}>SANDBOX_MAX_SEED_BLOCK_HEIGHT</code>.
                        </p>
                        <label style={{ fontSize: 11, color: "#888", display: "block", marginTop: 4 }}>
                            Map name (terrain seed &amp; file name — required)
                            <input
                                type="text"
                                value={mapNameInput}
                                onChange={e => setMapNameInput(e.target.value)}
                                placeholder="e.g. my-realm"
                                style={inputStyle}
                                autoComplete="off"
                                disabled={generating}
                            />
                        </label>
                        {terrainSeed ? (
                            <SandboxWorldEditorSeedPreview
                                seed={terrainSeed}
                                widthBlocks={resolvedSize.valid ? resolvedSize.worldWidth : 120}
                                depthBlocks={resolvedSize.valid ? resolvedSize.worldDepth : 120}
                                heightBlocks={resolvedSize.valid ? resolvedSize.worldHeight : 64}
                            />
                        ) : null}
                        <div style={{ marginTop: 12 }}>
                            <span style={{ fontSize: 11, color: "#888", display: "block", marginBottom: 8 }}>
                                World size
                            </span>
                            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                                {(["small", "medium", "large", "experimental"] as const).map(key => {
                                    const p = WORLD_PRESETS[key];
                                    const active = sizePreset === key;
                                    return (
                                        <button
                                            key={key}
                                            type="button"
                                            disabled={generating}
                                            onClick={() => {
                                                setSizePreset(key);
                                                setWorldXStr(String(p.width));
                                                setWorldYStr(String(p.height));
                                                setWorldZStr(String(p.depth));
                                            }}
                                            style={{
                                                padding: "10px 12px",
                                                fontFamily: "inherit",
                                                fontSize: 13,
                                                fontWeight: "bold",
                                                textAlign: "left",
                                                cursor: generating ? "not-allowed" : "pointer",
                                                opacity: generating ? 0.5 : 1,
                                                border: "2px solid",
                                                borderColor: active ? "#7ddbff" : "#555",
                                                background: active ? "rgba(125,219,255,0.18)" : "rgba(255,255,255,0.06)",
                                                color: active ? "#dff" : "#ccc",
                                            }}
                                        >
                                            {p.label}: {p.width} × {p.depth} × {p.height} blocks
                                            <span style={{ display: "block", fontSize: 10, fontWeight: "normal", color: "#888", marginTop: 2 }}>
                                                {p.width} wide, {p.depth} deep, {p.height} tall
                                            </span>
                                        </button>
                                    );
                                })}
                                <button
                                    type="button"
                                    disabled={generating}
                                    onClick={() => setSizePreset("custom")}
                                    style={{
                                        padding: "8px 12px",
                                        fontFamily: "inherit",
                                        fontSize: 12,
                                        cursor: generating ? "not-allowed" : "pointer",
                                        opacity: generating ? 0.5 : 1,
                                        border: "2px solid",
                                        borderColor: sizePreset === "custom" ? "#7ddbff" : "#555",
                                        background: sizePreset === "custom" ? "rgba(125,219,255,0.12)" : "rgba(255,255,255,0.04)",
                                        color: sizePreset === "custom" ? "#bff" : "#999",
                                    }}
                                >
                                    Custom (X · Y · Z blocks)
                                </button>
                            </div>
                            {sizePreset === "custom" ? (
                                <div
                                    style={{
                                        display: "grid",
                                        gridTemplateColumns: "1fr 1fr 1fr",
                                        gap: 8,
                                        marginTop: 10,
                                    }}
                                >
                                    {(
                                        [
                                            ["X width", worldXStr, setWorldXStr],
                                            ["Y height", worldYStr, setWorldYStr],
                                            ["Z depth", worldZStr, setWorldZStr],
                                        ] as const
                                    ).map(([label, value, setVal]) => (
                                        <label key={label} style={{ fontSize: 10, color: "#777", display: "block" }}>
                                            {label}
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                value={value}
                                                onChange={e => setVal(e.target.value)}
                                                placeholder="16+"
                                                style={{ ...inputStyle, marginTop: 4 }}
                                                autoComplete="off"
                                                disabled={generating}
                                            />
                                        </label>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                        <div
                            style={{
                                marginTop: 16,
                                padding: "12px 12px 14px",
                                background: "rgba(40,35,25,0.45)",
                                border: "2px solid #554433",
                            }}
                        >
                            <label
                                style={{
                                    display: "flex",
                                    alignItems: "flex-start",
                                    gap: 10,
                                    cursor: generating ? "not-allowed" : "pointer",
                                    fontSize: 12,
                                    color: "#ccc",
                                    lineHeight: 1.45,
                                }}
                            >
                                <input
                                    type="checkbox"
                                    checked={envPoiEnabled}
                                    disabled={generating}
                                    onChange={e => setEnvPoiEnabled(e.target.checked)}
                                    style={{ marginTop: 2, width: 16, height: 16, flexShrink: 0 }}
                                />
                                <span>
                                    <strong style={{ color: "#e8c97a" }}>Environment POIs</strong> (Rust / DayZ-style): seed
                                    random <strong style={{ color: "#fff" }}>cities</strong>,{" "}
                                    <strong style={{ color: "#fff" }}>towns</strong>, and{" "}
                                    <strong style={{ color: "#fff" }}>farms</strong> as{" "}
                                    <code style={{ color: "#9cf" }}>environmentFeatures</code> in the saved map JSON.
                                    Default manifest is{" "}
                                    <code style={{ color: "#9cf" }}>assets/models/environment/manifest.json</code> (can
                                    be empty — colored cube placeholders are used until you add GLTF paths). Override
                                    with{" "}
                                    <code style={{ color: "#9cf" }}>SANDBOX_WORLD_EDITOR_MODELS_MANIFEST</code>. Leave
                                    unchecked to follow{" "}
                                    <code style={{ color: "#9cf" }}>SANDBOX_SEED_ENVIRONMENT_FEATURES</code> only.
                                </span>
                            </label>
                            {envPoiEnabled ? (
                                <div
                                    style={{
                                        display: "grid",
                                        gridTemplateColumns: "1fr 1fr",
                                        gap: 8,
                                        marginTop: 12,
                                    }}
                                >
                                    {(
                                        [
                                            ["Cities", envPoiCitiesStr, setEnvPoiCitiesStr],
                                            ["Towns", envPoiTownsStr, setEnvPoiTownsStr],
                                            ["Farms", envPoiFarmsStr, setEnvPoiFarmsStr],
                                            ["Min spacing (blocks)", envPoiSpacingStr, setEnvPoiSpacingStr],
                                        ] as const
                                    ).map(([label, value, setVal]) => (
                                        <label key={label} style={{ fontSize: 10, color: "#888", display: "block" }}>
                                            {label}
                                            <input
                                                type="text"
                                                inputMode="numeric"
                                                value={value}
                                                onChange={e => setVal(e.target.value)}
                                                style={{ ...inputStyle, marginTop: 4 }}
                                                autoComplete="off"
                                                disabled={generating}
                                            />
                                        </label>
                                    ))}
                                </div>
                            ) : null}
                            {envPoiEnabled && !resolvedEnvPoi.valid ? (
                                <p style={{ margin: "10px 0 0", fontSize: 10, color: "#f88", lineHeight: 1.4 }}>
                                    POI counts must be 0–50; spacing 8–512 blocks.
                                </p>
                            ) : null}
                        </div>
                        <div style={btnRow}>
                            <button
                                type="button"
                                disabled={generating || !canGenerate}
                                onClick={onGenerateSeedMap}
                                style={{
                                    padding: "10px 18px",
                                    fontFamily: "inherit",
                                    fontSize: 14,
                                    fontWeight: "bold",
                                    cursor: generating || !canGenerate ? "not-allowed" : "pointer",
                                    color: "#102028",
                                    background: generating || !canGenerate ? "#555" : "#7ddbff",
                                    border: "3px solid #3a9cbd",
                                    boxShadow: generating || !canGenerate ? "none" : "inset -2px -2px 0 #3a9cbd, inset 2px 2px 0 #bff",
                                }}
                            >
                                {generating ? "Generating…" : "Generate & save map"}
                            </button>
                            <button
                                type="button"
                                disabled={generating}
                                onClick={onClose}
                                style={{
                                    padding: "10px 16px",
                                    fontFamily: "inherit",
                                    fontSize: 13,
                                    cursor: generating ? "not-allowed" : "pointer",
                                    opacity: generating ? 0.5 : 1,
                                    color: "#e8e8e8",
                                    background: "rgba(255,255,255,0.06)",
                                    border: "2px solid #444",
                                }}
                            >
                                Back
                            </button>
                        </div>
                        {generating && seedGenProgress ? (
                            <div style={{ marginTop: 14, padding: "10px 12px", background: "rgba(30,50,70,0.5)", border: "2px solid #3a6a8a" }}>
                                <div style={{ fontSize: 13, fontWeight: "bold", color: "#9df" }}>
                                    {seedGenProgress.percent}% — {seedGenProgress.detail}
                                </div>
                                <div style={{ marginTop: 6, height: 8, background: "#1a1a1a", border: "1px solid #444" }}>
                                    <div
                                        style={{
                                            width: `${Math.min(100, Math.max(0, seedGenProgress.percent))}%`,
                                            height: "100%",
                                            background: "linear-gradient(90deg, #2a8a8a, #7ddbff)",
                                            transition: "width 0.25s ease-out",
                                        }}
                                    />
                                </div>
                                <p style={{ margin: "8px 0 0", fontSize: 10, color: "#888", lineHeight: 1.45 }}>
                                    {sizePreset === "experimental"
                                        ? "Experimental thin worlds only store the seed and bounds — creation should finish almost immediately; terrain is built on the server near players as they play."
                                        : "Big worlds can take many minutes. The server is still working if this percentage moves. Do not close the game unless you want to cancel."}{" "}
                                    <strong style={{ color: "#9bc" }}>
                                        Do not click outside this panel or press Esc — the dialog stays locked until the server
                                        finishes; your map is written to assets/maps/ on the server.
                                    </strong>
                                </p>
                            </div>
                        ) : null}
                    </>
                ) : (
                    <>
                        <p style={{ margin: "0 0 12px", fontSize: 12, color: "#bbb", lineHeight: 1.55 }}>
                            Full <strong style={{ color: "#fff" }}>HYTOPIA World Editor</strong> in{" "}
                            <code style={{ color: "#9f9" }}>hyworldeditor/world-editor</code> for hand sculpting,
                            entities, and exports. Save JSON into <code style={{ color: "#fff" }}>assets/maps/</code>.
                        </p>
                        <pre
                            style={{
                                margin: "0 0 14px",
                                padding: "10px 12px",
                                fontSize: 11,
                                lineHeight: 1.45,
                                background: "#1a1a1a",
                                border: "2px solid #444",
                                color: "#cfc",
                                overflowX: "auto",
                            }}
                        >
                            cd hyworldeditor/world-editor{"\n"}
                            npm install{"\n"}
                            npm start
                        </pre>
                        <p style={{ margin: "0 0 6px", fontSize: 11, color: "#888" }}>
                            <code style={{ color: "#ff9", wordBreak: "break-all" }}>{url}</code>
                        </p>
                        {copied ? (
                            <p style={{ margin: "8px 0 0", fontSize: 12, color: "#7f7" }}>URL copied.</p>
                        ) : null}
                        <div style={btnRow}>
                            <button
                                type="button"
                                onClick={openEditor}
                                style={{
                                    padding: "10px 18px",
                                    fontFamily: "inherit",
                                    fontSize: 14,
                                    fontWeight: "bold",
                                    cursor: "pointer",
                                    color: "#102028",
                                    background: "#7ddbff",
                                    border: "3px solid #3a9cbd",
                                    boxShadow: "inset -2px -2px 0 #3a9cbd, inset 2px 2px 0 #bff",
                                }}
                            >
                                Open World Editor
                            </button>
                            <button
                                type="button"
                                onClick={copyUrl}
                                style={{
                                    padding: "10px 16px",
                                    fontFamily: "inherit",
                                    fontSize: 13,
                                    cursor: "pointer",
                                    color: "#e8e8e8",
                                    background: "rgba(255,255,255,0.1)",
                                    border: "2px solid #555",
                                }}
                            >
                                Copy URL
                            </button>
                            <button
                                type="button"
                                disabled={generating}
                                onClick={onClose}
                                style={{
                                    padding: "10px 16px",
                                    fontFamily: "inherit",
                                    fontSize: 13,
                                    cursor: generating ? "not-allowed" : "pointer",
                                    opacity: generating ? 0.5 : 1,
                                    color: "#e8e8e8",
                                    background: "rgba(255,255,255,0.06)",
                                    border: "2px solid #444",
                                }}
                            >
                                Back
                            </button>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}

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
    /** Ticks every second in the browser while the overlay is up — independent of server patches. */
    const [loadElapsedSec, setLoadElapsedSec] = useState(0);
    const loadElapsedStartRef = useRef(0);
    const [createWorldOpen, setCreateWorldOpen] = useState(false);
    const closeCreateWorld = useCallback(() => setCreateWorldOpen(false), []);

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
        if (!loading) {
            setLoadElapsedSec(0);
            return;
        }
        loadElapsedStartRef.current = Date.now();
        setLoadElapsedSec(0);
        const id = window.setInterval(() => {
            setLoadElapsedSec(Math.floor((Date.now() - loadElapsedStartRef.current) / 1000));
        }, 1000);
        return () => window.clearInterval(id);
    }, [loading]);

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
                            <div style={{ fontSize: 11, color: "#6cf", lineHeight: 1.45, marginBottom: 10 }}>
                                <div style={{ marginBottom: 4 }}>
                                    Elapsed {loadElapsedSec}s (this tab)
                                    {selectState.mapLoadHeartbeat > 0 ? (
                                        <span style={{ color: "#9dd" }}>
                                            {" "}
                                            · server clock {selectState.mapLoadHeartbeat}s
                                        </span>
                                    ) : null}
                                </div>
                                <div style={{ color: "#888" }}>
                                    If the chunk counter (e.g. 881 / 3249) or % moves occasionally, loading is still in
                                    progress. If both timers freeze for a long time, the process may be stuck.
                                </div>
                            </div>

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
                    <button
                        type="button"
                        disabled={loading}
                        onClick={() => {
                            exitPointerLockIfActive();
                            setCreateWorldOpen(true);
                        }}
                        style={{
                            padding: "10px 18px",
                            fontFamily: "inherit",
                            fontSize: 14,
                            fontWeight: "bold",
                            cursor: loading ? "not-allowed" : "pointer",
                            color: "#102028",
                            background: loading ? "#555" : "#7ddbff",
                            border: "3px solid",
                            borderColor: loading ? "#444" : "#3a9cbd",
                            boxShadow: loading ? "none" : "inset -2px -2px 0 #3a9cbd, inset 2px 2px 0 #bff",
                        }}
                    >
                        Create world
                    </button>
                    <span style={{ fontSize: 11, color: "#888", flex: "1 1 140px" }}>
                        {loading ? "Please wait…" : "↑ ↓ to move · Enter to play"}
                    </span>
                </div>
            </div>
            <CreateWorldEditorModal open={createWorldOpen} onClose={closeCreateWorld} runtime={runtime} />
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

const menuTabActiveStyle: CSSProperties = {
    padding: "8px 14px",
    fontFamily: "inherit",
    fontSize: 12,
    fontWeight: "bold",
    cursor: "pointer",
    color: "#101010",
    background: "#dddd55",
    border: "2px solid #888822",
    boxShadow: "inset 1px 1px 0 #ffffaa",
};

const menuTabInactiveStyle: CSSProperties = {
    padding: "8px 14px",
    fontFamily: "inherit",
    fontSize: 12,
    cursor: "pointer",
    color: "#bbb",
    background: "#2a2a2a",
    border: "2px solid #444",
};

function controlsRow(keyLabel: string, description: string) {
    return (
        <div
            style={{
                display: "grid",
                gridTemplateColumns: "minmax(100px, 38%) 1fr",
                gap: "6px 12px",
                fontSize: 12,
                marginBottom: 7,
                alignItems: "start",
            }}
        >
            <code style={{ color: "#8cc8ff", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{keyLabel}</code>
            <span style={{ color: "#ccc", lineHeight: 1.45 }}>{description}</span>
        </div>
    );
}

function GameMenuControlsPanel(props: { survivalActive: boolean }) {
    const { survivalActive } = props;
    return (
        <>
            <p style={{ margin: "0 0 14px", fontSize: 11, color: "#888", lineHeight: 1.45 }}>
                Quick reference for testers. These bindings are fixed in this build (no remapping UI yet).
            </p>

            <div style={{ fontSize: 13, color: "#ffff99", margin: "0 0 6px" }}>Menu</div>
            {controlsRow("P", "Open / close game menu (save, load, exit to world select).")}
            {controlsRow("Esc Esc", "Open menu when closed (double-tap quickly; first Esc often releases pointer lock).")}
            {controlsRow("Esc", "Close menu when it is open.")}

            <div style={{ borderTop: "1px solid #444", margin: "12px 0 10px" }} />
            <div style={{ fontSize: 13, color: "#ffff99", margin: "0 0 6px" }}>Movement &amp; camera</div>
            {controlsRow("W A S D", "Move.")}
            {controlsRow("Mouse", "Look around (pointer lock on canvas).")}
            {controlsRow("Space", "Jump. Double-tap Space toggles fly mode (not while swimming).")}
            {controlsRow("W W", "Double-tap W, then hold W to sprint.")}
            {controlsRow("V", "Toggle third person.")}

            <div style={{ borderTop: "1px solid #444", margin: "12px 0 10px" }} />
            <div style={{ fontSize: 13, color: "#ffff99", margin: "0 0 6px" }}>Hotbar &amp; creative</div>
            {controlsRow("1 – 9", "Select hotbar slot.")}

            {survivalActive ? (
                <>
                    <div style={{ borderTop: "1px solid #444", margin: "12px 0 10px" }} />
                    <div style={{ fontSize: 13, color: "#ffff99", margin: "0 0 6px" }}>Survival</div>
                    {controlsRow("LMB", "Melee attack.")}
                    {controlsRow("R", "Fire bow (arrow must be in hotbar or stash; bow-type item selected).")}
                    {controlsRow("I", "Open backpack / drag items; drop from pack to place item in the world.")}
                    {controlsRow("E", "Search loot pile or pick up nearest ground item.")}
                    {controlsRow(
                        "T",
                        "Trade with nearest vendor — pay Hyscrap (hyscrap item); limited stock per stand.",
                    )}
                    {controlsRow("F / G", "Eat selected food / drink selected water.")}
                    {controlsRow("B", "Use bandage (stops bleeding).")}
                </>
            ) : null}

            <p style={{ margin: "14px 0 0", fontSize: 10, color: "#666", lineHeight: 1.4 }}>
                In creative, the block browser may use other keys depending on plugins; survival mode hides that browser
                when configured.
            </p>
        </>
    );
}

type GameMenuPanel = "main" | "controls";

function GameMenuOverlay(props: { runtime: ClientRuntime; selectState: SandboxWorldSelectState }) {
    const { runtime, selectState } = props;
    const [open, setOpen] = useState(false);
    const [panel, setPanel] = useState<GameMenuPanel>("main");
    const [toast, setToast] = useState<string | null>(null);
    const [, menuStateBump] = useState(0);
    const openRef = useRef(false);
    openRef.current = open;
    const lastEscDownAtMs = useRef(0);

    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;
    const survivalStateRaw = room?.state?.plugins?.get("sandbox-survival");
    const survivalActive = isSurvivalControlsContext(survivalStateRaw);

    useEffect(() => {
        if (!room?.onStateChange) {
            return;
        }
        const off = room.onStateChange(() => menuStateBump(n => n + 1));
        return () => {
            off?.();
        };
    }, [room]);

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
                        setPanel("main");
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
                setPanel("main");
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
                            width: "min(440px, 100%)",
                            maxHeight: "min(92vh, 620px)",
                            overflowY: "auto",
                            padding: "20px 22px 22px",
                            background: "rgba(0,0,0,0.88)",
                            border: "4px solid #2a2a2a",
                            boxShadow: "inset 3px 3px 0 #5a5a5a, inset -3px -3px 0 #0a0a0a, 8px 8px 0 rgba(0,0,0,0.45)",
                            color: "#e0e0e0",
                        }}
                    >
                        <h2
                            style={{
                                margin: "0 0 10px",
                                fontSize: 18,
                                color: "#ffff55",
                                textShadow: "2px 2px 0 #3f3f00",
                            }}
                        >
                            GAME MENU
                        </h2>
                        <div
                            style={{
                                display: "flex",
                                gap: 8,
                                marginBottom: 14,
                                flexWrap: "wrap",
                            }}
                        >
                            <button
                                type="button"
                                onClick={() => setPanel("main")}
                                style={
                                    panel === "main"
                                        ? { ...menuTabActiveStyle }
                                        : { ...menuTabInactiveStyle }
                                }
                            >
                                Save &amp; exit
                            </button>
                            <button
                                type="button"
                                onClick={() => setPanel("controls")}
                                style={
                                    panel === "controls"
                                        ? { ...menuTabActiveStyle }
                                        : { ...menuTabInactiveStyle }
                                }
                            >
                                Controls
                            </button>
                        </div>

                        {panel === "main" ? (
                            <>
                                <p style={{ margin: "0 0 16px", fontSize: 12, color: "#aaa", lineHeight: 1.5 }}>
                                    Saves include your builds and player positions for this map. Files live under{" "}
                                    <code style={{ color: "#fff" }}>data/world-saves/</code>. Load replaces the live world
                                    with the last save for{" "}
                                    <code style={{ color: "#fff" }}>{mapDisplayName(selectState.currentMapId)}</code>.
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
                            </>
                        ) : (
                            <GameMenuControlsPanel survivalActive={survivalActive} />
                        )}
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
