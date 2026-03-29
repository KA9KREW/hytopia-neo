import { ClientPlugin, ClientRuntime } from "@hytopia.com/neo-core/client";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import type { VoxelWorldClientInterface } from "./game";
import type { VoxelWorldState } from "../shared";
import {
    VOXEL_WORLD_CHUNK_MESSAGE,
    VOXEL_WORLD_CHUNKS_BATCH_MESSAGE,
    VOXEL_WORLD_CHUNKS_DONE_MESSAGE,
    VOXEL_WORLD_BLOCK_UPDATES_MESSAGE,
    VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE,
    VOXEL_WORLD_SUBSCRIBE_CHUNKS_MESSAGE,
} from "../shared/VoxelWorldState";
import type { PluginState } from "@hytopia.com/neo-core/shared";
import { CHUNK_SIZE, VoxelWorldStore } from "./game/resources/VoxelWorldStore";
import type { BlockTypeInfo } from "./game/interfaces/VoxelWorldClientInterface";
import { VoxelWorldClientInterfaceImpl } from "./game/interfaces/VoxelWorldClientInterfaceImpl";

export type { VoxelWorldClientInterface };

type RendererCamLike = {
    isInitialized(): boolean;
    getCamera(): { position: { x: number; z: number } };
};

type ConnectionLike = {
    room?: {
        onMessage(type: string, callback: (payload: unknown) => void): void;
        send(type: string, data: unknown): void;
    };
};

type ChunkPayload = {
    x: number;
    z: number;
    blocks: number[];
    highestEverBlockY: number;
    lowestEverBlockY: number;
};

const logger = new Logger("VoxelWorldClient");
export default function PluginVoxelWorldClient(): ClientPlugin {
    return new ClientPlugin({
        id: "plugin-voxel-world",
        name: "Voxel World",
        version: "0.0.1",
        description: "Voxel world plugin",
        author: "Hytopia",
        dependencies: [],
        init: async (runtime: ClientRuntime, state: PluginState) => {
            const voxelWorldState = state as VoxelWorldState;
            if (!voxelWorldState) {
                logger.error("VoxelWorldState not found");
                return;
            }

            const store = new VoxelWorldStore();
            const blockTypes = new Map<number, BlockTypeInfo>();
            const voxelWorld = new VoxelWorldClientInterfaceImpl(store, blockTypes, () =>
                Boolean(voxelWorldState.chunkStreamingEnabled),
            );

            for (const [idStr, bt] of voxelWorldState.blockTypes) {
                blockTypes.set(Number(idStr), {
                    name: bt.name,
                    textureUri: bt.textureUri,
                    isMultiTexture: bt.isMultiTexture,
                    transparent: bt.transparent,
                    isLiquid: bt.isLiquid,
                });
            }
            logger.info(`Loaded ${blockTypes.size} block types`);

            const connection = runtime.getInterface<ConnectionLike>("connection");
            const room = connection?.room;
            if (!room) {
                logger.error("No room connection available for chunk streaming");
                return;
            }

            /** Drained across macrotasks so the WebSocket can keep reading (avoids TCP backpressure wedging the server send loop). */
            const chunkInbox: ChunkPayload[] = [];
            let inboxDrainHandle: ReturnType<typeof setTimeout> | null = null;
            let chunksDoneCountToLog: number | null = null;
            const CHUNKS_PER_MACROTASK = 4;

            const applyChunkPayloadSync = (chunk: ChunkPayload) => {
                if (!chunk || typeof chunk.x !== "number" || typeof chunk.z !== "number" || !Array.isArray(chunk.blocks)) {
                    return;
                }
                voxelWorld.setChunkBlocksFromSparsePairs(
                    chunk.x,
                    chunk.z,
                    chunk.blocks,
                    chunk.highestEverBlockY,
                    chunk.lowestEverBlockY,
                );
            };

            const tryLogChunksDone = () => {
                if (chunksDoneCountToLog === null || chunkInbox.length > 0 || inboxDrainHandle !== null) {
                    return;
                }
                logger.info(`Received ${chunksDoneCountToLog} chunks from server`);
                chunksDoneCountToLog = null;
            };

            const scheduleInboxDrain = () => {
                if (inboxDrainHandle !== null) {
                    return;
                }
                inboxDrainHandle = setTimeout(() => {
                    inboxDrainHandle = null;
                    let k = 0;
                    while (k < CHUNKS_PER_MACROTASK && chunkInbox.length > 0) {
                        applyChunkPayloadSync(chunkInbox.shift()!);
                        k++;
                    }
                    if (chunkInbox.length > 0) {
                        scheduleInboxDrain();
                    } else {
                        tryLogChunksDone();
                    }
                }, 0);
            };

            const enqueueChunkPayloads = (items: ChunkPayload[]) => {
                for (const c of items) {
                    if (c && typeof c.x === "number" && typeof c.z === "number" && Array.isArray(c.blocks)) {
                        chunkInbox.push(c);
                    }
                }
                scheduleInboxDrain();
            };

            room.onMessage(VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE, () => {
                chunkInbox.length = 0;
                chunksDoneCountToLog = null;
                if (inboxDrainHandle !== null) {
                    clearTimeout(inboxDrainHandle);
                    inboxDrainHandle = null;
                }
                store.clearAllChunks();
                type AfterMap = { remeshAfterBlockTypesChanged(): void };
                runtime.getInterface<AfterMap>("voxel-world-after-map-load")?.remeshAfterBlockTypesChanged();
                logger.info("Cleared client voxel chunks (server resync)");
            });

            room.onMessage(VOXEL_WORLD_CHUNK_MESSAGE, (payload: unknown) => {
                enqueueChunkPayloads([payload as ChunkPayload]);
            });

            room.onMessage(VOXEL_WORLD_CHUNKS_BATCH_MESSAGE, (payload: unknown) => {
                const data = payload as { chunks?: unknown };
                if (!Array.isArray(data?.chunks)) {
                    return;
                }
                enqueueChunkPayloads(data.chunks as ChunkPayload[]);
            });

            room.onMessage(VOXEL_WORLD_CHUNKS_DONE_MESSAGE, (payload: unknown) => {
                const data = payload as { count?: number };
                const c = data?.count;
                if (typeof c === "number") {
                    chunksDoneCountToLog = c;
                    tryLogChunksDone();
                    // Do not call subscribe from here: server chunk count is often < (2R+1)² when columns are
                    // empty or outside the procedural bounds, which caused an infinite resubscribe loop (~1 Hz),
                    // massive jank, and apparent “reloads”. Streaming is driven by PRE_UPDATE subscribe only.
                } else {
                    logger.info(`Received ${data?.count ?? "?"} chunks from server`);
                }
            });

            room.onMessage(VOXEL_WORLD_BLOCK_UPDATES_MESSAGE, (payload: unknown) => {
                const changes = payload as { x: number; y: number; z: number; blockId: number }[];
                if (!Array.isArray(changes)) return;
                for (const change of changes) {
                    voxelWorld.applyRemoteBlockUpdateIfChunkLoaded(
                        change.x,
                        change.y,
                        change.z,
                        change.blockId,
                    );
                }
            });

            let subLastCx = Number.NaN;
            let subLastCz = Number.NaN;
            let subLastMs = 0;

            const requestStreamingWindowAroundCamera = () => {
                if (!voxelWorldState.chunkStreamingEnabled || !room.send) {
                    return;
                }
                const rad =
                    voxelWorldState.chunkStreamRadiusChunks > 0
                        ? voxelWorldState.chunkStreamRadiusChunks
                        : 28;
                const renderer = runtime.getInterface<RendererCamLike>("renderer");
                const pos = renderer?.isInitialized()
                    ? renderer.getCamera().position
                    : { x: 0, z: 0 };
                const cx = Math.floor(pos.x / CHUNK_SIZE);
                const cz = Math.floor(pos.z / CHUNK_SIZE);
                subLastCx = cx;
                subLastCz = cz;
                subLastMs = performance.now();
                room.send(VOXEL_WORLD_SUBSCRIBE_CHUNKS_MESSAGE, {
                    centerChunkX: cx,
                    centerChunkZ: cz,
                    radius: rad,
                });
            };

            runtime.addSystem("PRE_UPDATE", () => {
                if (!voxelWorldState.chunkStreamingEnabled || !room.send) {
                    return;
                }
                const renderer = runtime.getInterface<RendererCamLike>("renderer");
                if (!renderer?.isInitialized()) {
                    return;
                }
                const pos = renderer.getCamera().position;
                const cx = Math.floor(pos.x / CHUNK_SIZE);
                const cz = Math.floor(pos.z / CHUNK_SIZE);
                const now = performance.now();
                if (cx === subLastCx && cz === subLastCz && now - subLastMs < 400) {
                    return;
                }
                requestStreamingWindowAroundCamera();
            });

            runtime.addSystem("POST_UPDATE", () => {
                if (!voxelWorldState.chunkStreamingEnabled) {
                    return;
                }
                const renderer = runtime.getInterface<RendererCamLike>("renderer");
                if (!renderer?.isInitialized()) {
                    return;
                }
                const pos = renderer.getCamera().position;
                const pcx = Math.floor(pos.x / CHUNK_SIZE);
                const pcz = Math.floor(pos.z / CHUNK_SIZE);
                const sr = voxelWorldState.chunkStreamRadiusChunks;
                const keepCheb = Math.max(8, sr > 0 ? sr - 6 : 18);
                for (const { x, z } of voxelWorld.listLoadedChunksForStreaming()) {
                    const d = Math.max(Math.abs(x - pcx), Math.abs(z - pcz));
                    if (d > keepCheb) {
                        voxelWorld.unloadChunkAt(x, z);
                    }
                }
            });

            let lastMapEpoch = voxelWorldState.mapEpoch;
            runtime.addSystem("PRE_UPDATE", () => {
                const epoch = voxelWorldState.mapEpoch;
                if (epoch === lastMapEpoch) {
                    return;
                }

                blockTypes.clear();
                for (const [idStr, bt] of voxelWorldState.blockTypes) {
                    blockTypes.set(Number(idStr), {
                        name: bt.name,
                        textureUri: bt.textureUri,
                        isMultiTexture: bt.isMultiTexture,
                        transparent: bt.transparent,
                        isLiquid: bt.isLiquid,
                    });
                }

                type AfterMap = { remeshAfterBlockTypesChanged(): void };
                const afterMap = runtime.getInterface<AfterMap>("voxel-world-after-map-load");
                if (!afterMap) {
                    return;
                }

                afterMap.remeshAfterBlockTypesChanged();
                lastMapEpoch = epoch;
                logger.info(`Synced ${blockTypes.size} block types (mapEpoch=${epoch})`);
            });

            runtime.addInterface("voxel-world", voxelWorld);
        },
    });
}
