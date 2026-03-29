import type { MapSchema } from "@colyseus/schema";
import { ServerPlugin, type ServerRuntime } from "@hytopia.com/neo-core/server";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import {
    EMPTY_HOTBAR_SLOT_VALUE,
    HOTBAR_SIZE,
    STASH_SIZE,
    type PlayerHotbarState,
} from "@hytopia.com/neo-plugin-simple-hotbar/shared";
import type { VoxelWorldState } from "@hytopia.com/neo-plugin-voxel-world/shared";
import type { SandboxEnvironmentFeature } from "../shared/sandboxWorldSelectState.ts";
import { SandboxWorldSelectState } from "../shared/sandboxWorldSelectState.ts";
import type { SurvivalPersistSnapshot } from "../shared/survivalPersist.ts";
import {
    survivalArmorTierFromBlockName,
    survivalMitigatedMeleeDamage,
} from "../shared/survivalArmor.ts";
import {
    survivalIsArrowBlockName,
    survivalIsRangedWeaponBlockName,
    survivalMeleeOutgoingDamage,
} from "../shared/survivalMeleeWeapon.ts";
import { registerSurvivalArmorBlockTypes } from "./survivalArmorBlocks.ts";
import { HYSCRAP_BLOCK_NAME } from "../shared/survivalEconomy.ts";
import { buildLootPools, pickPoolForTable, pickLootTableKind, type LootTableId } from "../shared/survivalLootTables.ts";
import {
    LootSiteState,
    PlayerSurvivalState,
    SURVIVAL_ACTION_MESSAGE,
    SURVIVAL_CLIENT_EVENT_MESSAGE,
    SURVIVAL_DROP_WORLD_MESSAGE,
    SURVIVAL_MELEE_MESSAGE,
    SURVIVAL_RANGED_MESSAGE,
    SURVIVAL_TRADER_MESSAGE,
    SurvivalModeState,
    WorldPickupState,
    ZombieState,
    type SurvivalActionPayload,
    type SurvivalClientEventPayload,
    type SurvivalTraderPayload,
} from "../shared/survivalModeState.ts";
import {
    buildTraderOffers,
    computeTraderOfferPrice,
    resolveTraderCurrencyBlockId,
    traderCurrencyDisplayName,
    traderLabelForSpecialty,
    traderSpecialtyForPoiKind,
    type TraderSpecialty,
} from "../shared/traderNpcs.ts";
import { applyTraderStockFromSave, getOrInitTraderStock, snapshotTraderStockForMap } from "./traderStockRegistry.ts";
import {
    scatterPlayerInventoryToWorldPickups,
    spawnWorldPickup,
    takeItemFromPlayerSlot,
    type InventoryZone,
} from "../shared/survivalWorldDrops.ts";
const logger = new Logger("SurvivalMode");

type ServerClientRef = { sessionId: string };

type RoomLike = {
    state: {
        plugins: {
            get(id: string): unknown;
        };
    };
};

type ColyseusClientLike = {
    sessionId: string;
    send(type: string, data: unknown): void;
};

type GameRoomCached = RoomLike & {
    clients?: ColyseusClientLike[] | Iterable<ColyseusClientLike>;
};

type MovementPlayerMut = {
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
};

type MovementStateLike = {
    players: {
        get(id: string): MovementPlayerMut | undefined;
        forEach(cb: (p: MovementPlayerMut, id: string) => void): void;
    };
};

type HotbarStateLike = {
    players: {
        get(
            id: string,
        ): { slots: number[]; selectedSlot: number; wearables?: number[]; stash?: number[] } | undefined;
    };
};

type VoxelWorldLike = {
    getBlock(x: number, y: number, z: number): number;
};

type VoxelWorldEpochLike = {
    mapEpoch: number;
};

const SEARCH_RADIUS = 4.6;
const LOOT_COOLDOWN_MS = 550;
const MELEE_COOLDOWN_MS = 420;
const MELEE_RANGE = 3.35;
const MELEE_DAMAGE = 34;
const PLAYER_EYE_HEIGHT = 1.6;
const ZOMBIE_HIT_RADIUS_SQ = 1.42 * 1.42;
const ZOMBIE_AGRO_SQ = 38 * 38;
const ZOMBIE_SPEED = 2.85;
const ZOMBIE_HIT_INTERVAL_MS = 820;
const ZOMBIE_HIT_DAMAGE = 7;
const RANGED_RANGE = 38;
const RANGED_COOLDOWN_MS = 520;
const RANGED_BASE_DAMAGE = 26;
const WORLD_PICKUP_RADIUS_SQ = 2.85 * 2.85;
const LOOT_TABLE_IDS = new Set<LootTableId>(["default", "residential", "medical", "military"]);
const TRADER_INTERACT_RADIUS_SQ = 5.85 * 5.85;

let pendingSkipLootKey: string | null = null;
const zombieNextHitAt = new Map<string, number>();

export function markSurvivalLootRestoredFromDisk(lootKey: string): void {
    pendingSkipLootKey = lootKey;
}

function clearZombies(zombies: MapSchema<ZombieState>) {
    const keys: string[] = [];
    zombies.forEach((_v, k) => {
        keys.push(k);
    });
    for (const k of keys) {
        zombies.delete(k);
    }
    zombieNextHitAt.clear();
}

export function applySurvivalFromSave(
    state: SurvivalModeState | undefined,
    data: SurvivalPersistSnapshot | undefined,
    mapId?: string,
): void {
    if (!state || !data) {
        return;
    }
    clearLootSites(state.lootSites);
    clearZombies(state.zombies);
    clearWorldPickups(state.worldPickups);
    for (let i = 0; i < data.lootSites.length; i++) {
        const s = data.lootSites[i]!;
        const site = new LootSiteState();
        site.x = s.x;
        site.y = s.y;
        site.z = s.z;
        site.searchesLeft = Math.max(0, Math.floor(s.searchesLeft));
        site.lootTable = coerceLootTable(s.lootTable);
        if (site.searchesLeft > 0) {
            state.lootSites.set(String(i), site);
        }
    }
    const restoredPickups = data.worldPickups ?? [];
    for (let w = 0; w < restoredPickups.length; w++) {
        const wp = restoredPickups[w]!;
        if (wp.blockId <= 0) {
            continue;
        }
        const p = new WorldPickupState();
        p.x = wp.x;
        p.y = wp.y;
        p.z = wp.z;
        p.blockId = wp.blockId;
        state.worldPickups.set(wp.id || `r${w}`, p);
    }
    for (let i = 0; i < data.zombies.length; i++) {
        const z = data.zombies[i]!;
        const zs = new ZombieState();
        zs.x = z.x;
        zs.y = z.y;
        zs.z = z.z;
        zs.health = Math.max(0, z.health);
        if (zs.health > 0) {
            state.zombies.set(z.id || String(i), zs);
        }
    }
    if (mapId && data.traderStock && typeof data.traderStock === "object") {
        applyTraderStockFromSave(mapId, data.traderStock);
    }
}

export function snapshotSurvivalForSave(
    state: SurvivalModeState | undefined,
    mapId?: string,
): SurvivalPersistSnapshot | undefined {
    if (!state) {
        return undefined;
    }
    const lootSites: SurvivalPersistSnapshot["lootSites"] = [];
    state.lootSites.forEach(site => {
        if (site.searchesLeft > 0) {
            lootSites.push({
                x: site.x,
                y: site.y,
                z: site.z,
                searchesLeft: site.searchesLeft,
                lootTable: site.lootTable,
            });
        }
    });
    const zombies: SurvivalPersistSnapshot["zombies"] = [];
    state.zombies.forEach((z, id) => {
        if (z.health > 0) {
            zombies.push({ id, x: z.x, y: z.y, z: z.z, health: z.health });
        }
    });
    const worldPickups: NonNullable<SurvivalPersistSnapshot["worldPickups"]> = [];
    state.worldPickups.forEach((wp, id) => {
        if (wp.blockId > 0) {
            worldPickups.push({ id, x: wp.x, y: wp.y, z: wp.z, blockId: wp.blockId });
        }
    });
    const traderStock = mapId ? snapshotTraderStockForMap(mapId) : undefined;
    return {
        lootSites,
        zombies,
        worldPickups: worldPickups.length > 0 ? worldPickups : undefined,
        ...(traderStock ? { traderStock } : {}),
    };
}

function mulberry32(seed: number): () => number {
    return () => {
        let t = (seed += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hashString(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function rollZombieHyscrapDrops(
    survivalMode: SurvivalModeState,
    voxelState: VoxelWorldState | undefined,
    z: { x: number; y: number; z: number },
    zKey: string,
    salt: string,
    now: number,
): void {
    const scrapId = findBlockIdByExactName(voxelState, HYSCRAP_BLOCK_NAME);
    if (scrapId <= 0) {
        return;
    }
    const dropRng = mulberry32((hashString(`${zKey}|${salt}|${now}`) ^ 0xbeefd00d) >>> 0);
    if (dropRng() > 0.24) {
        return;
    }
    const r2 = dropRng();
    const count = r2 < 0.72 ? 1 : r2 < 0.92 ? 2 : 3;
    for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2 + dropRng() * 0.35;
        const dist = 0.3 + dropRng() * 0.25;
        spawnWorldPickup(
            survivalMode.worldPickups,
            z.x + Math.cos(a) * dist,
            z.y + 0.08,
            z.z + Math.sin(a) * dist,
            scrapId,
        );
    }
}

function isFoodBlockName(name: string): boolean {
    const n = name.toLowerCase();
    return /mushroom|apple|bread|carrot|potato|melon|berr|beef|pork|chicken|cod|salmon|beetroot|cookie|wheat|baked|stew|soup|fish|sweet|pumpkin|chorus|dried|kelp|hay-block|^hay$/.test(
        n,
    );
}

function isScrapLootName(name: string): boolean {
    const n = name.toLowerCase();
    if (n === HYSCRAP_BLOCK_NAME) {
        return false;
    }
    if (isFoodBlockName(n)) {
        return false;
    }
    return /cobble|deepslate|andesite|diorite|granite|log|plank|stick|coal|torch|dirt|sand|gravel|flint|string|nugget|ingot|ore|raw-|sword|mace|club|dagger|spear|katana|cutlass|battle|arrow|bolt/.test(
        n,
    );
}

function consumeOneArrow(player: PlayerHotbarState, voxelState: VoxelWorldState | undefined): boolean {
    if (!voxelState) {
        return false;
    }
    for (let i = 0; i < HOTBAR_SIZE; i++) {
        const id = player.slots[i];
        if (typeof id === "number" && id > 0) {
            const nm = voxelState.blockTypes.get(`${id}`)?.name ?? "";
            if (survivalIsArrowBlockName(nm)) {
                player.slots[i] = EMPTY_HOTBAR_SLOT_VALUE;
                return true;
            }
        }
    }
    for (let j = 0; j < STASH_SIZE; j++) {
        const id2 = player.stash[j];
        if (typeof id2 === "number" && id2 > 0) {
            const nm2 = voxelState.blockTypes.get(`${id2}`)?.name ?? "";
            if (survivalIsArrowBlockName(nm2)) {
                player.stash[j] = EMPTY_HOTBAR_SLOT_VALUE;
                return true;
            }
        }
    }
    return false;
}

function parseInventoryZone(raw: unknown): InventoryZone | null {
    if (raw === "hotbar") {
        return "hotbar";
    }
    if (raw === "backpack") {
        return "backpack";
    }
    if (raw === "wearables") {
        return "wearables";
    }
    return null;
}

function tryCollectNearestGroundPickup(params: {
    sessionId: string;
    pos: MovementPlayerMut;
    survival: SurvivalModeState;
    hb: { slots: number[]; stash?: number[] };
    room: GameRoomCached;
    voxelState: VoxelWorldState | undefined;
}): boolean {
    const { sessionId, pos, survival, hb, room, voxelState } = params;
    let bestKey: string | null = null;
    let bestD = WORLD_PICKUP_RADIUS_SQ;
    survival.worldPickups.forEach((wp, key) => {
        if (wp.blockId <= 0) {
            return;
        }
        const dx = pos.x - wp.x;
        const dy = pos.y + 0.9 - wp.y;
        const dz = pos.z - wp.z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestD) {
            bestD = d;
            bestKey = key;
        }
    });
    if (bestKey === null) {
        return false;
    }
    const wp = survival.worldPickups.get(bestKey);
    if (!wp || wp.blockId <= 0) {
        return false;
    }
    const give = wp.blockId;
    let slotIdx = firstEmptyHotbarSlot(hb);
    let stashTarget = false;
    if (slotIdx < 0) {
        slotIdx = firstEmptyStashSlot(hb);
        stashTarget = true;
    }
    if (slotIdx < 0) {
        sendSurvivalEventToSession(room, sessionId, {
            kind: "toast",
            message: "Your pack is full — make room to pick that up.",
        });
        return true;
    }
    if (stashTarget) {
        const st = hb.stash as unknown as { [k: number]: number } | undefined;
        if (st) {
            st[slotIdx] = give;
        }
    }
    else {
        hb.slots[slotIdx] = give;
    }
    survival.worldPickups.delete(bestKey);
    const lootName = voxelState?.blockTypes.get(`${give}`)?.name ?? "";
    sendSurvivalEventToSession(room, sessionId, {
        kind: "toast",
        message:
            survivalArmorTierFromBlockName(lootName) > 0
                ? "You pick up a piece of gear."
                : "You pick something up off the ground.",
    });
    return true;
}

function blockTypeIsLiquid(voxelState: VoxelWorldState | undefined, blockId: number): boolean {
    if (!voxelState || blockId <= 0) {
        return false;
    }
    const bt = voxelState.blockTypes.get(`${blockId}`);
    return bt?.isLiquid === true;
}

function collectLootIds(voxelState: VoxelWorldState | undefined): {
    food: number[];
    scrap: number[];
    armor: number[];
} {
    const food: number[] = [];
    const scrap: number[] = [];
    const armor: number[] = [];
    if (!voxelState) {
        return { food, scrap, armor };
    }
    voxelState.blockTypes.forEach((bt, key) => {
        const id = Number(key);
        if (!Number.isFinite(id) || id <= 0) {
            return;
        }
        const name = bt.name ?? "";
        if (name === HYSCRAP_BLOCK_NAME) {
            return;
        }
        if (isFoodBlockName(name)) {
            food.push(id);
        }
        else if (isScrapLootName(name)) {
            scrap.push(id);
        }
        if (survivalArmorTierFromBlockName(name) > 0) {
            armor.push(id);
        }
    });
    return { food, scrap, armor };
}

function findBlockIdByExactName(voxelState: VoxelWorldState | undefined, want: string): number {
    if (!voxelState) {
        return 0;
    }
    const n = want.toLowerCase();
    let found = 0;
    voxelState.blockTypes.forEach((bt, key) => {
        const id = Number(key);
        if (!Number.isFinite(id) || id <= 0) {
            return;
        }
        if ((bt.name ?? "").toLowerCase() === n) {
            found = id;
        }
    });
    return found;
}

/** Hotbar “canteen” / potion / water block (consumed on drink). */
function isDrinkHotbarBlockName(name: string): boolean {
    const n = name.toLowerCase();
    if (n === "water" || n === "flowing-water") {
        return true;
    }
    return /potion|bottle|brew|nectar|juice|canteen|flask|honey/.test(n);
}

function isBandageBlockName(name: string): boolean {
    const n = name.toLowerCase();
    return /bandage|gauze|^paper$|wool-light-gray|wool-white|^white-wool/.test(n);
}

function resolveStarterKitBlockIds(voxelState: VoxelWorldState | undefined): {
    food: number;
    drink: number;
    bandage: number;
    melee: number;
} {
    const { food } = collectLootIds(voxelState);
    const foodId = food[0] ?? 0;
    let drinkId = 0;
    let bandageId = 0;
    if (voxelState) {
        voxelState.blockTypes.forEach((bt, key) => {
            const id = Number(key);
            if (!Number.isFinite(id) || id <= 0) {
                return;
            }
            const nm = bt.name ?? "";
            if (drinkId === 0 && isDrinkHotbarBlockName(nm)) {
                drinkId = id;
            }
            if (bandageId === 0 && isBandageBlockName(nm)) {
                bandageId = id;
            }
        });
    }
    if (drinkId === 0) {
        drinkId = findBlockIdByExactName(voxelState, "water");
    }
    const meleeId =
        findBlockIdByExactName(voxelState, "iron-sword")
        || findBlockIdByExactName(voxelState, "cobblestone")
        || findBlockIdByExactName(voxelState, "stone")
        || findBlockIdByExactName(voxelState, "oak-log")
        || findBlockIdByExactName(voxelState, "oak-planks")
        || 0;
    return { food: foodId, drink: drinkId, bandage: bandageId, melee: meleeId };
}

function tryApplySurvivalStarterKit(
    surv: PlayerSurvivalState,
    hb: {
        slots: number[];
        wearables?: ArrayLike<number>;
        stash?: ArrayLike<number> & { length: number };
    },
    voxelState: VoxelWorldState | undefined,
    lootKey: string,
): void {
    if (surv.starterKitLootKey === lootKey) {
        return;
    }
    const kit = resolveStarterKitBlockIds(voxelState);
    const ids = [kit.food, kit.drink, kit.bandage, kit.melee];
    for (let s = 0; s < 4; s++) {
        const id = ids[s] ?? 0;
        if (id <= 0) {
            continue;
        }
        const cur = hb.slots[s] ?? EMPTY_HOTBAR_SLOT_VALUE;
        if (cur === EMPTY_HOTBAR_SLOT_VALUE || cur <= 0) {
            hb.slots[s] = id;
        }
    }

    const helmId = findBlockIdByExactName(voxelState, "leather-helmet");
    const chestId = findBlockIdByExactName(voxelState, "leather-chestplate");
    const wear = hb.wearables;
    if (wear && typeof (wear as { length?: number }).length === "number") {
        const wlen = (wear as { length: number }).length;
        const wr = wear as unknown as { [i: number]: number };
        if (helmId > 0 && wlen > 0) {
            const curH = Number(wr[0]) || 0;
            if (curH === EMPTY_HOTBAR_SLOT_VALUE || curH <= 0) {
                wr[0] = helmId;
            }
        }
        if (chestId > 0 && wlen > 1) {
            const curC = Number(wr[1]) || 0;
            if (curC === EMPTY_HOTBAR_SLOT_VALUE || curC <= 0) {
                wr[1] = chestId;
            }
        }
    }

    const bowId = findBlockIdByExactName(voxelState, "hunting-bow");
    const arrowId = findBlockIdByExactName(voxelState, "wooden-arrow");
    const stash = hb.stash as unknown as { [i: number]: number; length: number } | undefined;
    if (stash && typeof stash.length === "number") {
        if (bowId > 0 && stash.length > 5) {
            const cb = Number(stash[5]) || 0;
            if (cb <= 0) {
                stash[5] = bowId;
            }
        }
        if (arrowId > 0) {
            for (let a = 6; a <= Math.min(stash.length - 1, 8); a++) {
                const ca = Number(stash[a]) || 0;
                if (ca <= 0) {
                    stash[a] = arrowId;
                }
            }
        }
    }

    surv.starterKitLootKey = lootKey;
}

function pickFallbackBlockId(voxelState: VoxelWorldState | undefined): number {
    if (!voxelState) {
        return 0;
    }
    let first = 0;
    voxelState.blockTypes.forEach((_bt, key) => {
        const id = Number(key);
        if (Number.isFinite(id) && id > 0 && first === 0) {
            first = id;
        }
    });
    return first;
}

function getSurfaceY(
    voxel: VoxelWorldLike,
    voxelState: VoxelWorldState | undefined,
    wx: number,
    wz: number,
    maxY: number,
): number | null {
    const x = Math.floor(wx);
    const z = Math.floor(wz);
    const top = Math.min(255, Math.max(0, Math.floor(maxY)));
    for (let y = top; y >= 0; y--) {
        const id = voxel.getBlock(x, y, z);
        if (id <= 0) {
            continue;
        }
        if (blockTypeIsLiquid(voxelState, id)) {
            continue;
        }
        return y;
    }
    return null;
}

function clearLootSites(lootSites: MapSchema<LootSiteState>) {
    const keys: string[] = [];
    lootSites.forEach((_v, k) => {
        keys.push(k);
    });
    for (const k of keys) {
        lootSites.delete(k);
    }
}

function clearWorldPickups(worldPickups: MapSchema<WorldPickupState>) {
    const keys: string[] = [];
    worldPickups.forEach((_v, k) => {
        keys.push(k);
    });
    for (const k of keys) {
        worldPickups.delete(k);
    }
}

function coerceLootTable(raw: string | undefined): LootTableId {
    if (raw && LOOT_TABLE_IDS.has(raw as LootTableId)) {
        return raw as LootTableId;
    }
    return "default";
}

function spawnZombies(params: {
    mapId: string;
    mapEpoch: number;
    voxel: VoxelWorldLike;
    voxelState: VoxelWorldState;
    zombies: MapSchema<ZombieState>;
    count: number;
    radius: number;
    maxY: number;
}): number {
    const { mapId, mapEpoch, voxel, voxelState, zombies, count, radius, maxY } = params;
    clearZombies(zombies);
    const rng = mulberry32(hashString(`${mapId}\0zombie\0${mapEpoch}`) ^ 0x5bd1e995);
    let placed = 0;
    const maxAttempts = Math.max(count * 140, 500);
    for (let a = 0; a < maxAttempts && placed < count; a++) {
        const x = Math.floor((rng() * 2 - 1) * radius);
        const z = Math.floor((rng() * 2 - 1) * radius);
        const sy = getSurfaceY(voxel, voxelState, x, z, maxY);
        if (sy === null) {
            continue;
        }
        const topId = voxel.getBlock(x, sy, z);
        if (blockTypeIsLiquid(voxelState, topId)) {
            continue;
        }
        const zmb = new ZombieState();
        zmb.x = x + 0.5;
        zmb.y = sy + 1;
        zmb.z = z + 0.5;
        zmb.health = 100;
        zombies.set(String(placed), zmb);
        placed++;
    }
    return placed;
}

function spawnLootSites(params: {
    mapId: string;
    mapEpoch: number;
    voxel: VoxelWorldLike;
    voxelState: VoxelWorldState;
    lootSites: MapSchema<LootSiteState>;
    siteCount: number;
    radius: number;
    maxY: number;
}): number {
    const { mapId, mapEpoch, voxel, voxelState, lootSites, siteCount, radius, maxY } = params;
    clearLootSites(lootSites);
    const rng = mulberry32(hashString(`${mapId}\0${mapEpoch}`) ^ 0xa5a5a5a5);
    let placed = 0;
    const maxAttempts = Math.max(siteCount * 120, 400);
    for (let a = 0; a < maxAttempts && placed < siteCount; a++) {
        const x = Math.floor((rng() * 2 - 1) * radius);
        const z = Math.floor((rng() * 2 - 1) * radius);
        const sy = getSurfaceY(voxel, voxelState, x, z, maxY);
        if (sy === null) {
            continue;
        }
        const topId = voxel.getBlock(x, sy, z);
        if (blockTypeIsLiquid(voxelState, topId)) {
            continue;
        }
        const site = new LootSiteState();
        site.x = x + 0.5;
        site.y = sy + 1.2;
        site.z = z + 0.5;
        site.searchesLeft = 2 + Math.floor(rng() * 5);
        site.lootTable = pickLootTableKind(rng);
        lootSites.set(String(placed), site);
        placed++;
    }
    return placed;
}

function playerInLiquid(
    voxel: VoxelWorldLike | null,
    voxelState: VoxelWorldState | undefined,
    fx: number,
    fy: number,
    fz: number,
): boolean {
    if (!voxel || !voxelState) {
        return false;
    }
    const px = Math.floor(fx);
    const py = Math.floor(fy);
    const pz = Math.floor(fz);
    for (let dy = 0; dy <= 2; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                const id = voxel.getBlock(px + dx, py + dy, pz + dz);
                if (blockTypeIsLiquid(voxelState, id)) {
                    return true;
                }
            }
        }
    }
    return false;
}

function firstEmptyHotbarSlot(hb: { slots: number[] }): number {
    for (let i = 0; i < hb.slots.length; i++) {
        const v = hb.slots[i] ?? EMPTY_HOTBAR_SLOT_VALUE;
        if (v === EMPTY_HOTBAR_SLOT_VALUE || v <= 0) {
            return i;
        }
    }
    return -1;
}

function firstEmptyStashSlot(hb: { stash?: ArrayLike<number> }): number {
    const stash = hb.stash;
    if (!stash || typeof stash.length !== "number") {
        return -1;
    }
    for (let i = 0; i < stash.length; i++) {
        const v = stash[i] ?? EMPTY_HOTBAR_SLOT_VALUE;
        if (v === EMPTY_HOTBAR_SLOT_VALUE || v <= 0) {
            return i;
        }
    }
    return -1;
}

function tryConsumeCurrencyFromInventory(ph: PlayerHotbarState, currencyId: number, amount: number): boolean {
    if (amount <= 0) {
        return true;
    }
    if (currencyId <= 0) {
        return false;
    }
    let have = 0;
    for (let i = 0; i < ph.slots.length; i++) {
        if ((ph.slots[i] ?? EMPTY_HOTBAR_SLOT_VALUE) === currencyId) {
            have++;
        }
    }
    const stash = ph.stash as unknown as { length: number; [k: number]: number } | undefined;
    if (stash && typeof stash.length === "number") {
        for (let i = 0; i < stash.length; i++) {
            if ((stash[i] ?? EMPTY_HOTBAR_SLOT_VALUE) === currencyId) {
                have++;
            }
        }
    }
    if (have < amount) {
        return false;
    }
    let need = amount;
    for (let i = 0; i < ph.slots.length && need > 0; i++) {
        if ((ph.slots[i] ?? EMPTY_HOTBAR_SLOT_VALUE) === currencyId) {
            ph.slots[i] = EMPTY_HOTBAR_SLOT_VALUE;
            need--;
        }
    }
    if (stash && need > 0) {
        for (let i = 0; i < stash.length && need > 0; i++) {
            if ((stash[i] ?? EMPTY_HOTBAR_SLOT_VALUE) === currencyId) {
                stash[i] = EMPTY_HOTBAR_SLOT_VALUE;
                need--;
            }
        }
    }
    return need === 0;
}

function findEnvTraderById(features: SandboxEnvironmentFeature[], traderId: string): SandboxEnvironmentFeature | null {
    const f = features.find(x => x.traderId === traderId);
    return f ?? null;
}

function traderSpecialtyResolved(feat: SandboxEnvironmentFeature): TraderSpecialty {
    const ts = feat.traderSpecialty;
    if (ts === "food" || ts === "gear" || ts === "materials") {
        return ts;
    }
    return traderSpecialtyForPoiKind(feat.kind);
}

function distSq(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
    const dx = ax - bx;
    const dy = ay - by;
    const dz = az - bz;
    return dx * dx + dy * dy + dz * dz;
}

/** Camera YXZ convention (matches movement plugin). */
function forwardFromYawPitch(yaw: number, pitch: number): { x: number; y: number; z: number } {
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const x = -sy * cp;
    const y = sp;
    const z = -cy * cp;
    const len = Math.hypot(x, y, z) || 1;
    return { x: x / len, y: y / len, z: z / len };
}

function closestPointOnRaySegment(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    range: number,
    px: number,
    py: number,
    pz: number,
): { t: number; d2: number } {
    const vx = px - ox;
    const vy = py - oy;
    const vz = pz - oz;
    const t = Math.max(0, Math.min(range, vx * dx + vy * dy + vz * dz));
    const cx = ox + dx * t;
    const cy = oy + dy * t;
    const cz = oz + dz * t;
    const ex = px - cx;
    const ey = py - cy;
    const ez = pz - cz;
    return { t, d2: ex * ex + ey * ey + ez * ez };
}

type MeleeRayHit = { kind: "zombie"; key: string } | { kind: "player"; sessionId: string };

/** Closest target along the melee ray (other survivors beat further zombies at same cross-section). */
function pickClosestRayHit(
    rayRange: number,
    zombies: MapSchema<ZombieState>,
    movement: MovementStateLike | undefined,
    attackerSessionId: string,
    ox: number,
    oy: number,
    oz: number,
    dir: { x: number; y: number; z: number },
): MeleeRayHit | null {
    let best: MeleeRayHit | null = null;
    let bestT = Number.POSITIVE_INFINITY;
    const hitR2 = 0.58 * 0.58;

    zombies.forEach((z, key) => {
        if (z.health <= 0) {
            return;
        }
        const { t, d2 } = closestPointOnRaySegment(ox, oy, oz, dir.x, dir.y, dir.z, rayRange, z.x, z.y + 0.85, z.z);
        if (d2 <= hitR2 && t < bestT) {
            bestT = t;
            best = { kind: "zombie", key };
        }
    });

    movement?.players.forEach((p, sid) => {
        if (sid === attackerSessionId) {
            return;
        }
        const { t, d2 } = closestPointOnRaySegment(ox, oy, oz, dir.x, dir.y, dir.z, rayRange, p.x, p.y + 0.9, p.z);
        if (d2 <= hitR2 && t < bestT) {
            bestT = t;
            best = { kind: "player", sessionId: sid };
        }
    });

    return best;
}

function pickClosestMeleeRayHit(
    zombies: MapSchema<ZombieState>,
    movement: MovementStateLike | undefined,
    attackerSessionId: string,
    ox: number,
    oy: number,
    oz: number,
    dir: { x: number; y: number; z: number },
): MeleeRayHit | null {
    return pickClosestRayHit(MELEE_RANGE, zombies, movement, attackerSessionId, ox, oy, oz, dir);
}

function iterRoomClients(clients: GameRoomCached["clients"]): ColyseusClientLike[] {
    if (!clients) {
        return [];
    }
    if (Array.isArray(clients)) {
        return clients;
    }
    return Array.from(clients as Iterable<ColyseusClientLike>);
}

function sendSurvivalEventToSession(room: GameRoomCached | null, sessionId: string, payload: SurvivalClientEventPayload) {
    for (const c of iterRoomClients(room?.clients)) {
        if (c.sessionId === sessionId) {
            c.send(SURVIVAL_CLIENT_EVENT_MESSAGE, payload);
            return;
        }
    }
}

function findRespawnFeet(
    voxel: VoxelWorldLike,
    voxelState: VoxelWorldState | undefined,
    maxY: number,
): { x: number; y: number; z: number } {
    const tries: Array<[number, number]> = [
        [0, 0],
        [8, 0],
        [-8, 0],
        [0, 8],
        [0, -8],
        [16, 16],
        [-16, -16],
        [32, 0],
        [0, 32],
    ];
    for (const [ix, iz] of tries) {
        const sy = getSurfaceY(voxel, voxelState, ix, iz, maxY);
        if (sy === null) {
            continue;
        }
        const topId = voxel.getBlock(ix, sy, iz);
        if (blockTypeIsLiquid(voxelState, topId)) {
            continue;
        }
        return { x: ix + 0.5, y: sy + 1, z: iz + 0.5 };
    }
    return { x: 0.5, y: 100, z: 0.5 };
}

function performSurvivalRespawn(
    runtime: ServerRuntime,
    room: GameRoomCached | null,
    sessionId: string,
    surv: PlayerSurvivalState,
    respawnMaxY: number,
    message: string,
    deathLoot?: { survival: SurvivalModeState; x: number; y: number; z: number },
): void {
    if (deathLoot && room) {
        const hb = room.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
        const ph = hb?.players.get(sessionId) as PlayerHotbarState | undefined;
        scatterPlayerInventoryToWorldPickups(deathLoot.survival, ph, deathLoot.x, deathLoot.y, deathLoot.z);
    }
    surv.bleeding = 0;
    const vx = runtime.getInterface<VoxelWorldLike>("voxel-world");
    const vs = runtime.getGameState().plugins.get("plugin-voxel-world") as VoxelWorldState | undefined;
    if (!vx || !room) {
        return;
    }
    const feet = findRespawnFeet(vx, vs, respawnMaxY);
    const mov = room.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
    const mp = mov?.players.get(sessionId);
    if (mp) {
        mp.x = feet.x;
        mp.y = feet.y;
        mp.z = feet.z;
        mp.yaw = 0;
        mp.pitch = 0;
    }
    sendSurvivalEventToSession(room, sessionId, {
        kind: "respawn",
        message,
        feetX: feet.x,
        feetY: feet.y,
        feetZ: feet.z,
        yaw: 0,
    });
    surv.health = 100;
    surv.hunger = 85;
    surv.thirst = 85;
}

function tickZombies(params: {
    zombies: MapSchema<ZombieState>;
    movement: MovementStateLike | undefined;
    players: MapSchema<PlayerSurvivalState>;
    hotbar: HotbarStateLike | undefined;
    voxel: VoxelWorldLike | null;
    voxelState: VoxelWorldState | undefined;
    maxY: number;
    now: number;
    dt: number;
    room: GameRoomCached | null;
    runtime: ServerRuntime;
    survivalMode: SurvivalModeState;
}): void {
    const { zombies, movement, players, hotbar, voxel, voxelState, maxY, now, dt, room, runtime, survivalMode } =
        params;
    if (!movement?.players || !voxel || !voxelState || zombies.size === 0) {
        return;
    }

    zombies.forEach((z, zKey) => {
        if (z.health <= 0) {
            return;
        }

        let bestSid: string | null = null;
        let bestD = Number.POSITIVE_INFINITY;
        movement.players.forEach((p, sid) => {
            const d = distSq(p.x, p.y + 0.9, p.z, z.x, z.y + 0.9, z.z);
            if (d < bestD) {
                bestD = d;
                bestSid = sid;
            }
        });

        if (bestSid === null) {
            return;
        }

        const target = movement.players.get(bestSid);
        if (!target) {
            return;
        }

        if (bestD <= ZOMBIE_HIT_RADIUS_SQ) {
            const surv = players.get(bestSid);
            if (surv && surv.health > 0 && now >= (zombieNextHitAt.get(zKey) ?? 0)) {
                const hb = hotbar?.players.get(bestSid);
                const hitDmg = survivalMitigatedMeleeDamage(ZOMBIE_HIT_DAMAGE, hb?.wearables, voxelState);
                surv.health = Math.max(0, surv.health - hitDmg);
                surv.bleeding = Math.min(100, surv.bleeding + 26);
                zombieNextHitAt.set(zKey, now + ZOMBIE_HIT_INTERVAL_MS);
                if (surv.health <= 0) {
                    performSurvivalRespawn(
                        runtime,
                        room,
                        bestSid,
                        surv,
                        maxY,
                        "The infected tore into you — you wake up somewhere else…",
                        {
                            survival: survivalMode,
                            x: target.x,
                            y: target.y,
                            z: target.z,
                        },
                    );
                }
            }
            return;
        }

        if (bestD > ZOMBIE_AGRO_SQ) {
            return;
        }

        const dx = target.x - z.x;
        const dz = target.z - z.z;
        const flat = Math.hypot(dx, dz);
        if (flat < 1e-4) {
            return;
        }
        const step = Math.min(ZOMBIE_SPEED * dt, Math.max(0, flat - 0.9));
        const nx = z.x + (dx / flat) * step;
        const nz = z.z + (dz / flat) * step;
        const ix = Math.floor(nx);
        const iz = Math.floor(nz);
        const sy = getSurfaceY(voxel, voxelState, ix, iz, maxY);
        if (sy === null) {
            return;
        }
        z.x = nx;
        z.z = nz;
        z.y = sy + 1;
    });
}

export default function PluginSurvivalModeServer(): ServerPlugin {
    return new ServerPlugin({
        id: "sandbox-survival",
        name: "Sandbox survival (MVP)",
        version: "0.0.1",
        description: "Rust/DayZ-style vitals, loot sites, eat/drink/search.",
        author: "sandbox",
        dependencies: [
            "plugin-voxel-world",
            "plugin-simple-hotbar",
            "plugin-movement",
            "sandbox-world-select",
        ],
        init: async (runtime: ServerRuntime) => {
            const state = new SurvivalModeState();
            state.hideCreativeInventory = process.env.SANDBOX_SURVIVAL_ALLOW_CREATIVE !== "1";

            const actionCooldownUntil = new Map<string, number>();
            const meleeCooldownUntil = new Map<string, number>();
            const rangedCooldownUntil = new Map<string, number>();
            let lastTickMs = Date.now();
            let accumSec = 0;
            let lastLootKey = "";
            let survivalArmorRegisteredForLootKey = "";
            let cachedGameRoom: GameRoomCached | null = null;

            runtime.onClientJoin((client: ServerClientRef, _auth: unknown, room: unknown) => {
                cachedGameRoom = room as GameRoomCached;
                if (!state.players.has(client.sessionId)) {
                    state.players.set(client.sessionId, new PlayerSurvivalState());
                }
            });

            runtime.onClientLeave((client: ServerClientRef) => {
                state.players.delete(client.sessionId);
                actionCooldownUntil.delete(client.sessionId);
                meleeCooldownUntil.delete(client.sessionId);
                rangedCooldownUntil.delete(client.sessionId);
            });

            runtime.onMessage(SURVIVAL_ACTION_MESSAGE, (client: ServerClientRef, payload: unknown, room: unknown) => {
                    const sender = client as ColyseusClientLike;
                    const r = room as RoomLike;
                    const parsed =
                        payload !== null && typeof payload === "object" ? (payload as SurvivalActionPayload) : null;
                    const kind = parsed?.kind;
                    if (kind !== "eat" && kind !== "drink" && kind !== "search" && kind !== "bandage") {
                        return;
                    }

                    const now = Date.now();
                    const cd =
                        kind === "search" ? LOOT_COOLDOWN_MS : kind === "bandage" ? 520 : 400;
                    if ((actionCooldownUntil.get(sender.sessionId) ?? 0) > now) {
                        return;
                    }

                    const sandbox = runtime.getGameState().plugins.get("sandbox-world-select") as
                        | SandboxWorldSelectState
                        | undefined;
                    if (!sandbox?.worldReady) {
                        return;
                    }

                    const surv = state.players.get(sender.sessionId);
                    if (!surv) {
                        return;
                    }

                    const voxelState = r.state.plugins.get("plugin-voxel-world") as VoxelWorldState | undefined;
                    const hotbar = r.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
                    const movement = r.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
                    const voxel = runtime.getInterface<VoxelWorldLike>("voxel-world");
                    const gr = room as GameRoomCached;

                    if (kind === "eat") {
                        actionCooldownUntil.set(sender.sessionId, now + cd);
                        const hb = hotbar?.players.get(sender.sessionId);
                        if (!hb) {
                            return;
                        }
                        const slot = hb.selectedSlot;
                        const blockId = hb.slots[slot] ?? EMPTY_HOTBAR_SLOT_VALUE;
                        if (blockId === EMPTY_HOTBAR_SLOT_VALUE || blockId <= 0) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "Nothing edible in the selected hotbar slot.",
                            });
                            return;
                        }
                        const bt = voxelState?.blockTypes.get(`${blockId}`);
                        const name = bt?.name ?? "";
                        if (!isFoodBlockName(name)) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "That isn’t food.",
                            });
                            return;
                        }
                        hb.slots[slot] = EMPTY_HOTBAR_SLOT_VALUE;
                        surv.hunger = Math.min(100, surv.hunger + 28);
                        surv.health = Math.min(100, surv.health + 4);
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "You eat and feel a little better.",
                        });
                        return;
                    }

                    if (kind === "drink") {
                        actionCooldownUntil.set(sender.sessionId, now + cd);
                        const pos = movement?.players.get(sender.sessionId);
                        if (pos && playerInLiquid(voxel, voxelState, pos.x, pos.y, pos.z)) {
                            surv.thirst = Math.min(100, surv.thirst + 35);
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "You drink.",
                            });
                            return;
                        }
                        const hbDrink = hotbar?.players.get(sender.sessionId);
                        if (!hbDrink || !voxelState) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "Stand in water or select a drink in your hotbar (e.g. water / bottle).",
                            });
                            return;
                        }
                        const dSlot = hbDrink.selectedSlot;
                        const dId = hbDrink.slots[dSlot] ?? EMPTY_HOTBAR_SLOT_VALUE;
                        if (dId === EMPTY_HOTBAR_SLOT_VALUE || dId <= 0) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "Select a canteen or water in your hotbar, or stand in water.",
                            });
                            return;
                        }
                        const dBt = voxelState.blockTypes.get(`${dId}`);
                        const dName = dBt?.name ?? "";
                        if (!isDrinkHotbarBlockName(dName)) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "That isn’t something you can drink from your pack.",
                            });
                            return;
                        }
                        hbDrink.slots[dSlot] = EMPTY_HOTBAR_SLOT_VALUE;
                        surv.thirst = Math.min(100, surv.thirst + 32);
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "You drink from your supplies.",
                        });
                        return;
                    }

                    if (kind === "bandage") {
                        actionCooldownUntil.set(sender.sessionId, now + cd);
                        const hbB = hotbar?.players.get(sender.sessionId);
                        if (!hbB || !voxelState) {
                            return;
                        }
                        const bSlot = hbB.selectedSlot;
                        const bId = hbB.slots[bSlot] ?? EMPTY_HOTBAR_SLOT_VALUE;
                        if (bId === EMPTY_HOTBAR_SLOT_VALUE || bId <= 0) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "Select bandages in a hotbar slot (e.g. light gray wool).",
                            });
                            return;
                        }
                        const bBt = voxelState.blockTypes.get(`${bId}`);
                        const bName = bBt?.name ?? "";
                        if (!isBandageBlockName(bName)) {
                            sendSurvivalEventToSession(gr, sender.sessionId, {
                                kind: "toast",
                                message: "That isn’t a bandage.",
                            });
                            return;
                        }
                        hbB.slots[bSlot] = EMPTY_HOTBAR_SLOT_VALUE;
                        surv.health = Math.min(100, surv.health + 22);
                        surv.bleeding = 0;
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "You patch yourself up.",
                        });
                        return;
                    }

                    actionCooldownUntil.set(sender.sessionId, now + cd);

                    const pos = movement?.players.get(sender.sessionId);
                    const hb = hotbar?.players.get(sender.sessionId);
                    if (!pos || !hb || !voxelState) {
                        return;
                    }

                    if (
                        tryCollectNearestGroundPickup({
                            sessionId: sender.sessionId,
                            pos,
                            survival: state,
                            hb,
                            room: gr,
                            voxelState,
                        })
                    ) {
                        return;
                    }

                    let bestKey: string | null = null;
                    let bestD = SEARCH_RADIUS * SEARCH_RADIUS;
                    let anyPile = false;
                    state.lootSites.forEach((site, key) => {
                        if (site.searchesLeft <= 0) {
                            return;
                        }
                        anyPile = true;
                        const d = distSq(pos.x, pos.y + 0.9, pos.z, site.x, site.y, site.z);
                        if (d < bestD) {
                            bestD = d;
                            bestKey = key;
                        }
                    });

                    if (!anyPile) {
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "No salvage piles left on this map.",
                        });
                        return;
                    }

                    if (bestKey === null || bestD > SEARCH_RADIUS * SEARCH_RADIUS) {
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "Move closer to a pile (look for yellow markers).",
                        });
                        return;
                    }

                    const site = state.lootSites.get(bestKey);
                    if (!site || site.searchesLeft <= 0) {
                        return;
                    }

                    let slotIdx = firstEmptyHotbarSlot(hb);
                    let stashTarget = false;
                    if (slotIdx < 0) {
                        slotIdx = firstEmptyStashSlot(hb);
                        stashTarget = true;
                    }
                    if (slotIdx < 0) {
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "Your pack is full — make space to take anything.",
                        });
                        return;
                    }

                    const poolsFull = buildLootPools(voxelState);
                    const rng = mulberry32(hashString(client.sessionId + bestKey + String(site.searchesLeft)) ^ now);
                    const table = coerceLootTable(site.lootTable);
                    let pool = pickPoolForTable(table, poolsFull, rng);
                    if (pool.length === 0) {
                        const { food, scrap, armor } = collectLootIds(voxelState);
                        if (armor.length > 0 && rng() < 0.13) {
                            pool = armor;
                        }
                        if (pool.length === 0) {
                            const wantFood = food.length > 0 && (scrap.length === 0 || rng() < 0.62);
                            pool = wantFood ? food : scrap;
                        }
                        if (pool.length === 0 && armor.length > 0) {
                            pool = armor;
                        }
                    }
                    let give = pool.length > 0 ? pool[Math.floor(rng() * pool.length)]! : pickFallbackBlockId(voxelState);
                    if (give <= 0) {
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "Nothing useful turns up.",
                        });
                        return;
                    }

                    if (stashTarget) {
                        const st = hb.stash as unknown as { [k: number]: number } | undefined;
                        if (st) {
                            st[slotIdx] = give;
                        }
                    }
                    else {
                        hb.slots[slotIdx] = give;
                    }
                    site.searchesLeft -= 1;
                    if (site.searchesLeft <= 0) {
                        state.lootSites.delete(bestKey);
                    }
                    const lootName = voxelState?.blockTypes.get(`${give}`)?.name ?? "";
                    const gear = survivalArmorTierFromBlockName(lootName) > 0;
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: stashTarget
                            ? gear
                                ? "You pack away a piece of gear."
                                : "You stash what you scavenged."
                            : gear
                              ? "You recover a piece of protective gear."
                              : "You salvage something useful.",
                    });

                    const scrapIdLoot = findBlockIdByExactName(voxelState, HYSCRAP_BLOCK_NAME);
                    if (scrapIdLoot > 0) {
                        const bonusRng = mulberry32(
                            (hashString(`lootHyscrap|${bestKey}|${give}|${site.searchesLeft}|${client.sessionId}`) ^ now ^ 0x91c0) >>>
                                0,
                        );
                        if (bonusRng() < 0.085) {
                            const a = bonusRng() * Math.PI * 2;
                            const dist = 0.35 + bonusRng() * 0.2;
                            spawnWorldPickup(
                                state.worldPickups,
                                pos.x + Math.cos(a) * dist,
                                pos.y + 0.08,
                                pos.z + Math.sin(a) * dist,
                                scrapIdLoot,
                            );
                        }
                    }
                });

            runtime.onMessage(SURVIVAL_MELEE_MESSAGE, (client: ServerClientRef, _payload: unknown, room: unknown) => {
                const sender = client as ColyseusClientLike;
                const r = room as RoomLike;
                const gr = room as GameRoomCached;
                const now = Date.now();
                if ((meleeCooldownUntil.get(sender.sessionId) ?? 0) > now) {
                    return;
                }

                const sandbox = runtime.getGameState().plugins.get("sandbox-world-select") as
                    | SandboxWorldSelectState
                    | undefined;
                if (!sandbox?.worldReady) {
                    return;
                }

                const surv = state.players.get(sender.sessionId);
                const movement = r.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
                const pos = movement?.players.get(sender.sessionId);
                if (!surv || !pos) {
                    return;
                }

                meleeCooldownUntil.set(sender.sessionId, now + MELEE_COOLDOWN_MS);
                const dir = forwardFromYawPitch(pos.yaw, pos.pitch);
                const ox = pos.x;
                const oy = pos.y + PLAYER_EYE_HEIGHT;
                const oz = pos.z;
                const hit = pickClosestMeleeRayHit(state.zombies, movement, sender.sessionId, ox, oy, oz, dir);
                if (!hit) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "You swing at nothing.",
                    });
                    return;
                }

                const voxelStateMelee = r.state.plugins.get("plugin-voxel-world") as VoxelWorldState | undefined;
                const hotbarMelee = r.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
                const attackerHb = hotbarMelee?.players.get(sender.sessionId);
                const outgoingHit = survivalMeleeOutgoingDamage(MELEE_DAMAGE, attackerHb, voxelStateMelee);

                if (hit.kind === "zombie") {
                    const zKey = hit.key;
                    const zmb = state.zombies.get(zKey);
                    if (!zmb || zmb.health <= 0) {
                        return;
                    }
                    const survived = zmb.health > outgoingHit;
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "combat_fx",
                        hit: true,
                        x: zmb.x,
                        y: zmb.y + 0.85,
                        z: zmb.z,
                        killed: !survived,
                    });
                    zmb.health -= outgoingHit;
                    if (zmb.health <= 0) {
                        rollZombieHyscrapDrops(state, voxelStateMelee, zmb, zKey, "melee", now);
                        state.zombies.delete(zKey);
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "The infected goes down.",
                        });
                    }
                    else {
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "You land a solid hit.",
                        });
                    }
                    return;
                }

                const victimSid = hit.sessionId;
                const victimPos = movement?.players.get(victimSid);
                const victimSurv = state.players.get(victimSid);
                if (!victimPos || !victimSurv || victimSurv.health <= 0) {
                    return;
                }
                const vHb = hotbarMelee?.players.get(victimSid);
                const pvpDmg = survivalMitigatedMeleeDamage(outgoingHit, vHb?.wearables, voxelStateMelee);
                const survivedPvp = victimSurv.health > pvpDmg;
                const hx = victimPos.x;
                const hy = victimPos.y + 0.9;
                const hz = victimPos.z;
                const fx = {
                    kind: "combat_fx" as const,
                    hit: true,
                    x: hx,
                    y: hy,
                    z: hz,
                    killed: !survivedPvp,
                };
                sendSurvivalEventToSession(gr, sender.sessionId, fx);
                sendSurvivalEventToSession(gr, victimSid, fx);
                victimSurv.health = Math.max(0, victimSurv.health - pvpDmg);
                victimSurv.bleeding = Math.min(100, victimSurv.bleeding + 24);
                if (victimSurv.health <= 0) {
                    const respawnMaxY = Math.min(
                        320,
                        Math.max(64, Number.parseInt(process.env.SANDBOX_LOOT_SURFACE_MAX_Y ?? "256", 10) || 256),
                    );
                    performSurvivalRespawn(
                        runtime,
                        gr,
                        victimSid,
                        victimSurv,
                        respawnMaxY,
                        "Another survivor put you down — you wake up elsewhere…",
                        { survival: state, x: hx, y: hy, z: hz },
                    );
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "They go down.",
                    });
                }
                else {
                    sendSurvivalEventToSession(gr, victimSid, {
                        kind: "toast",
                        message: "You are struck by another survivor.",
                    });
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "You land a hit on another survivor.",
                    });
                }
            });

            runtime.onMessage(SURVIVAL_DROP_WORLD_MESSAGE, (client: ServerClientRef, payload: unknown, room: unknown) => {
                const sender = client as ColyseusClientLike;
                const r = room as RoomLike;
                const gr = room as GameRoomCached;
                const p = payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
                const z = parseInventoryZone(p?.fromType);
                const idx = Number(p?.fromIndex);
                if (!z || !Number.isInteger(idx)) {
                    return;
                }
                const sandbox = runtime.getGameState().plugins.get("sandbox-world-select") as
                    | SandboxWorldSelectState
                    | undefined;
                if (!sandbox?.worldReady) {
                    return;
                }
                const movement = r.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
                const pos = movement?.players.get(sender.sessionId);
                if (!pos) {
                    return;
                }
                const hbPlug = r.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
                const ph = hbPlug?.players.get(sender.sessionId) as PlayerHotbarState | undefined;
                if (!ph) {
                    return;
                }
                const id = takeItemFromPlayerSlot(ph, z, idx);
                if (id <= 0) {
                    return;
                }
                const dir = forwardFromYawPitch(pos.yaw, pos.pitch);
                spawnWorldPickup(
                    state.worldPickups,
                    pos.x + dir.x * 0.9,
                    pos.y + 0.12,
                    pos.z + dir.z * 0.9,
                    id,
                );
                sendSurvivalEventToSession(gr, sender.sessionId, {
                    kind: "toast",
                    message: "You drop it at your feet.",
                });
            });

            runtime.onMessage(SURVIVAL_RANGED_MESSAGE, (client: ServerClientRef, _payload: unknown, room: unknown) => {
                const sender = client as ColyseusClientLike;
                const r = room as RoomLike;
                const gr = room as GameRoomCached;
                const now = Date.now();
                if ((rangedCooldownUntil.get(sender.sessionId) ?? 0) > now) {
                    return;
                }
                const sandbox = runtime.getGameState().plugins.get("sandbox-world-select") as
                    | SandboxWorldSelectState
                    | undefined;
                if (!sandbox?.worldReady) {
                    return;
                }
                const surv = state.players.get(sender.sessionId);
                const movement = r.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
                const pos = movement?.players.get(sender.sessionId);
                if (!surv || !pos) {
                    return;
                }
                const voxelStateMelee = r.state.plugins.get("plugin-voxel-world") as VoxelWorldState | undefined;
                const hotbarMelee = r.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
                const attackerHb = hotbarMelee?.players.get(sender.sessionId);
                const sel = attackerHb?.selectedSlot ?? 0;
                const wid = attackerHb?.slots[sel] ?? 0;
                const wname = voxelStateMelee?.blockTypes.get(`${wid}`)?.name ?? "";
                if (!survivalIsRangedWeaponBlockName(wname)) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "Select a bow in your hotbar, then shoot.",
                    });
                    return;
                }
                const ph = hotbarMelee?.players.get(sender.sessionId) as PlayerHotbarState | undefined;
                if (!ph || !consumeOneArrow(ph, voxelStateMelee)) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "You need at least one arrow in your hotbar or pack.",
                    });
                    return;
                }
                rangedCooldownUntil.set(sender.sessionId, now + RANGED_COOLDOWN_MS);
                const dir = forwardFromYawPitch(pos.yaw, pos.pitch);
                const ox = pos.x;
                const oy = pos.y + PLAYER_EYE_HEIGHT;
                const oz = pos.z;
                const hit = pickClosestRayHit(RANGED_RANGE, state.zombies, movement, sender.sessionId, ox, oy, oz, dir);
                if (!hit) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "Your shot finds nothing.",
                    });
                    return;
                }
                const outgoingHit = survivalMeleeOutgoingDamage(RANGED_BASE_DAMAGE, attackerHb, voxelStateMelee);

                if (hit.kind === "zombie") {
                    const zKey = hit.key;
                    const zmb = state.zombies.get(zKey);
                    if (!zmb || zmb.health <= 0) {
                        return;
                    }
                    const survived = zmb.health > outgoingHit;
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "combat_fx",
                        hit: true,
                        x: zmb.x,
                        y: zmb.y + 0.85,
                        z: zmb.z,
                        killed: !survived,
                    });
                    zmb.health -= outgoingHit;
                    if (zmb.health <= 0) {
                        rollZombieHyscrapDrops(state, voxelStateMelee, zmb, zKey, "ranged", now);
                        state.zombies.delete(zKey);
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message: "The infected goes down.",
                        });
                    }
                    return;
                }

                const victimSid = hit.sessionId;
                const victimPos = movement?.players.get(victimSid);
                const victimSurv = state.players.get(victimSid);
                if (!victimPos || !victimSurv || victimSurv.health <= 0) {
                    return;
                }
                const vHb = hotbarMelee?.players.get(victimSid);
                const pvpDmg = survivalMitigatedMeleeDamage(outgoingHit, vHb?.wearables, voxelStateMelee);
                const survivedPvp = victimSurv.health > pvpDmg;
                const hx = victimPos.x;
                const hy = victimPos.y + 0.9;
                const hz = victimPos.z;
                const fx = {
                    kind: "combat_fx" as const,
                    hit: true,
                    x: hx,
                    y: hy,
                    z: hz,
                    killed: !survivedPvp,
                };
                sendSurvivalEventToSession(gr, sender.sessionId, fx);
                sendSurvivalEventToSession(gr, victimSid, fx);
                victimSurv.health = Math.max(0, victimSurv.health - pvpDmg);
                victimSurv.bleeding = Math.min(100, victimSurv.bleeding + 18);
                if (victimSurv.health <= 0) {
                    const respawnMaxY = Math.min(
                        320,
                        Math.max(64, Number.parseInt(process.env.SANDBOX_LOOT_SURFACE_MAX_Y ?? "256", 10) || 256),
                    );
                    performSurvivalRespawn(
                        runtime,
                        gr,
                        victimSid,
                        victimSurv,
                        respawnMaxY,
                        "Another survivor put you down — you wake up elsewhere…",
                        { survival: state, x: hx, y: hy, z: hz },
                    );
                }
            });

            runtime.onMessage(SURVIVAL_TRADER_MESSAGE, (client: ServerClientRef, payload: unknown, room: unknown) => {
                const sender = client as ColyseusClientLike;
                const r = room as RoomLike;
                const gr = room as GameRoomCached;
                const sandbox = runtime.getGameState().plugins.get("sandbox-world-select") as
                    | SandboxWorldSelectState
                    | undefined;
                if (!sandbox?.worldReady) {
                    return;
                }
                const p = payload as SurvivalTraderPayload;
                if (!p || typeof p !== "object" || (p.op !== "open" && p.op !== "buy")) {
                    return;
                }
                const traderId = typeof p.traderId === "string" ? p.traderId : "";
                if (!traderId) {
                    return;
                }
                const api = runtime.getInterface<{ getFeatures(): SandboxEnvironmentFeature[] }>(
                    "sandbox-environment-features",
                );
                const features = api?.getFeatures() ?? [];
                const feat = findEnvTraderById(features, traderId);
                if (!feat) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "That trader is not here.",
                    });
                    return;
                }
                const movement = r.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
                const pos = movement?.players.get(sender.sessionId);
                if (!pos) {
                    return;
                }
                const px = feat.x + 0.5;
                const pz = feat.z + 0.5;
                const py = feat.y;
                if (distSq(pos.x, pos.y + 0.9, pos.z, px, py, pz) > TRADER_INTERACT_RADIUS_SQ) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "Move closer to trade.",
                    });
                    return;
                }
                const voxelState = r.state.plugins.get("plugin-voxel-world") as VoxelWorldState | undefined;
                const spec = traderSpecialtyResolved(feat);
                const mapId = sandbox.currentMapId;
                const offers = buildTraderOffers(voxelState, spec, `${traderId}:${mapId}`);
                const stock = getOrInitTraderStock(mapId, traderId, offers.length, `${traderId}:${mapId}:stockv1`);
                const currencyId = resolveTraderCurrencyBlockId(voxelState);
                const currencyName = traderCurrencyDisplayName(voxelState, currencyId);
                const catalogOffers = offers.map((o, i) => ({
                    blockId: o.blockId,
                    name: o.name,
                    qty: Math.max(0, Math.floor(stock[i] ?? 0)),
                    price: computeTraderOfferPrice(traderId, i, o.blockId),
                }));

                if (p.op === "open") {
                    if (currencyId <= 0) {
                        sendSurvivalEventToSession(gr, sender.sessionId, {
                            kind: "toast",
                            message:
                                "No Hyscrap currency on this map — ensure the hyscrap block type is registered (survival server registration).",
                        });
                        return;
                    }
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "trader_catalog",
                        traderId,
                        specialty: spec,
                        label: traderLabelForSpecialty(spec),
                        currencyBlockId: currencyId,
                        currencyName,
                        offers: catalogOffers,
                    });
                    return;
                }

                const slot = Number((p as { slot?: unknown }).slot);
                if (!Number.isInteger(slot) || slot < 0 || slot >= offers.length) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "Pick a valid offer.",
                    });
                    return;
                }
                const offer = offers[slot]!;
                if (offer.blockId <= 0) {
                    return;
                }
                if (currencyId <= 0) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "Trading unavailable — no hyscrap block id on this map.",
                    });
                    return;
                }
                const price = computeTraderOfferPrice(traderId, slot, offer.blockId);
                if ((stock[slot] ?? 0) <= 0) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "That lot is sold out.",
                    });
                    return;
                }
                const hbPlug = r.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
                const ph = hbPlug?.players.get(sender.sessionId) as PlayerHotbarState | undefined;
                if (!ph) {
                    return;
                }
                let slotIdx = firstEmptyHotbarSlot(ph);
                let stashTarget = false;
                if (slotIdx < 0) {
                    slotIdx = firstEmptyStashSlot(ph);
                    stashTarget = true;
                }
                if (slotIdx < 0) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: "Your pack is full — make space before trading.",
                    });
                    return;
                }
                if (!tryConsumeCurrencyFromInventory(ph, currencyId, price)) {
                    sendSurvivalEventToSession(gr, sender.sessionId, {
                        kind: "toast",
                        message: `Need ${price}× ${currencyName} in hotbar or pack.`,
                    });
                    return;
                }
                stock[slot] = Math.max(0, (stock[slot] ?? 0) - 1);
                if (stashTarget) {
                    const st = ph.stash as unknown as { [k: number]: number };
                    st[slotIdx] = offer.blockId;
                }
                else {
                    ph.slots[slotIdx] = offer.blockId;
                }
                sendSurvivalEventToSession(gr, sender.sessionId, {
                    kind: "toast",
                    message: `Traded ${price}× ${currencyName} for ${offer.name}. (${Math.max(0, stock[slot] ?? 0)} left at this stand)`,
                });
            });

            runtime.addSystem("UPDATE", () => {
                const now = Date.now();
                const dt = Math.min(0.25, (now - lastTickMs) / 1000);
                lastTickMs = now;

                const sandbox = runtime.getGameState().plugins.get("sandbox-world-select") as
                    | SandboxWorldSelectState
                    | undefined;

                if (!sandbox?.worldReady) {
                    if (lastLootKey !== "") {
                        clearLootSites(state.lootSites);
                        clearZombies(state.zombies);
                        clearWorldPickups(state.worldPickups);
                        lastLootKey = "";
                    }
                    survivalArmorRegisteredForLootKey = "";
                    return;
                }

                const mapId = sandbox.currentMapId || "__builtin__";
                const voxelStateFull = runtime.getGameState().plugins.get("plugin-voxel-world") as
                    | VoxelWorldState
                    | undefined;
                const epochState = voxelStateFull as VoxelWorldEpochLike | undefined;
                const mapEpoch = Number.isFinite(epochState?.mapEpoch) ? epochState!.mapEpoch : 0;
                const lootKey = `${mapId}|${mapEpoch}`;
                const voxel = runtime.getInterface<VoxelWorldLike>("voxel-world");

                if (voxelStateFull && survivalArmorRegisteredForLootKey !== lootKey) {
                    registerSurvivalArmorBlockTypes(voxelStateFull);
                    survivalArmorRegisteredForLootKey = lootKey;
                }

                const maxY = Math.min(
                    320,
                    Math.max(64, Number.parseInt(process.env.SANDBOX_LOOT_SURFACE_MAX_Y ?? "256", 10) || 256),
                );

                if (lootKey !== lastLootKey && voxel && voxelStateFull) {
                    const radius = Math.min(
                        2000,
                        Math.max(80, Number.parseInt(process.env.SANDBOX_LOOT_SPAWN_RADIUS ?? "340", 10) || 340),
                    );
                    if (pendingSkipLootKey === lootKey) {
                        pendingSkipLootKey = null;
                        lastLootKey = lootKey;
                        logger.info(`Survival loot + zombies restored from disk for "${mapId}" (epoch ${mapEpoch})`);
                    }
                    else {
                        clearWorldPickups(state.worldPickups);
                        const siteCount = Math.min(
                            48,
                            Math.max(4, Number.parseInt(process.env.SANDBOX_LOOT_SITE_COUNT ?? "18", 10) || 18),
                        );
                        const placed = spawnLootSites({
                            mapId,
                            mapEpoch,
                            voxel,
                            voxelState: voxelStateFull,
                            lootSites: state.lootSites,
                            siteCount,
                            radius,
                            maxY,
                        });
                        const zCount = Math.min(
                            36,
                            Math.max(2, Number.parseInt(process.env.SANDBOX_ZOMBIE_COUNT ?? "12", 10) || 12),
                        );
                        const zPlaced = spawnZombies({
                            mapId,
                            mapEpoch,
                            voxel,
                            voxelState: voxelStateFull,
                            zombies: state.zombies,
                            count: zCount,
                            radius,
                            maxY,
                        });
                        lastLootKey = lootKey;
                        logger.info(
                            `Survival "${mapId}" (epoch ${mapEpoch}): loot ${placed}/${siteCount}, zombies ${zPlaced}/${zCount}`,
                        );
                    }
                }

                const hotbarPlug = cachedGameRoom?.state.plugins.get("plugin-simple-hotbar") as HotbarStateLike | undefined;
                if (hotbarPlug && voxelStateFull) {
                    for (const [sessionId, surv] of state.players) {
                        const hb = hotbarPlug.players.get(sessionId);
                        if (!hb) {
                            continue;
                        }
                        tryApplySurvivalStarterKit(surv, hb, voxelStateFull, lootKey);
                    }
                }

                if (dt > 0 && voxel && voxelStateFull) {
                    tickZombies({
                        zombies: state.zombies,
                        movement: cachedGameRoom?.state.plugins.get("plugin-movement") as MovementStateLike | undefined,
                        players: state.players,
                        hotbar: cachedGameRoom?.state.plugins.get("plugin-simple-hotbar") as
                            | HotbarStateLike
                            | undefined,
                        voxel,
                        voxelState: voxelStateFull,
                        maxY,
                        now,
                        dt,
                        room: cachedGameRoom,
                        runtime,
                        survivalMode: state,
                    });
                }

                if (dt <= 0) {
                    return;
                }

                accumSec += dt;
                if (accumSec < 1) {
                    return;
                }
                accumSec -= 1;

                const hungerDrain = 0.11;
                const thirstDrain = 0.2;
                const respawnMaxY = maxY;

                for (const [sessionId, surv] of state.players) {
                    surv.hunger = Math.max(0, surv.hunger - hungerDrain);
                    surv.thirst = Math.max(0, surv.thirst - thirstDrain);

                    if (surv.bleeding > 0) {
                        surv.health = Math.max(0, surv.health - 0.52 * (surv.bleeding / 100));
                        surv.bleeding = Math.max(0, surv.bleeding - 3.4);
                    }

                    const starved = surv.hunger <= 0 || surv.thirst <= 0;
                    const low = surv.hunger < 18 || surv.thirst < 18;

                    if (starved) {
                        surv.health = Math.max(0, surv.health - 2.2);
                    }
                    else if (low) {
                        surv.health = Math.max(0, surv.health - 0.35);
                    }

                    if (surv.health <= 0) {
                        const mp = cachedGameRoom?.state.plugins.get("plugin-movement") as MovementStateLike | undefined;
                        const ppos = mp?.players.get(sessionId);
                        performSurvivalRespawn(
                            runtime,
                            cachedGameRoom,
                            sessionId,
                            surv,
                            respawnMaxY,
                            "You blacked out from exhaustion and woke up elsewhere…",
                            ppos
                                ? { survival: state, x: ppos.x, y: ppos.y, z: ppos.z }
                                : undefined,
                        );
                    }
                }
            });

            logger.info(
                `Survival mode initialized (strict inventory: ${state.hideCreativeInventory ? "on" : "off"} — set SANDBOX_SURVIVAL_ALLOW_CREATIVE=1 to show creative)`,
            );
            return state;
        },
    });
}
