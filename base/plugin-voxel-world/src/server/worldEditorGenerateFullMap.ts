import { readFileSync } from "node:fs";

import { placeSeedEnvironmentFeatures, type SeedEnvironmentFeaturesOptions } from "./seedEnvironmentFeatures.js";
import {
    mergeExtraBlockTypes,
    SANDBOX_MERGED_ORE_BLOCK_NAMES,
    type SeedMapBlockType,
    type SeedTerrainMapJson,
} from "./seedTerrainGenerator.js";
import { deriveWorldFromSeed, seedStringToNumber } from "./worldEditorTerrainVendor/SeedDerivation.js";
import { iteratePackedRegion } from "./worldEditorTerrainVendor/BlockRegionPacker.js";
import { generateHytopiaWorld } from "./worldEditorTerrainVendor/TerrainGenerator.js";

export type WorldEditorTerrainProgress = {
    onProgress?: (percent: number, detail: string) => void;
};

type BlockStoreLike = {
    regions: Map<
        string,
        {
            packed: Uint16Array;
            rx: number;
            ry: number;
            rz: number;
        }
    >;
    /** Present on editor RegionBlockStore — used for flatten progress. */
    getBlockCount?: () => number;
};

function findBlockTypeId(list: SeedMapBlockType[], name: string): number {
    const n = name.toLowerCase().replace(/\s+/g, "-");
    const exact = list.find(b => b.name && b.name.toLowerCase() === n);
    if (exact) {
        return exact.id;
    }
    const includes = list.find(b => b.name && b.name.toLowerCase().includes(n));
    if (includes) {
        return includes.id;
    }
    return list[0]?.id ?? 1;
}

/** Ores must never use `includes` matching (e.g. `iron-ore` wrongly matching `deepslate-iron-ore`). */
function findBlockTypeIdStrict(list: SeedMapBlockType[], name: string): number {
    const n = name.toLowerCase().replace(/\s+/g, "-");
    const hit = list.find(b => b.name && b.name.toLowerCase() === n);
    return hit?.id ?? 0;
}

/** Prefer exact name so `oak-log` never resolves via `.includes()` to `oak-log-stairs` / walls. */
function findBlockTypeIdStrictOrLoose(list: SeedMapBlockType[], name: string): number {
    const strict = findBlockTypeIdStrict(list, name);
    if (strict > 0) {
        return strict;
    }
    return findBlockTypeId(list, name);
}

function assertAllMergedOresInBlockTypes(blockTypes: SeedMapBlockType[]): void {
    const names = new Set(blockTypes.map(b => b.name));
    const missing = SANDBOX_MERGED_ORE_BLOCK_NAMES.filter(n => !names.has(n));
    if (missing.length > 0) {
        throw new Error(`Seed map pipeline: missing ore blockTypes after merge: ${missing.join(", ")}`);
    }
}

const EDITOR_ORE_RECORD_KEYS: readonly string[] = [
    "coal",
    "iron",
    "gold",
    "diamond",
    "emerald",
    "ruby",
    "sapphire",
    "deepslate-coal",
    "deepslate-iron",
    "deepslate-gold",
    "deepslate-diamond",
    "deepslate-emerald",
    "deepslate-ruby",
    "deepslate-sapphire",
];

function assertEditorOreIdsResolved(record: Record<string, number>): void {
    const bad = EDITOR_ORE_RECORD_KEYS.filter(k => !record[k]);
    if (bad.length > 0) {
        throw new Error(`Seed map pipeline: ore block IDs unresolved (0) for keys: ${bad.join(", ")}`);
    }
}

function buildEditorBlockTypesRecord(blockTypesList: SeedMapBlockType[]): Record<string, number> {
    const find = (name: string) => findBlockTypeId(blockTypesList, name);
    const ore = (name: string) => findBlockTypeIdStrict(blockTypesList, name);
    return {
        stone: find("stone"),
        deepslate: find("deepslate"),
        "cobbled-deepslate": find("cobbled-deepslate"),
        andesite: find("andesite"),
        granite: find("granite"),
        diorite: find("diorite"),
        "smooth-stone": find("smooth-stone"),
        dirt: find("dirt"),
        cobblestone: find("cobblestone"),
        "mossy-cobblestone": find("mossy-cobblestone"),
        "grass-block": find("grass-block"),
        "grass-block-pine": find("grass-block-pine"),
        "grass-flower-block": find("grass-flower-block"),
        "grass-flower-block-pine": find("grass-flower-block-pine"),
        "grass-snow-block": find("grass-snow-block"),
        grass: find("grass"),
        sand: find("sand"),
        "sand-wet": find("sand-wet"),
        sandstone: find("sandstone"),
        snow: find("snow"),
        "snow-rocky": find("snow-rocky"),
        "cobblestone-snow": find("cobblestone-snow"),
        ice: find("ice"),
        "water-still": find("water"),
        lava: find("lava"),
        "lava-stone": find("lava-stone"),
        "magma-block": find("magma-block"),
        "hay-block": find("hay-block"),
        "oak-log": findBlockTypeIdStrictOrLoose(blockTypesList, "oak-log"),
        "birch-log": findBlockTypeIdStrictOrLoose(blockTypesList, "birch-log"),
        "spruce-log": findBlockTypeIdStrictOrLoose(blockTypesList, "spruce-log"),
        "oak-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "oak-leaves"),
        "birch-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "birch-leaves"),
        "spruce-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "spruce-leaves"),
        "dark-oak-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "dark-oak-leaves"),
        "jungle-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "jungle-leaves"),
        "cherry-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "cherry-leaves"),
        "azalea-flowering-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "azalea-flowering-leaves"),
        "azalea-leaves": findBlockTypeIdStrictOrLoose(blockTypesList, "azalea-leaves"),
        coal: ore("coal-ore"),
        iron: ore("iron-ore"),
        gold: ore("gold-ore"),
        diamond: ore("diamond-ore"),
        emerald: ore("emerald-ore"),
        ruby: ore("ruby-ore"),
        sapphire: ore("sapphire-ore"),
        "deepslate-coal": ore("deepslate-coal-ore"),
        "deepslate-iron": ore("deepslate-iron-ore"),
        "deepslate-gold": ore("deepslate-gold-ore"),
        "deepslate-diamond": ore("deepslate-diamond-ore"),
        "deepslate-emerald": ore("deepslate-emerald-ore"),
        "deepslate-ruby": ore("deepslate-ruby-ore"),
        "deepslate-sapphire": ore("deepslate-sapphire-ore"),
        "mushroom-stem": find("mushroom-stem"),
        "brown-mushroom-block": find("brown-mushroom-block"),
        "red-mushroom-block": find("red-mushroom-block"),
        "stone-bricks": find("stone-bricks"),
        "mossy-stone-bricks": find("mossy-stone-bricks"),
    };
}

const sleepYieldWorldEditor = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * After terrain hits 100%, converting packed regions → map JSON keys can take minutes with no vendor callback.
 * Yield and update progress so the UI does not look frozen.
 */
async function flattenBlockStoreWithProgress(
    blockStore: BlockStoreLike,
    progress?: WorldEditorTerrainProgress,
): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    let written = 0;
    /** Smaller batches → more UI heartbeats; giant `out` objects slow down per insert, so late batches take longer. */
    const yieldEvery = 15_000;
    const totalEst = typeof blockStore.getBlockCount === "function" ? blockStore.getBlockCount() : undefined;

    const report = async (suffix = "") => {
        const base =
            totalEst !== undefined
                ? `Packing blocks for map file… ${written.toLocaleString()} / ~${totalEst.toLocaleString()}`
                : `Packing blocks for map file… ${written.toLocaleString()}`;
        const detail =
            suffix
                ? `${base}${suffix}`
                : `${base} — still running (object gets slower as it grows; not frozen)`;
        const pct =
            totalEst !== undefined && totalEst > 0
                ? Math.min(99, 95 + Math.floor((4 * written) / totalEst))
                : 100;
        progress?.onProgress?.(pct, detail);
        await sleepYieldWorldEditor();
    };

    for (const [, r] of blockStore.regions) {
        for (const [posKey, id] of iteratePackedRegion(r.packed, r.rx, r.ry, r.rz)) {
            if (id) {
                out[posKey] = id;
                written++;
                if (written % yieldEvery === 0) {
                    await report();
                }
            }
        }
    }
    if (written > 0 && written % yieldEvery !== 0) {
        await report(" — packed");
    }
    return out;
}

/** Optional Rust/DayZ-style POI pass: picks flat land sites and writes model URLs into map JSON (no voxel edits). */
export type GenerateWorldEditorTerrainEnvironmentFeatures = {
    enabled: boolean;
    manifestPath: string;
    /** URL prefix for relative paths in the manifest (served to the client). */
    modelsBaseUrl: string;
    cities?: number;
    towns?: number;
    farms?: number;
    minSpacingBlocks?: number;
};

export type GenerateWorldEditorTerrainOptions = {
    seed: string;
    widthBlocks: number;
    depthBlocks: number;
    heightBlocks: number;
    blockTypesSourcePath: string;
    /** Match sandbox clamp (optional). */
    maxWorldEdge?: number;
    maxWorldHeight?: number;
    hollowWorld?: boolean;
    environmentFeatures?: GenerateWorldEditorTerrainEnvironmentFeatures;
};

/**
 * Full HYTOPIA World Editor terrain (vendored JS). Same pipeline as the editor’s seed tool / ZIP export.
 * Produces map JSON block entries compatible with Neo sandbox saves.
 */
export async function generateWorldEditorTerrainMapSync(
    options: GenerateWorldEditorTerrainOptions,
    progress?: WorldEditorTerrainProgress,
): Promise<SeedTerrainMapJson> {
    const raw = JSON.parse(readFileSync(options.blockTypesSourcePath, "utf8")) as { blockTypes: SeedMapBlockType[] };
    const blockTypes = [...raw.blockTypes];
    if (!Array.isArray(blockTypes) || blockTypes.length === 0) {
        throw new Error("blockTypesSource must contain a non-empty blockTypes array");
    }
    mergeExtraBlockTypes(blockTypes);
    assertAllMergedOresInBlockTypes(blockTypes);

    const seedNum = seedStringToNumber(options.seed.trim() || "0");
    const maxEdge = options.maxWorldEdge ?? 8192;
    const maxH = options.maxWorldHeight ?? 512;

    const settings = {
        ...deriveWorldFromSeed(options.seed.trim() || "0", {
            width: options.widthBlocks,
            length: options.depthBlocks,
            maxHeight: options.heightBlocks,
            clearMap: true,
            /** Neo: default solid terrain; editor UI random hollow only when omitted. */
            hollowWorld: options.hollowWorld === true ? true : false,
            _maxWorldEdge: maxEdge,
            _maxWorldHeight: maxH,
        }),
        width: options.widthBlocks,
        length: options.depthBlocks,
        maxHeight: options.heightBlocks,
    };

    const blockTypeRecord = buildEditorBlockTypesRecord(blockTypes);
    assertEditorOreIdsResolved(blockTypeRecord);

    const runWorldGen = generateHytopiaWorld as (
        settings: object,
        seedNum: number,
        blockTypesArg: Record<string, number>,
        progressCallback?: (message: string, percent: number) => void,
    ) => Promise<{ blockStore: BlockStoreLike; terrainData: Record<string, number> }>;

    const result = await runWorldGen(settings, seedNum, blockTypeRecord, (message, percent) => {
        progress?.onProgress?.(percent, message);
    });

    const blockStore = result.blockStore;
    progress?.onProgress?.(100, "Packing blocks for map file… (starting)");
    const blocks = await flattenBlockStoreWithProgress(blockStore, progress);

    const ef = options.environmentFeatures;
    if (ef?.enabled) {
        progress?.onProgress?.(100, "Placing environment POIs (cities / towns / farms)…");
        const featOpts: SeedEnvironmentFeaturesOptions = {
            manifestPath: ef.manifestPath,
            modelsBaseUrl: ef.modelsBaseUrl,
            cities: ef.cities ?? 2,
            towns: ef.towns ?? 6,
            farms: ef.farms ?? 10,
            minSpacingBlocks: ef.minSpacingBlocks ?? 96,
        };
        const environmentFeatures = placeSeedEnvironmentFeatures(
            seedNum,
            options.widthBlocks,
            options.depthBlocks,
            blockTypes,
            blocks,
            featOpts,
        );
        if (environmentFeatures.length > 0) {
            return { blockTypes, blocks, environmentFeatures };
        }
    }

    return { blockTypes, blocks };
}
