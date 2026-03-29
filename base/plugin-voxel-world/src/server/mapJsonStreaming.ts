import { readFileSync } from "node:fs";

type RawBlockType = {
    id: number;
    name: string;
    textureUri: string;
    isMultiTexture?: boolean;
    transparent?: boolean;
    isLiquid?: boolean;
};

type OptimizedMapChunk = {
    x: number;
    z: number;
    blocks: string;
};

/** Seed + bounds for on-demand column generation (experimental thin worlds). */
export type ThinProceduralMeta = {
    seed: string;
    widthBlocks: number;
    depthBlocks: number;
    heightBlocks: number;
};

export type OptimizedMap = {
    version: 3;
    blockTypes: RawBlockType[];
    chunks: OptimizedMapChunk[];
    thinProcedural?: ThinProceduralMeta;
};

function isThinProceduralMeta(value: unknown): value is ThinProceduralMeta {
    if (!value || typeof value !== "object") {
        return false;
    }
    const o = value as Record<string, unknown>;
    return (
        typeof o.seed === "string"
        && typeof o.widthBlocks === "number"
        && typeof o.depthBlocks === "number"
        && typeof o.heightBlocks === "number"
    );
}

export function isOptimizedMapV3(value: unknown): value is OptimizedMap {
    if (!value || typeof value !== "object") {
        return false;
    }

    const map = value as Partial<OptimizedMap>;
    if (map.version !== 3 || !Array.isArray(map.blockTypes) || !Array.isArray(map.chunks)) {
        return false;
    }

    if (map.chunks.length > 0) {
        return map.chunks.every(
            chunk =>
                typeof chunk?.x === "number"
                && typeof chunk?.z === "number"
                && typeof chunk?.blocks === "string",
        );
    }

    return isThinProceduralMeta(map.thinProcedural);
}

export function readOptimizedMapSidecarFromDisk(fullPath: string): OptimizedMap {
    const raw = readFileSync(fullPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isOptimizedMapV3(parsed)) {
        throw new Error(`Invalid or unsupported optimized map file: ${fullPath}`);
    }
    return parsed;
}
