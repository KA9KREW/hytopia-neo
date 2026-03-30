/**
 * Server seed terrain (Neo sandbox + thin procedural columns). The richer reference implementation
 * (full Perlin heightmap, biome matrix, `SURFACE_BY_BIOME`, rivers/lakes, hollow mode) lives in the
 * HYTOPIA World Editor repo — typical local path:
 *   `…/hyworldeditor/world-editor/src/js/utils/TerrainGenerator.js`
 *   `…/hyworldeditor/world-editor/src/js/utils/TerrainBlockMap.js` — block name lists per biome
 *   `…/hyworldeditor/world-editor/src/js/utils/SeedDerivation.js` — `seedStringToNumber`, `deriveWorldFromSeed`
 *   `…/hyworldeditor/world-editor/src/js/utils/PerlinNoiseGenerator.js`
 *
 * String seeds: editor uses `seedStringToNumber` (31-bit accumulate). This file uses FNV-1a for text
 * and BigInt fold for numeric strings; change only with intent (affects determinism of existing worlds).
 *
 * **Full overworld generation** for Neo sandbox (non-thin, non-streamed) uses vendored editor code:
 * {@link generateWorldEditorTerrainMapSync} in `worldEditorGenerateFullMap.ts`. This module remains for
 * streaming JSON, thin procedural columns, and utilities.
 */
import { once } from "node:events";
import { createWriteStream, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import { gzipSync } from "node:zlib";

import type { SeedPlacedEnvironmentFeature } from "./seedEnvironmentFeatures.js";
import { mapBlocksRecordToSortedOptimizedChunks } from "./mapBlocksToOptimizedChunkList.js";
import {
    OPTIMIZED_MAP_CHUNK_VOLUME,
    writeOptimizedMapBinaryFile,
    writeThinProceduralOptimizedBin,
    type RawBlockType as BinRawBlockType,
} from "./optimizedMapBinary.js";

/** Matches voxel server RawBlockType shape (subset used when writing map JSON). */
export type SeedMapBlockType = {
    id: number;
    name: string;
    textureUri: string;
    isMultiTexture?: boolean;
    transparent?: boolean;
    isLiquid?: boolean;
    isCustom?: boolean;
};

/** One 16×256×16 column chunk while building optimized sidecars (editor + seed). */
export type SeedOptimizedChunkBuilder = {
    x: number;
    z: number;
    blocks: number[];
};

export type SeedTerrainMapJson = {
    blockTypes: SeedMapBlockType[];
    blocks: Record<string, number>;
    /** Optional GLB placements from seeded POI pass (see `placeSeedEnvironmentFeatures`). */
    environmentFeatures?: SeedPlacedEnvironmentFeature[];
    /**
     * Huge editor maps: voxels packed into column chunks only (no flat `blocks` object).
     * Caller must write `writeMapJsonStubAndOptimizedSidecars` then discard this from JSON.
     */
    __neoPrebuiltChunks?: Record<string, SeedOptimizedChunkBuilder>;
};

const CHUNK_SIZE = 16;
/** Must match `neo-plugin-voxel-world` column section height (256). */
const VOXEL_CHUNK_HEIGHT = 256;
const VOXEL_CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;
const VOXEL_CHUNK_VOLUME = CHUNK_SIZE * VOXEL_CHUNK_HEIGHT * CHUNK_SIZE;

const SEA_LEVEL = 62;
/**
 * Thin / low-height worlds (`yMax` &lt; {@link SEA_LEVEL}): remapped overworld sea (Y≈62) scales into 0…`yMax`
 * and was flooding 16-block shells. Cap the **water surface** Y so the table stays in the bottom layers only
 * (surface top ≤ this index). Applies to experimental thin-shell + any custom seed with small `heightBlocks`.
 */
const THIN_WORLD_WATER_SURFACE_MAX_Y = 2;
/** Match TerrainGenerator: shallow water sheet, not a tall column per XZ. */
const SEED_WATER_COLUMN_MAX_DEPTH = 6;
const BASE_HEIGHT = 36;
const HEIGHT_VAR = 52;
const HEIGHT_NOISE_SCALE = 0.032;

/** Blocks with Y < this use deepslate base + deepslate ores only (overworld-style). */
const DEEPSLATE_TOP_Y = 60;

/** Solid terrain thickness (surface down); void below. Ores + caves live in this band only. */
const CRUST_DEPTH_BLOCKS = 16;

export type GenerateSeedTerrainOptions = {
    /** Terrain randomization (e.g. map name string); not related to world bounds. */
    seed: string;
    /** Block columns along X, centered on origin. */
    widthBlocks: number;
    /** Block columns along Z, centered on origin. */
    depthBlocks: number;
    /** Valid block Y indices are 0 … heightBlocks − 1 (column tops clamp to this). Min 16. */
    heightBlocks: number;
    /** Absolute path to JSON providing blockTypes (e.g. assets/map.json). Ignored if `blockTypes` is set. */
    blockTypesSourcePath?: string;
    /** When set (e.g. from an optimized sidecar), block types are not read from disk. */
    blockTypes?: SeedMapBlockType[];
};

type ExtraBlockDef = {
    name: string;
    /** Single file (`foo.png`) or multi-face base (`foo` → `blocks/foo/+x.png` in atlas). */
    file: string;
    isLiquid?: boolean;
    transparent?: boolean;
    /** Six-face folder under `assets/blocks` (see `TextureAtlas.getFaceUvs`). */
    isMultiTexture?: boolean;
    /**
     * Atlas keys match `generateTextureAtlas`: files under `assets/blocks` → `blocks/…`,
     * files under `assets/maps/blocks` → `maps/blocks/…`. Ores in this repo live next to other
     * block PNGs, so use `blocks` (not `maps/blocks`) or UV lookup misses and faces show error.png.
     */
    uriDir?: "maps/blocks" | "blocks";
};

/** Ores use `blocks/…` URIs so they match atlas entries from `assets/blocks` (see mergeExtraBlockTypes). */
const EXTRA_BLOCK_DEFS: readonly ExtraBlockDef[] = [
    { name: "coal-ore", file: "coal-ore.png", uriDir: "blocks" },
    { name: "iron-ore", file: "iron-ore.png", uriDir: "blocks" },
    { name: "gold-ore", file: "gold-ore.png", uriDir: "blocks" },
    { name: "diamond-ore", file: "diamond-ore.png", uriDir: "blocks" },
    { name: "sapphire-ore", file: "sapphire-ore.png", uriDir: "blocks" },
    { name: "emerald-ore", file: "emerald-ore.png", uriDir: "blocks" },
    { name: "deepslate-coal-ore", file: "deepslate-coal-ore.png", uriDir: "blocks" },
    { name: "deepslate-iron-ore", file: "deepslate-iron-ore.png", uriDir: "blocks" },
    { name: "deepslate-gold-ore", file: "deepslate-gold-ore.png", uriDir: "blocks" },
    { name: "deepslate-diamond-ore", file: "deepslate-diamond-ore.png", uriDir: "blocks" },
    { name: "deepslate-sapphire-ore", file: "deepslate-sapphire-ore.png", uriDir: "blocks" },
    { name: "deepslate-emerald-ore", file: "deepslate-emerald-ore.png", uriDir: "blocks" },
    { name: "deepslate-ruby-ore", file: "deepslate-ruby-ore.png", uriDir: "blocks" },
    { name: "ruby-ore", file: "ruby-ore.png", uriDir: "blocks" },
    { name: "mushroom-stem", file: "mushroom-stem.png", uriDir: "blocks" },
    { name: "brown-mushroom-block", file: "brown-mushroom-block.png", uriDir: "blocks" },
    { name: "red-mushroom-block", file: "red-mushroom-block.png", uriDir: "blocks" },
    { name: "water", file: "water.png", isLiquid: true, transparent: true, uriDir: "blocks" },
    { name: "lava", file: "lava.png", isLiquid: true, transparent: true, uriDir: "blocks" },
    /** Short names + World Editor `TerrainBlockMap` names (same textures, `resolveBlock`-style lookup). */
    { name: "grass-flower", file: "grass-flower.png", uriDir: "blocks" },
    { name: "grass-flower-block", file: "grass-flower.png", uriDir: "blocks" },
    { name: "grass-pine", file: "grass-pine.png", uriDir: "blocks" },
    { name: "grass-block-pine", file: "grass-pine.png", uriDir: "blocks" },
    { name: "snow", file: "snow.png", uriDir: "blocks" },
    { name: "ice", file: "ice.png", transparent: true, uriDir: "blocks" },
    { name: "gravel", file: "gravel.png", uriDir: "blocks" },
    /** Atlas has `blocks/sandstone/+x.png` … `+z.png` only (no flat `sandstone.png`). */
    { name: "sandstone", file: "sandstone", uriDir: "blocks", isMultiTexture: true },
    { name: "sand-light", file: "sand-light.png", uriDir: "blocks" },
    /** World Editor trees fall back to `stone` when log/leaf IDs are 0 / missing — ensure types + atlas paths exist. */
    { name: "oak-log", file: "oak-log", uriDir: "blocks", isMultiTexture: true },
    { name: "spruce-log", file: "spruce-log", uriDir: "blocks", isMultiTexture: true },
    { name: "birch-log", file: "birch-log", uriDir: "blocks", isMultiTexture: true },
    { name: "oak-leaves", file: "oak-leaves.png", uriDir: "blocks", transparent: true },
    { name: "spruce-leaves", file: "spruce-leaves.png", uriDir: "blocks", transparent: true },
    { name: "birch-leaves", file: "birch-leaves.png", uriDir: "blocks", transparent: true },
    { name: "dark-oak-leaves", file: "dark-oak-leaves.png", uriDir: "blocks", transparent: true },
    { name: "jungle-leaves", file: "jungle-leaves.png", uriDir: "blocks", transparent: true },
    { name: "cherry-leaves", file: "cherry-leaves.png", uriDir: "blocks", transparent: true },
    { name: "mossy-cobblestone", file: "mossy-cobblestone.png", uriDir: "blocks" },
];

/** Ore entries merged by {@link mergeExtraBlockTypes} — used to validate editor / seed maps. */
export const SANDBOX_MERGED_ORE_BLOCK_NAMES: readonly string[] = EXTRA_BLOCK_DEFS.map(d => d.name).filter(n =>
    n.endsWith("-ore"),
);

/** Ensures ores, liquids, mushrooms, etc. exist for sandbox + World Editor gen when `assets/map.json` omits them. */
export function mergeExtraBlockTypes(blockTypes: SeedMapBlockType[]): SeedMapBlockType[] {
    const byName = new Map(blockTypes.map(b => [b.name, b]));
    let maxId = blockTypes.reduce((m, b) => Math.max(m, b.id), 0);

    for (const def of EXTRA_BLOCK_DEFS) {
        const uri = `${def.uriDir ?? "blocks"}/${def.file}`;
        const existing = byName.get(def.name);
        if (existing) {
            /** Ores/liquids: force atlas-safe paths. Keep existing `blocks/…` for types already correct. */
            existing.textureUri = uri;
            if (def.isLiquid !== undefined) {
                existing.isLiquid = def.isLiquid;
            }
            if (def.transparent !== undefined) {
                existing.transparent = def.transparent;
            }
            if (def.isMultiTexture !== undefined) {
                existing.isMultiTexture = def.isMultiTexture;
            }
            continue;
        }
        maxId += 1;
        const bt: SeedMapBlockType = {
            id: maxId,
            name: def.name,
            textureUri: uri,
            isCustom: false,
            isMultiTexture: def.isMultiTexture ?? false,
            isLiquid: def.isLiquid ?? false,
            transparent: def.transparent ?? false,
        };
        blockTypes.push(bt);
        byName.set(def.name, bt);
    }

    return blockTypes;
}

/**
 * World seed from map name / UI string. Numeric strings (including large Java-style longs) behave like Minecraft
 * numeric seeds; arbitrary text uses FNV-1a 32-bit (stable across runs for the same string).
 */
function stringToSeed(str: string): number {
    const t = str.trim() || "default";
    if (/^-?[0-9]+$/.test(t)) {
        try {
            const bi = BigInt(t);
            const lo = Number(bi & 0xffff_ffffn) >>> 0;
            const hi = Number((bi >> 32n) & 0xffff_ffffn) >>> 0;
            const folded = (lo ^ hi) >>> 0;
            return folded === 0 ? 0x9e3779b1 : folded;
        }
        catch {
            /* fall through */
        }
    }
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) {
        h ^= t.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function smoothNoise(seed: number, x: number, z: number): number {
    const x0 = Math.floor(x);
    const z0 = Math.floor(z);
    const fx = x - x0;
    const fz = z - z0;
    const smooth = (t: number) => t * t * (3 - 2 * t);
    const ux = smooth(fx);
    const uz = smooth(fz);

    const h = (ix: number, iz: number) => {
        let n = seed ^ Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263);
        n = Math.imul(n ^ (n >>> 13), 1274126177);
        return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };

    const a = h(x0, z0);
    const b = h(x0 + 1, z0);
    const c = h(x0, z0 + 1);
    const d = h(x0 + 1, z0 + 1);
    return a * (1 - ux) * (1 - uz) + b * ux * (1 - uz) + c * (1 - ux) * uz + d * ux * uz;
}

function fbm(seed: number, x: number, z: number, octaves: number): number {
    let amp = 1;
    let freq = 1;
    let sum = 0;
    let norm = 0;
    for (let i = 0; i < octaves; i++) {
        const v = smoothNoise(seed + i * 977, x * freq, z * freq) * 2 - 1;
        sum += amp * v;
        norm += amp;
        amp *= 0.52;
        freq *= 2.05;
    }
    return sum / norm;
}

function hash3(seed: number, x: number, y: number, z: number): number {
    let n = seed ^ Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 1442695041);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function smoothNoise3D(seed: number, x: number, y: number, z: number): number {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const z0 = Math.floor(z);
    const fx = x - x0;
    const fy = y - y0;
    const fz = z - z0;
    const u = (t: number) => t * t * (3 - 2 * t);
    const ux = u(fx);
    const uy = u(fy);
    const uz = u(fz);

    let acc = 0;
    for (let dx = 0; dx <= 1; dx++) {
        for (let dy = 0; dy <= 1; dy++) {
            for (let dz = 0; dz <= 1; dz++) {
                const v = hash3(seed, x0 + dx, y0 + dy, z0 + dz);
                const wx = dx ? ux : 1 - ux;
                const wy = dy ? uy : 1 - uy;
                const wz = dz ? uz : 1 - uz;
                acc += v * wx * wy * wz;
            }
        }
    }
    return acc;
}

function blockIdByName(blockTypes: SeedMapBlockType[], name: string, fallback: number): number {
    for (const bt of blockTypes) {
        if (bt.name === name) {
            return bt.id;
        }
    }
    const n = name.toLowerCase();
    for (const bt of blockTypes) {
        if (bt.name && bt.name.toLowerCase() === n) {
            return bt.id;
        }
    }
    return fallback;
}

/** First matching block id (World Editor `resolveBlock` tries several names in order). */
function firstBlockIdByName(blockTypes: SeedMapBlockType[], names: readonly string[], fallback: number): number {
    for (const name of names) {
        const id = blockIdByName(blockTypes, name, 0);
        if (id !== 0) {
            return id;
        }
    }
    return fallback;
}

/** Four large-patch biomes (temperature / moisture style, no concrete stand-ins). */
type BiomeKind = "plains" | "forest" | "desert" | "mountain";

function classifyBiome(seed: number, nx: number, nz: number): BiomeKind {
    const a = (fbm(seed + 0x3a1c9e2b, nx * 0.048, nz * 0.05, 4) + 1) / 2;
    const b = (fbm(seed + 0x5f2d8c11, nx * 0.051, nz * 0.047, 4) + 1) / 2;
    if (a < 0.24) {
        return "desert";
    }
    if (a > 0.76) {
        return "mountain";
    }
    if (b > 0.53) {
        return "forest";
    }
    return "plains";
}

function isCaveCarve(seed: number, wx: number, y: number, wz: number, surfaceY: number): boolean {
    if (y < 4) {
        return false;
    }
    const distFromSurface = surfaceY - y;
    if (distFromSurface < 1) {
        return false;
    }

    const s = seed + 0xca5e;
    const a = smoothNoise3D(s, wx * 0.095, y * 0.11, wz * 0.095);
    const b = smoothNoise3D(s + 1, wx * 0.168, y * 0.15, wz * 0.162);
    const c = smoothNoise3D(s + 2, wx * 0.05, y * 0.055, wz * 0.048);
    const worm = smoothNoise3D(s + 3, wx * 0.031, y * 0.034, wz * 0.031);
    const combined = a * 0.4 + b * 0.34 + c * 0.16 + worm * 0.1;

    let thresh = 0.735;
    if (distFromSurface <= 12) {
        thresh = 0.78 + (12 - distFromSurface) * 0.014;
    }
    if (distFromSurface >= 6 && distFromSurface <= 14) {
        thresh -= 0.055;
    }
    return combined > thresh;
}

function pickShallowStoneMix(
    seed: number,
    wx: number,
    y: number,
    wz: number,
    stone: number,
    andesite: number,
    granite: number,
    diorite: number,
    cobble: number,
): number {
    const v = smoothNoise3D(seed + 0x5c0be, wx * 0.07, y * 0.08, wz * 0.07);
    if (v < 0.22) {
        return andesite;
    }
    if (v < 0.38) {
        return granite;
    }
    if (v < 0.52) {
        return diorite;
    }
    if (v < 0.6) {
        return cobble;
    }
    return stone;
}

function pickUndergroundRock(
    seed: number,
    wx: number,
    y: number,
    wz: number,
    stone: number,
    andesite: number,
    granite: number,
    diorite: number,
    cobble: number,
    deepslate: number,
    cobbledDeepslate: number,
): number {
    if (y < DEEPSLATE_TOP_Y) {
        if (cobbledDeepslate !== deepslate && hash3(seed + 0xdee5, wx, y, wz) < 0.14) {
            return cobbledDeepslate;
        }
        return deepslate;
    }
    return pickShallowStoneMix(seed, wx, y, wz, stone, andesite, granite, diorite, cobble);
}

type StoneOres = {
    coal: number;
    iron: number;
    gold: number;
    diamond: number;
    sapphire: number;
    emerald: number;
};

type DeepslateOres = {
    coal: number;
    iron: number;
    gold: number;
    diamond: number;
    sapphire: number;
    emerald: number;
    ruby: number;
};

function tryStoneOreVein(seed: number, wx: number, y: number, wz: number, o: StoneOres): number | null {
    if (y < 6 || y >= DEEPSLATE_TOP_Y) {
        return null;
    }
    const h = hash3(seed + 0x0be3, wx, y, wz);
    const depth = (DEEPSLATE_TOP_Y - y) / DEEPSLATE_TOP_Y;
    const deepBias = 0.35 + depth * 0.5;

    if (h < 0.0012 * deepBias && o.diamond > 0) {
        return o.diamond;
    }
    if (h < 0.003 * deepBias && o.emerald > 0) {
        return o.emerald;
    }
    if (h < 0.006 * deepBias && o.sapphire > 0) {
        return o.sapphire;
    }
    if (h < 0.018 * deepBias && o.gold > 0) {
        return o.gold;
    }
    if (h < 0.045 * deepBias && o.iron > 0) {
        return o.iron;
    }
    if (h < 0.09 * deepBias && o.coal > 0) {
        return o.coal;
    }
    return null;
}

function tryDeepslateOreVein(seed: number, wx: number, y: number, wz: number, o: DeepslateOres): number | null {
    if (y >= DEEPSLATE_TOP_Y || y < 4) {
        return null;
    }
    const h = hash3(seed + 0xd33d, wx, y, wz);
    const depth = (DEEPSLATE_TOP_Y - y) / DEEPSLATE_TOP_Y;

    if (h < 0.0014 * depth && o.diamond > 0) {
        return o.diamond;
    }
    if (h < 0.0035 * depth && o.emerald > 0) {
        return o.emerald;
    }
    if (h < 0.006 * depth && o.sapphire > 0) {
        return o.sapphire;
    }
    if (h < 0.004 * depth && o.ruby > 0) {
        return o.ruby;
    }
    if (h < 0.022 * depth && o.gold > 0) {
        return o.gold;
    }
    if (h < 0.05 * depth && o.iron > 0) {
        return o.iron;
    }
    if (h < 0.095 * depth && o.coal > 0) {
        return o.coal;
    }
    return null;
}

function surfaceHeight(seedNum: number, wx: number, wz: number, biome: BiomeKind): number {
    const nx = wx * HEIGHT_NOISE_SCALE;
    const nz = wz * HEIGHT_NOISE_SCALE;
    const rolling = (fbm(seedNum, nx, nz, 5) + 1) / 2;
    const hills = Math.abs(fbm(seedNum + 0x51d5, nx * 0.055, nz * 0.055, 4));
    const detail = ((fbm(seedNum + 0x71e1, nx * 0.12, nz * 0.12, 3) + 1) / 2) * 9;

    let y: number;
    if (biome === "desert") {
        y = BASE_HEIGHT - 5 + rolling * (HEIGHT_VAR * 0.3) + hills * 14 + detail * 0.28;
    }
    else if (biome === "plains") {
        y = BASE_HEIGHT + 1 + rolling * (HEIGHT_VAR * 0.36) + hills * 11 + detail * 0.22;
    }
    else if (biome === "forest") {
        y = BASE_HEIGHT + 4 + rolling * (HEIGHT_VAR * 0.42) + hills * 19 + detail * 0.42;
    }
    else {
        y = BASE_HEIGHT + 20 + rolling * (HEIGHT_VAR * 0.52) + hills * 44 + detail * 0.48;
    }
    return Math.max(18, Math.min(210, Math.floor(y)));
}

/**
 * Tall worlds: cap surface at yMax. Thin shells (yMax &lt; {@link SEA_LEVEL}): remap overworld heights (≈18–210) into
 * 0…yMax so hills and biomes stay visible instead of every column clamping to the same roof block.
 */
function effectiveSurfaceYForWorldHeight(rawSurface: number, yMax: number): number {
    if (yMax >= SEA_LEVEL) {
        return Math.min(rawSurface, yMax);
    }
    const t = (rawSurface - 18) / (210 - 18);
    const n = Math.max(0, Math.min(1, t));
    return Math.max(0, Math.min(yMax, Math.floor(n * yMax)));
}

/** Remapped “sea” Y for thin shells, capped so water does not fill most of a low world. */
function thinWorldRemappedSeaLevelY(yMax: number): number {
    const mapped = effectiveSurfaceYForWorldHeight(SEA_LEVEL, yMax);
    return Math.min(mapped, Math.min(yMax, THIN_WORLD_WATER_SURFACE_MAX_Y));
}

function pickSurfaceBlock(
    seed: number,
    biome: BiomeKind,
    wx: number,
    surfaceY: number,
    wz: number,
    nx: number,
    nz: number,
    mats: {
        grass: number;
        dirt: number;
        dirtCoarse: number;
        sand: number;
        sandWet: number;
        stone: number;
        tuff: number;
        smoothStone: number;
        cobble: number;
        andesite: number;
        granite: number;
        diorite: number;
        woolLightGray: number;
        grassFlower: number;
        grassPine: number;
        snow: number;
        ice: number;
        gravel: number;
        sandstone: number;
        sandLight: number;
        mossyCobble: number;
    },
    elev: { yMax: number; rawSurface: number },
): number {
    const h = hash3(seed + 0x5055f, wx, surfaceY, wz);
    const patch = smoothNoise(seed + 0xb10c0, nx * 2.2, nz * 2.2);
    const highPeak =
        elev.rawSurface >= 96 || (elev.yMax < SEA_LEVEL && surfaceY >= elev.yMax - 1 && elev.rawSurface >= 78);

    switch (biome) {
        case "desert": {
            if (mats.sandLight > 0 && patch > 0.62 && patch < 0.78) {
                return mats.sandLight;
            }
            if (mats.sandstone > 0 && h > 0.9) {
                return mats.sandstone;
            }
            if (mats.sandWet > 0 && patch > 0.68) {
                return mats.sandWet;
            }
            if (mats.smoothStone > 0 && h > 0.88) {
                return mats.smoothStone;
            }
            return mats.sand;
        }
        case "forest": {
            if (highPeak && mats.snow > 0 && h > 0.4) {
                return mats.snow;
            }
            if (mats.grassPine > 0 && h > 0.33 && h < 0.55) {
                return mats.grassPine;
            }
            if (mats.grassFlower > 0 && h > 0.52 && h < 0.68) {
                return mats.grassFlower;
            }
            if (mats.mossyCobble > 0 && patch > 0.82 && h > 0.45) {
                return mats.mossyCobble;
            }
            if (h > 0.58 && h < 0.82) {
                return mats.dirtCoarse;
            }
            if (h > 0.82) {
                return mats.dirt;
            }
            return mats.grass;
        }
        case "mountain": {
            const expose = smoothNoise(seed + 0x111, nx * 2.4, nz * 2.4);
            if (highPeak) {
                if (mats.ice > 0 && h > 0.92) {
                    return mats.ice;
                }
                if (mats.snow > 0 && h > 0.35) {
                    return mats.snow;
                }
            }
            if (expose > 0.72) {
                if (mats.gravel > 0 && h > 0.55 && h < 0.72) {
                    return mats.gravel;
                }
                if (h > 0.66 && mats.granite > 0) {
                    return mats.granite;
                }
                return mats.stone;
            }
            if (expose > 0.38) {
                if (h > 0.5 && mats.tuff > 0) {
                    return mats.tuff;
                }
                if (h > 0.72 && mats.cobble > 0) {
                    return mats.cobble;
                }
                return mats.stone;
            }
            if (mats.woolLightGray > 0 && h > 0.62) {
                return mats.woolLightGray;
            }
            return mats.grass;
        }
        case "plains":
        default: {
            if (mats.grassFlower > 0 && h > 0.62 && h < 0.78) {
                return mats.grassFlower;
            }
            if (mats.dirtCoarse > 0 && h > 0.78 && h < 0.9) {
                return mats.dirtCoarse;
            }
            if (mats.dirt > 0 && h > 0.9) {
                return mats.dirt;
            }
            if (mats.woolLightGray > 0 && patch > 0.86) {
                return mats.woolLightGray;
            }
            return mats.grass;
        }
    }
}

function placeSpruceTree(
    blocks: Record<string, number>,
    wx: number,
    baseY: number,
    wz: number,
    log: number,
    leaves: number,
): void {
    const trunkH = 6 + (hash3(0x5ee, wx, baseY, wz) > 0.52 ? 2 : 0);
    for (let i = 1; i <= trunkH; i++) {
        const y = baseY + i;
        const k = `${wx},${y},${wz}`;
        if (blocks[k] === undefined) {
            blocks[k] = log;
        }
    }
    const top = baseY + trunkH;
    for (let layer = 0; layer <= 3; layer++) {
        const rad = layer === 0 ? 1 : layer === 1 ? 2 : layer === 2 ? 2 : 1;
        const ly = top + layer;
        for (let dx = -rad; dx <= rad; dx++) {
            for (let dz = -rad; dz <= rad; dz++) {
                if (layer === 0 && dx === 0 && dz === 0) {
                    continue;
                }
                if (Math.abs(dx) + Math.abs(dz) > rad + (layer === 3 ? 0 : 1)) {
                    continue;
                }
                const lx = wx + dx;
                const lz = wz + dz;
                const key = `${lx},${ly},${lz}`;
                if (blocks[key] === undefined) {
                    blocks[key] = leaves;
                }
            }
        }
    }
}

function placeOakTree(
    blocks: Record<string, number>,
    wx: number,
    baseY: number,
    wz: number,
    oakLog: number,
    oakLeaves: number,
): void {
    const trunkH = 4 + (hash3(0x7ee, wx, baseY, wz) > 0.55 ? 1 : 0);
    for (let i = 1; i <= trunkH; i++) {
        const y = baseY + i;
        const k = `${wx},${y},${wz}`;
        if (blocks[k] === undefined) {
            blocks[k] = oakLog;
        }
    }
    const leafY = baseY + trunkH;
    for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
            for (let dy = 0; dy <= 2; dy++) {
                if (dx === 0 && dz === 0 && dy <= 0) {
                    continue;
                }
                const dist = Math.sqrt(dx * dx + dz * dz + dy * dy);
                if (dist > 2.35) {
                    continue;
                }
                const lx = wx + dx;
                const lz = wz + dz;
                const ly = leafY + dy;
                const key = `${lx},${ly},${lz}`;
                if (blocks[key] === undefined) {
                    blocks[key] = oakLeaves;
                }
            }
        }
    }
}

export function placeBlockInSeedOptimizedChunks(
    chunks: Record<string, SeedOptimizedChunkBuilder>,
    wx: number,
    y: number,
    wz: number,
    blockId: number,
): void {
    const chunkX = Math.floor(wx / CHUNK_SIZE);
    const chunkZ = Math.floor(wz / CHUNK_SIZE);
    const localX = wx - chunkX * CHUNK_SIZE;
    const localZ = wz - chunkZ * CHUNK_SIZE;
    const blockIndex = y * VOXEL_CHUNK_AREA + localZ * CHUNK_SIZE + localX;
    if (localX < 0 || localX >= CHUNK_SIZE || localZ < 0 || localZ >= CHUNK_SIZE) {
        return;
    }
    if (blockIndex < 0 || blockIndex >= VOXEL_CHUNK_VOLUME) {
        return;
    }
    const chunkKey = `${chunkX},${chunkZ}`;
    let chunk = chunks[chunkKey];
    if (!chunk) {
        chunk = { x: chunkX, z: chunkZ, blocks: Array(VOXEL_CHUNK_VOLUME).fill(0) };
        chunks[chunkKey] = chunk;
    }
    chunk.blocks[blockIndex] = blockId;
}

function encodeSeedOptimizedChunkBlocks(blocks: number[]): string {
    const raw = Buffer.alloc(VOXEL_CHUNK_VOLUME * 4);
    for (let i = 0; i < VOXEL_CHUNK_VOLUME; i++) {
        raw.writeUInt32LE((blocks[i] ?? 0) >>> 0, i * 4);
    }
    return gzipSync(raw).toString("base64");
}

function shouldWriteOptimizedJsonSidecar(chunkCount: number): boolean {
    if (process.env.SANDBOX_WRITE_OPTIMIZED_JSON === "0" || process.env.SANDBOX_WRITE_OPTIMIZED_JSON === "false") {
        return false;
    }
    const max = Number.parseInt(process.env.SANDBOX_OPTIMIZED_JSON_MAX_CHUNKS ?? "5000", 10);
    const cap = Number.isFinite(max) && max > 0 ? max : 5000;
    return chunkCount <= cap;
}

/**
 * Writes `maps/Foo.optimized.bin` (+ optional JSON) next to `maps/Foo.json`.
 * Use after huge editor packs where `blocks` was never materialized as a flat record.
 */
export async function writeMapJsonStubAndOptimizedSidecars(
    mapJsonPath: string,
    blockTypes: SeedMapBlockType[],
    chunks: Record<string, SeedOptimizedChunkBuilder>,
    hooks?: SeedGenProgress,
    extras?: { environmentFeatures?: SeedPlacedEnvironmentFeature[] },
): Promise<void> {
    const feats = extras?.environmentFeatures;
    const stub: Record<string, unknown> = { blockTypes, blocks: {} as Record<string, number> };
    if (feats && feats.length > 0) {
        stub.environmentFeatures = feats;
    }
    writeFileSync(mapJsonPath, JSON.stringify(stub, null, 2), "utf8");
    const sidecarPath = mapJsonPath.replace(/\.json$/i, ".optimized.json");
    await writeSeedOptimizedSidecarJson(sidecarPath, blockTypes, chunks, hooks);
    if (feats && feats.length > 0) {
        const sidecar = mapJsonPath.replace(/\.json$/i, ".environment-features.json");
        try {
            writeFileSync(sidecar, JSON.stringify({ version: 1, features: feats }, null, 2), "utf8");
        } catch {
            /* ignore */
        }
    }
}

/**
 * Writes `*.optimized.bin` (always for streaming maps) and optionally `*.optimized.json` for tools / older loaders.
 */
async function writeSeedOptimizedSidecarJson(
    outPath: string,
    blockTypes: SeedMapBlockType[],
    chunks: Record<string, SeedOptimizedChunkBuilder>,
    progress?: SeedGenProgress,
): Promise<void> {
    const sorted = Object.values(chunks).sort((a, b) => a.x - b.x || a.z - b.z);
    const n = sorted.length;
    const binPath = outPath.replace(/\.optimized\.json$/i, ".optimized.bin");

    await writeOptimizedMapBinaryFile(
        binPath,
        {
            blockTypes: blockTypes as BinRawBlockType[],
            chunks: sorted.map(c => ({ x: c.x, z: c.z, blocks: c.blocks })),
            chunkVolume: OPTIMIZED_MAP_CHUNK_VOLUME,
        },
        progress
            ? {
                  onProgress: (pct, detail) => {
                      progress.onProgress?.(pct, detail);
                  },
              }
            : undefined,
    );

    if (!shouldWriteOptimizedJsonSidecar(n)) {
        progress?.onProgress?.(100, `Wrote optimized .bin only (${n.toLocaleString()} chunks — JSON sidecar skipped; set SANDBOX_WRITE_OPTIMIZED_JSON=1 to force)`);
        return;
    }

    const chunkList: { x: number; z: number; blocks: string }[] = [];
    const stride = Math.max(1, Math.floor(n / 30));
    for (let i = 0; i < n; i++) {
        const ch = sorted[i]!;
        chunkList.push({ x: ch.x, z: ch.z, blocks: encodeSeedOptimizedChunkBlocks(ch.blocks) });
        if (progress && (i % stride === 0 || i === n - 1)) {
            const pct = 90 + Math.floor(((i + 1) / Math.max(1, n)) * 4);
            progress.onProgress?.(pct, "Writing optimized JSON sidecar…");
            await sleepYield();
        }
    }
    writeFileSync(outPath, JSON.stringify({ version: 3, blockTypes, chunks: chunkList }, null, 2), "utf8");
}

export type SeedTerrainRuntime = {
    blockTypes: SeedMapBlockType[];
    seedNum: number;
    widthBlocks: number;
    depthBlocks: number;
    heightBlocks: number;
    yMax: number;
    x0: number;
    z0: number;
    grass: number;
    dirt: number;
    dirtCoarse: number;
    stone: number;
    sand: number;
    sandWet: number;
    water: number;
    andesite: number;
    granite: number;
    diorite: number;
    cobble: number;
    deepslate: number;
    cobbledDeepslate: number;
    lava: number;
    limeConcrete: number;
    greenConcrete: number;
    lightGrayConcrete: number;
    yellowConcrete: number;
    lightBlueConcrete: number;
    tuff: number;
    smoothStone: number;
    woolLightGray: number;
    stoneOres: StoneOres;
    deepOres: DeepslateOres;
    oakLog: number;
    oakLeaves: number;
    spruceLog: number;
    spruceLeaves: number;
    surfaceMats: {
        grass: number;
        dirt: number;
        dirtCoarse: number;
        sand: number;
        sandWet: number;
        stone: number;
        tuff: number;
        smoothStone: number;
        cobble: number;
        andesite: number;
        granite: number;
        diorite: number;
        woolLightGray: number;
        grassFlower: number;
        grassPine: number;
        snow: number;
        ice: number;
        gravel: number;
        sandstone: number;
        sandLight: number;
        mossyCobble: number;
    };
};

function loadSeedTerrainRuntime(options: GenerateSeedTerrainOptions): SeedTerrainRuntime {
    let blockTypes: SeedMapBlockType[];
    if (options.blockTypes && options.blockTypes.length > 0) {
        blockTypes = mergeExtraBlockTypes([...options.blockTypes]);
    }
    else {
        const src = options.blockTypesSourcePath;
        if (!src) {
            throw new Error("Provide blockTypes or blockTypesSourcePath for seed terrain");
        }
        const raw = JSON.parse(readFileSync(src, "utf8")) as { blockTypes: SeedMapBlockType[] };
        blockTypes = [...raw.blockTypes];
        if (!Array.isArray(blockTypes) || blockTypes.length === 0) {
            throw new Error("blockTypesSource must contain a non-empty blockTypes array");
        }
        blockTypes = mergeExtraBlockTypes(blockTypes);
    }

    const grass = blockIdByName(blockTypes, "grass-block", 14);
    const dirt = blockIdByName(blockTypes, "dirt", 12);
    const dirtCoarse = blockIdByName(blockTypes, "dirt-coarse", dirt);
    const stone = blockIdByName(blockTypes, "stone", 29);
    const sand = blockIdByName(blockTypes, "sand", stone);
    const sandWet = blockIdByName(blockTypes, "sand-wet", sand);
    const water = blockIdByName(blockTypes, "water", 30);
    const andesite = blockIdByName(blockTypes, "andesite", stone);
    const granite = blockIdByName(blockTypes, "granite", stone);
    const diorite = blockIdByName(blockTypes, "diorite", stone);
    const cobble = blockIdByName(blockTypes, "cobblestone", stone);
    const deepslate = blockIdByName(blockTypes, "deepslate", stone);
    const cobbledDeepslate = blockIdByName(blockTypes, "cobbled-deepslate", deepslate);
    const lava = blockIdByName(blockTypes, "lava", 0);

    const limeConcrete = blockIdByName(blockTypes, "lime-concrete", grass);
    const greenConcrete = blockIdByName(blockTypes, "green-concrete", grass);
    const lightGrayConcrete = blockIdByName(blockTypes, "light-gray-concrete", grass);
    const yellowConcrete = blockIdByName(blockTypes, "yellow-concrete", grass);
    const lightBlueConcrete = blockIdByName(blockTypes, "light-blue-concrete", grass);

    const stoneOres: StoneOres = {
        coal: blockIdByName(blockTypes, "coal-ore", 0),
        iron: blockIdByName(blockTypes, "iron-ore", 0),
        gold: blockIdByName(blockTypes, "gold-ore", 0),
        diamond: blockIdByName(blockTypes, "diamond-ore", 0),
        sapphire: blockIdByName(blockTypes, "sapphire-ore", 0),
        emerald: blockIdByName(blockTypes, "emerald-ore", 0),
    };

    const deepOres: DeepslateOres = {
        coal: blockIdByName(blockTypes, "deepslate-coal-ore", 0),
        iron: blockIdByName(blockTypes, "deepslate-iron-ore", 0),
        gold: blockIdByName(blockTypes, "deepslate-gold-ore", 0),
        diamond: blockIdByName(blockTypes, "deepslate-diamond-ore", 0),
        sapphire: blockIdByName(blockTypes, "deepslate-sapphire-ore", 0),
        emerald: blockIdByName(blockTypes, "deepslate-emerald-ore", 0),
        ruby: blockIdByName(blockTypes, "deepslate-ruby-ore", 0),
    };

    const oakLog = blockIdByName(blockTypes, "oak-log", 0);
    const oakLeaves = blockIdByName(blockTypes, "oak-leaves", 0);
    const spruceLog = blockIdByName(blockTypes, "spruce-log", 0);
    const spruceLeaves = blockIdByName(blockTypes, "spruce-leaves", 0);
    const tuff = blockIdByName(blockTypes, "tuff", stone);
    const smoothStone = blockIdByName(blockTypes, "smooth-stone", stone);
    const woolLightGray = blockIdByName(blockTypes, "wool-light-gray", 0);

    const seedNum = stringToSeed(options.seed.trim() || "default");

    const widthBlocks = Math.max(CHUNK_SIZE, Math.floor(Number(options.widthBlocks) || CHUNK_SIZE));
    const depthBlocks = Math.max(CHUNK_SIZE, Math.floor(Number(options.depthBlocks) || CHUNK_SIZE));
    const heightBlocks = Math.max(16, Math.floor(Number(options.heightBlocks) || 128));
    const yMax = heightBlocks - 1;

    const x0 = -Math.floor(widthBlocks / 2);
    const z0 = -Math.floor(depthBlocks / 2);

    const surfaceMats = {
        grass,
        dirt,
        dirtCoarse,
        sand,
        sandWet,
        stone,
        tuff,
        smoothStone,
        cobble,
        andesite,
        granite,
        diorite,
        woolLightGray,
        grassFlower: firstBlockIdByName(blockTypes, ["grass-flower-block", "grass-flower"], 0),
        grassPine: firstBlockIdByName(blockTypes, ["grass-block-pine", "grass-pine"], 0),
        snow: blockIdByName(blockTypes, "snow", 0),
        ice: blockIdByName(blockTypes, "ice", 0),
        gravel: blockIdByName(blockTypes, "gravel", 0),
        sandstone: blockIdByName(blockTypes, "sandstone", 0),
        sandLight: blockIdByName(blockTypes, "sand-light", 0),
        mossyCobble: blockIdByName(blockTypes, "mossy-cobblestone", 0),
    };

    return {
        blockTypes,
        seedNum,
        widthBlocks,
        depthBlocks,
        heightBlocks,
        yMax,
        x0,
        z0,
        grass,
        dirt,
        dirtCoarse,
        stone,
        sand,
        sandWet,
        water,
        andesite,
        granite,
        diorite,
        cobble,
        deepslate,
        cobbledDeepslate,
        lava,
        limeConcrete,
        greenConcrete,
        lightGrayConcrete,
        yellowConcrete,
        lightBlueConcrete,
        tuff,
        smoothStone,
        woolLightGray,
        stoneOres,
        deepOres,
        oakLog,
        oakLeaves,
        spruceLog,
        spruceLeaves,
        surfaceMats,
    };
}

function streamingSeedMinColumns(): number {
    /** Default 1.2e6 — only tiny worlds stay on the legacy in-RAM path. */
    const v = Number.parseInt(process.env.SANDBOX_SEED_STREAM_MIN_COLUMNS ?? "1200000", 10);
    return Number.isFinite(v) && v > 0 ? v : 1_200_000;
}

/** Estimated 16×16 column chunks (upper bound) — used for RAM / bake policy. */
export function seedTerrainColumnChunkCountUbound(widthBlocks: number, depthBlocks: number): number {
    return Math.ceil(widthBlocks / CHUNK_SIZE) * Math.ceil(depthBlocks / CHUNK_SIZE);
}

/**
 * Baked or streamed seed maps retain one dense 16×256×16 buffer per column chunk for `.optimized.bin`.
 * Above this count, prefer thin procedural (on-demand columns) unless {@link SANDBOX_SEED_FULL_BAKE_MAX_CHUNKS} is raised.
 */
export function seedTerrainMaxFullBakeChunks(): number {
    const v = Number.parseInt(process.env.SANDBOX_SEED_FULL_BAKE_MAX_CHUNKS ?? "20000", 10);
    return Number.isFinite(v) && v > 0 ? v : 20_000;
}

/** Above this X or Z extent (exclusive) or Y (exclusive), prefer streaming to disk vs sync bake. */
const SEED_STREAM_OVER_FLAT_DIM = 1000;
const SEED_STREAM_OVER_HEIGHT = 16;

/**
 * When true, stream map JSON + optimized sidecar (bounded RAM). Procedural trees are skipped.
 * Thin worlds with a huge XZ footprint (e.g. 1000×1000×16) must stream: an in-memory `blocks`
 * object with millions of string keys becomes extremely slow and looks “stuck” around mid %.
 * Worlds **larger than** 1000×1000×16 (any axis) also stream so 1000×1000×64 does not use the sync
 * editor path (~1M columns under the old 1.2M column threshold).
 */
export function seedTerrainShouldStreamToDisk(
    widthBlocks: number,
    depthBlocks: number,
    heightBlocks?: number,
): boolean {
    const cols = widthBlocks * depthBlocks;
    const h = heightBlocks ?? 256;
    if (h <= 48 && cols >= 350_000) {
        return true;
    }
    const largerThanPresetFootprint =
        widthBlocks > SEED_STREAM_OVER_FLAT_DIM ||
        depthBlocks > SEED_STREAM_OVER_FLAT_DIM ||
        h > SEED_STREAM_OVER_HEIGHT;
    /** One chunk plane — skip stream for degenerate sizes (keep tiny “tall pillar” maps on sync if below min columns). */
    const minColsForFootprintStream = CHUNK_SIZE * CHUNK_SIZE;
    if (largerThanPresetFootprint && cols >= minColsForFootprintStream) {
        return true;
    }
    return cols >= streamingSeedMinColumns();
}

/**
 * Experimental thin-shell worlds (e.g. 1000×1000×16): generate columns at play time instead of storing the full map.
 * When column-chunk count exceeds {@link seedTerrainMaxFullBakeChunks}, also uses this path (up to height 256) so huge XZ
 * bakes do not OOM on `.optimized.bin` buffers.
 */
export function seedTerrainUseRuntimeProceduralOnly(
    widthBlocks: number,
    depthBlocks: number,
    heightBlocks: number,
): boolean {
    const chunkCount = seedTerrainColumnChunkCountUbound(widthBlocks, depthBlocks);
    if (
        chunkCount > seedTerrainMaxFullBakeChunks()
        && widthBlocks >= 32
        && depthBlocks >= 32
        && heightBlocks <= 256
    ) {
        return true;
    }
    if (heightBlocks > 48) {
        return false;
    }
    if (widthBlocks < 512 || depthBlocks < 512) {
        return false;
    }
    return widthBlocks * depthBlocks >= 350_000;
}

export function createSeedTerrainRuntime(options: GenerateSeedTerrainOptions): SeedTerrainRuntime {
    return loadSeedTerrainRuntime(options);
}

/**
 * Fills one 16×256×16 column chunk from the same rules as streamed seed terrain (no procedural trees).
 */
export function fillVoxelChunkFromSeedTerrain(rt: SeedTerrainRuntime, chunkX: number, chunkZ: number): number[] {
    const flat = Array(VOXEL_CHUNK_VOLUME).fill(0);
    const wxBase = chunkX * CHUNK_SIZE;
    const wzBase = chunkZ * CHUNK_SIZE;
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        for (let lz = 0; lz < CHUNK_SIZE; lz++) {
            const wx = wxBase + lx;
            const wz = wzBase + lz;
            if (wx < rt.x0 || wx >= rt.x0 + rt.widthBlocks || wz < rt.z0 || wz >= rt.z0 + rt.depthBlocks) {
                continue;
            }
            const putBlock = (_wx: number, y: number, _wz: number, mat: number) => {
                if (y < 0 || y >= VOXEL_CHUNK_HEIGHT) {
                    return;
                }
                flat[y * VOXEL_CHUNK_AREA + lz * CHUNK_SIZE + lx] = mat;
            };
            runSeedTerrainSingleColumn(wx, wz, rt, putBlock);
        }
    }
    return flat;
}

export type ThinProceduralSeedMeta = {
    seed: string;
    widthBlocks: number;
    depthBlocks: number;
    heightBlocks: number;
};

/**
 * Writes `maps/Name.json` (stub for catalog) + `maps/Name.optimized.json` (block types + thinProcedural, no chunk voxels).
 */
export async function writeThinProceduralSeedMapFiles(
    mapJsonPath: string,
    options: GenerateSeedTerrainOptions,
    progress?: SeedGenProgress,
): Promise<void> {
    const rt = loadSeedTerrainRuntime(options);
    const meta: ThinProceduralSeedMeta = {
        seed: options.seed.trim() || "default",
        widthBlocks: rt.widthBlocks,
        depthBlocks: rt.depthBlocks,
        heightBlocks: rt.heightBlocks,
    };
    progress?.onProgress?.(5, "Writing procedural map metadata…");
    await sleepYield();
    const stubMap = { blockTypes: rt.blockTypes, blocks: {} as Record<string, number> };
    writeFileSync(mapJsonPath, JSON.stringify(stubMap, null, 2));
    const sidecarPath = mapJsonPath.replace(/\.json$/i, ".optimized.json");
    const optimizedPayload = {
        version: 3 as const,
        blockTypes: rt.blockTypes,
        chunks: [] as { x: number; z: number; blocks: string }[],
        thinProcedural: meta,
    };
    writeFileSync(sidecarPath, JSON.stringify(optimizedPayload, null, 2));
    const binPath = sidecarPath.replace(/\.optimized\.json$/i, ".optimized.bin");
    try {
        await writeThinProceduralOptimizedBin(binPath, rt.blockTypes as BinRawBlockType[], meta);
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[seedTerrain] could not write ${binPath}: ${msg}`);
    }
    progress?.onProgress?.(100, "Procedural world ready (terrain generated on demand).");
}

function runSeedTerrainSingleColumn(
    wx: number,
    wz: number,
    rt: SeedTerrainRuntime,
    putBlock: (wx: number, y: number, wz: number, mat: number) => void,
): void {
    const {
        seedNum,
        yMax,
        dirt,
        stone,
        sand,
        water,
        andesite,
        granite,
        diorite,
        cobble,
        deepslate,
        cobbledDeepslate,
        lava,
        stoneOres,
        deepOres,
        surfaceMats,
    } = rt;

    const nx = wx * HEIGHT_NOISE_SCALE;
    const nz = wz * HEIGHT_NOISE_SCALE;
    const biome = classifyBiome(seedNum, nx, nz);
    const rawSurface = surfaceHeight(seedNum, wx, wz, biome);
    const surfaceY = effectiveSurfaceYForWorldHeight(rawSurface, yMax);
    /** Underwater “riverbed” dirt must use the same vertical scale as terrain (thin worlds are not y&lt;62). */
    const seaLevelYForWorld = yMax >= SEA_LEVEL ? SEA_LEVEL : thinWorldRemappedSeaLevelY(yMax);
    const crustBottom = Math.max(0, surfaceY - (CRUST_DEPTH_BLOCKS - 1));

    let soilDepth = biome === "mountain" ? 1 : biome === "desert" ? 0 : 3;
    let sandDepth = biome === "desert" ? 5 : 0;
    const crustSpan = surfaceY - crustBottom + 1;
    sandDepth = Math.min(sandDepth, Math.max(0, crustSpan - 2));
    soilDepth = Math.min(soilDepth, Math.max(0, crustSpan - sandDepth - 1));

    for (let y = crustBottom; y <= surfaceY; y++) {
        if (isCaveCarve(seedNum, wx, y, wz, surfaceY)) {
            const lavaNoise = smoothNoise3D(seedNum + 0x1a7a, wx * 0.11, y * 0.14, wz * 0.11);
            const lavaLow = crustBottom + 2;
            const lavaHigh = surfaceY - 4;
            if (
                lava > 0 &&
                y < lavaHigh &&
                y > lavaLow &&
                lavaNoise > 0.68 &&
                hash3(seedNum + 0x1a7b, wx, y, wz) < 0.022
            ) {
                putBlock(wx, y, wz, lava);
            }
            continue;
        }

        let mat: number;

        if (y === surfaceY) {
            mat =
                biome === "desert"
                    ? sand
                    : surfaceY < seaLevelYForWorld && biome === "plains"
                      ? dirt
                      : pickSurfaceBlock(seedNum, biome, wx, surfaceY, wz, nx, nz, surfaceMats, {
                            yMax,
                            rawSurface,
                        });
        }
        else if (y >= surfaceY - soilDepth - sandDepth && y < surfaceY) {
            if (sandDepth > 0 && y > surfaceY - sandDepth) {
                mat = sand;
            }
            else if (biome === "desert") {
                mat = sand;
            }
            else {
                mat = dirt;
            }
        }
        else {
            mat = pickUndergroundRock(
                seedNum,
                wx,
                y,
                wz,
                stone,
                andesite,
                granite,
                diorite,
                cobble,
                deepslate,
                cobbledDeepslate,
            );

            if (y < DEEPSLATE_TOP_Y) {
                const dOre = tryDeepslateOreVein(seedNum + 0xfeed, wx, y, wz, deepOres);
                if (dOre !== null && dOre > 0) {
                    mat = dOre;
                }
            }
            else {
                const sOre = tryStoneOreVein(seedNum + 0xfeed, wx, y, wz, stoneOres);
                if (sOre !== null && sOre > 0) {
                    mat = sOre;
                }
            }
        }

        putBlock(wx, y, wz, mat);
    }

    if (water > 0) {
        if (yMax >= SEA_LEVEL && surfaceY < SEA_LEVEL) {
            const waterTop = Math.min(SEA_LEVEL, yMax);
            const waterBottom = Math.max(surfaceY + 1, waterTop - SEED_WATER_COLUMN_MAX_DEPTH + 1);
            for (let y = waterBottom; y <= waterTop; y++) {
                if (isCaveCarve(seedNum, wx, y, wz, surfaceY)) {
                    continue;
                }
                putBlock(wx, y, wz, water);
            }
        }
        else if (yMax < SEA_LEVEL) {
            const thinSeaY = thinWorldRemappedSeaLevelY(yMax);
            if (thinSeaY > surfaceY) {
                const waterTop = Math.min(thinSeaY, yMax);
                const waterBottom = Math.max(surfaceY + 1, waterTop - SEED_WATER_COLUMN_MAX_DEPTH + 1);
                for (let y = waterBottom; y <= waterTop; y++) {
                    if (isCaveCarve(seedNum, wx, y, wz, surfaceY)) {
                        continue;
                    }
                    putBlock(wx, y, wz, water);
                }
            }
        }
    }
}

async function runSeedTerrainColumns(
    rt: SeedTerrainRuntime,
    putBlock: (wx: number, y: number, wz: number, mat: number) => void,
    progress: SeedGenProgress | undefined,
    yieldInterval: number,
    beforeYield?: () => Promise<void>,
): Promise<void> {
    const { widthBlocks, depthBlocks, x0, z0 } = rt;

    const totalCols = widthBlocks * depthBlocks;
    let colDone = 0;

    for (let ix = 0; ix < widthBlocks; ix++) {
        const wx = x0 + ix;
        for (let iz = 0; iz < depthBlocks; iz++) {
            const wz = z0 + iz;
            runSeedTerrainSingleColumn(wx, wz, rt, putBlock);

            colDone++;
            if (colDone % yieldInterval === 0 || colDone === totalCols) {
                await beforeYield?.();
                const pct = Math.min(85, Math.floor((85 * colDone) / totalCols));
                progress?.onProgress?.(pct, "Generating terrain…");
                await sleepYield();
            }
        }
    }
}

/**
 * Opening of `assets/map.json`-style files: 2-space indent, `blockTypes` pretty-printed, then `"blocks": {` (no newline before first entry).
 */
function writeHytopiaMapJsonOpening(stream: WriteStream, blockTypes: SeedMapBlockType[]): void {
    stream.write("{\n");
    stream.write('  "blockTypes": ');
    const btLines = JSON.stringify(blockTypes, null, 2).split("\n");
    stream.write(btLines[0]! + "\n");
    for (let i = 1; i < btLines.length - 1; i++) {
        stream.write("  " + btLines[i]! + "\n");
    }
    const lastBt = btLines[btLines.length - 1]!;
    stream.write("  " + lastBt + ",\n");
    stream.write('  "blocks": {');
}

class StreamingJsonBlocksWriter {
    private parts: string[] = [];
    private acc = 0;
    private first = true;
    private readonly stream: WriteStream;

    constructor(stream: WriteStream) {
        this.stream = stream;
    }

    append(wx: number, y: number, wz: number, id: number): void {
        const k = `${wx},${y},${wz}`;
        const piece = (this.first ? "\n    " : ",\n    ") + JSON.stringify(k) + ": " + id;
        this.first = false;
        this.parts.push(piece);
        this.acc += piece.length;
    }

    async flushIfLarge(threshold = 131_072): Promise<void> {
        if (this.acc < threshold) {
            return;
        }
        await this.flushAll();
    }

    async flushAll(): Promise<void> {
        if (this.parts.length === 0) {
            return;
        }
        const s = this.parts.join("");
        this.parts = [];
        this.acc = 0;
        if (!this.stream.write(s)) {
            await once(this.stream, "drain");
        }
    }
}

const sleepYield = () => new Promise<void>(resolve => setImmediate(resolve));

export type SeedGenProgress = {
    onProgress?: (percent: number, phase: string) => void;
};

/**
 * Stream map JSON to disk (avoids one giant string for the `blocks` object).
 * Format matches default Hytopia `assets/map.json`: 2-space indent, one `blocks` entry per line.
 * Yields occasionally so the process stays responsive.
 */
export type WriteSeedMapJsonExtras = {
    environmentFeatures?: SeedPlacedEnvironmentFeature[];
};

export async function writeSeedMapJsonToFile(
    filePath: string,
    blockTypes: SeedMapBlockType[],
    blocks: Record<string, number>,
    estBlockCount: number,
    hooks?: { onProgress?: (percent: number, phase: string) => void },
    extras?: WriteSeedMapJsonExtras,
): Promise<void> {
    const feats = extras?.environmentFeatures;
    const stream = createWriteStream(filePath, { encoding: "utf8" });
    writeHytopiaMapJsonOpening(stream, blockTypes);

    let first = true;
    let written = 0;
    const est = Math.max(1, estBlockCount);
    const yieldEvery = Math.max(25_000, Math.floor(est / 80));

    for (const key in blocks) {
        const id = blocks[key];
        if (id === undefined) {
            continue;
        }
        const line = (first ? "\n    " : ",\n    ") + JSON.stringify(key) + ": " + id;
        first = false;
        stream.write(line);
        written++;

        if (written % yieldEvery === 0) {
            const p = 90 + Math.min(9, Math.floor((9 * written) / est));
            hooks?.onProgress?.(p, "Writing map file…");
            await sleepYield();
        }
    }

    stream.write("\n  }");
    if (feats && feats.length > 0) {
        stream.write(',\n  "environmentFeatures": ');
        const body = JSON.stringify(feats, null, 2);
        const lines = body.split("\n");
        stream.write(lines[0]!);
        for (let i = 1; i < lines.length; i++) {
            stream.write("\n  " + lines[i]!);
        }
    }
    stream.write("\n}\n");
    stream.end();
    await finished(stream);

    if (feats && feats.length > 0) {
        const sidecar = filePath.replace(/\.json$/i, ".environment-features.json");
        try {
            writeFileSync(sidecar, JSON.stringify({ version: 1, features: feats }, null, 2), "utf8");
        }
        catch {
            /* ignore sidecar write errors (read-only dir, etc.) */
        }
    }

    const baseSidecar = filePath.replace(/\.json$/i, "");
    const binPath = `${baseSidecar}.optimized.bin`;
    const sortedChunks = mapBlocksRecordToSortedOptimizedChunks(blocks);
    try {
        await writeOptimizedMapBinaryFile(
            binPath,
            {
                blockTypes: blockTypes as BinRawBlockType[],
                chunks: sortedChunks,
                chunkVolume: OPTIMIZED_MAP_CHUNK_VOLUME,
            },
            hooks
                ? {
                      onProgress: (pct, detail) => {
                          hooks.onProgress?.(pct, detail);
                      },
                  }
                : undefined,
        );
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[seedTerrain] could not write ${binPath}: ${msg}`);
    }

    if (shouldWriteOptimizedJsonSidecar(sortedChunks.length)) {
        const jsonPath = `${baseSidecar}.optimized.json`;
        const chunkList: { x: number; z: number; blocks: string }[] = [];
        const n = sortedChunks.length;
        const stride = Math.max(1, Math.floor(n / 30));
        for (let i = 0; i < n; i++) {
            const ch = sortedChunks[i]!;
            chunkList.push({ x: ch.x, z: ch.z, blocks: encodeSeedOptimizedChunkBlocks(ch.blocks) });
            if (hooks && (i % stride === 0 || i === n - 1)) {
                const pct = 96 + Math.floor(((i + 1) / Math.max(1, n)) * 3);
                hooks.onProgress?.(Math.min(99, pct), "Writing optimized JSON sidecar…");
                await sleepYield();
            }
        }
        try {
            writeFileSync(jsonPath, JSON.stringify({ version: 3, blockTypes, chunks: chunkList }, null, 2), "utf8");
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.warn(`[seedTerrain] could not write ${jsonPath}: ${msg}`);
        }
    }
}

/**
 * Same terrain as {@link generateSeedTerrainMap} but streams `blocks` into `filePath` so RAM stays bounded.
 * Procedural trees are skipped (they need a full in-memory map). Use when
 * `seedTerrainShouldStreamToDisk(width, depth, height)` is true (override with `SANDBOX_SEED_STREAM_MIN_COLUMNS` or thin-world rule).
 */
export async function generateSeedTerrainMapStreamToFile(
    filePath: string,
    options: GenerateSeedTerrainOptions,
    progress?: SeedGenProgress,
): Promise<void> {
    const rt = loadSeedTerrainRuntime(options);
    const { widthBlocks, depthBlocks } = rt;
    const totalCols = widthBlocks * depthBlocks;
    const yieldEnv = Number.parseInt(process.env.SANDBOX_SEED_YIELD_EVERY_COLUMNS ?? "0", 10);
    const yieldInterval = Math.max(
        1,
        Number.isFinite(yieldEnv) && yieldEnv > 0
            ? Math.floor(yieldEnv)
            : Math.min(2_000, Math.max(200, Math.floor(totalCols / 500))),
    );

    const stream = createWriteStream(filePath, { encoding: "utf8" });
    const writer = new StreamingJsonBlocksWriter(stream);
    const optimizedChunks: Record<string, SeedOptimizedChunkBuilder> = {};
    const sidecarPath = filePath.replace(/\.json$/i, ".optimized.json");

    try {
        writeHytopiaMapJsonOpening(stream, rt.blockTypes);

        await runSeedTerrainColumns(
            rt,
            (wx, y, wz, mat) => {
                writer.append(wx, y, wz, mat);
                placeBlockInSeedOptimizedChunks(optimizedChunks, wx, y, wz, mat);
            },
            progress,
            yieldInterval,
            async () => {
                await writer.flushIfLarge();
            },
        );

        progress?.onProgress?.(100, "Terrain done — flushing streamed blocks to JSON…");
        await sleepYield();

        await writer.flushAll();
        progress?.onProgress?.(100, "Large map: procedural trees skipped — closing map JSON…");
        await sleepYield();

        progress?.onProgress?.(100, "Finalizing map file…");
        stream.write("\n  }\n}\n");
        stream.end();
        await finished(stream);

        await writeSeedOptimizedSidecarJson(sidecarPath, rt.blockTypes, optimizedChunks, progress);
    }
    catch (err) {
        stream.destroy();
        try {
            unlinkSync(filePath);
        }
        catch {
            /* ignore */
        }
        try {
            unlinkSync(sidecarPath);
        }
        catch {
            /* ignore */
        }
        throw err;
    }
}

/**
 * Procedural terrain: biomes, deepslate below Y=60, stone ores / deepslate ores, cave lava pools, trees.
 * Async so large maps don’t freeze the Node event loop; yields between column batches.
 * For very large horizontal sizes, prefer {@link generateSeedTerrainMapStreamToFile} (see `seedTerrainShouldStreamToDisk`).
 */
export async function generateSeedTerrainMap(
    options: GenerateSeedTerrainOptions,
    progress?: SeedGenProgress,
): Promise<SeedTerrainMapJson> {
    const rt = loadSeedTerrainRuntime(options);
    const {
        blockTypes,
        widthBlocks,
        depthBlocks,
        seedNum,
        yMax,
        x0,
        z0,
        grass,
        dirt,
        dirtCoarse,
        oakLog,
        oakLeaves,
        spruceLog,
        spruceLeaves,
    } = rt;

    const blocks: Record<string, number> = {};

    const totalCols = widthBlocks * depthBlocks;
    const yieldEnv = Number.parseInt(process.env.SANDBOX_SEED_YIELD_EVERY_COLUMNS ?? "0", 10);
    const yieldInterval = Math.max(
        1,
        Number.isFinite(yieldEnv) && yieldEnv > 0
            ? Math.floor(yieldEnv)
            : Math.min(10_000, Math.max(1, Math.floor(totalCols / 100))),
    );

    await runSeedTerrainColumns(
        rt,
        (wx, y, wz, mat) => {
            blocks[`${wx},${y},${wz}`] = mat;
        },
        progress,
        yieldInterval,
    );

    progress?.onProgress?.(86, "Placing trees…");
    await sleepYield();

    if ((oakLog > 0 && oakLeaves > 0) || (spruceLog > 0 && spruceLeaves > 0)) {
        let treeCol = 0;
        for (let ix = 0; ix < widthBlocks; ix++) {
            const wx = x0 + ix;
            for (let iz = 0; iz < depthBlocks; iz++) {
                const wz = z0 + iz;
                const nx = wx * HEIGHT_NOISE_SCALE;
                const nz = wz * HEIGHT_NOISE_SCALE;
                const biome = classifyBiome(seedNum, nx, nz);
                const surfaceY = Math.min(surfaceHeight(seedNum, wx, wz, biome), yMax);
                const scatter = smoothNoise(seedNum + 0x1337, wx * 0.29, wz * 0.31);
                const topKey = `${wx},${surfaceY},${wz}`;
                const top = blocks[topKey];
                const okForestTop = top === grass || top === dirt || top === dirtCoarse;
                const canPlaceOak =
                    oakLog > 0 &&
                    oakLeaves > 0 &&
                    biome === "forest" &&
                    surfaceY >= SEA_LEVEL - 1 &&
                    surfaceY + 9 <= yMax &&
                    scatter >= 0.84 &&
                    okForestTop;
                if (canPlaceOak) {
                    placeOakTree(blocks, wx, surfaceY, wz, oakLog, oakLeaves);
                }
                const okMountainTop =
                    top === grass || (rt.woolLightGray > 0 && top === rt.woolLightGray);
                const canPlaceSpruce =
                    spruceLog > 0 &&
                    spruceLeaves > 0 &&
                    biome === "mountain" &&
                    surfaceY >= SEA_LEVEL &&
                    surfaceY + 12 <= yMax &&
                    scatter >= 0.91 &&
                    okMountainTop;
                if (canPlaceSpruce) {
                    placeSpruceTree(blocks, wx, surfaceY, wz, spruceLog, spruceLeaves);
                }

                treeCol++;
                if (treeCol % yieldInterval === 0) {
                    const pct = 86 + Math.min(8, Math.floor((8 * treeCol) / totalCols));
                    progress?.onProgress?.(pct, "Placing trees…");
                    await sleepYield();
                }
            }
        }
    }

    progress?.onProgress?.(94, "Finalizing…");
    await sleepYield();

    return { blockTypes, blocks };
}
