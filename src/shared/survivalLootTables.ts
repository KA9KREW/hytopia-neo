import type { VoxelWorldState } from "@hytopia.com/neo-plugin-voxel-world/shared";
import { survivalArmorTierFromBlockName } from "./survivalArmor.ts";
import { HYSCRAP_BLOCK_NAME } from "./survivalEconomy.ts";

export type LootTableId = "default" | "residential" | "medical" | "military";

function isFoodBlockName(name: string): boolean {
    const n = name.toLowerCase();
    return /mushroom|apple|bread|carrot|potato|melon|berr|beef|pork|chicken|cod|salmon|beetroot|cookie|wheat|baked|stew|soup|fish|sweet|pumpkin|chorus|dried|kelp|hay-block|^hay$/.test(
        n,
    );
}

function isScrapLootName(name: string): boolean {
    const n = name.toLowerCase();
    if (isFoodBlockName(n)) {
        return false;
    }
    return /cobble|deepslate|andesite|diorite|granite|log|plank|stick|coal|torch|dirt|sand|gravel|flint|string|nugget|ingot|ore|raw-|sword|mace|club|dagger|spear|katana|cutlass|battle/.test(
        n,
    );
}

function isBandageBlockName(name: string): boolean {
    const n = name.toLowerCase();
    return /bandage|gauze|^paper$|wool-light-gray|wool-white|^white-wool/.test(n);
}

export type LootPools = { food: number[]; scrap: number[]; armor: number[]; medical: number[] };

export function buildLootPools(voxelState: VoxelWorldState | undefined): LootPools {
    const food: number[] = [];
    const scrap: number[] = [];
    const armor: number[] = [];
    const medical: number[] = [];
    if (!voxelState) {
        return { food, scrap, armor, medical };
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
        if (isBandageBlockName(name)) {
            medical.push(id);
        }
    });
    return { food, scrap, armor, medical };
}

/**
 * Pick item pool for a roll (DayZ-ish table bias).
 */
export function pickPoolForTable(table: LootTableId, pools: LootPools, rng: () => number): number[] {
    let wArmor = 0.11;
    let wFood = 0.52;
    let wMed = 0.06;
    let wScrap = 0.31;
    if (table === "military") {
        wArmor = 0.34;
        wFood = 0.28;
        wMed = 0.12;
        wScrap = 0.26;
    }
    else if (table === "medical") {
        wArmor = 0.06;
        wFood = 0.25;
        wMed = 0.52;
        wScrap = 0.17;
    }
    else if (table === "residential") {
        wArmor = 0.07;
        wFood = 0.58;
        wMed = 0.1;
        wScrap = 0.25;
    }

    const opts: { pool: number[]; w: number }[] = [];
    if (pools.armor.length > 0) {
        opts.push({ pool: pools.armor, w: wArmor });
    }
    if (pools.medical.length > 0) {
        opts.push({ pool: pools.medical, w: wMed });
    }
    if (pools.food.length > 0) {
        opts.push({ pool: pools.food, w: wFood });
    }
    if (pools.scrap.length > 0) {
        opts.push({ pool: pools.scrap, w: wScrap });
    }
    if (opts.length === 0) {
        return [];
    }
    const tw = opts.reduce((s, o) => s + o.w, 0);
    let u = rng() * tw;
    for (const o of opts) {
        u -= o.w;
        if (u <= 0) {
            return o.pool;
        }
    }
    return opts[opts.length - 1]!.pool;
}

export function pickLootTableKind(rng: () => number): LootTableId {
    const r = rng();
    if (r < 0.09) {
        return "military";
    }
    if (r < 0.2) {
        return "medical";
    }
    if (r < 0.52) {
        return "residential";
    }
    return "default";
}
