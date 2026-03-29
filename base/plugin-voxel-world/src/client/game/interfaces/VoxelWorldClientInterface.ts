export type BlockTypeInfo = {
    name: string;
    textureUri: string;
    isMultiTexture: boolean;
    transparent: boolean;
    isLiquid: boolean;
};

export type DirtyChunkSections = {
    chunkIndex: number;
    sectionIndexes: number[];
};

export interface VoxelWorldClientInterface {
    getBlock(x: number, y: number, z: number): number;
    setBlock(x: number, y: number, z: number, id: number): void;
    setChunkBlocksFromSparsePairs(
        chunkX: number,
        chunkZ: number,
        sparsePairs: number[],
        highestEverBlockY?: number,
        lowestEverBlockY?: number,
    ): void;
    consumeDirtyChunkIndexes(): number[];
    consumeDirtyChunkSections(): DirtyChunkSections[];
    getChunkByIndex(index: number): {
        x: number;
        z: number;
        blocks: number[];
        heightmap: number[];
        highestEverBlockY: number;
        lowestEverBlockY: number;
    } | undefined;
    getBlockTypes(): Map<number, BlockTypeInfo>;
    /** Returns the highest non-air Y at the given world (x, z), or -1 if empty or missing. */
    getColumnHeight(x: number, z: number): number;
    /** Returns the 16x16 heightmap for a chunk, or undefined if missing. */
    getChunkHeightmap(chunkIndex: number): number[] | undefined;
    /** After server replaces block types, marks all chunks dirty so the renderer remeshes. */
    markAllLoadedChunksDirtyForMesh(): void;

    /** True when server uses a finite chunk window (see VoxelWorldState.chunkStreamingEnabled). */
    isChunkStreamingActive(): boolean;
    /** Drop a column chunk from client memory (streaming eviction). */
    unloadChunkAt(chunkX: number, chunkZ: number): void;
    /** Loaded column chunks for distance checks. */
    listLoadedChunksForStreaming(): readonly { chunkIndex: number; x: number; z: number }[];
    /** Apply server delta only if the chunk is loaded (no implicit create). */
    applyRemoteBlockUpdateIfChunkLoaded(x: number, y: number, z: number, id: number): boolean;
}
