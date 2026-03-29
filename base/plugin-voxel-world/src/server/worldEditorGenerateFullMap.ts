import { readFileSync } from "node:fs";

import type { SeedMapBlockType, SeedTerrainMapJson } from "./seedTerrainGenerator.js";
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

function buildEditorBlockTypesRecord(blockTypesList: SeedMapBlockType[]): Record<string, number> {
    const find = (name: string) => findBlockTypeId(blockTypesList, name);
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
        "oak-log": find("oak-log"),
        "birch-log": find("birch-log"),
        "spruce-log": find("spruce-log"),
        "oak-leaves": find("oak-leaves"),
        "birch-leaves": find("birch-leaves"),
        "spruce-leaves": find("spruce-leaves"),
        "dark-oak-leaves": find("dark-oak-leaves"),
        "jungle-leaves": find("jungle-leaves"),
        "cherry-leaves": find("cherry-leaves"),
        "azalea-flowering-leaves": find("azalea-flowering-leaves"),
        "azalea-leaves": find("azalea-leaves"),
        coal: find("coal-ore"),
        iron: find("iron-ore"),
        gold: find("gold-ore"),
        diamond: find("diamond-ore"),
        emerald: find("emerald-ore"),
        ruby: find("ruby-ore"),
        sapphire: find("sapphire-ore"),
        "deepslate-coal": find("deepslate-coal-ore"),
        "deepslate-iron": find("deepslate-iron-ore"),
        "deepslate-gold": find("deepslate-gold-ore"),
        "deepslate-diamond": find("deepslate-diamond-ore"),
        "deepslate-emerald": find("deepslate-emerald-ore"),
        "deepslate-ruby": find("deepslate-ruby-ore"),
        "deepslate-sapphire": find("deepslate-sapphire-ore"),
        "mushroom-stem": find("mushroom-stem"),
        "brown-mushroom-block": find("brown-mushroom-block"),
        "red-mushroom-block": find("red-mushroom-block"),
        "stone-bricks": find("stone-bricks"),
        "mossy-stone-bricks": find("mossy-stone-bricks"),
    };
}

function flattenBlockStore(blockStore: BlockStoreLike): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [, r] of blockStore.regions) {
        for (const [posKey, id] of iteratePackedRegion(r.packed, r.rx, r.ry, r.rz)) {
            if (id) {
                out[posKey] = id;
            }
        }
    }
    return out;
}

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
    const blocks = flattenBlockStore(blockStore);

    return { blockTypes, blocks };
}
