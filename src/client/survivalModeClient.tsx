import { useEffect, useState, type CSSProperties } from "react";
import { ClientPlugin, type ClientRuntime } from "@hytopia.com/neo-core/client";
import type { PluginState } from "@hytopia.com/neo-core/shared";
import {
    SANDBOX_ENVIRONMENT_FEATURES_MESSAGE,
    type SandboxEnvironmentFeature,
    SandboxWorldSelectState,
} from "../shared/sandboxWorldSelectState.ts";
import {
    SURVIVAL_ACTION_MESSAGE,
    SURVIVAL_CLIENT_EVENT_MESSAGE,
    SURVIVAL_MELEE_MESSAGE,
    SURVIVAL_RANGED_MESSAGE,
    SURVIVAL_TRADER_MESSAGE,
    SurvivalModeState,
    type SurvivalClientEventPayload,
} from "../shared/survivalModeState.ts";
import { SURVIVAL_AUDIO } from "../shared/survivalDayzAssets.ts";
import { registerEnvironmentFeaturesRenderer } from "./environmentFeaturesRenderer.ts";
import {
    playConsumeMedpackSound,
    playDrinkSound,
    playEatSound,
    playLootSearchSound,
    playMeleeSwingSound,
    registerSurvivalCombatFeedback,
} from "./survivalCombatFeedback.ts";
import { registerSurvivalLootMarkers } from "./survivalLootMarkers.ts";
import {
    getLiveSurvivalDayPhase,
    registerSurvivalDayzSkybox,
    survivalDayTimeDebugRef,
} from "./survivalSkybox.ts";
import { registerSurvivalZombieMarkers } from "./survivalZombieMarkers.ts";

const SURVIVAL_TOAST_EVENT = "survival-toast";
const SURVIVAL_TRADER_PANEL_EVENT = "survival-trader-panel";

type TraderCatalogPayload = Extract<SurvivalClientEventPayload, { kind: "trader_catalog" }>;

type ConnectionLike = {
    room?: {
        sessionId: string;
        send(type: string, data: unknown): void;
        onMessage?(type: string, cb: (payload: unknown) => void): (() => void) | undefined;
        onStateChange(cb: () => void): (() => void) | undefined;
        state?: {
            plugins?: {
                get(id: string): unknown;
            };
        };
    };
};

let cachedEnvironmentFeatures: SandboxEnvironmentFeature[] = [];

function registerEnvironmentFeaturesCache(runtime: ClientRuntime): void {
    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;
    if (!room?.onMessage) {
        return;
    }
    room.onMessage(SANDBOX_ENVIRONMENT_FEATURES_MESSAGE, (payload: unknown) => {
        const p = payload as { features?: unknown };
        cachedEnvironmentFeatures = Array.isArray(p.features) ? (p.features as SandboxEnvironmentFeature[]) : [];
    });
}

const TRADER_OPEN_RADIUS_SQ = 6.2 * 6.2;

function nearestEnvTrader(px: number, py: number, pz: number): SandboxEnvironmentFeature | null {
    let best = TRADER_OPEN_RADIUS_SQ;
    let found: SandboxEnvironmentFeature | null = null;
    for (const f of cachedEnvironmentFeatures) {
        if (!f.traderId) {
            continue;
        }
        const tx = f.x + 0.5;
        const tz = f.z + 0.5;
        const ty = f.y;
        const d = (px - tx) ** 2 + (py + 0.9 - ty) ** 2 + (pz - tz) ** 2;
        if (d < best) {
            best = d;
            found = f;
        }
    }
    return found;
}

type MovementRoomState = {
    players: {
        get(id: string): { x: number; y: number; z: number } | undefined;
    };
};

type MovementTeleport = {
    teleportToFeet(feetX: number, feetY: number, feetZ: number, yawRad?: number): void;
};

const LOOT_HINT_RADIUS = 4.7;

function formatDayPhaseClock(t: number): string {
    const h = (t * 24) % 24;
    const hh = Math.floor(h);
    const mm = Math.floor((h - hh) * 60);
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function SurvivalTimeDebugPanel() {
    const [manual, setManual] = useState(false);
    const [slider, setSlider] = useState(500);
    const [liveT, setLiveT] = useState(0);

    useEffect(() => {
        return () => {
            survivalDayTimeDebugRef.overridePhase = null;
        };
    }, []);

    useEffect(() => {
        if (manual) {
            survivalDayTimeDebugRef.overridePhase = Math.min(1, Math.max(0, slider / 1000));
        }
        else {
            survivalDayTimeDebugRef.overridePhase = null;
        }
    }, [manual, slider]);

    useEffect(() => {
        if (manual) {
            return;
        }
        let id = 0;
        const tick = () => {
            setLiveT(getLiveSurvivalDayPhase());
            id = requestAnimationFrame(tick);
        };
        id = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(id);
    }, [manual]);

    const rangeVal = manual ? slider : Math.round(liveT * 1000);
    const phaseShown = rangeVal / 1000;

    return (
        <details
            style={{
                position: "fixed",
                bottom: 14,
                left: 12,
                zIndex: 9000,
                maxWidth: 280,
                borderRadius: 8,
                border: "1px solid rgba(255,200,120,0.25)",
                background: "rgba(12,10,8,0.88)",
                color: "#e8e0d4",
                fontSize: 11,
                padding: "8px 10px",
                boxShadow: "0 6px 20px rgba(0,0,0,0.45)",
            }}
        >
            <summary
                style={{
                    cursor: "pointer",
                    fontWeight: 600,
                    letterSpacing: "0.04em",
                    listStyle: "none",
                    userSelect: "none",
                }}
            >
                Time (debug)
            </summary>
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <input
                        type="checkbox"
                        checked={manual}
                        onChange={e => {
                            const on = e.target.checked;
                            if (on) {
                                setSlider(Math.round(getLiveSurvivalDayPhase() * 1000));
                            }
                            setManual(on);
                        }}
                    />
                    Manual (freeze cycle)
                </label>
                <div>
                    <div style={{ marginBottom: 4, opacity: 0.85 }}>Day phase (midnight → noon → midnight)</div>
                    <input
                        type="range"
                        min={0}
                        max={1000}
                        step={1}
                        value={rangeVal}
                        disabled={!manual}
                        style={{ width: "100%", opacity: manual ? 1 : 0.7 }}
                        onChange={e => {
                            if (manual) {
                                setSlider(Number(e.target.value));
                            }
                        }}
                    />
                </div>
                <div style={{ fontVariantNumeric: "tabular-nums", opacity: 0.9 }}>
                    ≈ clock {formatDayPhaseClock(phaseShown)}
                    {!manual ? " · live" : ""}
                </div>
            </div>
        </details>
    );
}

/** Text legibility — bars use a smaller bump (see `track` height). */
const HUD_TEXT = {
    toast: Math.round(13 * 2.5),
    title: Math.round(10 * 2.5),
    titleSub: Math.round(9 * 2.5),
    label: Math.round(9 * 2.5),
    loot: Math.round(11 * 2.5),
    keys: Math.round(9 * 2.5),
} as const;

function barStyle(color: string, pct: number): CSSProperties {
    const p = Math.max(0, Math.min(100, pct));
    return {
        height: "100%",
        width: `${p}%`,
        background: color,
        transition: "width 0.35s ease-out",
        boxShadow: "inset 0 1px 0 rgba(255,255,255,0.2)",
    };
}

function nearestLootHint(
    survivalState: SurvivalModeState,
    px: number,
    py: number,
    pz: number,
): { kind: "pile"; searchesLeft: number } | { kind: "ground" } | null {
    let best = LOOT_HINT_RADIUS * LOOT_HINT_RADIUS;
    let found: { kind: "pile"; searchesLeft: number } | { kind: "ground" } | null = null;
    survivalState.worldPickups.forEach(wp => {
        if (wp.blockId <= 0) {
            return;
        }
        const dx = px - wp.x;
        const dy = py + 0.9 - wp.y;
        const dz = pz - wp.z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best) {
            best = d;
            found = { kind: "ground" };
        }
    });
    survivalState.lootSites.forEach(site => {
        if (site.searchesLeft <= 0) {
            return;
        }
        const dx = px - site.x;
        const dy = py + 0.9 - site.y;
        const dz = pz - site.z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best) {
            best = d;
            found = { kind: "pile", searchesLeft: site.searchesLeft };
        }
    });
    return found;
}

function SurvivalHud(props: {
    health: number;
    hunger: number;
    thirst: number;
    bleeding: number;
    worldReady: boolean;
    nearLoot: { kind: "pile"; searchesLeft: number } | { kind: "ground" } | null;
    creativeHidden: boolean;
    toast: string | null;
}) {
    const { health, hunger, thirst, bleeding, worldReady, nearLoot, creativeHidden, toast } = props;
    if (!worldReady) {
        return null;
    }

    const track: CSSProperties = {
        height: 14,
        background: "#1a120c",
        border: "2px solid #3d2a1a",
        borderRadius: 2,
        overflow: "hidden",
        marginBottom: 8,
        boxShadow: "inset 2px 2px 0 #0a0604",
    };

    return (
        <>
            {toast ? (
                <div
                    style={{
                        position: "fixed",
                        top: 48,
                        left: "50%",
                        transform: "translateX(-50%)",
                        zIndex: 49995,
                        pointerEvents: "none",
                        maxWidth: "min(960px, 94vw)",
                        padding: "14px 22px",
                        background: "rgba(25,35,22,0.94)",
                        border: "2px solid #6a8a4a",
                        color: "#e8f0dc",
                        fontSize: HUD_TEXT.toast,
                        fontFamily: '"Courier New", Courier, ui-monospace, monospace',
                        boxShadow: "4px 4px 0 rgba(0,0,0,0.35)",
                        lineHeight: 1.45,
                        textAlign: "center",
                    }}
                >
                    {toast}
                </div>
            ) : null}
            <div
                style={{
                    position: "fixed",
                    bottom: 72,
                    left: 14,
                    zIndex: 49985,
                    pointerEvents: "none",
                    width: "min(520px, 88vw)",
                    fontFamily: '"Courier New", Courier, ui-monospace, monospace',
                }}
            >
                <div
                    style={{
                        fontSize: HUD_TEXT.title,
                        color: "#c9a227",
                        marginBottom: 8,
                        textShadow: "2px 2px 0 #000",
                    }}
                >
                    SURVIVAL
                    {creativeHidden ? (
                        <span style={{ marginLeft: 10, fontSize: HUD_TEXT.titleSub, color: "#7a9a6a" }}>
                            (scavenger mode)
                        </span>
                    ) : null}
                </div>
                <div style={{ fontSize: HUD_TEXT.label, color: "#8a7a68", marginBottom: 6 }}>Health</div>
                <div style={track}>
                    <div style={barStyle("linear-gradient(90deg, #5a1515, #c04040)", health)} />
                </div>
                <div style={{ fontSize: HUD_TEXT.label, color: "#8a7a68", marginBottom: 6 }}>Hunger</div>
                <div style={track}>
                    <div style={barStyle("linear-gradient(90deg, #4a3a12, #c9a227)", hunger)} />
                </div>
                <div style={{ fontSize: HUD_TEXT.label, color: "#8a7a68", marginBottom: 6 }}>Thirst</div>
                <div style={track}>
                    <div style={barStyle("linear-gradient(90deg, #153a5a, #4090c0)", thirst)} />
                </div>
                {bleeding > 0.5 ? (
                    <>
                        <div style={{ fontSize: HUD_TEXT.label, color: "#aa5555", marginBottom: 6 }}>Bleeding</div>
                        <div style={track}>
                            <div style={barStyle("linear-gradient(90deg, #6a1010, #e04040)", bleeding)} />
                        </div>
                    </>
                ) : null}
                {nearLoot ? (
                    <div
                        style={{
                            marginTop: 14,
                            padding: "12px 14px",
                            background: "rgba(35,50,28,0.85)",
                            border: "2px solid #5a7a3a",
                            color: "#cfe8b8",
                            fontSize: HUD_TEXT.loot,
                            lineHeight: 1.4,
                        }}
                    >
                        <strong style={{ color: "#a8e070" }}>E</strong> —{" "}
                        {nearLoot.kind === "ground"
                            ? "pick up item"
                            : `search pile (${nearLoot.searchesLeft} left)`}
                    </div>
                ) : null}
                <div
                    style={{
                        fontSize: HUD_TEXT.keys,
                        color: "#ffe0b2",
                        marginTop: 14,
                        lineHeight: 1.4,
                        maxWidth: "100%",
                        textShadow: "0 0 6px #000, 0 1px 2px #000, 1px 1px 0 #000",
                    }}
                >
                    <strong style={{ color: "#ff9100" }}>LMB</strong> melee ·{" "}
                    <strong style={{ color: "#ff9100" }}>R</strong> bow (arrow needed) ·{" "}
                    <strong style={{ color: "#ff9100" }}>I</strong> pack · <strong style={{ color: "#ff9100" }}>F</strong> eat ·{" "}
                    <strong style={{ color: "#ff9100" }}>G</strong> drink · <strong style={{ color: "#ff9100" }}>B</strong> bandage ·{" "}
                    <strong style={{ color: "#ff9100" }}>E</strong> loot · <strong style={{ color: "#ff9100" }}>T</strong> trade
                </div>
            </div>
        </>
    );
}

function registerSurvivalRoomEvents(runtime: ClientRuntime) {
    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;
    if (!room?.onMessage) {
        return;
    }
    room.onMessage(SURVIVAL_CLIENT_EVENT_MESSAGE, (payload: unknown) => {
        const p = payload as SurvivalClientEventPayload;
        if (p.kind === "respawn") {
            const mt = runtime.getInterface<MovementTeleport>("movement-teleport");
            mt?.teleportToFeet(p.feetX, p.feetY, p.feetZ, p.yaw);
            window.dispatchEvent(new CustomEvent(SURVIVAL_TOAST_EVENT, { detail: p.message }));
        }
        else if (p.kind === "toast") {
            window.dispatchEvent(new CustomEvent(SURVIVAL_TOAST_EVENT, { detail: p.message }));
        }
    });
}

export default function PluginSurvivalModeClient(): ClientPlugin {
    return new ClientPlugin({
        id: "sandbox-survival",
        name: "Sandbox survival",
        version: "0.0.1",
        description: "Vitals HUD, loot markers, respawn, toasts.",
        author: "sandbox",
        dependencies: [],
        init: async (runtime: ClientRuntime, state: PluginState) => {
            const survivalState = state as SurvivalModeState;
            registerEnvironmentFeaturesCache(runtime);
            registerSurvivalRoomEvents(runtime);
            registerSurvivalDayzSkybox(runtime);
            registerSurvivalCombatFeedback(runtime);
            registerSurvivalLootMarkers(runtime, () => survivalState);
            registerSurvivalZombieMarkers(runtime, () => survivalState);
            registerEnvironmentFeaturesRenderer(runtime);
            runtime.addOverlay(<SurvivalOverlay survivalState={survivalState} runtime={runtime} />);
        },
    });
}

function SurvivalOverlay(props: { survivalState: SurvivalModeState; runtime: ClientRuntime }) {
    const { survivalState, runtime } = props;
    const [, setTick] = useState(0);
    const [toast, setToast] = useState<string | null>(null);
    const [traderPanel, setTraderPanel] = useState<TraderCatalogPayload | null>(null);
    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;

    useEffect(() => {
        const onToast = (e: Event) => {
            const ce = e as CustomEvent<string>;
            if (typeof ce.detail === "string") {
                setToast(ce.detail);
            }
        };
        window.addEventListener(SURVIVAL_TOAST_EVENT, onToast);
        return () => window.removeEventListener(SURVIVAL_TOAST_EVENT, onToast);
    }, []);

    useEffect(() => {
        const onTrader = (e: Event) => {
            const ce = e as CustomEvent<TraderCatalogPayload>;
            if (ce.detail?.kind === "trader_catalog") {
                setTraderPanel(ce.detail);
            }
        };
        window.addEventListener(SURVIVAL_TRADER_PANEL_EVENT, onTrader);
        return () => window.removeEventListener(SURVIVAL_TRADER_PANEL_EVENT, onTrader);
    }, []);

    useEffect(() => {
        if (!toast) {
            return;
        }
        const t = window.setTimeout(() => setToast(null), 4000);
        return () => window.clearTimeout(t);
    }, [toast]);

    useEffect(() => {
        if (!room?.onStateChange) {
            return;
        }
        const off = room.onStateChange(() => setTick(n => n + 1));
        return () => {
            off?.();
        };
    }, [room]);

    const sandbox = room?.state?.plugins?.get("sandbox-world-select") as SandboxWorldSelectState | undefined;
    const worldReady = sandbox?.worldReady === true;
    const sessionId = room?.sessionId ?? "";
    const player = survivalState.players?.get(sessionId);

    const movement = room?.state?.plugins?.get("plugin-movement") as MovementRoomState | undefined;
    const pos = movement?.players?.get(sessionId);

    const nearLoot =
        pos && worldReady ? nearestLootHint(survivalState, pos.x, pos.y, pos.z) : null;

    useEffect(() => {
        if (!worldReady) {
            return;
        }
        const url = `${window.location.origin}${SURVIVAL_AUDIO.ambientTheme}`;
        const a = new Audio(url);
        a.loop = true;
        a.volume = 0.09;
        void a.play().catch(() => {});
        return () => {
            a.pause();
            a.src = "";
        };
    }, [worldReady]);

    useEffect(() => {
        if (!room) {
            return;
        }
        const onKey = (e: KeyboardEvent) => {
            if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) {
                return;
            }
            const ws =
                room.state?.plugins?.get("sandbox-world-select") as SandboxWorldSelectState | undefined;
            if (!ws?.worldReady) {
                return;
            }
            if (e.code === "KeyF") {
                e.preventDefault();
                playEatSound();
                room.send(SURVIVAL_ACTION_MESSAGE, { kind: "eat" });
            }
            else if (e.code === "KeyG") {
                e.preventDefault();
                playDrinkSound();
                room.send(SURVIVAL_ACTION_MESSAGE, { kind: "drink" });
            }
            else if (e.code === "KeyE") {
                e.preventDefault();
                playLootSearchSound();
                room.send(SURVIVAL_ACTION_MESSAGE, { kind: "search" });
            }
            else if (e.code === "KeyR") {
                e.preventDefault();
                playMeleeSwingSound();
                room.send(SURVIVAL_RANGED_MESSAGE, {});
            }
            else if (e.code === "KeyB") {
                e.preventDefault();
                playConsumeMedpackSound();
                room.send(SURVIVAL_ACTION_MESSAGE, { kind: "bandage" });
            }
            else if (e.code === "KeyT") {
                e.preventDefault();
                if (traderPanel) {
                    setTraderPanel(null);
                    return;
                }
                const mov = room.state?.plugins?.get("plugin-movement") as MovementRoomState | undefined;
                const ppos = mov?.players.get(room.sessionId);
                if (!ppos) {
                    return;
                }
                const nt = nearestEnvTrader(ppos.x, ppos.y, ppos.z);
                if (!nt?.traderId) {
                    window.dispatchEvent(new CustomEvent(SURVIVAL_TOAST_EVENT, { detail: "No trader nearby." }));
                    return;
                }
                room.send(SURVIVAL_TRADER_MESSAGE, { op: "open", traderId: nt.traderId });
            }
        };
        const onMouseDown = (e: MouseEvent) => {
            if (e.button !== 0) {
                return;
            }
            const ws =
                room.state?.plugins?.get("sandbox-world-select") as SandboxWorldSelectState | undefined;
            if (!ws?.worldReady) {
                return;
            }
            const t = e.target;
            if (t instanceof HTMLElement && (t.closest("input, textarea, button, select, a") || t.isContentEditable)) {
                return;
            }
            playMeleeSwingSound();
            room.send(SURVIVAL_MELEE_MESSAGE, {});
        };
        window.addEventListener("keydown", onKey);
        window.addEventListener("mousedown", onMouseDown);
        return () => {
            window.removeEventListener("keydown", onKey);
            window.removeEventListener("mousedown", onMouseDown);
        };
    }, [room, traderPanel]);

    if (!room || !player) {
        return null;
    }

    const panelStyle: CSSProperties = {
        position: "fixed",
        top: "50%",
        left: "50%",
        transform: "translate(-50%, -50%)",
        zIndex: 50010,
        width: "min(420px, 92vw)",
        maxHeight: "min(70vh, 480px)",
        overflowY: "auto",
        padding: "18px 20px",
        background: "rgba(12, 18, 14, 0.94)",
        border: "3px solid #6a8a4a",
        color: "#e8f0dc",
        fontFamily: '"Courier New", Courier, ui-monospace, monospace',
        boxShadow: "8px 8px 0 rgba(0,0,0,0.35)",
    };

    const btnStyle: CSSProperties = {
        display: "block",
        width: "100%",
        marginTop: 8,
        padding: "10px 12px",
        textAlign: "left",
        cursor: "pointer",
        fontFamily: "inherit",
        fontSize: 13,
        background: "#2a3a24",
        border: "2px solid #5a7a3a",
        color: "#e8f0dc",
    };

    return (
        <>
            {traderPanel && room ? (
                <div style={panelStyle}>
                    <div style={{ fontSize: 16, color: "#c9e8a8", marginBottom: 6 }}>{traderPanel.label}</div>
                    <div style={{ fontSize: 11, color: "#9aaa90", lineHeight: 1.45, marginBottom: 12 }}>
                        Pay with <strong style={{ color: "#ffd080" }}>{traderPanel.currencyName}</strong> from hotbar
                        or pack. Each line shows stock and price. Keep a free slot before you buy. Press{" "}
                        <strong style={{ color: "#ffd080" }}>T</strong> again to close.
                    </div>
                    {traderPanel.offers.length === 0 ? (
                        <div style={{ fontSize: 12, color: "#888" }}>Nothing in stock for this map.</div>
                    ) : (
                        traderPanel.offers.map((o, i) => (
                            <button
                                key={`${o.blockId}-${i}`}
                                type="button"
                                disabled={o.qty <= 0 || traderPanel.currencyBlockId <= 0}
                                style={{
                                    ...btnStyle,
                                    opacity: o.qty <= 0 ? 0.45 : 1,
                                    cursor: o.qty <= 0 ? "not-allowed" : "pointer",
                                }}
                                onClick={() => {
                                    if (o.qty <= 0) {
                                        return;
                                    }
                                    room.send(SURVIVAL_TRADER_MESSAGE, {
                                        op: "buy",
                                        traderId: traderPanel.traderId,
                                        slot: i,
                                    });
                                }}
                            >
                                <span style={{ color: "#c9e8a8" }}>{o.name}</span>
                                <span style={{ float: "right", color: "#aaa" }}>
                                    ×{o.qty} left · {o.price} {traderPanel.currencyName}
                                </span>
                            </button>
                        ))
                    )}
                    <button
                        type="button"
                        style={{ ...btnStyle, marginTop: 14, background: "#3a3020", borderColor: "#7a6040" }}
                        onClick={() => setTraderPanel(null)}
                    >
                        Close
                    </button>
                </div>
            ) : null}
            {worldReady ? <SurvivalTimeDebugPanel /> : null}
            <SurvivalHud
                worldReady={worldReady}
                health={player.health}
                hunger={player.hunger}
                thirst={player.thirst}
                bleeding={player.bleeding}
                nearLoot={nearLoot}
                creativeHidden={survivalState.hideCreativeInventory === true}
                toast={toast}
            />
        </>
    );
}
