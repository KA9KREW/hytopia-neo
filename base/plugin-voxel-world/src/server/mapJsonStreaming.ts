import { createReadStream, readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { chain } from "stream-chain";
import streamJson from "stream-json";
import pick from "stream-json/filters/pick.js";
import streamArray from "stream-json/streamers/stream-array.js";
import streamObject from "stream-json/streamers/stream-object.js";
import { Logger } from "@hytopia.com/neo-core/shared/utils";

import { CHUNK_AREA, CHUNK_SIZE, CHUNK_VOLUME } from "../types/VoxelWorldServerResources";

const { parser } = streamJson;

const streamDiagLog = new Logger("VoxelMapStream");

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

type OptimizedMapChunkBuilder = {
    x: number;
    z: number;
    blocks: number[];
};

type MapLoadProgressCallback = (progress: {
    phase: string;
    percent: number;
    detail?: string;
}) => void | Promise<void>;

function largeRawMapBytesThreshold(): number {
    const mb = Number.parseInt(process.env.VOXEL_LARGE_RAW_MAP_MB ?? "40", 10);
    return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 40 * 1024 * 1024;
}

export function shouldStreamParseRawMapJson(fileSizeBytes: number): boolean {
    return fileSizeBytes >= largeRawMapBytesThreshold();
}

/** Log throughput every N block entries when VOXEL_MAP_LOAD_DIAG=1 or true. */
function mapLoadDiagEnabled(): boolean {
    const v = process.env.VOXEL_MAP_LOAD_DIAG;
    return v === "1" || v === "true";
}

/**
 * Skip the full-file min-Y scan (pass 1) and assume no Y &lt; 0 (yOffset = 0).
 * Safe for sandbox seed maps and typical overworld JSON. Set VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN=1.
 */
function shouldSkipMinYScanPass(): boolean {
    const v = process.env.VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN;
    return v === "1" || v === "true";
}

/** ~bytes per blocks entry in typical "wx,y,wz":id JSON (rough lower bound). */
const APPROX_BYTES_PER_BLOCK_ENTRY = 22;

function approxBlockEntryCountFromFileSize(fileSizeBytes: number): number {
    return Math.max(50_000, Math.floor(fileSizeBytes / APPROX_BYTES_PER_BLOCK_ENTRY));
}

/** Pass 1 UI range: 8–15%. */
function percentForMinYScanProgress(processed: number, approxTotal: number): number {
    const t = Math.max(approxTotal, processed, 1);
    const frac = Math.min(1, processed / t);
    return 8 + Math.floor(7 * frac);
}

/**
 * Pass 2: 16–61% using same curve as syntheticBlockIndexPercent but shifted/scaled.
 */
function percentForFillPassProgress(processed: number): number {
    const inner = syntheticBlockIndexPercent(processed);
    const lo = 18;
    const hi = 62;
    const spanOut = 61 - 16;
    const norm = Math.min(1, Math.max(0, (inner - lo) / (hi - lo)));
    return 16 + Math.floor(norm * spanOut);
}

function encodeBlocks(blocks: number[]): string {
    const raw = Buffer.alloc(CHUNK_VOLUME * 4);
    for (let i = 0; i < CHUNK_VOLUME; i++) {
        raw.writeUInt32LE((blocks[i] ?? 0) >>> 0, i * 4);
    }
    return gzipSync(raw).toString("base64");
}

function placeBlockInChunkBuilders(
    chunks: Record<string, OptimizedMapChunkBuilder>,
    wx: number,
    rawY: number,
    wz: number,
    blockId: number,
    yOffset: number,
): void {
    const y = rawY + yOffset;
    const chunkX = Math.floor(wx / CHUNK_SIZE);
    const chunkZ = Math.floor(wz / CHUNK_SIZE);
    const localX = wx - chunkX * CHUNK_SIZE;
    const localZ = wz - chunkZ * CHUNK_SIZE;
    const blockIndex = y * CHUNK_AREA + localZ * CHUNK_SIZE + localX;

    if (localX < 0 || localX >= CHUNK_SIZE || localZ < 0 || localZ >= CHUNK_SIZE) {
        return;
    }
    if (blockIndex < 0 || blockIndex >= CHUNK_VOLUME) {
        return;
    }

    const chunkKey = `${chunkX},${chunkZ}`;
    let chunk = chunks[chunkKey];
    if (!chunk) {
        chunk = {
            x: chunkX,
            z: chunkZ,
            blocks: Array(CHUNK_VOLUME).fill(0),
        };
        chunks[chunkKey] = chunk;
    }

    chunk.blocks[blockIndex] = blockId;
}

function syntheticBlockIndexPercent(processed: number): number {
    return Math.min(62, 18 + 44 * (1 - Math.exp(-processed / 1_250_000)));
}

async function loadBlockTypesFromMapJsonStream(fullPath: string): Promise<RawBlockType[]> {
    const pairs: { key: number; value: RawBlockType }[] = [];
    await new Promise<void>((resolve, reject) => {
        const pipeline = chain([
            createReadStream(fullPath, { encoding: "utf8" }),
            parser(),
            pick({ filter: "blockTypes" }),
            streamArray(),
        ]);
        pipeline.on("data", (data: { key: number; value: RawBlockType }) => {
            pairs.push({ key: data.key, value: data.value });
        });
        pipeline.on("end", resolve);
        pipeline.on("error", reject);
    });
    pairs.sort((a, b) => a.key - b.key);
    return pairs.map(p => p.value);
}

async function scanMinYFromBlocksStream(
    fullPath: string,
    opts: { onProgress?: MapLoadProgressCallback; approxTotal: number },
): Promise<number> {
    let minY = Infinity;
    let processed = 0;
    const reportEvery = 55_000;
    const t0 = Date.now();
    let lastDiagAt = t0;
    let lastDiagProcessed = 0;

    await new Promise<void>((resolve, reject) => {
        const pipeline = chain([
            createReadStream(fullPath, { encoding: "utf8" }),
            parser(),
            pick({ filter: "blocks" }),
            streamObject(),
        ]);
        pipeline.on("data", (data: { key: string; value: unknown }) => {
            if (typeof data.value !== "number") {
                return;
            }
            const parts = data.key.split(",");
            const rawY = Number(parts[1]);
            if (Number.isFinite(rawY) && rawY < minY) {
                minY = rawY;
            }
            processed++;
            if (opts.onProgress && processed % reportEvery === 0) {
                const pct = percentForMinYScanProgress(processed, opts.approxTotal);
                const elapsedSec = (Date.now() - t0) / 1000;
                const rate = Math.round(processed / Math.max(0.05, elapsedSec));
                void Promise.resolve(
                    opts.onProgress({
                        phase: "Streaming: scanning lowest Y (pass 1/2)",
                        percent: pct,
                        detail: `${processed.toLocaleString()} entries · ~${rate.toLocaleString()}/s`,
                    }),
                );
            }
            if (mapLoadDiagEnabled() && processed > 0 && processed % 500_000 === 0) {
                const now = Date.now();
                const slice = processed - lastDiagProcessed;
                const dt = (now - lastDiagAt) / 1000;
                streamDiagLog.info(
                    `[VOXEL_MAP_LOAD_DIAG] minY pass: ${processed.toLocaleString()} keys total · ${Math.round(slice / Math.max(0.001, dt))} keys/s (last 500k)`,
                );
                lastDiagAt = now;
                lastDiagProcessed = processed;
            }
        });
        pipeline.on("end", resolve);
        pipeline.on("error", reject);
    });

    if (mapLoadDiagEnabled()) {
        const elapsedSec = (Date.now() - t0) / 1000;
        streamDiagLog.info(
            `[VOXEL_MAP_LOAD_DIAG] minY pass done: ${processed.toLocaleString()} keys in ${elapsedSec.toFixed(1)}s · minY=${Number.isFinite(minY) ? minY : "n/a"}`,
        );
    }

    return minY;
}

async function fillChunksFromBlocksStream(
    fullPath: string,
    chunks: Record<string, OptimizedMapChunkBuilder>,
    yOffset: number,
    onProgress?: MapLoadProgressCallback,
): Promise<number> {
    let processedBlocks = 0;
    const blockReportEvery = 55_000;
    const t0 = Date.now();
    let lastDiagAt = t0;
    let lastDiagProcessed = 0;

    await new Promise<void>((resolve, reject) => {
        const pipeline = chain([
            createReadStream(fullPath, { encoding: "utf8" }),
            parser(),
            pick({ filter: "blocks" }),
            streamObject(),
        ]);
        pipeline.on("data", (data: { key: string; value: unknown }) => {
            if (typeof data.value !== "number") {
                return;
            }
            const blockId = data.value;
            const [x, rawY, z] = data.key.split(",").map(Number);
            if (!Number.isFinite(x) || !Number.isFinite(rawY) || !Number.isFinite(z)) {
                return;
            }
            placeBlockInChunkBuilders(chunks, x, rawY, z, blockId, yOffset);
            processedBlocks++;
            if (onProgress && processedBlocks % blockReportEvery === 0) {
                const pct = percentForFillPassProgress(processedBlocks);
                const elapsedSec = (Date.now() - t0) / 1000;
                const rate = Math.round(processedBlocks / Math.max(0.05, elapsedSec));
                void Promise.resolve(
                    onProgress({
                        phase: "Streaming: indexing blocks (pass 2/2)",
                        percent: pct,
                        detail: `${processedBlocks.toLocaleString()} entries · ~${rate.toLocaleString()}/s`,
                    }),
                );
            }
            if (mapLoadDiagEnabled() && processedBlocks > 0 && processedBlocks % 500_000 === 0) {
                const now = Date.now();
                const slice = processedBlocks - lastDiagProcessed;
                const dt = (now - lastDiagAt) / 1000;
                streamDiagLog.info(
                    `[VOXEL_MAP_LOAD_DIAG] index pass: ${processedBlocks.toLocaleString()} keys · ${Math.round(slice / Math.max(0.001, dt))} keys/s (last 500k)`,
                );
                lastDiagAt = now;
                lastDiagProcessed = processedBlocks;
            }
        });
        pipeline.on("end", resolve);
        pipeline.on("error", reject);
    });

    if (mapLoadDiagEnabled()) {
        const elapsedSec = (Date.now() - t0) / 1000;
        streamDiagLog.info(
            `[VOXEL_MAP_LOAD_DIAG] index pass done: ${processedBlocks.toLocaleString()} keys in ${elapsedSec.toFixed(1)}s`,
        );
    }

    return processedBlocks;
}

async function compressChunkBuildersToOptimized(
    blockTypes: RawBlockType[],
    chunks: Record<string, OptimizedMapChunkBuilder>,
    onProgress?: MapLoadProgressCallback,
): Promise<OptimizedMap> {
    const chunkValues = Object.values(chunks).sort((a, b) => a.x - b.x || a.z - b.z);
    const chunkList: OptimizedMap["chunks"] = [];
    const nc = chunkValues.length;
    const compressStride = Math.max(1, Math.floor(nc / 40));

    for (let i = 0; i < nc; i++) {
        const ch = chunkValues[i]!;
        chunkList.push({
            x: ch.x,
            z: ch.z,
            blocks: encodeBlocks(ch.blocks),
        });
        if (onProgress && (i % compressStride === 0 || i === nc - 1)) {
            const pct = 63 + Math.floor(((i + 1) / Math.max(1, nc)) * 10);
            await Promise.resolve(
                onProgress({
                    phase: "Compressing chunk columns",
                    percent: Math.min(73, pct),
                    detail: `${i + 1} / ${nc} chunks`,
                }),
            );
        }
    }

    return {
        version: 3,
        blockTypes,
        chunks: chunkList,
    };
}

/**
 * Build optimized map from a huge `map.json`-style file without `JSON.parse` of the full `blocks` object.
 * Reads the file twice over `blocks` (min-Y scan + placement) unless `VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN=1`,
 * plus once for `blockTypes`.
 */
export async function createOptimizedMapFromStreamingRawMapJson(
    fullPath: string,
    onProgress?: MapLoadProgressCallback,
): Promise<OptimizedMap> {
    const fileLabel = fullPath.split(/[/\\]/).pop() ?? fullPath;
    const fileSizeBytes = statSync(fullPath).size;
    const approxBlockEntries = approxBlockEntryCountFromFileSize(fileSizeBytes);

    if (onProgress) {
        await Promise.resolve(
            onProgress({
                phase: "Streaming: reading block types",
                percent: 2,
                detail: `${fileLabel} · ${(fileSizeBytes / (1024 * 1024)).toFixed(1)} MiB`,
            }),
        );
    }

    const blockTypes = await loadBlockTypesFromMapJsonStream(fullPath);
    if (blockTypes.length === 0) {
        throw new Error("Map JSON has no blockTypes array");
    }

    let minY: number;
    let yOffset: number;

    if (shouldSkipMinYScanPass()) {
        if (onProgress) {
            await Promise.resolve(
                onProgress({
                    phase: "Streaming: skipping min-Y scan (assume Y ≥ 0)",
                    percent: 14,
                    detail: "VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN",
                }),
            );
        }
        if (mapLoadDiagEnabled()) {
            streamDiagLog.info(
                "[VOXEL_MAP_LOAD_DIAG] Skipping min-Y pass (VOXEL_STREAM_MAP_SKIP_MIN_Y_SCAN); yOffset=0",
            );
        }
        minY = 0;
        yOffset = 0;
    }
    else {
        if (onProgress) {
            await Promise.resolve(
                onProgress({
                    phase: "Streaming: scanning lowest Y (pass 1/2)",
                    percent: 8,
                    detail: `~${approxBlockEntries.toLocaleString()} entries (estimate)`,
                }),
            );
        }

        minY = await scanMinYFromBlocksStream(fullPath, { onProgress, approxTotal: approxBlockEntries });
        yOffset = Number.isFinite(minY) && minY < 0 ? -minY : 0;
        if (yOffset !== 0) {
            streamDiagLog.info(`Remapping Y by +${yOffset} (lowest Y in map was ${minY})`);
        }
    }

    if (onProgress) {
        await Promise.resolve(
            onProgress({
                phase: "Streaming: indexing blocks (pass 2/2)",
                percent: 16,
                detail: yOffset ? `Y offset +${yOffset}` : "Reading blocks again…",
            }),
        );
    }

    const chunks: Record<string, OptimizedMapChunkBuilder> = {};
    await fillChunksFromBlocksStream(fullPath, chunks, yOffset, onProgress);

    if (onProgress) {
        await Promise.resolve(onProgress({ phase: "Building optimized chunks", percent: 63, detail: "" }));
    }

    return compressChunkBuildersToOptimized(blockTypes, chunks, onProgress);
}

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
