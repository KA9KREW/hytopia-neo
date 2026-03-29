import { MapSchema, Schema, type } from "@colyseus/schema";
import { PluginState } from "@hytopia.com/neo-core/shared";

export class BlockType extends Schema {
    @type("string") name: string = "";
    @type("string") textureUri: string = "";
    @type("boolean") isMultiTexture: boolean = false;
    @type("boolean") transparent: boolean = false;
    @type("boolean") isLiquid: boolean = false;
}

export class VoxelWorldState extends PluginState {
    @type({ map: BlockType }) blockTypes = new MapSchema<BlockType>();
    /** Incremented when the server replaces the map so clients refresh block types + meshes. */
    @type("number") mapEpoch = 0;
    /** When true, server only pushes a window of chunks; clients subscribe as they move. */
    @type("boolean") chunkStreamingEnabled = false;
    /** Chebyshev radius (chunks) used for the initial window and subscribe cap (0 = unused). */
    @type("number") chunkStreamRadiusChunks = 0;
}

export const VOXEL_WORLD_CHUNK_MESSAGE = "voxel-world:chunk";
/** Multiple column-chunks in one message (reduces Colyseus / JSON overhead vs one message per chunk). */
export const VOXEL_WORLD_CHUNKS_BATCH_MESSAGE = "voxel-world:chunks-batch";
export const VOXEL_WORLD_CHUNKS_DONE_MESSAGE = "voxel-world:chunks-done";
export const VOXEL_WORLD_BLOCK_UPDATES_MESSAGE = "voxel-world:block-updates";
/** Tells clients to drop all streamed chunks (before a full resync or save restore). */
export const VOXEL_WORLD_CLEAR_CLIENT_CHUNKS_MESSAGE = "voxel-world:clear-client-chunks";
/** Client requests column chunks near the camera (payload: centerChunkX, centerChunkZ, radius). */
export const VOXEL_WORLD_SUBSCRIBE_CHUNKS_MESSAGE = "voxel-world:subscribe-chunks";
