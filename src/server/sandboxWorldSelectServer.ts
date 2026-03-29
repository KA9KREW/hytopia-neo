import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ServerPlugin, type ServerRuntime } from "@hytopia.com/neo-core/server";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import type { MovementState } from "@hytopia.com/neo-plugin-movement/shared";
import type { VoxelMapLoadProgress, VoxelWorldMapLoader } from "@hytopia.com/neo-plugin-voxel-world/server";
import {
    VOXEL_WORLD_CHUNKS_BATCH_MESSAGE,
    VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE,
} from "@hytopia.com/neo-plugin-voxel-world/shared";
import {
    generateSeedTerrainMapStreamToFile,
    seedTerrainShouldStreamToDisk,
    seedTerrainUseRuntimeProceduralOnly,
    writeSeedMapJsonToFile,
    writeThinProceduralSeedMapFiles,
} from "@hytopia.com/neo-plugin-voxel-world/server/seedTerrainGenerator";
import { generateWorldEditorTerrainMapSync } from "@hytopia.com/neo-plugin-voxel-world/server/worldEditorGenerateFullMap";
import {
    SANDBOX_EXIT_TO_MENU_MESSAGE,
    SANDBOX_GENERATE_SEED_MAP_MESSAGE,
    SANDBOX_SEED_GENERATION_PROGRESS_MESSAGE,
    SANDBOX_LOAD_SAVE_MESSAGE,
    SANDBOX_MENU_NOTIFY_MESSAGE,
    SANDBOX_SAVE_NOW_MESSAGE,
    SANDBOX_WORLD_SELECT_MESSAGE,
    SandboxWorldSelectState,
} from "../shared/sandboxWorldSelectState.ts";

const logger = new Logger("SandboxWorldSelect");

const VOXEL_WORLD_CHUNKS_DONE_MESSAGE = "voxel-world:chunks-done";

function sandboxChunkNetBatchSize(): number {
    const v = Number.parseInt(process.env.VOXEL_CHUNK_NET_BATCH ?? "16", 10);
    if (!Number.isFinite(v) || v < 1) {
        return 16;
    }
    return Math.min(80, Math.floor(v));
}

function sandboxChunkNetMaxBlockNumbers(): number {
    const v = Number.parseInt(process.env.VOXEL_CHUNK_NET_BATCH_MAX_BLOCK_NUMS ?? "96000", 10);
    if (!Number.isFinite(v) || v < 8192) {
        return 96_000;
    }
    return Math.min(512_000, Math.floor(v));
}

const CHUNK_SIZE = 16;
const CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;
const CHUNK_VOLUME = CHUNK_SIZE * 256 * CHUNK_SIZE;

const BUILTIN_MAP_ID = "__builtin__";

const SAVE_VERSION = 3 as const;

type SaveChunk = { x: number; z: number; pairs: number[] };
type SavePlayer = {
    sessionId: string;
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
};

type SaveFile = {
    version: typeof SAVE_VERSION | 2;
    savedAt: string;
    chunks: SaveChunk[];
    players: SavePlayer[];
    mapId?: string;
    seed?: string;
};

type GameRoomLike = {
    broadcast(type: string, payload: unknown): void;
    state: {
        plugins: {
            get(id: string): unknown;
        };
    };
};

type VoxelChunk = {
    x: number;
    z: number;
    blocks: number[];
    highestEverBlockY: number;
    lowestEverBlockY: number;
};

type VoxelWorldLike = {
    chunks: Record<number, VoxelChunk>;
    getOrCreateChunk(x: number, z: number): VoxelChunk;
    clearAllChunks(): void;
};

function buildSparsePairs(blocks: number[]): number[] {
    const pairs: number[] = [];
    const max = Math.min(blocks.length, CHUNK_VOLUME);
    for (let i = 0; i < max; i++) {
        const id = blocks[i];
        if (id !== 0) {
            pairs.push(i, id);
        }
    }
    return pairs;
}

function sanitizeMapIdForPath(mapId: string): string {
    const cleaned = mapId.replace(/[/\\<>:"|?*\x00-\x1f]/g, "_").slice(0, 120);
    return cleaned.length > 0 ? cleaned : "world";
}

function saveDir(): string {
    return path.join(process.cwd(), "data", "world-saves");
}

function savePathForMap(mapId: string): string {
    return path.join(saveDir(), `${sanitizeMapIdForPath(mapId)}.json`);
}

function fileMapKey(f: SaveFile): string {
    return f.mapId ?? f.seed ?? "";
}

function isSaveFile(value: unknown): value is SaveFile {
    if (!value || typeof value !== "object") {
        return false;
    }
    const o = value as Record<string, unknown>;
    const key = typeof o.mapId === "string" ? o.mapId : typeof o.seed === "string" ? o.seed : null;
    return (
        (o.version === SAVE_VERSION || o.version === 2)
        && typeof key === "string"
        && typeof o.savedAt === "string"
        && Array.isArray(o.chunks)
        && Array.isArray(o.players)
    );
}

/** Yield to the event loop every N chunks so WS ping/pong and game ticks keep running during huge saves. */
const SAVE_SNAPSHOT_YIELD_EVERY_CHUNKS = 96;

async function collectWorldSnapshotYielding(world: VoxelWorldLike): Promise<SaveChunk[]> {
    const entries = Object.values(world.chunks);
    const out: SaveChunk[] = [];
    for (let i = 0; i < entries.length; i++) {
        const chunk = entries[i]!;
        out.push({
            x: chunk.x,
            z: chunk.z,
            pairs: buildSparsePairs(chunk.blocks),
        });
        if (SAVE_SNAPSHOT_YIELD_EVERY_CHUNKS > 0 && (i + 1) % SAVE_SNAPSHOT_YIELD_EVERY_CHUNKS === 0) {
            await new Promise<void>(resolve => {
                setImmediate(resolve);
            });
        }
    }
    out.sort((a, b) => a.x - b.x || a.z - b.z);
    return out;
}

function applyWorldSnapshot(world: VoxelWorldLike, room: GameRoomLike, chunks: SaveChunk[]): void {
    const bs = sandboxChunkNetBatchSize();
    const maxNums = sandboxChunkNetMaxBlockNumbers();
    type Wire = {
        x: number;
        z: number;
        blocks: number[];
        highestEverBlockY: number;
        lowestEverBlockY: number;
    };
    let batch: Wire[] = [];
    let batchBlockNums = 0;

    const flush = () => {
        if (batch.length === 0) {
            return;
        }
        room.broadcast(VOXEL_WORLD_CHUNKS_BATCH_MESSAGE, { chunks: batch.slice() });
        batch = [];
        batchBlockNums = 0;
    };

    for (const { x: cx, z: cz, pairs } of chunks) {
        const chunk = world.getOrCreateChunk(cx, cz);
        chunk.blocks.fill(0);
        chunk.highestEverBlockY = -1;
        chunk.lowestEverBlockY = -1;

        for (let i = 0; i < pairs.length; i += 2) {
            const blockIndex = pairs[i]!;
            const id = pairs[i + 1]!;
            if (blockIndex < 0 || blockIndex >= CHUNK_VOLUME) {
                continue;
            }
            chunk.blocks[blockIndex] = id;
            if (id !== 0) {
                const y = Math.floor(blockIndex / CHUNK_AREA);
                if (y > chunk.highestEverBlockY) {
                    chunk.highestEverBlockY = y;
                }
                if (chunk.lowestEverBlockY === -1 || y < chunk.lowestEverBlockY) {
                    chunk.lowestEverBlockY = y;
                }
            }
        }

        const wire: Wire = {
            x: chunk.x,
            z: chunk.z,
            blocks: buildSparsePairs(chunk.blocks),
            highestEverBlockY: chunk.highestEverBlockY,
            lowestEverBlockY: chunk.lowestEverBlockY,
        };
        const w = wire.blocks.length;
        if (batch.length > 0 && (batch.length >= bs || (batchBlockNums + w > maxNums && batchBlockNums > 0))) {
            flush();
        }
        batch.push(wire);
        batchBlockNums += w;
        if (batch.length >= bs || batchBlockNums > maxNums) {
            flush();
        }
    }

    flush();

    room.broadcast(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, { count: chunks.length });
}

function snapshotPlayers(movement: MovementState | undefined): SavePlayer[] {
    if (!movement?.players) {
        return [];
    }
    const out: SavePlayer[] = [];
    movement.players.forEach((player, sessionId) => {
        out.push({
            sessionId,
            x: player.x,
            y: player.y,
            z: player.z,
            yaw: player.yaw,
            pitch: player.pitch,
        });
    });
    return out;
}

const MIN_RESTORE_PLAYER_Y = -32;
const MAX_RESTORE_PLAYER_Y = 320;

function applyPlayerSnapshot(movement: MovementState | undefined, players: SavePlayer[]): void {
    if (!movement?.players) {
        return;
    }
    for (const p of players) {
        const pl = movement.players.get(p.sessionId);
        if (!pl) {
            continue;
        }
        pl.x = p.x;
        pl.z = p.z;
        pl.yaw = p.yaw;
        pl.pitch = p.pitch;
        if (p.y >= MIN_RESTORE_PLAYER_Y && p.y <= MAX_RESTORE_PLAYER_Y) {
            pl.y = p.y;
        }
    }
}

async function writeSaveAsync(mapId: string, world: VoxelWorldLike, movement: MovementState | undefined): Promise<void> {
    const chunks = await collectWorldSnapshotYielding(world);
    await new Promise<void>(resolve => {
        setImmediate(resolve);
    });
    const payload: SaveFile = {
        version: SAVE_VERSION,
        mapId,
        savedAt: new Date().toISOString(),
        chunks,
        players: snapshotPlayers(movement),
    };
    const dir = saveDir();
    await mkdir(dir, { recursive: true });
    const filePath = savePathForMap(mapId);
    const json = JSON.stringify(payload);
    await new Promise<void>(resolve => {
        setImmediate(resolve);
    });
    await writeFile(filePath, json, "utf8");
    logger.info(`Wrote world save (${payload.chunks.length} chunks) to ${filePath}`);
}

function tryLoadSave(mapId: string): SaveFile | null {
    const filePath = savePathForMap(mapId);
    if (!existsSync(filePath)) {
        return null;
    }
    try {
        const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
        if (!isSaveFile(raw) || fileMapKey(raw) !== mapId) {
            return null;
        }
        return raw;
    } catch {
        logger.warn(`Failed to read save at ${filePath}`);
        return null;
    }
}

function buildMapCatalog(): string[] {
    const ids: string[] = [];
    const mapsDir = path.join(process.cwd(), "assets", "maps");
    if (existsSync(mapsDir)) {
        for (const name of readdirSync(mapsDir)) {
            if (name.endsWith(".json")) {
                ids.push(name.slice(0, -5));
            }
        }
    }
    ids.sort((a, b) => a.localeCompare(b));
    if (existsSync(path.join(process.cwd(), "assets", "map.json"))) {
        ids.unshift(BUILTIN_MAP_ID);
    }
    return ids;
}

function mapIdToAssetsRelativePath(mapId: string): string | null {
    if (mapId === BUILTIN_MAP_ID) {
        return "map.json";
    }
    // Catalog entries are real filenames without ".json"; allow spaces, parens, etc.
    // Only block path traversal and separators (Windows also rejects ":" in filenames for our join).
    if (
        mapId.includes("/")
        || mapId.includes("\\")
        || mapId.includes("..")
        || mapId.includes("\0")
        || mapId.startsWith(".")
    ) {
        return null;
    }
    const reserved = /[<>:"|?*\x00-\x1f]/;
    if (reserved.test(mapId)) {
        return null;
    }
    return `maps/${mapId}.json`;
}

function isAllowedMapId(state: SandboxWorldSelectState, mapId: string): boolean {
    for (let i = 0; i < state.availableMaps.length; i++) {
        if (state.availableMaps[i] === mapId) {
            return true;
        }
    }
    return false;
}

function syncCatalogToState(state: SandboxWorldSelectState): void {
    const catalog = buildMapCatalog();
    while (state.availableMaps.length > 0) {
        state.availableMaps.pop();
    }
    for (const id of catalog) {
        state.availableMaps.push(id);
    }
}

function sanitizeGeneratedMapBaseName(name: string): string | null {
    const t = name.trim().replace(/\.json$/i, "").slice(0, 80);
    if (!t || t === BUILTIN_MAP_ID) {
        return null;
    }
    if (t.includes("/") || t.includes("\\") || t.includes("..") || t.startsWith(".")) {
        return null;
    }
    if (/[<>:"|?*\x00-\x1f]/.test(t)) {
        return null;
    }
    return t;
}

export default function PluginSandboxWorldSelectServer(): ServerPlugin {
    return new ServerPlugin({
        id: "sandbox-world-select",
        name: "Sandbox world select",
        version: "0.0.1",
        description: "Map picker and periodic saves keyed by map.",
        author: "sandbox",
        dependencies: ["plugin-voxel-world", "plugin-movement"],
        init: async (runtime: ServerRuntime) => {
            const pluginState = new SandboxWorldSelectState();
            let gameRoom: GameRoomLike | null = null;
            let seedGenerationInFlight = false;

            const catalog = buildMapCatalog();
            for (const id of catalog) {
                pluginState.availableMaps.push(id);
            }
            if (catalog.length === 0) {
                logger.warn("No maps found: add assets/map.json and/or JSON files under assets/maps/");
            }
            else {
                logger.info(`World catalog: ${catalog.join(", ")}`);
            }

            const saveIntervalMs = Number.parseInt(process.env.SANDBOX_SAVE_INTERVAL_MS ?? "45000", 10);
            const intervalMs = Number.isFinite(saveIntervalMs) && saveIntervalMs >= 5000 ? saveIntervalMs : 45000;

            /** Serialize disk writes so periodic / manual / exit saves never corrupt the same file concurrently. */
            let saveQueueTail: Promise<void> = Promise.resolve();

            const enqueueWorldSave = (
                mapId: string,
                world: VoxelWorldLike,
                movement: MovementState | undefined,
            ): Promise<void> => {
                const done = saveQueueTail.then(() => writeSaveAsync(mapId, world, movement));
                saveQueueTail = done.catch(err => {
                    logger.error(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
                }).then(() => {
                    /* continue queue after failure */
                });
                return done;
            };

            const runSave = () => {
                if (!gameRoom || !pluginState.worldReady || !pluginState.currentMapId) {
                    return;
                }
                const world = runtime.getInterface<VoxelWorldLike>("voxel-world");
                if (!world) {
                    return;
                }
                const movement = gameRoom.state.plugins.get("plugin-movement") as MovementState | undefined;
                void enqueueWorldSave(pluginState.currentMapId, world, movement);
            };

            const timer = setInterval(runSave, intervalMs);

            runtime.onClientJoin((_client, _auth, room) => {
                gameRoom = room as GameRoomLike;
            });

            runtime.onMessage(SANDBOX_WORLD_SELECT_MESSAGE, (_client, payload, room) => {
                if (pluginState.worldReady || pluginState.mapLoading) {
                    return;
                }

                let mapId = "";
                if (payload && typeof payload === "object" && "mapId" in payload) {
                    const m = (payload as { mapId: unknown }).mapId;
                    if (typeof m === "string") {
                        mapId = m.trim();
                    }
                }
                if (!mapId || !isAllowedMapId(pluginState, mapId)) {
                    return;
                }

                pluginState.mapLoadError = "";

                const rel = mapIdToAssetsRelativePath(mapId);
                if (!rel) {
                    logger.warn(`Rejected map id (invalid path): "${mapId}"`);
                    pluginState.mapLoadError = "Invalid map name for loading.";
                    return;
                }

                const mapDiskPath = path.join(process.cwd(), "assets", rel);
                if (!existsSync(mapDiskPath)) {
                    logger.warn(`Map file missing: ${mapDiskPath}`);
                    pluginState.mapLoadError = "Map file not found on server.";
                    return;
                }

                const loader = runtime.getInterface<VoxelWorldMapLoader>("voxel-world-map-loader");
                if (!loader) {
                    logger.error("voxel-world-map-loader interface missing");
                    pluginState.mapLoadError = "Server map loader is not available.";
                    return;
                }

                pluginState.mapLoading = true;
                pluginState.currentMapId = mapId;
                pluginState.mapLoadPercent = 0;
                pluginState.mapLoadPhase = "Starting…";
                pluginState.mapLoadDetail = "";
                pluginState.mapLoadHeartbeat = 0;

                const joinedRoom = room as GameRoomLike;

                let heartbeatSec = 0;
                const heartbeatTimer = setInterval(() => {
                    heartbeatSec += 1;
                    pluginState.mapLoadHeartbeat = heartbeatSec;
                }, 1000);

                let lastProgressSentAt = 0;
                let lastProgressPhase = "";
                /** Yield so Colyseus can flush room patches and timers (heartbeat) can run. */
                const pushProgress = async (p: VoxelMapLoadProgress) => {
                    const now = Date.now();
                    const phase = p.phase ?? "";
                    const phaseChanged = phase !== lastProgressPhase;
                    if (phaseChanged) {
                        lastProgressPhase = phase;
                    }
                    /** Never drop phase changes or network send phases — otherwise UI sits at 90% "Placing" while 4k chunks broadcast. */
                    const priority =
                        phaseChanged
                        || p.percent >= 100
                        || p.percent <= 6
                        || phase.startsWith("Streaming:")
                        || phase.includes("skipping min-Y")
                        || phase.includes("Sending world")
                        || phase === "Done"
                        || phase === "Applying block types";
                    if (!priority && now - lastProgressSentAt < 220) {
                        return;
                    }
                    lastProgressSentAt = now;
                    pluginState.mapLoadPhase = p.phase;
                    pluginState.mapLoadPercent = Math.max(0, Math.min(100, p.percent));
                    pluginState.mapLoadDetail = p.detail ?? "";
                    await new Promise<void>(resolve => {
                        setImmediate(resolve);
                    });
                };

                setImmediate(() => {
                    void (async () => {
                        await new Promise<void>(resolve => {
                            setImmediate(resolve);
                        });
                        try {
                            await loader.loadFromAssetsRelativePath(rel, pushProgress);

                            const world = runtime.getInterface<VoxelWorldLike>("voxel-world");
                            const movement = joinedRoom.state.plugins.get("plugin-movement") as MovementState | undefined;

                            if (world) {
                                const saved = tryLoadSave(mapId);
                                if (saved && saved.chunks.length > 0) {
                                    applyWorldSnapshot(world, joinedRoom, saved.chunks);
                                    applyPlayerSnapshot(movement, saved.players);
                                    logger.info(`Restored save for map "${mapId}" (${saved.chunks.length} chunks)`);
                                }
                            }

                            pluginState.worldReady = true;
                            void Promise.resolve().then(runSave);
                        }
                        catch (err) {
                            const msg = err instanceof Error ? err.message : String(err);
                            logger.error(`Map load failed for "${mapId}": ${msg}`);
                            pluginState.mapLoadError =
                                "Failed to load this map (file too large, out of memory, or invalid JSON).";
                        }
                        finally {
                            clearInterval(heartbeatTimer);
                            pluginState.mapLoadHeartbeat = 0;
                            pluginState.mapLoading = false;
                            if (!pluginState.worldReady) {
                                pluginState.mapLoadPercent = 0;
                                pluginState.mapLoadPhase = "";
                                pluginState.mapLoadDetail = "";
                            }
                        }
                    })();
                });
            });

            runtime.onMessage(SANDBOX_SAVE_NOW_MESSAGE, (_client, _payload, room) => {
                const joinedRoom = room as GameRoomLike;
                if (!pluginState.worldReady || !pluginState.currentMapId) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Nothing to save until a world is loaded." });
                    return;
                }
                const world = runtime.getInterface<VoxelWorldLike>("voxel-world");
                if (!world) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Save failed: voxel world is not available." });
                    return;
                }
                const movement = joinedRoom.state.plugins.get("plugin-movement") as MovementState | undefined;
                const mapId = pluginState.currentMapId;
                void enqueueWorldSave(mapId, world, movement)
                    .then(() => {
                        joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                            text: `Saved to data/world-saves/${sanitizeMapIdForPath(mapId)}.json`,
                        });
                    })
                    .catch(() => {
                        joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Save failed (see server log)." });
                    });
            });

            runtime.onMessage(SANDBOX_LOAD_SAVE_MESSAGE, (_client, _payload, room) => {
                const joinedRoom = room as GameRoomLike;
                if (!pluginState.worldReady || !pluginState.currentMapId) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Cannot load: no active world." });
                    return;
                }
                const mapId = pluginState.currentMapId;
                const saved = tryLoadSave(mapId);
                if (!saved || saved.chunks.length === 0) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "No save for this map in data/world-saves/ (use Save first).",
                    });
                    return;
                }
                const world = runtime.getInterface<VoxelWorldLike>("voxel-world");
                if (!world) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Load failed: voxel world is not available." });
                    return;
                }
                const movement = joinedRoom.state.plugins.get("plugin-movement") as MovementState | undefined;
                joinedRoom.broadcast(VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE, {});
                world.clearAllChunks();
                applyWorldSnapshot(world, joinedRoom, saved.chunks);
                applyPlayerSnapshot(movement, saved.players);
                joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Loaded save from disk." });
                logger.info(`Restored save from menu for map "${mapId}" (${saved.chunks.length} chunks)`);
            });

            runtime.onMessage(SANDBOX_EXIT_TO_MENU_MESSAGE, (_client, _payload, room) => {
                const joinedRoom = room as GameRoomLike;
                if (!pluginState.worldReady) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "You are already at the world select screen." });
                    return;
                }
                const mapId = pluginState.currentMapId;
                const world = runtime.getInterface<VoxelWorldLike>("voxel-world");
                const movement = joinedRoom.state.plugins.get("plugin-movement") as MovementState | undefined;
                void (async () => {
                    if (mapId && world) {
                        try {
                            await enqueueWorldSave(mapId, world, movement);
                        } catch (err) {
                            logger.error(`Exit save failed: ${err instanceof Error ? err.message : String(err)}`);
                        }
                    }
                    pluginState.worldReady = false;
                    pluginState.currentMapId = "";
                    pluginState.mapLoadError = "";
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, { text: "Back at world select — pick a map to continue." });
                })();
            });

            runtime.onMessage(SANDBOX_GENERATE_SEED_MAP_MESSAGE, (_client, payload, room) => {
                const joinedRoom = room as GameRoomLike;
                if (pluginState.worldReady || pluginState.mapLoading) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "Exit to world select before generating a map.",
                        seedGenerationFail: true,
                    });
                    return;
                }

                let terrainSeed = "";
                let widthBlocks = 500;
                let heightBlocks = 128;
                let depthBlocks = 500;
                if (payload && typeof payload === "object") {
                    const p = payload as {
                        seed?: unknown;
                        mapName?: unknown;
                        worldWidth?: unknown;
                        worldHeight?: unknown;
                        worldDepth?: unknown;
                    };
                    if (typeof p.seed === "string") {
                        terrainSeed = p.seed.trim();
                    }
                    else if (typeof p.mapName === "string") {
                        terrainSeed = p.mapName.trim();
                    }
                    if (typeof p.worldWidth === "number" && Number.isFinite(p.worldWidth)) {
                        widthBlocks = Math.floor(p.worldWidth);
                    }
                    if (typeof p.worldHeight === "number" && Number.isFinite(p.worldHeight)) {
                        heightBlocks = Math.floor(p.worldHeight);
                    }
                    if (typeof p.worldDepth === "number" && Number.isFinite(p.worldDepth)) {
                        depthBlocks = Math.floor(p.worldDepth);
                    }
                }

                if (!terrainSeed) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "Enter a map name — it is used as the terrain seed and the save file name.",
                        seedGenerationFail: true,
                    });
                    return;
                }

                const safeName = sanitizeGeneratedMapBaseName(terrainSeed);
                if (!safeName) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "Invalid map name (use a safe file name without \\ / : * ? \" < > |).",
                        seedGenerationFail: true,
                    });
                    return;
                }

                const CHUNK = 16;
                /** Max width/depth in blocks (default 2048 so 1000×1000 fits). Override with SANDBOX_MAX_SEED_WORLD_BLOCKS. */
                const maxHorizEnv = Number.parseInt(process.env.SANDBOX_MAX_SEED_WORLD_BLOCKS ?? "2048", 10);
                const ABS_MAX_HORIZ = 8192;
                const maxHorizBlocks = Math.min(
                    ABS_MAX_HORIZ,
                    Math.max(CHUNK, Number.isFinite(maxHorizEnv) ? maxHorizEnv : 2048),
                );
                const maxHeightEnv = Number.parseInt(process.env.SANDBOX_MAX_SEED_BLOCK_HEIGHT ?? "512", 10);
                const ABS_MAX_HEIGHT = 1024;
                const maxHeightBlocks = Math.min(
                    ABS_MAX_HEIGHT,
                    Math.max(16, Number.isFinite(maxHeightEnv) ? maxHeightEnv : 512),
                );

                widthBlocks = Math.max(CHUNK, Math.min(maxHorizBlocks, widthBlocks));
                depthBlocks = Math.max(CHUNK, Math.min(maxHorizBlocks, depthBlocks));
                heightBlocks = Math.max(16, Math.min(maxHeightBlocks, heightBlocks));

                const blockTypesPath = path.join(process.cwd(), "assets", "map.json");
                if (!existsSync(blockTypesPath)) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "Missing assets/map.json for block types.",
                        seedGenerationFail: true,
                    });
                    return;
                }

                const rel = mapIdToAssetsRelativePath(safeName);
                if (!rel) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "Map name uses blocked characters.",
                        seedGenerationFail: true,
                    });
                    return;
                }

                const mapsDir = path.join(process.cwd(), "assets", "maps");
                mkdirSync(mapsDir, { recursive: true });
                const outPath = path.join(process.cwd(), "assets", rel);

                if (seedGenerationInFlight) {
                    joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                        text: "A seed map is already generating — wait for it to finish.",
                        seedGenerationFail: true,
                    });
                    return;
                }

                seedGenerationInFlight = true;
                const estBlocksUpperBound = widthBlocks * depthBlocks * Math.min(heightBlocks, 256);

                void (async () => {
                    try {
                        joinedRoom.broadcast(SANDBOX_SEED_GENERATION_PROGRESS_MESSAGE, {
                            percent: 0,
                            detail: "Starting…",
                        });

                        const onSeedProgress = (percent: number, detail: string) => {
                            joinedRoom.broadcast(SANDBOX_SEED_GENERATION_PROGRESS_MESSAGE, {
                                percent,
                                detail,
                            });
                        };

                        if (seedTerrainUseRuntimeProceduralOnly(widthBlocks, depthBlocks, heightBlocks)) {
                            await writeThinProceduralSeedMapFiles(
                                outPath,
                                {
                                    seed: terrainSeed,
                                    widthBlocks,
                                    heightBlocks,
                                    depthBlocks,
                                    blockTypesSourcePath: blockTypesPath,
                                },
                                { onProgress: onSeedProgress },
                            );
                        }
                        else if (seedTerrainShouldStreamToDisk(widthBlocks, depthBlocks, heightBlocks)) {
                            await generateSeedTerrainMapStreamToFile(
                                outPath,
                                {
                                    seed: terrainSeed,
                                    widthBlocks,
                                    heightBlocks,
                                    depthBlocks,
                                    blockTypesSourcePath: blockTypesPath,
                                },
                                { onProgress: onSeedProgress },
                            );
                        }
                        else {
                            const mapJson = await generateWorldEditorTerrainMapSync(
                                {
                                    seed: terrainSeed,
                                    widthBlocks,
                                    depthBlocks,
                                    heightBlocks,
                                    blockTypesSourcePath: blockTypesPath,
                                    maxWorldEdge: maxHorizBlocks,
                                    maxWorldHeight: maxHeightBlocks,
                                },
                                { onProgress: onSeedProgress },
                            );

                            await writeSeedMapJsonToFile(
                                outPath,
                                mapJson.blockTypes,
                                mapJson.blocks,
                                estBlocksUpperBound,
                                { onProgress: onSeedProgress },
                            );
                        }

                        syncCatalogToState(pluginState);
                        logger.info(
                            `Generated seed map "${safeName}" (${widthBlocks}×${heightBlocks}×${depthBlocks} blocks) → ${outPath}`,
                        );
                        joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                            text: `Saved "${safeName}" — pick it in the list to play.`,
                            seedGenerationComplete: true,
                        });
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        logger.error(`Seed map generation failed: ${msg}`);
                        joinedRoom.broadcast(SANDBOX_MENU_NOTIFY_MESSAGE, {
                            text: `Generation failed: ${msg}`,
                            seedGenerationFail: true,
                        });
                    } finally {
                        seedGenerationInFlight = false;
                    }
                })();
            });

            const cleanup = () => {
                clearInterval(timer);
                runSave();
            };
            process.once("SIGINT", cleanup);
            process.once("SIGTERM", cleanup);

            logger.info(`Periodic save every ${intervalMs}ms → ${saveDir()}`);
            return pluginState;
        },
    });
}
