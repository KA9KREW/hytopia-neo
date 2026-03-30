/**
 * Port of `TerrainGenerator.js` `computePreviewData` (HYTOPIA World Editor).
 * Heightmap + biomes match the server; optional 3D density pass matches surface placement.
 */
import { generatePerlinNoise, generatePerlinNoise3D } from "./perlinNoise.ts";
import type { DerivedTerrainSettings } from "./seedDerivation.ts";

/** Skip 3D continental pass above this (width × length × maxHeight) to keep preview responsive. */
export const PREVIEW_3D_VOXEL_BUDGET = 2_600_000;

export type PreviewData = {
    blockY: Int32Array;
    biomeMap: string[];
    seaLevel: number;
    width: number;
    length: number;
    /** True when blockY used the same 3D density isosurface as full `generateHytopiaWorld`. */
    previewMatchesWorldSurface: boolean;
};

export function computePreviewData(settings: DerivedTerrainSettings, seedNum: number): PreviewData {
    const width = settings.width;
    const length = settings.length;
    const maxHeight = settings.maxHeight ?? 64;
    const seaLevel = settings.seaLevel ?? Math.floor(maxHeight * 0.55);
    const scale = settings.scale || 0.04;

    const continentalNoise = generatePerlinNoise(width, length, {
        octaveCount: 2,
        scale: scale * 0.4,
        persistence: 0.6,
        amplitude: 1.0,
        seed: seedNum,
    });
    const hillNoise = generatePerlinNoise(width, length, {
        octaveCount: 4,
        scale: scale * 1.5,
        persistence: 0.5,
        amplitude: 0.6,
        seed: seedNum + 1,
    });
    const detailNoise = generatePerlinNoise(width, length, {
        octaveCount: 6,
        scale: scale * 4,
        persistence: 0.45,
        amplitude: 0.25,
        seed: seedNum + 2,
    });
    const depthMap = generatePerlinNoise(width, length, {
        octaveCount: 2,
        scale: 0.018,
        persistence: 0.5,
        amplitude: 0.25,
        seed: seedNum + 6,
    });
    const riverValleyNoise = generatePerlinNoise(width, length, {
        octaveCount: 2,
        scale: (settings.riverFreq || 0.05) * 0.8,
        persistence: 0.5,
        amplitude: 1.0,
        seed: seedNum + 5,
    });

    const heightMap = new Float32Array(width * length);
    const flatFactor = settings.flatnessFactor || 0;
    const elevExp = settings.elevationExponent ?? 1.5;
    const amp = (settings.baseAmplitude ?? 1.0) * 0.5;
    const landBias = settings.landBias ?? 0.15;

    if (settings.isCompletelyFlat) {
        for (let i = 0; i < heightMap.length; i++) {
            heightMap[i] = 0.25;
        }
    }
    else {
        for (let i = 0; i < heightMap.length; i++) {
            const base = continentalNoise[i]!;
            const hill = hillNoise[i]! * (1.0 - flatFactor);
            const detail = detailNoise[i]! * (1.0 - flatFactor) * 0.5;
            const depth = depthMap[i]! * (1.0 - flatFactor) * 0.2;
            const riverValley = Math.max(0, riverValleyNoise[i]! - 0.45) * 2.5;
            const raw = (base + hill + detail) * (1.0 + depth) * amp;
            const carved = Math.max(0, raw - riverValley * 0.35);
            const normalized = Math.max(0, Math.min(1, carved));
            const lifted = Math.min(1, normalized + landBias);
            heightMap[i] = lifted ** elevExp * (1.0 - flatFactor) + 0.4 * flatFactor;
        }
    }

    const ridgeStrength = settings.ridgeStrength ?? 0;
    if (ridgeStrength > 0 && !settings.isCompletelyFlat) {
        for (let i = 0; i < heightMap.length; i++) {
            const t = hillNoise[i]!;
            const ridge = 1.0 - Math.abs(t - 0.5) * 2.0;
            const bump = ridge * ridgeStrength * (1.0 - flatFactor);
            heightMap[i] = Math.min(1, Math.max(0, heightMap[i]! + bump));
        }
    }

    const smoothedHeightMap = new Float32Array(width * length);
    const sRadius = Math.floor(2 + (settings.terrainBlend || 0.5) * 2);
    const smoothing = settings.smoothing || 0.7;
    for (let z = 0; z < length; z++) {
        for (let x = 0; x < width; x++) {
            let total = 0;
            let count = 0;
            for (let dz = -sRadius; dz <= sRadius; dz++) {
                for (let dx = -sRadius; dx <= sRadius; dx++) {
                    const nx = x + dx;
                    const nz = z + dz;
                    if (nx >= 0 && nx < width && nz >= 0 && nz < length) {
                        const d = Math.sqrt(dx * dx + dz * dz);
                        const w = 1 / (1 + d);
                        total += heightMap[nz * width + nx]! * w;
                        count += w;
                    }
                }
            }
            smoothedHeightMap[z * width + x] = (total / count) * smoothing + heightMap[z * width + x]! * (1 - smoothing);
        }
    }

    const roughness = settings.roughness || 1.0;
    const baseY = Math.max(0, Math.max(4, seaLevel - 20));
    const heightRange = Math.max(1, Math.min(maxHeight - 12, 48) * roughness);
    const erodedHeightMap = new Float32Array(width * length);
    for (let z = 0; z < length; z++) {
        for (let x = 0; x < width; x++) {
            const idx = z * width + x;
            if (settings.isCompletelyFlat) {
                erodedHeightMap[idx] = heightMap[idx]!;
                continue;
            }
            let h = Math.floor(baseY + smoothedHeightMap[idx]! * heightRange);
            for (let dz = -1; dz <= 1; dz++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx;
                    const nz = z + dz;
                    if (nx >= 0 && nx < width && nz >= 0 && nz < length) {
                        const nh = Math.floor(baseY + smoothedHeightMap[nz * width + nx]! * heightRange);
                        if (nh < h - 1) {
                            h = Math.max(h - 1, nh + 1);
                        }
                    }
                }
            }
            erodedHeightMap[idx] = (h - baseY) / heightRange;
        }
    }
    const finalHeightMap = settings.isCompletelyFlat ? heightMap : erodedHeightMap;

    const blockY = new Int32Array(width * length);
    for (let i = 0; i < blockY.length; i++) {
        blockY[i] = Math.floor(baseY + finalHeightMap[i]! * heightRange);
    }

    const BIOME_SCALE = 0.028;
    const tempMap = generatePerlinNoise(width, length, {
        octaveCount: 1,
        scale: BIOME_SCALE,
        persistence: 0.5,
        amplitude: 1.0,
        seed: seedNum + 7,
    });
    const temperatureOffset = (settings.temperature || 0.5) - 0.5;
    const humidityMap = generatePerlinNoise(width, length, {
        octaveCount: 1,
        scale: BIOME_SCALE * 0.8,
        persistence: 0.5,
        amplitude: 1.0,
        seed: seedNum + 8,
    });
    const biomeToggles = settings.biomeToggles || {};
    const isBiomeEnabled = (b: string) => biomeToggles[b] !== false;
    const fallbacks: Record<string, string[]> = {
        snowy_plains: ["snowy_forest", "snowy_taiga", "plains"],
        snowy_forest: ["snowy_taiga", "snowy_plains", "forest"],
        snowy_taiga: ["snowy_forest", "snowy_plains", "taiga"],
        plains: ["forest", "savanna"],
        forest: ["taiga", "plains", "jungle"],
        taiga: ["forest", "snowy_taiga", "plains"],
        swamp: ["forest", "jungle", "plains"],
        savanna: ["plains", "desert", "jungle"],
        jungle: ["forest", "swamp", "savanna"],
        desert: ["savanna", "plains"],
        poplar_forest: ["forest", "taiga"],
        cherry_grove: ["forest", "plains"],
    };
    const getFallback = (b: string) => {
        for (const fb of fallbacks[b] ?? ["plains"]) {
            if (isBiomeEnabled(fb)) {
                return fb;
            }
        }
        return "plains";
    };
    const biomeEmphasis = settings.biomeEmphasis || {};
    const humidityOffset = settings.humidityOffset ?? 0;

    const biomeMap: string[] = new Array(width * length);
    let rngState = (seedNum >>> 0) || 1;
    const rng = () => {
        rngState = (rngState + 0x6d2b79f5) | 0;
        let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    for (let z = 0; z < length; z++) {
        for (let x = 0; x < width; x++) {
            const idx = z * width + x;
            const temp = tempMap[idx]! + temperatureOffset;
            const hum = humidityMap[idx]! + humidityOffset;
            let biome: string;
            if (temp < 0.2) {
                biome = hum < 0.3 ? "snowy_plains" : hum < 0.6 ? "snowy_forest" : "snowy_taiga";
            }
            else if (temp < 0.4) {
                biome = hum < 0.3 ? "plains" : hum < 0.6 ? "forest" : "taiga";
            }
            else if (temp < 0.6) {
                biome = hum < 0.3 ? "plains" : hum < 0.6 ? "forest" : "swamp";
            }
            else if (temp < 0.8) {
                biome = hum < 0.3 ? "savanna" : hum < 0.6 ? "jungle" : "swamp";
            }
            else {
                biome = hum < 0.3 ? "desert" : hum < 0.6 ? "savanna" : "jungle";
            }
            if (!isBiomeEnabled(biome)) {
                biome = getFallback(biome);
            }
            const isForesty = ["forest", "taiga", "snowy_forest", "snowy_taiga"].includes(biome);
            const poplarBoost = (biomeEmphasis["poplar_forest"] || 1) - 1;
            const cherryBoost = (biomeEmphasis["cherry_grove"] || 1) - 1;
            if (isForesty) {
                if (temp < 0.5 && rng() < 0.3 + poplarBoost * 0.3 && isBiomeEnabled("poplar_forest")) {
                    biome = "poplar_forest";
                }
                else if (temp >= 0.5 && rng() < 0.25 + cherryBoost * 0.3 && isBiomeEnabled("cherry_grove")) {
                    biome = "cherry_grove";
                }
            }
            for (const [eb, weight] of Object.entries(biomeEmphasis).filter(([, w]) => w > 1.1)) {
                if (eb === biome || !isBiomeEnabled(eb)) {
                    continue;
                }
                if (rng() < (weight - 1) * 0.22) {
                    biome = eb;
                    break;
                }
            }
            biomeMap[idx] = biome;
        }
    }

    let previewMatchesWorldSurface = false;
    const voxelBudget = width * length * maxHeight;
    if (voxelBudget <= PREVIEW_3D_VOXEL_BUDGET) {
        const continentalnessNoise = generatePerlinNoise3D(width, maxHeight, length, {
            octaveCount: 2,
            scale: (settings.scale || 0.05) * 0.5,
            persistence: 0.7,
            amplitude: 1.0,
            seed: seedNum,
        });
        const baseY = Math.max(0, Math.max(4, seaLevel - 20));
        const heightRange = Math.max(1, Math.min(maxHeight - 12, 48) * (settings.roughness || 1.0));
        const isFlat = settings.isCompletelyFlat === true;
        const flatF = settings.flatnessFactor || 0;

        for (let z = 0; z < length; z++) {
            for (let x = 0; x < width; x++) {
                const bIdx = z * width + x;
                const rawH = finalHeightMap[bIdx]!;
                const biome = biomeMap[bIdx]!;
                let surfaceHeight = 0;
                for (let y = maxHeight - 1; y > 0; y--) {
                    const idx = z * width * maxHeight + y * width + x;
                    const ai = z * width * maxHeight + (y + 1) * width + x;
                    let density: number;
                    let densityAbove: number;
                    if (isFlat) {
                        const flatH = Math.round(16 + rawH * 32);
                        density = y < flatH ? 10.0 : -10.0;
                        densityAbove =
                            y === maxHeight - 1 ? -10.0 : y + 1 < flatH ? 10.0 : -10.0;
                    } else {
                        const targetSurface = baseY + rawH * heightRange;
                        density = targetSurface - y;
                        if (biome === "desert") {
                            density += 0.5;
                        } else if (biome === "forest" || biome === "jungle") {
                            density -= 0.5;
                        }
                        density += continentalnessNoise[idx]! * 2.5 * (1.0 - flatF);
                        if (y <= 1) {
                            density = 10.0;
                        }
                        if (y === maxHeight - 1) {
                            densityAbove = -10.0;
                        } else {
                            const y2 = y + 1;
                            densityAbove = targetSurface - y2;
                            if (biome === "desert") {
                                densityAbove += 0.5;
                            } else if (biome === "forest" || biome === "jungle") {
                                densityAbove -= 0.5;
                            }
                            densityAbove += continentalnessNoise[ai]! * 2.5 * (1.0 - flatF);
                            if (y2 <= 1) {
                                densityAbove = 10.0;
                            }
                        }
                    }
                    if (density >= 0 && densityAbove < 0) {
                        surfaceHeight = y;
                        break;
                    }
                }
                blockY[bIdx] = surfaceHeight;
            }
        }
        previewMatchesWorldSurface = true;
    }

    return { blockY, biomeMap, seaLevel, width, length, previewMatchesWorldSurface };
}
