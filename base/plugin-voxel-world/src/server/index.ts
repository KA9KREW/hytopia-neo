import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import path from "path";
import { gunzipSync, gzipSync } from "zlib";
import { ServerPlugin, ServerRuntime } from "@hytopia.com/neo-core/server";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import {
    createOptimizedMapFromStreamingRawMapJson,
    isOptimizedMapV3,
    readOptimizedMapSidecarFromDisk,
    shouldStreamParseRawMapJson,
} from "./mapJsonStreaming.js";
import {
    createSeedTerrainRuntime,
    fillVoxelChunkFromSeedTerrain,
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
const MAP_PATH = "assets/map.json";
const OPTIMIZED_MAP_PATH = "assets/__generated/voxel-world/map.optimized.json";

function parseServerChunkStreamRadiusChunks(): number {
    const raw = process.env.VOXEL_STREAM_CHUNK_RADIUS;
    if (raw === undefined || raw === "") {
        return 0;
    }
    const v = Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v <= 0) {
        return 0;
    }
    return Math.min(96, v);
}

function readStreamCenterChunkCoords(): { x: number; z: number } {
    return {
        x: Number.parseInt(process.env.VOXEL_STREAM_CENTER_CHUNK_X ?? "0", 10) || 0,
        z: Number.parseInt(process.env.VOXEL_STREAM_CENTER_CHUNK_Z ?? "0", 10) || 0,
    };
}

/**
 * When chunk streaming is on, first send only a Chebyshev-radius bubble around
 * `readStreamCenterChunkCoords()` (set to player spawn chunk: e.g. floor(spawnX/16)).
 * Remaining columns load via `voxel-world:subscribe-chunks` from the client camera.
 *
 * - Unset env: `min(streamRadiusChunks, 10)` (≈21² columns).
 * - Set `VOXEL_INITIAL_BROADCAST_CHUNK_RADIUS` to a positive number: `min(streamRadiusChunks, value)`.
 * - Set to `0` or `full`: use full `streamRadiusChunks` (legacy “send entire window” on load).
 */
function effectiveInitialBroadcastRadiusChunks(streamRadiusChunks: number): number {
    if (streamRadiusChunks <= 0) {
        return 0;
    }
    const raw = process.env.VOXEL_INITIAL_BROADCAST_CHUNK_RADIUS?.trim().toLowerCase() ?? "";
    if (raw === "" || raw === "default") {
        return Math.min(streamRadiusChunks, 10);
    }
    if (raw === "0" || raw === "full") {
        return streamRadiusChunks;
    }
    const v = Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v <= 0) {
        return Math.min(streamRadiusChunks, 10);
    }
    return Math.min(streamRadiusChunks, v);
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

type OptimizedMapChunk = {
    x: number;
    z: number;
    blocks: string;
};

type ThinProceduralMeta = {
    seed: string;
    widthBlocks: number;
    depthBlocks: number;
    heightBlocks: number;
};

type OptimizedMap = {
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

    const chunkValues = Object.values(chunks).sort((a, b) => (a.x - b.x) || (a.z - b.z));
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
    const full = path.join(process.cwd(), relativeToCwd);
    const rawMapStr = readFileSync(full, "utf8");
    return JSON.parse(rawMapStr) as RawMap;
}

async function getOptimizedMap(): Promise<OptimizedMap> {
    if (existsSync(OPTIMIZED_MAP_PATH)) {
        const optimizedMapStr = readFileSync(OPTIMIZED_MAP_PATH, "utf8");
        const optimizedMap = JSON.parse(optimizedMapStr) as unknown;
        if (isOptimizedMapV3(optimizedMap)) {
            logger.info(`Loaded optimized voxel map from ${OPTIMIZED_MAP_PATH}`);
            return optimizedMap;
        }

        logger.info(`Optimized map format is outdated; regenerating ${OPTIMIZED_MAP_PATH}`);
    }

    const rawMap = readRawMapFromDisk(MAP_PATH);
    const optimizedMap = await createOptimizedMap(rawMap);
    mkdirSync(path.dirname(OPTIMIZED_MAP_PATH), { recursive: true });
    writeFileSync(OPTIMIZED_MAP_PATH, JSON.stringify(optimizedMap));
    logger.info(`Created optimized voxel map at ${OPTIMIZED_MAP_PATH}`);
    return optimizedMap;
}

async function optimizedMapFromRawPath(
    relativeToCwd: string,
    onProgress?: VoxelMapLoadProgressCallback,
): Promise<OptimizedMap> {
    const full = path.join(process.cwd(), relativeToCwd);
    const fileLabel = path.basename(full);
    if (onProgress) {
        await Promise.resolve(onProgress({ phase: "Reading map file from disk", percent: 1, detail: fileLabel }));
    }

    const sidecarPath = full.replace(/\.json$/i, ".optimized.json");
    if (existsSync(sidecarPath)) {
        if (onProgress) {
            await Promise.resolve(
                onProgress({
                    phase: "Loading pre-built optimized map",
                    percent: 8,
                    detail: path.basename(sidecarPath),
                }),
            );
        }
        try {
            return readOptimizedMapSidecarFromDisk(sidecarPath);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(`Optimized sidecar failed (${sidecarPath}), falling back to raw JSON: ${msg}`);
        }
    }

    const st = statSync(full);
    if (shouldStreamParseRawMapJson(st.size)) {
        logger.info(`Large raw map (${(st.size / 1e6).toFixed(1)} MB) — streaming JSON parse (no full blocks object in RAM)`);
        if (onProgress) {
            await Promise.resolve(
                onProgress({
                    phase: "Parsing JSON (streaming; large map)",
                    percent: 4,
                    detail: `${(st.size / 1e6).toFixed(1)} MB`,
                }),
            );
        }
        return createOptimizedMapFromStreamingRawMapJson(full, onProgress);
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
    return createOptimizedMap(rawMap, onProgress);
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
    const v = raw === undefined || raw === "" ? 16 : Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v < 1) {
        return 16;
    }
    return Math.min(80, Math.floor(v));
}

/**
 * Max total `blocks.length` (sparse indices + ids) per batch message so frames stay well under typical WS limits
 * and the client can parse/apply without wedging the receiver. Override with VOXEL_CHUNK_NET_BATCH_MAX_BLOCK_NUMS.
 */
function chunkNetBatchMaxBlockNumbers(): number {
    const raw = process.env.VOXEL_CHUNK_NET_BATCH_MAX_BLOCK_NUMS;
    const v = raw === undefined || raw === "" ? 96_000 : Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v < 8192) {
        return 96_000;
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
async function sendChunkWireBatchesToClient(sender: ClientSendLike, columnChunks: Iterable<ChunkForWire>): Promise<void> {
    const bs = chunkNetBatchSizeForSend();
    const maxNums = chunkNetBatchMaxBlockNumbers();
    let batch: VoxelChunkWirePayload[] = [];
    let weight = 0;
    const flush = async () => {
        if (batch.length === 0) {
            return;
        }
        sender.send(VOXEL_WORLD_CHUNKS_BATCH_MESSAGE, { chunks: batch.slice() });
        batch = [];
        weight = 0;
        await new Promise<void>(resolve => {
            setImmediate(resolve);
        });
    };
    for (const chunk of columnChunks) {
        const payload = buildVoxelChunkWirePayload(chunk);
        const w = payload.blocks.length;
        if (batch.length > 0 && (batch.length >= bs || (weight + w > maxNums && weight > 0))) {
            await flush();
        }
        batch.push(payload);
        weight += w;
        if (batch.length >= bs || weight > maxNums) {
            await flush();
        }
    }
    await flush();
}

function replaceBlockTypes(state: VoxelWorldState, map: OptimizedMap): void {
    const keys = [...state.blockTypes.keys()];
    for (const k of keys) {
        state.blockTypes.delete(k);
    }
    for (const blockType of map.blockTypes) {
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
    /** Large maps: yield often so load UI stays responsive after fast bulk chunk copies. */
    const yieldEveryChunks = n > 1500 ? 24 : n > 400 ? 12 : 0;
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
            if (yieldEveryChunks > 0 && ci % yieldEveryChunks === 0 && ci > 0) {
                await Promise.resolve();
            }
        }
    } finally {
        world.bulkUpdateDepth -= 1;
    }
    logger.info(`Loaded ${Object.keys(world.chunks).length} chunks into memory`);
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

            const streamRadiusChunks = parseServerChunkStreamRadiusChunks();
            state.chunkStreamRadiusChunks = streamRadiusChunks;
            state.chunkStreamingEnabled = streamRadiusChunks > 0;
            if (streamRadiusChunks > 0) {
                const c0 = readStreamCenterChunkCoords();
                const r0 = effectiveInitialBroadcastRadiusChunks(streamRadiusChunks);
                logger.info(
                    `Chunk streaming: window radius ${streamRadiusChunks} chunks, initial send radius ${r0} around chunk (${c0.x},${c0.z}) — rest via camera subscribe; VOXEL_STREAM_CHUNK_RADIUS=0 disables window`,
                );
            }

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
                const map = await getOptimizedMap();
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
                }
                else {
                    thinRuntime = null;
                }
                await fillWorldFromOptimizedMap(world, map);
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
                const r = state.chunkStreamRadiusChunks;
                const rSend = r > 0 ? effectiveInitialBroadcastRadiusChunks(r) : 0;
                let chunks: ChunkForWire[];
                if (thinRuntime) {
                    const rad = r > 0 ? rSend : 28;
                    if (r <= 0) {
                        logger.warn(
                            "Thin procedural map: set VOXEL_STREAM_CHUNK_RADIUS>0 for a bounded server window; using 28 chunks for this send.",
                        );
                    }
                    chunks = listColumnChunksNear(center.x, center.z, rad);
                }
                else if (r > 0) {
                    chunks = listColumnChunksNear(center.x, center.z, rSend);
                }
                else {
                    chunks = Object.values(world.chunks);
                }
                const n = chunks.length;
                const stride = n > 2000 ? Math.max(1, Math.floor(n / 120)) : Math.max(1, Math.floor(n / 50));
                let lastSendProgressMs = 0;
                const sendProgressMinMs = 220;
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
                const yieldEvery = n > 800 ? 8 : n > 200 ? 16 : 0;
                const batchSize = chunkNetBatchSizeForSend();
                const maxBlockNums = chunkNetBatchMaxBlockNumbers();
                let pending: VoxelChunkWirePayload[] = [];
                let pendingBlockNums = 0;
                const flushBatch = async () => {
                    if (pending.length === 0) {
                        return;
                    }
                    broadcastRoom.broadcast(VOXEL_WORLD_CHUNKS_BATCH_MESSAGE, { chunks: pending.slice() });
                    pending = [];
                    pendingBlockNums = 0;
                    await new Promise<void>(resolve => {
                        setImmediate(resolve);
                    });
                };
                for (let i = 0; i < n; i++) {
                    const chunk = chunks[i]!;
                    const payload = buildVoxelChunkWirePayload(chunk);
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
                                detail:
                                    r > 0
                                        ? `${i + 1} / ${n} chunks (near spawn, r≤${rSend})`
                                        : `${i + 1} / ${n} chunks`,
                            }),
                        );
                    }
                    if (yieldEvery > 0 && i % yieldEvery === 0 && !isLast) {
                        await new Promise<void>(resolve => {
                            setImmediate(resolve);
                        });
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
                    const diskPath = path.join(process.cwd(), "assets", safe);
                    if (!existsSync(diskPath)) {
                        logger.warn(`Map file not found: ${diskPath}`);
                        return;
                    }

                    const optimized = await optimizedMapFromRawPath(path.join("assets", safe), onProgress);
                    if (onProgress) {
                        await Promise.resolve(onProgress({ phase: "Applying block types", percent: 75, detail: "" }));
                    }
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
                    }
                    else {
                        await fillWorldFromOptimizedMap(world, optimized, onProgress);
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
                const r = state.chunkStreamRadiusChunks;
                const rSend = r > 0 ? effectiveInitialBroadcastRadiusChunks(r) : 0;
                const chunks: ChunkForWire[] = thinRuntime
                    ? listColumnChunksNear(center.x, center.z, r > 0 ? rSend : 28)
                    : r > 0
                      ? listColumnChunksNear(center.x, center.z, rSend)
                      : Object.values(world.chunks);
                const sender = client as unknown as ClientSendLike;
                void sendChunkWireBatchesToClient(sender, chunks).then(() => {
                    sender.send(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: chunks.length });
                });
            });

            runtime.onMessage(VOXEL_WORLD_SUBSCRIBE_CHUNKS_MESSAGE, (client, payload, _joinedRoom) => {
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
                void sendChunkWireBatchesToClient(sender, inRadius).then(() => {
                    sender.send(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: inRadius.length });
                });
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
