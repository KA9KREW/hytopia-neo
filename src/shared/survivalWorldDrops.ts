import {
    EMPTY_HOTBAR_SLOT_VALUE,
    HOTBAR_SIZE,
    STASH_SIZE,
    WEARABLE_SIZE,
    type PlayerHotbarState,
} from "@hytopia.com/neo-plugin-simple-hotbar/shared";
import type { MapSchema } from "@colyseus/schema";
import type { SurvivalModeState } from "./survivalModeState.ts";
import { WorldPickupState } from "./survivalModeState.ts";

export type InventoryZone = "hotbar" | "backpack" | "wearables";

export function zoneToSize(z: InventoryZone): number {
    if (z === "hotbar") {
        return HOTBAR_SIZE;
    }
    if (z === "backpack") {
        return STASH_SIZE;
    }
    return WEARABLE_SIZE;
}

/** Take item from slot; returns block id or 0. Mutates Colyseus arrays in place. */
export function takeItemFromPlayerSlot(
    player: PlayerHotbarState,
    zone: InventoryZone,
    index: number,
): number {
    const max = zoneToSize(zone);
    if (!Number.isInteger(index) || index < 0 || index >= max) {
        return 0;
    }
    const arr = zone === "hotbar" ? player.slots : zone === "backpack" ? player.stash : player.wearables;
    const raw = arr[index];
    const id = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : EMPTY_HOTBAR_SLOT_VALUE;
    if (id === EMPTY_HOTBAR_SLOT_VALUE || id <= 0) {
        return 0;
    }
    arr[index] = EMPTY_HOTBAR_SLOT_VALUE;
    return id;
}

let pickupSeq = 0;

export function nextWorldPickupKey(): string {
    pickupSeq += 1;
    return `wp${Date.now().toString(36)}-${pickupSeq.toString(36)}`;
}

export function spawnWorldPickup(
    worldPickups: MapSchema<WorldPickupState>,
    x: number,
    y: number,
    z: number,
    blockId: number,
): void {
    if (blockId <= 0) {
        return;
    }
    const p = new WorldPickupState();
    p.x = x;
    p.y = y;
    p.z = z;
    p.blockId = blockId;
    worldPickups.set(nextWorldPickupKey(), p);
}

/** Death / knock-out: dump all inventory slots as scattered world pickups. */
export function scatterPlayerInventoryToWorldPickups(
    mode: SurvivalModeState,
    player: PlayerHotbarState | undefined,
    cx: number,
    cy: number,
    cz: number,
): void {
    if (!player) {
        return;
    }
    const zones: InventoryZone[] = ["wearables", "hotbar", "backpack"];
    let n = 0;
    for (const z of zones) {
        const len = zoneToSize(z);
        for (let i = 0; i < len; i++) {
            const id = takeItemFromPlayerSlot(player, z, i);
            if (id > 0) {
                const ang = n * 1.37;
                const r = 0.22 + (n % 7) * 0.07;
                spawnWorldPickup(
                    mode.worldPickups,
                    cx + Math.cos(ang) * r,
                    cy,
                    cz + Math.sin(ang) * r,
                    id,
                );
                n++;
            }
        }
    }
}
