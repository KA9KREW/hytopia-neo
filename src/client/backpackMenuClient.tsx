import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ClientPlugin, type ClientRuntime } from "@hytopia.com/neo-core/client";
import type { VoxelWorldRendererClientInterface } from "@hytopia.com/neo-plugin-voxel-world-renderer/client";
import {
    createBlockIconDataUrl,
    getBlockMeta,
    getHotbarSlots,
    getStashSlots,
    getWearablesSlots,
    HOTBAR_SIZE,
    INVENTORY_ACTION_MESSAGE,
    STASH_SIZE,
    WEARABLE_SIZE,
    subscribe,
} from "@hytopia.com/neo-plugin-simple-hotbar/client";
import { survivalArmorTooltipSubtitle } from "../shared/survivalArmor.ts";
import { survivalWeaponTooltipSubtitle } from "../shared/survivalMeleeWeapon.ts";
import { SURVIVAL_DROP_WORLD_MESSAGE } from "../shared/survivalModeState.ts";
import backpackHtmlRaw from "../../assets/ui/menus/backpack.html?raw";

type ConnectionLike = {
    room?: {
        send(type: string, data: unknown): void;
        state?: {
            plugins?: {
                get(id: string): unknown;
            };
        };
    };
};

function buildBackpackSrcdoc(html: string, parentOrigin: string): string {
    const originScript = `<script>window.__NEO_PACK_TARGET_ORIGIN=${JSON.stringify(parentOrigin)};<\/script>`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/></head><body>${originScript}${html}</body></html>`;
}

function BackpackMenuOverlay(props: { runtime: ClientRuntime }) {
    const { runtime } = props;
    const [open, setOpen] = useState(false);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const parentOrigin = typeof window !== "undefined" ? window.location.origin : "*";
    const srcdoc = useMemo(
        () => buildBackpackSrcdoc(backpackHtmlRaw, parentOrigin),
        [parentOrigin],
    );

    const pushToIframe = useCallback(() => {
        const win = iframeRef.current?.contentWindow;
        if (!win) {
            return;
        }
        const renderer = runtime.getInterface<VoxelWorldRendererClientInterface>("voxel-world-renderer");
        if (!renderer) {
            return;
        }
        const slots = getHotbarSlots();
        const stash = getStashSlots();
        const wear = getWearablesSlots();

        const post = (payload: object) => {
            win.postMessage({ channel: "neo-backpack-recv", payload }, parentOrigin);
        };

        for (let i = 0; i < HOTBAR_SIZE; i++) {
            const id = slots[i] ?? 0;
            const icon = id > 0 ? createBlockIconDataUrl(id, renderer, 64) : null;
            if (id > 0 && icon) {
                const metaName = getBlockMeta(id).name;
                const weaponHint = survivalWeaponTooltipSubtitle(metaName);
                post({
                    type: "hotbarUpdate",
                    position: i,
                    name: metaName,
                    iconImageUri: icon,
                    quantity: 1,
                    ...(weaponHint ? { weaponHint } : {}),
                });
            }
            else {
                post({ type: "hotbarUpdate", position: i, removed: true });
            }
        }

        for (let j = 0; j < STASH_SIZE; j++) {
            const id = stash[j] ?? 0;
            const icon = id > 0 ? createBlockIconDataUrl(id, renderer, 64) : null;
            if (id > 0 && icon) {
                const metaName = getBlockMeta(id).name;
                const weaponHint = survivalWeaponTooltipSubtitle(metaName);
                post({
                    type: "backpackUpdate",
                    position: j,
                    name: metaName,
                    iconImageUri: icon,
                    quantity: 1,
                    ...(weaponHint ? { weaponHint } : {}),
                });
            }
            else {
                post({ type: "backpackUpdate", position: j, removed: true });
            }
        }

        for (let w = 0; w < WEARABLE_SIZE; w++) {
            const id = wear[w] ?? 0;
            const icon = id > 0 ? createBlockIconDataUrl(id, renderer, 64) : null;
            if (id > 0 && icon) {
                const metaName = getBlockMeta(id).name;
                const armorHint = survivalArmorTooltipSubtitle(metaName);
                post({
                    type: "wearablesUpdate",
                    position: w,
                    name: metaName,
                    iconImageUri: icon,
                    quantity: 1,
                    ...(armorHint ? { armorHint } : {}),
                });
            }
            else {
                post({ type: "wearablesUpdate", position: w, removed: true });
            }
        }
    }, [runtime, parentOrigin]);

    const handleNeoSend = useCallback(
        (payload: unknown) => {
            const p = payload as { type?: string; fromType?: string; fromIndex?: number };
            const connection = runtime.getInterface<ConnectionLike>("connection");
            const room = connection?.room;
            if (!room?.send) {
                return;
            }
            const survivalLoaded = Boolean(room.state?.plugins?.get("sandbox-survival"));
            if (p.type === "dropItem" && survivalLoaded) {
                room.send(SURVIVAL_DROP_WORLD_MESSAGE, { fromType: p.fromType, fromIndex: p.fromIndex });
                return;
            }
            if (p.type !== "moveItem" && p.type !== "dropItem") {
                return;
            }
            room.send(INVENTORY_ACTION_MESSAGE, payload);
        },
        [runtime],
    );

    useEffect(() => {
        const onMessage = (e: MessageEvent) => {
            if (e.source !== iframeRef.current?.contentWindow) {
                return;
            }
            if (e.origin !== parentOrigin) {
                return;
            }
            if (e.data?.channel !== "neo-backpack-send") {
                return;
            }
            handleNeoSend(e.data.payload);
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, [handleNeoSend, parentOrigin]);

    useEffect(() => {
        return subscribe(() => {
            if (open) {
                pushToIframe();
            }
        });
    }, [open, pushToIframe]);

    useEffect(() => {
        if (open) {
            const t = window.setTimeout(() => pushToIframe(), 0);
            return () => window.clearTimeout(t);
        }
    }, [open, pushToIframe]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) {
                return;
            }
            if (e.code !== "KeyI") {
                return;
            }
            const t = e.target;
            if (t instanceof HTMLElement && (t.closest("input, textarea, select") || t.isContentEditable)) {
                return;
            }
            e.preventDefault();
            setOpen(o => !o);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    return (
        <div
            style={{
                position: "fixed",
                inset: 0,
                zIndex: 60000,
                pointerEvents: open ? "auto" : "none",
                visibility: open ? "visible" : "hidden",
            }}
            aria-hidden={!open}
        >
            <iframe
                ref={iframeRef}
                title="Inventory"
                srcDoc={srcdoc}
                style={{
                    width: "100%",
                    height: "100%",
                    border: "none",
                    background: "transparent",
                }}
            />
        </div>
    );
}

export default function PluginBackpackMenuClient(): ClientPlugin {
    return new ClientPlugin({
        id: "sandbox-backpack-menu",
        name: "Backpack (HTML)",
        version: "0.0.1",
        description: "Injects assets/ui/menus/backpack.html with server-synced hotbar, stash, and wearables.",
        author: "sandbox",
        dependencies: ["plugin-simple-hotbar", "plugin-voxel-world-renderer"],
        init: async (runtime: ClientRuntime) => {
            runtime.addOverlay(<BackpackMenuOverlay runtime={runtime} />);
        },
    });
}
