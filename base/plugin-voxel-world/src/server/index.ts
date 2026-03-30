import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { gunzipSync, gzipSync } from "zlib";
import { ServerPlugin, ServerRuntime } from "@hytopia.com/neo-core/server";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import { isOptimizedMapV3, readOptimizedMapSidecarFromDisk, type OptimizedMap } from "./mapJsonStreaming.js";
import {
    forEachOptimizedBinChunk,
    readOptimizedBinHeaderInfo,
    writeOptimizedMapBinaryFile,
    type OptimizedBinHeaderInfo,
} from "./optimizedMapBinary.js";
import {
    createSeedTerrainRuntime,
    fillVoxelChunkFromSeedTerrain,
    mergeExtraBlockTypes,
    type SeedMapBlockType,
    type SeedTerrainRuntime,
} from "./seedTerrainGenerator.js";
import {
    BlockType,
    VoxelWorldState,
    VOXEL_WORLD_CHUNKS_BATCH_MESSAGE,
    VOXEL_WORLD_CHUNKS_DONE_MESSAGE,
    VOXEL_WORLD_BLOCK_UPDATES_MESSAGE,
    VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE,
    VOXEL_WORLD_SUBSCRIBE_CHUNKS_MESSAGE,
} from "../shared/VoxelWorldState";
import { CHUNK_AREA, CHUNK_SIZE, CHUNK_VOLUME, VoxelWorld } from "../types/VoxelWorldServerResources";

const logger = new Logger("VoxelWorld");

const yieldEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

const MAP_PATH = "assets/map.json";
const OPTIMIZED_MAP_PATH = "assets/__generated/voxel-world/map.optimized.json";

function projectRootDir(): string {
    const r = process.env.HYTOPIA_PROJECT_ROOT?.trim();
    return r ? path.resolve(r) : process.cwd();
}

function readStreamCenterChunkCoords(): { x: number; z: number } {
    return {
        x: Number.parseInt(process.env.VOXEL_STREAM_CENTER_CHUNK_X ?? "0", 10) || 0,
        z: Number.parseInt(process.env.VOXEL_STREAM_CENTER_CHUNK_Z ?? "0", 10) || 0,
    };
}

function chunkWithinStreamRadius(
    chunkX: number,
    chunkZ: number,
    centerChunkX: number,
    centerChunkZ: number,
    radiusChunks: number,
): boolean {
    return Math.max(Math.abs(chunkX - centerChunkX), Math.abs(chunkZ - centerChunkZ)) <= radiusChunks;
}

/** When chunk count exceeds this, order sends center-out (same total work; clients paint nearby terrain sooner). */
function largeMapBroadcastThreshold(): number {
    const v = Number.parseInt(process.env.VOXEL_NEAR_FIRST_BROADCAST_THRESHOLD ?? "2200", 10);
    return Number.isFinite(v) && v > 0 ? v : 2200;
}

function nearFirstBroadcastRadiusChunks(): number {
    const v = Number.parseInt(process.env.VOXEL_NEAR_FIRST_RADIUS_CHUNKS ?? "40", 10);
    return Number.isFinite(v) && v >= 8 ? Math.min(96, v) : 40;
}

function nearFirstChunkBroadcastOrder<T extends { x: number; z: number }>(
    chunks: T[],
    centerX: number,
    centerZ: number,
    radiusChunks: number,
): T[] {
    const near = chunks.filter(ch => chunkWithinStreamRadius(ch.x, ch.z, centerX, centerZ, radiusChunks));
    const nearSet = new Set(near.map(ch => `${ch.x},${ch.z}`));
    const far = chunks.filter(ch => !nearSet.has(`${ch.x},${ch.z}`));
    return [...near, ...far];
}

type ClientSendLike = { send(type: string, data: unknown): void };

const DEFER_MAP_LOAD = process.env.VOXEL_DEFER_MAP_LOAD === "1" || process.env.VOXEL_DEFER_MAP_LOAD === "true";
const BLOCKTYPES_FALLBACK_PATH = process.env.VOXEL_BLOCKTYPES_SOURCE ?? MAP_PATH;

type RawBlockType = {
    id: number;
    name: string;
    textureUri: string;
    isMultiTexture?: boolean;
    transparent?: boolean;
    isLiquid?: boolean;
};

type RawMap = {
    blockTypes: RawBlockType[];
    blocks: Record<string, number>;
};

/** In-memory JSON sidecar or raw map conversion; or binary sidecar on disk (multi-GB safe). */
type LoadedVoxelMap =
    | { kind: "memory"; map: OptimizedMap }
    | { kind: "bin"; binPath: string; header: OptimizedBinHeaderInfo };

type OptimizedMapChunkBuilder = {
    x: number;
    z: number;
    blocks: number[];
};

/** Emitted during `loadFromAssetsRelativePath` so clients can show load progress (`percent` is 0–100). */
export type VoxelMapLoadProgress = {
    phase: string;
    percent: number;
    detail?: string;
};

export type VoxelMapLoadProgressCallback = (progress: VoxelMapLoadProgress) => void | Promise<void>;

export type VoxelWorldMapLoader = {
    loadFromAssetsRelativePath(
        relativePath: string,
        onProgress?: VoxelMapLoadProgressCallback,
    ): Promise<void>;
};

/** Approximate 0–100 while block count is unknown (rises quickly then levels off toward 62). */
function syntheticBlockIndexPercent(processed: number): number {
    return Math.min(62, 18 + 44 * (1 - Math.exp(-processed / 1_250_000)));
}

function encodeBlocks(blocks: number[]): string {
    const raw = Buffer.alloc(CHUNK_VOLUME * 4);
    for (let i = 0; i < CHUNK_VOLUME; i++) {
        raw.writeUInt32LE((blocks[i] ?? 0) >>> 0, i * 4);
    }
    return gzipSync(raw).toString("base64");
}

function decodeBlocks(encodedBlocks: string): number[] {
    try {
        const compressed = Buffer.from(encodedBlocks, "base64");
        const raw = gunzipSync(compressed);
        const blocks = Array(CHUNK_VOLUME).fill(0);
        const maxBlocks = Math.min(CHUNK_VOLUME, Math.floor(raw.length / 4));
        for (let i = 0; i < maxBlocks; i++) {
            blocks[i] = raw.readUInt32LE(i * 4);
        }
        return blocks;
    } catch {
        logger.warn("Failed to decode optimized chunk blocks; skipping chunk data");
        return Array(CHUNK_VOLUME).fill(0);
    }
}

async function createOptimizedMap(
    rawMap: RawMap,
    onProgress?: VoxelMapLoadProgressCallback,
): Promise<OptimizedMap> {
    let minY = Infinity;
    for (const coord of Object.keys(rawMap.blocks)) {
        const y = Number(coord.split(",")[1]);
        if (Number.isFinite(y) && y < minY) {
            minY = y;
        }
    }

    const yOffset = Number.isFinite(minY) && minY < 0 ? -minY : 0;
    if (yOffset !== 0) {
        logger.info(`Remapping Y levels by +${yOffset} (lowest Y was ${minY})`);
    }

    const chunks: Record<string, OptimizedMapChunkBuilder> = {};
    let processedBlocks = 0;
    const blockReportEvery = 55_000;

    for (const [coord, blockId] of Object.entries(rawMap.blocks)) {
        if (typeof blockId !== "number") {
            continue;
        }

        const [x, rawY, z] = coord.split(",").map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(rawY) || !Number.isFinite(z)) {
            continue;
        }

        const y = rawY + yOffset;
        const chunkX = Math.floor(x / CHUNK_SIZE);
        const chunkZ = Math.floor(z / CHUNK_SIZE);
        const localX = x - chunkX * CHUNK_SIZE;
        const localZ = z - chunkZ * CHUNK_SIZE;
        const blockIndex = y * CHUNK_AREA + localZ * CHUNK_SIZE + localX;

        if (localX < 0 || localX >= CHUNK_SIZE || localZ < 0 || localZ >= CHUNK_SIZE) {
            continue;
        }
        if (blockIndex < 0 || blockIndex >= CHUNK_VOLUME) {
            continue;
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
        processedBlocks++;
        if (onProgress && processedBlocks % blockReportEvery === 0) {
            await Promise.resolve(
                onProgress({
                    phase: "Indexing blocks into chunks",
                    percent: syntheticBlockIndexPercent(processedBlocks),
                    detail: `${processedBlocks.toLocaleString()} entries`,
                }),
            );
        }
    }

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
        blockTypes: rawMap.blockTypes,
        chunks: chunkList,
    };
}

function readRawMapFromDisk(relativeToCwd: string): RawMap {
    const full = path.join(projectRootDir(), relativeToCwd);
    const rawMapStr = readFileSync(full, "utf8");
    return JSON.parse(rawMapStr) as RawMap;
}

async function getOptimizedMap(): Promise<LoadedVoxelMap> {
    const optimizedFull = path.join(projectRootDir(), OPTIMIZED_MAP_PATH);
    const binFull = optimizedFull.replace(/\.optimized\.json$/i, ".optimized.bin");

    if (existsSync(binFull)) {
        try {
            const header = await readOptimizedBinHeaderInfo(binFull);
            logger.info(`Loaded optimized voxel map (binary) from ${binFull}`);
            return { kind: "bin", binPath: binFull, header };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(`Binary optimized map unreadable (${binFull}): ${msg} — trying JSON…`);
        }
    }

    if (existsSync(optimizedFull)) {
        const optimizedMapStr = readFileSync(optimizedFull, "utf8");
        const optimizedMap = JSON.parse(optimizedMapStr) as unknown;
        if (isOptimizedMapV3(optimizedMap)) {
            logger.info(`Loaded optimized voxel map from ${optimizedFull}`);
            return { kind: "memory", map: optimizedMap };
        }

        logger.info(`Optimized map format is outdated; regenerating ${optimizedFull}`);
    }

    const rawMap = readRawMapFromDisk(MAP_PATH);
    const optimizedMap = await createOptimizedMap(rawMap);
    mkdirSync(path.dirname(optimizedFull), { recursive: true });
    writeFileSync(optimizedFull, JSON.stringify(optimizedMap));
    try {
        const decodedChunks = optimizedMap.chunks.map(ch => ({
            x: ch.x,
            z: ch.z,
            blocks: decodeBlocks(ch.blocks),
        }));
        await writeOptimizedMapBinaryFile(
            binFull,
            {
                blockTypes: optimizedMap.blockTypes,
                thinProcedural: optimizedMap.thinProcedural,
                chunks: decodedChunks,
                chunkVolume: CHUNK_VOLUME,
            },
            undefined,
        );
        logger.info(`Wrote binary optimized map to ${binFull}`);
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.warn(`Could not write ${binFull}: ${msg}`);
    }
    logger.info(`Created optimized voxel map at ${optimizedFull}`);
    return { kind: "memory", map: optimizedMap };
}

async function optimizedMapFromRawPath(
    relativeToCwd: string,
    onProgress?: VoxelMapLoadProgressCallback,
): Promise<LoadedVoxelMap> {
    const full = path.join(projectRootDir(), relativeToCwd);
    const fileLabel = path.basename(full);
    if (onProgress) {
        await Promise.resolve(onProgress({ phase: "Reading map file from disk", percent: 1, detail: fileLabel }));
    }

    const binSidecarPath = full.replace(/\.json$/i, ".optimized.bin");
    if (existsSync(binSidecarPath)) {
        if (onProgress) {
            await Promise.resolve(
                onProgress({
                    phase: "Loading pre-built optimized map (binary)",
                    percent: 6,
                    detail: path.basename(binSidecarPath),
                }),
            );
        }
        try {
            const header = await readOptimizedBinHeaderInfo(binSidecarPath);
            return { kind: "bin", binPath: binSidecarPath, header };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(`Binary optimized sidecar failed (${binSidecarPath}): ${msg} — trying JSON sidecar…`);
        }
    }

    const sidecarPath = full.replace(/\.json$/i, ".optimized.json");
    if (existsSync(sidecarPath)) {
        if (onProgress) {
            await Promise.resolve(
                onProgress({
                    phase: "Loading pre-built optimized map (JSON)",
                    percent: 8,
                    detail: path.basename(sidecarPath),
                }),
            );
        }
        try {
            const map = readOptimizedMapSidecarFromDisk(sidecarPath);
            return { kind: "memory", map };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(`Optimized sidecar failed (${sidecarPath}), falling back to raw JSON: ${msg}`);
        }
    }

    const rawMapStr = readFileSync(full, "utf8");
    const mb = rawMapStr.length / 1e6;
    if (onProgress) {
        await Promise.resolve(
            onProgress({
                phase: "Parsing JSON (large maps: minutes, bar may pause here)",
                percent: 5,
                detail: `${mb.toFixed(1)} MB`,
            }),
        );
    }
    const rawMap = JSON.parse(rawMapStr) as RawMap;
    if (onProgress) {
        await Promise.resolve(onProgress({ phase: "Building optimized chunks", percent: 17, detail: "" }));
    }
    const map = await createOptimizedMap(rawMap, onProgress);
    return { kind: "memory", map };
}

function buildSparsePairs(blocks: number[], maxIndexExclusive?: number): number[] {
    const pairs: number[] = [];
    let cap = Math.min(blocks.length, CHUNK_VOLUME);
    if (maxIndexExclusive !== undefined) {
        cap = Math.min(cap, Math.max(0, maxIndexExclusive));
    }
    for (let i = 0; i < cap; i++) {
        const id = blocks[i];
        if (id !== 0) {
            pairs.push(i, id);
        }
    }
    return pairs;
}

function buildVoxelChunkWirePayload(chunk: {
    x: number;
    z: number;
    blocks: number[];
    highestEverBlockY: number;
    lowestEverBlockY: number;
}) {
    const hi = chunk.highestEverBlockY;
    const maxScan =
        hi >= 0 && hi < 64 ? Math.min(CHUNK_VOLUME, (hi + 1) * CHUNK_AREA) : CHUNK_VOLUME;
    return {
        x: chunk.x,
        z: chunk.z,
        blocks: buildSparsePairs(chunk.blocks, maxScan),
        highestEverBlockY: chunk.highestEverBlockY,
        lowestEverBlockY: chunk.lowestEverBlockY,
    };
}

type VoxelChunkWirePayload = ReturnType<typeof buildVoxelChunkWirePayload>;

/** Chunks per `voxel-world:chunks-batch` message. Override with VOXEL_CHUNK_NET_BATCH (1–80). */
function chunkNetBatchSizeForSend(): number {
    const raw = process.env.VOXEL_CHUNK_NET_BATCH;
    const v = raw === undefined || raw === "" ? 48 : Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v < 1) {
        return 48;
    }
    return Math.min(80, Math.floor(v));
}

/**
 * Max total `blocks.length` (sparse indices + ids) per batch message. Override with VOXEL_CHUNK_NET_BATCH_MAX_BLOCK_NUMS.
 */
function chunkNetBatchMaxBlockNumbers(): number {
    const raw = process.env.VOXEL_CHUNK_NET_BATCH_MAX_BLOCK_NUMS;
    const v = raw === undefined || raw === "" ? 200_000 : Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v < 8192) {
        return 200_000;
    }
    return Math.min(512_000, Math.floor(v));
}

type ChunkForWire = {
    x: number;
    z: number;
    blocks: number[];
    highestEverBlockY: number;
    lowestEverBlockY: number;
};

/** Batched sends with count + sparse-size caps; copies batch arrays before send. */
function sendChunkWireBatchesToClient(sender: ClientSendLike, columnChunks: Iterable<ChunkForWire>): void {
    const bs = chunkNetBatchSizeForSend();
    const maxNums = chunkNetBatchMaxBlockNumbers();
    let batch: VoxelChunkWirePayload[] = [];
    let weight = 0;
    const flush = () => {
        if (batch.length === 0) {
            return;
        }
        sender.send(VOXEL_WORLD_CHUNKS_BATCH_MESSAGE, { chunks: batch.slice() });
        batch = [];
        weight = 0;
    };
    for (const chunk of columnChunks) {
        const payload = buildVoxelChunkWirePayload(chunk);
        const w = payload.blocks.length;
        if (batch.length > 0 && (batch.length >= bs || (weight + w > maxNums && weight > 0))) {
            flush();
        }
        batch.push(payload);
        weight += w;
        if (batch.length >= bs || weight > maxNums) {
            flush();
        }
    }
    flush();
}

function replaceBlockTypes(state: VoxelWorldState, map: Pick<OptimizedMap, "blockTypes">): void {
    const keys = [...state.blockTypes.keys()];
    for (const k of keys) {
        state.blockTypes.delete(k);
    }
    /** Map JSON often has `maps/blocks/…` for ores; atlas keys are `blocks/…` (see generateTextureAtlas). */
    const blockTypes = mergeExtraBlockTypes([...map.blockTypes]);
    for (const blockType of blockTypes) {
        const blockTypeSchema = new BlockType();
        blockTypeSchema.name = blockType.name;
        blockTypeSchema.textureUri = blockType.textureUri;
        blockTypeSchema.isMultiTexture = Boolean(blockType.isMultiTexture);
        blockTypeSchema.transparent = Boolean(blockType.transparent);
        blockTypeSchema.isLiquid = Boolean(blockType.isLiquid);
        state.blockTypes.set(blockType.id.toString(), blockTypeSchema);
    }
    logger.info(`Loaded ${state.blockTypes.size} block types`);
}

/** Water spreads when placed; lava and bulk map loads are excluded. */
function syncWaterFlowBlockIds(world: VoxelWorld, state: VoxelWorldState): void {
    world.waterFlowBlockIds.clear();
    for (const key of state.blockTypes.keys()) {
        const bt = state.blockTypes.get(key);
        if (!bt) {
            continue;
        }
        const id = Number(key);
        if (!Number.isFinite(id) || id <= 0) {
            continue;
        }
        const n = bt.name.toLowerCase();
        if (n.includes("lava")) {
            continue;
        }
        if (bt.isLiquid || n.includes("water")) {
            world.waterFlowBlockIds.add(id);
        }
    }
}

async function fillWorldFromOptimizedMap(
    world: VoxelWorld,
    map: OptimizedMap,
    onProgress?: VoxelMapLoadProgressCallback,
): Promise<void> {
    const n = map.chunks.length;
    if (n === 0) {
        logger.info("Skipping voxel bulk load (no baked chunks in map file)");
        return;
    }
    const stride = Math.max(1, Math.floor(n / 60));
    world.bulkUpdateDepth += 1;
    try {
        for (let ci = 0; ci < n; ci++) {
            const chunkData = map.chunks[ci]!;
            const decodedBlocks = decodeBlocks(chunkData.blocks);
            world.applyBulkDecodedChunk(chunkData.x, chunkData.z, decodedBlocks);
            if (onProgress && (ci % stride === 0 || ci === n - 1)) {
                const pct = 74 + Math.floor((ci / Math.max(1, n - 1)) * 16);
                await Promise.resolve(
                    onProgress({
                        phase: "Placing blocks in world",
                        percent: Math.min(90, pct),
                        detail: `${ci + 1} / ${n} chunks`,
                    }),
                );
            }
        }
    } finally {
        world.bulkUpdateDepth -= 1;
    }
    logger.info(`Loaded ${Object.keys(world.chunks).length} chunks into memory`);
}

async function fillWorldFromOptimizedBin(
    world: VoxelWorld,
    binPath: string,
    header: OptimizedBinHeaderInfo,
    onProgress?: VoxelMapLoadProgressCallback,
): Promise<void> {
    const n = header.chunkCount;
    if (n === 0) {
        logger.info("Skipping voxel bulk load (no baked chunks in binary map file)");
        return;
    }
    const stride = Math.max(1, Math.floor(n / 60));
    world.bulkUpdateDepth += 1;
    try {
        let ci = 0;
        await forEachOptimizedBinChunk(
            binPath,
            header,
            CHUNK_VOLUME,
            async (chunkX, chunkZ, blockIds) => {
                world.applyBulkDecodedChunk(chunkX, chunkZ, blockIds);
                if (onProgress && (ci % stride === 0 || ci === n - 1)) {
                    const pct = 74 + Math.floor((ci / Math.max(1, n - 1)) * 16);
                    await Promise.resolve(
                        onProgress({
                            phase: "Placing blocks in world (binary map)",
                            percent: Math.min(90, pct),
                            detail: `${ci + 1} / ${n} chunks`,
                        }),
                    );
                }
                ci++;
            },
        );
    } finally {
        world.bulkUpdateDepth -= 1;
    }
    logger.info(`Loaded ${Object.keys(world.chunks).length} chunks into memory (from ${binPath})`);
}

function normalizeAssetsMapRelativePath(input: string): string | null {
    const n = path.normalize(input).replaceAll("\\", "/").replace(/^\/+/, "");
    if (n.includes("..") || n.startsWith("..")) {
        return null;
    }
    if (n === "map.json") {
        return n;
    }
    if (n.startsWith("maps/") && n.endsWith(".json")) {
        const parts = n.split("/").filter(Boolean);
        if (parts.length === 2 && parts[0] === "maps") {
            return n;
        }
    }
    return null;
}

export default function PluginVoxelWorldServer() : ServerPlugin {
    return new ServerPlugin({
        id: "plugin-voxel-world",
        name: "Voxel World",
        version: "0.0.1",
        description: "Voxel world plugin",
        author: "Hytopia",
        dependencies: [],
        init: async (runtime: ServerRuntime) => {
            const state = new VoxelWorldState();
            const world = new VoxelWorld();
            let thinRuntime: SeedTerrainRuntime | null = null;

            const materializeThinChunkIfNeeded = (chunkX: number, chunkZ: number): ChunkForWire | null => {
                if (!thinRuntime) {
                    return null;
                }
                const existing = world.getChunk(chunkX, chunkZ);
                if (existing) {
                    return existing;
                }
                const flat = fillVoxelChunkFromSeedTerrain(thinRuntime, chunkX, chunkZ);
                for (let i = 0; i < flat.length; i++) {
                    if (flat[i] !== 0) {
                        world.applyBulkDecodedChunk(chunkX, chunkZ, flat);
                        return world.getChunk(chunkX, chunkZ) ?? null;
                    }
                }
                return null;
            };

            const listColumnChunksNear = (centerX: number, centerZ: number, r: number): ChunkForWire[] => {
                if (thinRuntime) {
                    const out: ChunkForWire[] = [];
                    for (let ix = centerX - r; ix <= centerX + r; ix++) {
                        for (let iz = centerZ - r; iz <= centerZ + r; iz++) {
                            if (!chunkWithinStreamRadius(ix, iz, centerX, centerZ, r)) {
                                continue;
                            }
                            const ch = materializeThinChunkIfNeeded(ix, iz);
                            if (ch) {
                                out.push(ch);
                            }
                        }
                    }
                    return out;
                }
                return Object.values(world.chunks).filter(ch =>
                    chunkWithinStreamRadius(ch.x, ch.z, centerX, centerZ, r),
                );
            };

            state.chunkStreamRadiusChunks = 0;
            state.chunkStreamingEnabled = false;

            if (DEFER_MAP_LOAD) {
                logger.info("VOXEL_DEFER_MAP_LOAD: starting with block types only (no terrain until a map is loaded)");
                const raw = readRawMapFromDisk(BLOCKTYPES_FALLBACK_PATH);
                const blockTypesOnly: OptimizedMap = {
                    version: 3,
                    blockTypes: raw.blockTypes,
                    chunks: [],
                };
                replaceBlockTypes(state, blockTypesOnly);
                syncWaterFlowBlockIds(world, state);
            }
            else {
                const loaded = await getOptimizedMap();
                if (loaded.kind === "memory") {
                    const map = loaded.map;
                    replaceBlockTypes(state, map);
                    syncWaterFlowBlockIds(world, state);
                    if (map.chunks.length === 0 && map.thinProcedural) {
                        thinRuntime = createSeedTerrainRuntime({
                            seed: map.thinProcedural.seed,
                            widthBlocks: map.thinProcedural.widthBlocks,
                            depthBlocks: map.thinProcedural.depthBlocks,
                            heightBlocks: map.thinProcedural.heightBlocks,
                            blockTypes: map.blockTypes as SeedMapBlockType[],
                        });
                        logger.info(
                            `Default map is thin procedural ${map.thinProcedural.widthBlocks}×${map.thinProcedural.depthBlocks}×${map.thinProcedural.heightBlocks} (columns on demand)`,
                        );
                    } else {
                        thinRuntime = null;
                    }
                    await fillWorldFromOptimizedMap(world, map);
                } else {
                    const h = loaded.header;
                    replaceBlockTypes(state, { blockTypes: h.blockTypes });
                    syncWaterFlowBlockIds(world, state);
                    if (h.chunkCount === 0 && h.thinProcedural) {
                        thinRuntime = createSeedTerrainRuntime({
                            seed: h.thinProcedural.seed,
                            widthBlocks: h.thinProcedural.widthBlocks,
                            depthBlocks: h.thinProcedural.depthBlocks,
                            heightBlocks: h.thinProcedural.heightBlocks,
                            blockTypes: h.blockTypes as SeedMapBlockType[],
                        });
                        logger.info(
                            `Default map is thin procedural ${h.thinProcedural.widthBlocks}×${h.thinProcedural.depthBlocks}×${h.thinProcedural.heightBlocks} (binary sidecar, columns on demand)`,
                        );
                    } else {
                        thinRuntime = null;
                    }
                    await fillWorldFromOptimizedBin(world, loaded.binPath, h);
                }
                world.drainPendingChanges();
            }

            type RoomLike = { broadcast(type: string, payload: unknown): void };
            let room: RoomLike | null = null;

            const broadcastFullWorld = async (onProgress?: VoxelMapLoadProgressCallback) => {
                if (!room) {
                    return;
                }
                const broadcastRoom = room;
                const center = readStreamCenterChunkCoords();
                let chunks: ChunkForWire[];
                if (thinRuntime) {
                    chunks = listColumnChunksNear(center.x, center.z, 28);
                } else {
                    const allChunks = Object.values(world.chunks);
                    const nearFirst =
                        allChunks.length >= largeMapBroadcastThreshold()
                        && process.env.VOXEL_DISABLE_NEAR_FIRST_CHUNK_ORDER !== "1"
                        && process.env.VOXEL_DISABLE_NEAR_FIRST_CHUNK_ORDER !== "true";
                    if (nearFirst) {
                        const r = nearFirstBroadcastRadiusChunks();
                        chunks = nearFirstChunkBroadcastOrder(allChunks, center.x, center.z, r);
                        const nearCount = allChunks.filter(ch =>
                            chunkWithinStreamRadius(ch.x, ch.z, center.x, center.z, r),
                        ).length;
                        logger.info(
                            `Large map: near-first chunk send (${nearCount} within r=${r}, then ${allChunks.length - nearCount} outer; total ${allChunks.length})`,
                        );
                    } else {
                        chunks = allChunks;
                    }
                }
                const n = chunks.length;
                const stride = n > 2000 ? Math.max(1, Math.floor(n / 160)) : Math.max(1, Math.floor(n / 24));
                let lastSendProgressMs = 0;
                const sendProgressMinMs = 180;
                if (onProgress && n > 0) {
                    lastSendProgressMs = Date.now();
                    await Promise.resolve(
                        onProgress({
                            phase: "Sending world to players",
                            percent: 90,
                            detail: `0 / ${n} chunks`,
                        }),
                    );
                }
                let batchSize = chunkNetBatchSizeForSend();
                let maxBlockNums = chunkNetBatchMaxBlockNumbers();
                if (n > 2500) {
                    batchSize = Math.min(80, Math.max(batchSize, 56));
                    maxBlockNums = Math.max(maxBlockNums, 320_000);
                }
                let pending: VoxelChunkWirePayload[] = [];
                let pendingBlockNums = 0;
                const flushBatch = async () => {
                    if (pending.length === 0) {
                        return;
                    }
                    broadcastRoom.broadcast(VOXEL_WORLD_CHUNKS_BATCH_MESSAGE, { chunks: pending.slice() });
                    pending = [];
                    pendingBlockNums = 0;
                    /** Large JSON broadcasts block the event loop; yield so WS pings / progress keep moving. */
                    await yieldEventLoop();
                };
                for (let i = 0; i < n; i++) {
                    const chunk = chunks[i]!;
                    const payload = buildVoxelChunkWirePayload(chunk);
                    /** Dense columns: sparse encoding is CPU-heavy — yield periodically so load doesn’t look frozen. */
                    const yieldEveryN = n > 4000 ? 8 : n > 1200 ? 4 : n > 400 ? 3 : 2;
                    if ((i + 1) % yieldEveryN === 0) {
                        await yieldEventLoop();
                    }
                    const w = payload.blocks.length;
                    const isLast = i === n - 1;
                    if (
                        pending.length > 0
                        && (pending.length >= batchSize
                            || (pendingBlockNums + w > maxBlockNums && pendingBlockNums > 0))
                    ) {
                        await flushBatch();
                    }
                    pending.push(payload);
                    pendingBlockNums += w;
                    if (pending.length >= batchSize || pendingBlockNums > maxBlockNums || isLast) {
                        await flushBatch();
                    }
                    const now = Date.now();
                    const shouldReportProgress =
                        onProgress
                        && (isLast
                            || i % stride === 0
                            || now - lastSendProgressMs >= sendProgressMinMs);
                    if (shouldReportProgress) {
                        lastSendProgressMs = now;
                        const pct = 91 + Math.floor((i / Math.max(1, n - 1)) * 8);
                        await Promise.resolve(
                            onProgress({
                                phase: "Sending world to players",
                                percent: Math.min(99, pct),
                                detail: `${i + 1} / ${n} chunks (encoding + network; can be slow per chunk)`,
                            }),
                        );
                    }
                }
                broadcastRoom.broadcast(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: n });
                if (onProgress) {
                    await Promise.resolve(onProgress({ phase: "Done", percent: 100, detail: "" }));
                }
            };

            const mapLoader: VoxelWorldMapLoader = {
                async loadFromAssetsRelativePath(relativePath: string, onProgress?: VoxelMapLoadProgressCallback) {
                    const safe = normalizeAssetsMapRelativePath(relativePath);
                    if (!safe) {
                        logger.warn(`Rejected map path: ${relativePath}`);
                        return;
                    }
                    const diskPath = path.join(projectRootDir(), "assets", safe);
                    if (!existsSync(diskPath)) {
                        logger.warn(`Map file not found: ${diskPath}`);
                        return;
                    }

                    const loaded = await optimizedMapFromRawPath(path.join("assets", safe), onProgress);
                    if (onProgress) {
                        await Promise.resolve(onProgress({ phase: "Applying block types", percent: 75, detail: "" }));
                    }
                    if (loaded.kind === "memory") {
                        const optimized = loaded.map;
                        replaceBlockTypes(state, optimized);
                        syncWaterFlowBlockIds(world, state);
                        world.clearAllChunks();
                        thinRuntime = null;
                        if (room) {
                            room.broadcast(VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE, {});
                        }
                        if (optimized.chunks.length === 0 && optimized.thinProcedural) {
                            thinRuntime = createSeedTerrainRuntime({
                                seed: optimized.thinProcedural.seed,
                                widthBlocks: optimized.thinProcedural.widthBlocks,
                                depthBlocks: optimized.thinProcedural.depthBlocks,
                                heightBlocks: optimized.thinProcedural.heightBlocks,
                                blockTypes: optimized.blockTypes as SeedMapBlockType[],
                            });
                            logger.info(
                                `Thin procedural terrain ${optimized.thinProcedural.widthBlocks}×${optimized.thinProcedural.depthBlocks}×${optimized.thinProcedural.heightBlocks} (seed) — columns materialize on demand`,
                            );
                            if (onProgress) {
                                await Promise.resolve(
                                    onProgress({
                                        phase: "Procedural terrain ready",
                                        percent: 88,
                                        detail: "No full-world bake — streaming from seed",
                                    }),
                                );
                            }
                        } else {
                            await fillWorldFromOptimizedMap(world, optimized, onProgress);
                        }
                    } else {
                        const h = loaded.header;
                        replaceBlockTypes(state, { blockTypes: h.blockTypes });
                        syncWaterFlowBlockIds(world, state);
                        world.clearAllChunks();
                        thinRuntime = null;
                        if (room) {
                            room.broadcast(VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE, {});
                        }
                        if (h.chunkCount === 0 && h.thinProcedural) {
                            thinRuntime = createSeedTerrainRuntime({
                                seed: h.thinProcedural.seed,
                                widthBlocks: h.thinProcedural.widthBlocks,
                                depthBlocks: h.thinProcedural.depthBlocks,
                                heightBlocks: h.thinProcedural.heightBlocks,
                                blockTypes: h.blockTypes as SeedMapBlockType[],
                            });
                            logger.info(
                                `Thin procedural terrain ${h.thinProcedural.widthBlocks}×${h.thinProcedural.depthBlocks}×${h.thinProcedural.heightBlocks} (binary sidecar) — columns materialize on demand`,
                            );
                            if (onProgress) {
                                await Promise.resolve(
                                    onProgress({
                                        phase: "Procedural terrain ready",
                                        percent: 88,
                                        detail: "No full-world bake — streaming from seed",
                                    }),
                                );
                            }
                        } else {
                            await fillWorldFromOptimizedBin(world, loaded.binPath, h, onProgress);
                        }
                    }
                    world.drainPendingChanges();
                    state.mapEpoch += 1;
                    await broadcastFullWorld(onProgress);
                    logger.info(`Loaded voxel map from assets/${safe} (mapEpoch=${state.mapEpoch})`);
                },
            };

            runtime.addInterface("voxel-world-map-loader", mapLoader);

            runtime.onClientJoin((client, _auth, joinedRoom) => {
                room = joinedRoom as RoomLike;

                const center = readStreamCenterChunkCoords();
                let joinChunks: ChunkForWire[];
                if (thinRuntime) {
                    joinChunks = listColumnChunksNear(center.x, center.z, 28);
                } else {
                    const allJoin = Object.values(world.chunks);
                    const nearFirst =
                        allJoin.length >= largeMapBroadcastThreshold()
                        && process.env.VOXEL_DISABLE_NEAR_FIRST_CHUNK_ORDER !== "1"
                        && process.env.VOXEL_DISABLE_NEAR_FIRST_CHUNK_ORDER !== "true";
                    joinChunks = nearFirst
                        ? nearFirstChunkBroadcastOrder(allJoin, center.x, center.z, nearFirstBroadcastRadiusChunks())
                        : allJoin;
                }
                const sender = client as unknown as ClientSendLike;
                sendChunkWireBatchesToClient(sender, joinChunks);
                sender.send(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: joinChunks.length });
            });

            runtime.onMessage(VOXEL_WORLD_SUBSCRIBE_CHUNKS_MESSAGE, (client, payload, _joinedRoom) => {
                if (!state.chunkStreamingEnabled) {
                    return;
                }
                const sender = client as unknown as ClientSendLike;
                const p = payload as {
                    centerChunkX?: unknown;
                    centerChunkZ?: unknown;
                    radius?: unknown;
                };
                const cx = Math.trunc(Number(p.centerChunkX));
                const cz = Math.trunc(Number(p.centerChunkZ));
                if (!Number.isFinite(cx) || !Number.isFinite(cz)) {
                    return;
                }
                let reqR = Math.trunc(Number(p.radius));
                if (!Number.isFinite(reqR)) {
                    reqR = state.chunkStreamRadiusChunks > 0 ? state.chunkStreamRadiusChunks : 32;
                }
                reqR = Math.min(96, Math.max(4, reqR));
                const cap = state.chunkStreamRadiusChunks > 0 ? state.chunkStreamRadiusChunks : 96;
                const effR = Math.min(reqR, cap);

                const inRadius = listColumnChunksNear(cx, cz, effR);
                sendChunkWireBatchesToClient(sender, inRadius);
                sender.send(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: inRadius.length });
            });

            runtime.addSystem("POST_UPDATE", () => {
                const changes = world.drainPendingChanges();
                if (changes.length === 0 || !room) return;
                room.broadcast(VOXEL_WORLD_BLOCK_UPDATES_MESSAGE, changes);
            });

            runtime.addInterface("voxel-world", world);
            return state;
        },
    });
}
