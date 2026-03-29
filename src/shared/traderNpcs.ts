import type { VoxelWorldState } from "@hytopia.com/neo-plugin-voxel-world/shared";
import type { SandboxEnvironmentFeature } from "./sandboxWorldSelectState.ts";
import { HYSCRAP_BLOCK_NAME } from "./survivalEconomy.ts";
import { buildLootPools } from "./survivalLootTables.ts";

export type TraderSpecialty = "food" | "gear" | "materials";

const NPC_BASE = "/assets/models/dayz/npcs";

function mulberry32(seed: number): () => number {
    return () => {
        let t = (seed += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffleInPlace<T>(arr: T[], rng: () => number): void {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j]!, arr[i]!];
    }
}

/** Map POI kind to trader role (used when swapping survival placeholder cubes for NPCs). */
export function traderSpecialtyForPoiKind(kind: string): TraderSpecialty {
    const k = kind.toLowerCase();
    if (k === "farm") {
        return "food";
    }
    if (k === "city") {
        return "materials";
    }
    return "gear";
}

export function npcModelUrlForSpecialty(s: TraderSpecialty): string {
    switch (s) {
        case "food":
            return `${NPC_BASE}/cook.gltf`;
        case "gear":
            return `${NPC_BASE}/blacksmith.gltf`;
        case "materials":
        default:
            return `${NPC_BASE}/merchant.gltf`;
    }
}

export function traderLabelForSpecialty(s: TraderSpecialty): string {
    switch (s) {
        case "food":
            return "Food vendor";
        case "gear":
            return "Weapons & armor";
        case "materials":
        default:
            return "General goods";
    }
}

export function stableTraderId(f: Pick<SandboxEnvironmentFeature, "kind" | "x" | "z">): string {
    return `trader:${f.kind}:${Math.round(f.x * 10) / 10}:${Math.round(f.z * 10) / 10}`;
}

/** @deprecated Use HYSCRAP_BLOCK_NAME — kept for call sites importing “trader scrap”. */
export const TRADER_SCRAP_BLOCK_NAME = HYSCRAP_BLOCK_NAME;

/** Vendor currency: only the synthetic `hyscrap` stack (see `survivalArmorBlocks.ts`). */
export function resolveTraderCurrencyBlockId(voxelState: VoxelWorldState | undefined): number {
    if (!voxelState) {
        return 0;
    }
    let found = 0;
    voxelState.blockTypes.forEach((bt, key) => {
        if ((bt.name ?? "") === HYSCRAP_BLOCK_NAME) {
            const id = Number(key);
            if (Number.isFinite(id) && id > 0) {
                found = id;
            }
        }
    });
    return found;
}

export function traderCurrencyDisplayName(voxelState: VoxelWorldState | undefined, currencyId: number): string {
    if (!voxelState || currencyId <= 0) {
        return "scrap";
    }
    const bt = voxelState.blockTypes.get(String(currencyId));
    return (bt?.name && bt.name.length > 0) ? bt.name : "scrap";
}

function hashOfferPriceSeed(s: string): number {
    let h = 0;
    for (let i = 0; i < s.length; i++) {
        h = Math.imul(31, h) + s.charCodeAt(i)!;
        h |= 0;
    }
    return h;
}

/** Scrap units charged per item (2–6), deterministic per trader / slot / item. */
export function computeTraderOfferPrice(traderId: string, slot: number, blockId: number): number {
    const h = hashOfferPriceSeed(`${traderId}|${slot}|${blockId}`) >>> 0;
    return 2 + (h % 5);
}

function isSurvivalPlaceholderUrl(modelUrl: string): boolean {
    return modelUrl.includes("survival-placeholders");
}

/**
 * Swap legacy cube placeholders for DayZ NPC glTFs and mark as traders.
 * Non-placeholder features are unchanged.
 */
export function enrichEnvironmentTraderNpcs(features: SandboxEnvironmentFeature[]): SandboxEnvironmentFeature[] {
    return features.map(f => {
        let out: SandboxEnvironmentFeature;
        if (isSurvivalPlaceholderUrl(f.modelUrl)) {
            const specialty = traderSpecialtyForPoiKind(f.kind);
            out = {
                ...f,
                modelUrl: npcModelUrlForSpecialty(specialty),
                traderSpecialty: specialty,
                isTrader: true,
                traderId: stableTraderId(f),
            };
        }
        else {
            out = { ...f };
        }
        if (out.isTrader === true && out.traderSpecialty && !out.traderId) {
            out.traderId = stableTraderId(out);
        }
        return out;
    });
}

export type TraderOffer = { blockId: number; name: string };

function blockName(voxelState: VoxelWorldState | undefined, id: number): string {
    if (!voxelState || id <= 0) {
        return `#${id}`;
    }
    const bt = voxelState.blockTypes.get(String(id));
    return (bt?.name && bt.name.length > 0) ? bt.name : `#${id}`;
}

function gearCandidateIds(voxelState: VoxelWorldState | undefined, pools: ReturnType<typeof buildLootPools>): number[] {
    const out: number[] = [...pools.armor];
    for (const id of pools.scrap) {
        const n = blockName(voxelState, id).toLowerCase();
        if (n === HYSCRAP_BLOCK_NAME) {
            continue;
        }
        if (/sword|mace|club|dagger|spear|katana|axe|bow|arrow|shield|helmet|boot|chest|leg|plate|mail/.test(n)) {
            out.push(id);
        }
    }
    return [...new Set(out)].filter(x => x > 0);
}

/** Deterministic rotating stock per trader id + map session seed. */
export function buildTraderOffers(
    voxelState: VoxelWorldState | undefined,
    specialty: TraderSpecialty,
    seedStr: string,
): TraderOffer[] {
    const pools = buildLootPools(voxelState);
    let h = 0;
    for (let i = 0; i < seedStr.length; i++) {
        h = Math.imul(31, h) + seedStr.charCodeAt(i)!;
        h |= 0;
    }
    const rng = mulberry32((h ^ 0x9e3779b9) >>> 0);
    const out: TraderOffer[] = [];
    const take = (ids: number[]) => {
        const u = [...new Set(ids)].filter(id => id > 0);
        shuffleInPlace(u, rng);
        for (const id of u) {
            if (out.length >= 8) {
                return;
            }
            out.push({ blockId: id, name: blockName(voxelState, id) });
        }
    };

    if (specialty === "food") {
        take(pools.food);
        if (out.length < 4) {
            take(pools.medical);
        }
    }
    else if (specialty === "gear") {
        take(gearCandidateIds(voxelState, pools));
        if (out.length < 3) {
            take(pools.scrap);
        }
    }
    else {
        take(pools.scrap);
        if (out.length < 5) {
            take(pools.food);
        }
    }

    return out.slice(0, 8);
}
