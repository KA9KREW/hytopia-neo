import { existsSync, readFileSync } from "node:fs";

import type { SeedMapBlockType } from "./seedTerrainGenerator.js";

/** One placed GLB/GLTF reference (client renders; terrain is unchanged). */
export type SeedPlacedEnvironmentFeature = {
    kind: "city" | "town" | "farm";
    modelUrl: string;
    x: number;
    y: number;
    z: number;
    yawDeg: number;
    scale: number;
    traderId?: string;
    traderSpecialty?: string;
    isTrader?: boolean;
};

export type SeedEnvironmentManifestEntry = {
    id?: string;
    name?: string;
    url?: string;
    path?: string;
    file?: string;
    category?: string;
    tags?: string[];
};

export type SeedEnvironmentFeaturesOptions = {
    manifestPath: string;
    /** Base URL or path prefix for relative manifest paths (e.g. `/assets/models/environment` or `https://cdn/...`). */
    modelsBaseUrl: string;
    cities: number;
    towns: number;
    farms: number;
    minSpacingBlocks: number;
};

/** When the manifest is missing or has no usable URLs, POIs use DayZ NPC traders (was cube glTFs under this path). */
export const SEED_ENVIRONMENT_PLACEHOLDER_BASE = "/assets/models/survival-placeholders";

const DAYZ_NPC_BASE = "/assets/models/dayz/npcs";

function npcTraderFallback(kind: "city" | "town" | "farm"): { url: string; specialty: string } {
    if (kind === "farm") {
        return { url: `${DAYZ_NPC_BASE}/cook.gltf`, specialty: "food" };
    }
    if (kind === "city") {
        return { url: `${DAYZ_NPC_BASE}/merchant.gltf`, specialty: "materials" };
    }
    return { url: `${DAYZ_NPC_BASE}/blacksmith.gltf`, specialty: "gear" };
}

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

export function liquidBlockIds(blockTypes: SeedMapBlockType[]): Set<number> {
    const s = new Set<number>();
    for (const b of blockTypes) {
        const n = (b.name ?? "").toLowerCase();
        if (n.includes("water") || n.includes("lava") || n === "flowing-water" || n === "flowing-lava") {
            s.add(b.id);
        }
    }
    return s;
}

function buildTopSolidY(
    blocks: Record<string, number>,
    liquids: Set<number>,
    widthBlocks: number,
    depthBlocks: number,
): (x: number, z: number) => number | null {
    const maxY = new Map<string, number>();
    for (const k in blocks) {
        const id = blocks[k];
        if (!id || liquids.has(id)) {
            continue;
        }
        const parts = k.split(",").map(Number);
        if (parts.length !== 3 || parts.some(Number.isNaN)) {
            continue;
        }
        const [x, y, z] = parts as [number, number, number];
        if (x < 0 || z < 0 || x >= widthBlocks || z >= depthBlocks) {
            continue;
        }
        const xz = `${x},${z}`;
        const prev = maxY.get(xz) ?? -1;
        if (y > prev) {
            maxY.set(xz, y);
        }
    }
    return (x, z) => {
        const y = maxY.get(`${x},${z}`);
        return y === undefined ? null : y;
    };
}

function guessKind(entry: SeedEnvironmentManifestEntry): "city" | "town" | "farm" | "other" {
    const hay = `${entry.category ?? ""} ${entry.name ?? ""} ${entry.id ?? ""} ${entry.path ?? ""} ${entry.file ?? ""} ${
        (entry.tags ?? []).join(" ")
    }`.toLowerCase();
    if (/city|urban|skyscraper|downtown|metropolis|industrial\s*zone|tower\s*block/.test(hay)) {
        return "city";
    }
    if (/town|village|suburb|hamlet|street|house|cottage|shop/.test(hay)) {
        return "town";
    }
    if (/farm|barn|silo|field|crop|pasture|ranch|orchard/.test(hay)) {
        return "farm";
    }
    return "other";
}

function entryModelUrl(entry: SeedEnvironmentManifestEntry, baseUrl: string): string {
    const rel = (entry.url ?? entry.path ?? entry.file ?? "").trim();
    if (!rel) {
        return "";
    }
    if (/^https?:\/\//i.test(rel) || rel.startsWith("data:")) {
        return rel;
    }
    const b = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
    const r = rel.startsWith("/") ? rel : `/${rel}`;
    return `${b}${r}`;
}

export function loadSeedEnvironmentManifest(manifestPath: string): SeedEnvironmentManifestEntry[] {
    if (!existsSync(manifestPath)) {
        return [];
    }
    const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (Array.isArray(raw)) {
        return raw as SeedEnvironmentManifestEntry[];
    }
    if (raw && typeof raw === "object") {
        const o = raw as Record<string, unknown>;
        for (const key of ["models", "entries", "items", "files"]) {
            const a = o[key];
            if (Array.isArray(a)) {
                return a as SeedEnvironmentManifestEntry[];
            }
        }
    }
    return [];
}

function poolsByKind(entries: SeedEnvironmentManifestEntry[], baseUrl: string): {
    city: string[];
    town: string[];
    farm: string[];
    any: string[];
} {
    const city: string[] = [];
    const town: string[] = [];
    const farm: string[] = [];
    const any: string[] = [];
    for (const e of entries) {
        const u = entryModelUrl(e, baseUrl);
        if (!u) {
            continue;
        }
        any.push(u);
        const k = guessKind(e);
        if (k === "city") {
            city.push(u);
        } else if (k === "town") {
            town.push(u);
        } else if (k === "farm") {
            farm.push(u);
        }
    }
    return { city, town, farm, any };
}

function pickUrl(
    kind: "city" | "town" | "farm",
    pools: ReturnType<typeof poolsByKind>,
    rng: () => number,
): { modelUrl: string; traderSpecialty?: string; isTrader?: boolean } {
    const primary =
        kind === "city" ? pools.city : kind === "town" ? pools.town : pools.farm;
    const pool = primary.length > 0 ? primary : pools.any;
    if (pool.length === 0) {
        const fb = npcTraderFallback(kind);
        return { modelUrl: fb.url, traderSpecialty: fb.specialty, isTrader: true };
    }
    return { modelUrl: pool[Math.floor(rng() * pool.length)]! };
}

function isRoughlyFlat(
    surfaceAt: (x: number, z: number) => number | null,
    cx: number,
    cz: number,
    rad: number,
    maxDelta: number,
): boolean {
    const base = surfaceAt(cx, cz);
    if (base === null) {
        return false;
    }
    for (let dx = -rad; dx <= rad; dx++) {
        for (let dz = -rad; dz <= rad; dz++) {
            const h = surfaceAt(cx + dx, cz + dz);
            if (h === null || Math.abs(h - base) > maxDelta) {
                return false;
            }
        }
    }
    return true;
}

const FLAT_RADIUS: Record<"city" | "town" | "farm", number> = { city: 5, town: 4, farm: 3 };
const FLAT_DELTA: Record<"city" | "town" | "farm", number> = { city: 4, town: 5, farm: 6 };

function surfaceAtFromHeightMap(
    surfaceMaxY: Map<string, number>,
    widthBlocks: number,
    depthBlocks: number,
): (x: number, z: number) => number | null {
    return (x: number, z: number) => {
        if (x < 0 || z < 0 || x >= widthBlocks || z >= depthBlocks) {
            return null;
        }
        const y = surfaceMaxY.get(`${x},${z}`);
        return y === undefined ? null : y;
    };
}

function placeSeedEnvironmentFeaturesWithSurface(
    seedNum: number,
    widthBlocks: number,
    depthBlocks: number,
    surfaceAt: (x: number, z: number) => number | null,
    opts: SeedEnvironmentFeaturesOptions,
): SeedPlacedEnvironmentFeature[] {
    const entries = loadSeedEnvironmentManifest(opts.manifestPath);
    const pools = poolsByKind(entries, opts.modelsBaseUrl);

    const rng = mulberry32((seedNum ^ 0x9e3779b9) >>> 0);

    const kinds: Array<"city" | "town" | "farm"> = [
        ...Array.from({ length: Math.max(0, opts.cities) }, () => "city" as const),
        ...Array.from({ length: Math.max(0, opts.towns) }, () => "town" as const),
        ...Array.from({ length: Math.max(0, opts.farms) }, () => "farm" as const),
    ];
    shuffleInPlace(kinds, rng);

    const placed: SeedPlacedEnvironmentFeature[] = [];
    const centers: Array<{ x: number; z: number }> = [];
    const minD = Math.max(8, opts.minSpacingBlocks);
    const minD2 = minD * minD;

    const maxAttemptsPer = 4000;

    for (const kind of kinds) {
        let placedThis = false;
        for (let a = 0; a < maxAttemptsPer && !placedThis; a++) {
            const x = Math.floor(rng() * widthBlocks);
            const z = Math.floor(rng() * depthBlocks);
            const y = surfaceAt(x, z);
            if (y === null) {
                continue;
            }
            if (!isRoughlyFlat(surfaceAt, x, z, FLAT_RADIUS[kind], FLAT_DELTA[kind])) {
                continue;
            }
            if (centers.some(c => (c.x - x) * (c.x - x) + (c.z - z) * (c.z - z) < minD2)) {
                continue;
            }
            const picked = pickUrl(kind, pools, rng);
            const yawDeg = Math.floor(rng() * 360);
            const scale = kind === "city" ? 1 : kind === "town" ? 1 : 0.95 + rng() * 0.15;
            const row: SeedPlacedEnvironmentFeature = {
                kind,
                modelUrl: picked.modelUrl,
                x,
                y: y + 1,
                z,
                yawDeg,
                scale,
            };
            if (picked.isTrader && picked.traderSpecialty) {
                row.isTrader = true;
                row.traderSpecialty = picked.traderSpecialty;
                row.traderId = `trader:${kind}:${x}:${z}`;
            }
            placed.push(row);
            centers.push({ x, z });
            placedThis = true;
        }
    }

    return placed;
}

/** POI placement when you already have highest solid (non-liquid) Y per column — no full `blocks` record. */
export function placeSeedEnvironmentFeaturesFromSurfaceHeights(
    seedNum: number,
    widthBlocks: number,
    depthBlocks: number,
    surfaceMaxY: Map<string, number>,
    opts: SeedEnvironmentFeaturesOptions,
): SeedPlacedEnvironmentFeature[] {
    const surfaceAt = surfaceAtFromHeightMap(surfaceMaxY, widthBlocks, depthBlocks);
    return placeSeedEnvironmentFeaturesWithSurface(seedNum, widthBlocks, depthBlocks, surfaceAt, opts);
}

export function placeSeedEnvironmentFeatures(
    seedNum: number,
    widthBlocks: number,
    depthBlocks: number,
    blockTypes: SeedMapBlockType[],
    blocks: Record<string, number>,
    opts: SeedEnvironmentFeaturesOptions,
): SeedPlacedEnvironmentFeature[] {
    const liquids = liquidBlockIds(blockTypes);
    const surfaceAt = buildTopSolidY(blocks, liquids, widthBlocks, depthBlocks);
    return placeSeedEnvironmentFeaturesWithSurface(seedNum, widthBlocks, depthBlocks, surfaceAt, opts);
}
