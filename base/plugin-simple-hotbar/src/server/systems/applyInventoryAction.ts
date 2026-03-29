import {
    EMPTY_HOTBAR_SLOT_VALUE,
    HOTBAR_SIZE,
    STASH_SIZE,
    WEARABLE_SIZE,
    type PlayerHotbarState,
    type SimpleHotbarState,
} from "../../shared";
import { getOrCreatePlayerState } from "../resources/hotbarPlayers";

type Zone = "hotbar" | "backpack" | "wearables";

function parseZone(raw: unknown): Zone | null {
    const s = typeof raw === "string" ? raw : "";
    if (s === "hotbar") {
        return "hotbar";
    }
    if (s === "backpack") {
        return "backpack";
    }
    if (s === "wearables") {
        return "wearables";
    }
    return null;
}

function zoneSize(z: Zone): number {
    if (z === "hotbar") {
        return HOTBAR_SIZE;
    }
    if (z === "backpack") {
        return STASH_SIZE;
    }
    return WEARABLE_SIZE;
}

function readSlot(player: PlayerHotbarState, z: Zone, i: number): number {
    const arr = z === "hotbar" ? player.slots : z === "backpack" ? player.stash : player.wearables;
    const v = arr[i];
    return typeof v === "number" && Number.isFinite(v) ? v : EMPTY_HOTBAR_SLOT_VALUE;
}

function writeSlot(player: PlayerHotbarState, z: Zone, i: number, value: number): void {
    const v = Number.isInteger(value) && value >= 0 ? value : EMPTY_HOTBAR_SLOT_VALUE;
    if (z === "hotbar") {
        player.slots[i] = v;
    }
    else if (z === "backpack") {
        player.stash[i] = v;
    }
    else {
        player.wearables[i] = v;
    }
}

export function applyInventoryAction(state: SimpleHotbarState, client: { sessionId: string }, payload: unknown): void {
    const p = payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
    const type = p?.type;
    if (type !== "moveItem" && type !== "dropItem") {
        return;
    }
    if (!p) {
        return;
    }

    const player = getOrCreatePlayerState(state, client.sessionId);

    if (type === "dropItem") {
        const z = parseZone(p.fromType);
        const i = Number(p.fromIndex);
        if (!z || !Number.isInteger(i) || i < 0 || i >= zoneSize(z)) {
            return;
        }
        writeSlot(player, z, i, EMPTY_HOTBAR_SLOT_VALUE);
        return;
    }

    const fromZ = parseZone(p.fromType);
    const toZ = parseZone(p.toType);
    const fi = Number(p.fromIndex);
    const ti = Number(p.toIndex);
    if (!fromZ || !toZ || !Number.isInteger(fi) || !Number.isInteger(ti)) {
        return;
    }
    if (fi < 0 || fi >= zoneSize(fromZ) || ti < 0 || ti >= zoneSize(toZ)) {
        return;
    }

    const a = readSlot(player, fromZ, fi);
    const b = readSlot(player, toZ, ti);
    writeSlot(player, fromZ, fi, b);
    writeSlot(player, toZ, ti, a);
}
