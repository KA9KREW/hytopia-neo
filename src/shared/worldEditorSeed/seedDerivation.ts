/**
 * Port of HYTOPIA World Editor `SeedDerivation.js` (client preview + typings).
 * Keep in sync with `base/plugin-voxel-world/.../worldEditorTerrainVendor/SeedDerivation.js`.
 */

const BIOMES = [
    "desert",
    "forest",
    "plains",
    "snowy_plains",
    "snowy_forest",
    "snowy_taiga",
    "swamp",
    "savanna",
    "jungle",
    "poplar_forest",
    "cherry_grove",
    "ocean",
] as const;

function hashStr(s: string): number {
    let h = 0;
    const str = String(s);
    for (let i = 0; i < str.length; i++) {
        h = (h * 31 + str.charCodeAt(i)) >>> 0;
    }
    return h;
}

function derive(seed: string, key: string): number {
    const h = hashStr(String(seed) + key);
    return (h >>> 0) / 4294967296;
}

export type CaveStyle = "legacy" | "regional" | "worm";

export type DeriveWorldOverrides = {
    width?: number;
    length?: number;
    maxHeight?: number;
    clearMap?: boolean;
    hollowWorld?: boolean;
    _maxWorldEdge?: number;
    _maxWorldHeight?: number;
    /** Force cave topology (default: seed-driven regional / worm). */
    caveStyle?: CaveStyle;
};

export type DerivedTerrainSettings = {
    width: number;
    length: number;
    maxHeight: number;
    seaLevel: number;
    mantleThicknessFactor: number;
    cobblestoneFeatures: boolean;
    terrainComplexity: number;
    biomeToggles: Record<string, boolean>;
    scale: number;
    baseScale: number;
    basePersistence: number;
    baseAmplitude: number;
    smoothing: number;
    terrainBlend: number;
    flatnessFactor: number;
    roughness: number;
    temperature: number;
    temperatureOffset: number;
    humidityOffset: number;
    biomeEmphasis: Record<string, number>;
    riverFreq: number;
    generateOres: boolean;
    oreRarity: number;
    caveDensityFactor: number;
    hollowWorld: boolean;
    mountainRange: {
        enabled: boolean;
        size: number;
        height: number;
        snowCap: boolean;
        snowHeight: number;
    };
    clearMap: boolean;
    isCompletelyFlat: boolean;
    elevationExponent: number;
    landBias: number;
    /** Ridged multifractal lift on hills (surface detail). */
    ridgeStrength: number;
    caveStyle: CaveStyle;
    bedrockLayerCount: number;
    /** Do not carve caves in this many blocks below surface (solid crust). */
    subsurfaceCrustDepth: number;
    /** Deepslate underside pass thickness (columns). */
    crustDeepslateDepth: number;
};

export function deriveWorldFromSeed(seed: string, overrides: DeriveWorldOverrides = {}): DerivedTerrainSettings {
    const s = String(seed || "0").trim() || "0";
    const d = (key: string) => derive(s, key);

    const MAX_WL = overrides._maxWorldEdge ?? 8192;
    const MAX_H = overrides._maxWorldHeight ?? 512;
    const width = Math.max(10, Math.min(overrides.width ?? 120, MAX_WL));
    const length = Math.max(10, Math.min(overrides.length ?? 120, MAX_WL));
    const maxHeight = Math.max(16, Math.min(overrides.maxHeight ?? 64, MAX_H));

    const tempBias = d("temp");
    const humidBias = d("humid");
    const tempOffset = (tempBias - 0.5) * 0.4;
    const humidOffset = (humidBias - 0.5) * 0.3;

    const roughness = 0.8 + d("rough") * 0.8;
    const flatness = d("flat") * 0.5;
    const amplitude = 1.0 + d("amp") * 1.2;

    const LAND_BIOMES = BIOMES.filter(b => b !== "ocean");
    const biomeEmphasis: Record<string, number> = {};
    const pickCount = Math.max(3, 3 + Math.floor(d("biomeCount") * 4));
    const shuffled = [...LAND_BIOMES].sort((a, b) => {
        const ha = hashStr(s + "b" + a) >>> 0;
        const hb = hashStr(s + "b" + b) >>> 0;
        return ha !== hb ? ha - hb : a.localeCompare(b);
    });
    const mustInclude = ["plains"] as const;
    const ordered = [
        ...new Set([
            ...mustInclude.filter(b => shuffled.some(x => x === b)),
            ...shuffled,
        ]),
    ];
    for (let i = 0; i < Math.min(pickCount, ordered.length); i++) {
        const name = ordered[i]! as (typeof BIOMES)[number];
        biomeEmphasis[name] = 1.2 + d("boost" + String(i)) * 0.5;
    }

    const mountainRoll = d("mount");
    const mountainEnabled = mountainRoll > 0.25;
    const mountainSize = mountainEnabled ? 0.15 + (mountainRoll - 0.25) * 1.0 : 0;
    const snowHeight = 40 + Math.floor(d("snow") * 20);

    const caveFactor = 0.5 + d("cave") * 0.6;
    const hollowWorld =
        overrides.hollowWorld === true || (overrides.hollowWorld !== false && d("hollow") > 0.7);
    const oreRarity = 0.78 - d("ore") * 0.2;
    const generateOres = d("oresOn") > 0.001;

    const seaLevelOffset = (d("sea") - 0.5) * 4 - 2;
    const maxY = maxHeight - 1;
    /** Tall worlds: ~42% height sea + variation. Thin shells: sea ≈ ⅓ world height (preview + tint stay in-range). */
    let seaLevel: number;
    if (maxHeight <= 48) {
        const third = Math.max(1, Math.floor(maxHeight / 3));
        const jitterScale = Math.max(0.2, maxHeight / 24);
        const jitter = Math.round(seaLevelOffset * jitterScale);
        seaLevel = Math.max(0, Math.min(maxY, third + jitter));
    } else {
        const baseSea = Math.floor(maxHeight * 0.42);
        seaLevel = Math.max(28, Math.min(maxHeight - 12, baseSea + Math.round(seaLevelOffset)));
    }

    const scale = 0.025 + d("scale") * 0.02;
    const terrainBlend = 0.25 + d("blend") * 0.35;
    const elevationExponent = 1.4 + d("elevExp") * 0.6;

    const caveStyle: CaveStyle =
        overrides.caveStyle ?? (d("worm") > 0.72 ? "worm" : "regional");
    const ridgeStrength = 0.055 + d("ridge") * 0.09;
    const bedrockLayerCount = 4;
    const subsurfaceCrustDepth = 12 + Math.floor(d("crust") * 9);
    const crustDeepslateDepth = 4;

    return {
        width,
        length,
        maxHeight,
        seaLevel,
        mantleThicknessFactor: 0.9 + d("mantle") * 0.4,
        cobblestoneFeatures: d("cobble") > 0.25,
        terrainComplexity: 2 + Math.floor(d("complex") * 5),
        biomeToggles: Object.fromEntries(BIOMES.map(b => [b, true])),
        scale,
        baseScale: scale,
        basePersistence: 0.45 + d("persist") * 0.15,
        baseAmplitude: amplitude,
        smoothing: 0.6 + d("smooth") * 0.3,
        terrainBlend,
        flatnessFactor: flatness,
        roughness,
        temperature: 0.5 + tempOffset,
        temperatureOffset: tempOffset,
        humidityOffset: humidOffset,
        biomeEmphasis,
        riverFreq: 0.03 + d("river") * 0.06,
        generateOres,
        oreRarity,
        caveDensityFactor: hollowWorld ? 2.8 : caveFactor,
        hollowWorld,
        mountainRange: {
            enabled: mountainEnabled,
            size: mountainSize,
            height: mountainEnabled ? 20 + Math.floor(mountainSize * 40) : 0,
            snowCap: mountainEnabled,
            snowHeight,
        },
        clearMap: overrides.clearMap !== false,
        isCompletelyFlat: false,
        elevationExponent,
        landBias: 0.12 + d("landBias") * 0.1,
        ridgeStrength,
        caveStyle,
        bedrockLayerCount,
        subsurfaceCrustDepth,
        crustDeepslateDepth,
    };
}

export function seedStringToNumber(seed: string): number {
    const s = String(seed || "0").trim() || "0";
    let acc = 0;
    for (let i = 0; i < s.length; i++) {
        acc = (acc * 31 + s.charCodeAt(i)) >>> 0;
    }
    return acc >>> 0;
}
