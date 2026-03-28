import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { gunzipSync, gzipSync } from "zlib";
import { ServerPlugin, ServerRuntime } from "@hytopia.com/neo-core/server";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import {
    BlockType,
    VoxelWorldState,
    VOXEL_WORLD_CHUNK_MESSAGE,
    VOXEL_WORLD_CHUNKS_DONE_MESSAGE,
    VOXEL_WORLD_BLOCK_UPDATES_MESSAGE,
    VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE,
} from "../shared/VoxelWorldState";
import { CHUNK_AREA, CHUNK_SIZE, CHUNK_VOLUME, VoxelWorld } from "../types/VoxelWorldServerResources";

const logger = new Logger("VoxelWorld");
const MAP_PATH = "assets/map.json";
const OPTIMIZED_MAP_PATH = "assets/__generated/voxel-world/map.optimized.json";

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

type OptimizedMap = {
    version: 3;
    blockTypes: RawBlockType[];
    chunks: OptimizedMapChunk[];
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

function isOptimizedMapV3(value: unknown): value is OptimizedMap {
    if (!value || typeof value !== "object") {
        return false;
    }

    const map = value as Partial<OptimizedMap>;
    if (map.version !== 3 || !Array.isArray(map.blockTypes) || !Array.isArray(map.chunks)) {
        return false;
    }

    return map.chunks.every((chunk) => (
        typeof chunk?.x === "number"
        && typeof chunk?.z === "number"
        && typeof chunk?.blocks === "string"
    ));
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

function buildSparsePairs(blocks: number[]): number[] {
    const pairs: number[] = [];
    const maxBlockCount = Math.min(blocks.length, CHUNK_VOLUME);
    for (let i = 0; i < maxBlockCount; i++) {
        const id = blocks[i];
        if (id !== 0) {
            pairs.push(i, id);
        }
    }
    return pairs;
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
    const stride = Math.max(1, Math.floor(n / 60));
    world.bulkUpdateDepth += 1;
    try {
        for (let ci = 0; ci < n; ci++) {
            const chunkData = map.chunks[ci]!;
            const decodedBlocks = decodeBlocks(chunkData.blocks);
            const maxBlockCount = Math.min(decodedBlocks.length, CHUNK_VOLUME);
            for (let blockIndex = 0; blockIndex < maxBlockCount; blockIndex++) {
                const blockId = decodedBlocks[blockIndex];
                if (typeof blockId !== "number" || blockId === 0) {
                    continue;
                }

                const y = Math.floor(blockIndex / CHUNK_AREA);
                const layerIndex = blockIndex % CHUNK_AREA;
                const localZ = Math.floor(layerIndex / CHUNK_SIZE);
                const localX = layerIndex % CHUNK_SIZE;
                const x = chunkData.x * CHUNK_SIZE + localX;
                const z = chunkData.z * CHUNK_SIZE + localZ;
                world.setBlock(x, y, z, blockId);
            }
            if (onProgress && (ci % stride === 0 || ci === n - 1)) {
                const pct = 74 + Math.floor((ci / Math.max(1, n - 1)) * 16);
                await Promise.resolve(
                    onProgress({
                        phase: "Placing blocks in world",
                        percent: Math.min(90, pct),
                        detail: `${ci + 1} / ${n} sections`,
                    }),
                );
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
                await fillWorldFromOptimizedMap(world, map);
                world.drainPendingChanges();
            }

            type RoomLike = { broadcast(type: string, payload: unknown): void };
            let room: RoomLike | null = null;

            const broadcastFullWorld = async (onProgress?: VoxelMapLoadProgressCallback) => {
                if (!room) {
                    return;
                }
                const chunks = Object.values(world.chunks);
                const n = chunks.length;
                const stride = Math.max(1, Math.floor(n / 50));
                for (let i = 0; i < n; i++) {
                    const chunk = chunks[i]!;
                    room.broadcast(VOXEL_WORLD_CHUNK_MESSAGE, {
                        x: chunk.x,
                        z: chunk.z,
                        blocks: buildSparsePairs(chunk.blocks),
                        highestEverBlockY: chunk.highestEverBlockY,
                        lowestEverBlockY: chunk.lowestEverBlockY,
                    });
                    if (onProgress && (i % stride === 0 || i === n - 1)) {
                        const pct = 91 + Math.floor((i / Math.max(1, n - 1)) * 8);
                        await Promise.resolve(
                            onProgress({
                                phase: "Sending world to players",
                                percent: Math.min(99, pct),
                                detail: `${i + 1} / ${n} chunks`,
                            }),
                        );
                    }
                }
                room.broadcast(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: chunks.length });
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
                    if (room) {
                        room.broadcast(VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE, {});
                    }
                    await fillWorldFromOptimizedMap(world, optimized, onProgress);
                    world.drainPendingChanges();
                    state.mapEpoch += 1;
                    await broadcastFullWorld(onProgress);
                    logger.info(`Loaded voxel map from assets/${safe} (mapEpoch=${state.mapEpoch})`);
                },
            };

            runtime.addInterface("voxel-world-map-loader", mapLoader);

            runtime.onClientJoin((client, _auth, joinedRoom) => {
                room = joinedRoom as RoomLike;

                const chunks = Object.values(world.chunks);
                for (const chunk of chunks) {
                    client.send(VOXEL_WORLD_CHUNK_MESSAGE, {
                        x: chunk.x,
                        z: chunk.z,
                        blocks: buildSparsePairs(chunk.blocks),
                        highestEverBlockY: chunk.highestEverBlockY,
                        lowestEverBlockY: chunk.lowestEverBlockY,
                    });
                }
                client.send(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: chunks.length });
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
