/**
 * Shared logic: flat `blocks` record → sorted column chunks (same layout as voxel `createOptimizedMap`).
 * Keeps CHUNK constants aligned with {@link CHUNK_SIZE} / column height in the voxel plugin.
 */
const CHUNK_SIZE = 16;
const CHUNK_HEIGHT = 256;
const CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;
const CHUNK_VOLUME = CHUNK_SIZE * CHUNK_HEIGHT * CHUNK_SIZE;

type ChunkBuilder = { x: number; z: number; blocks: number[] };

/**
 * @returns Chunks sorted by (x, z), each `blocks` length `CHUNK_VOLUME`.
 */
export function mapBlocksRecordToSortedOptimizedChunks(blocks: Record<string, number>): ChunkBuilder[] {
    let minY = Infinity;
    for (const coord of Object.keys(blocks)) {
        const y = Number(coord.split(",")[1]);
        if (Number.isFinite(y) && y < minY) {
            minY = y;
        }
    }
    const yOffset = Number.isFinite(minY) && minY < 0 ? -minY : 0;

    const chunks: Record<string, ChunkBuilder> = {};

    for (const [coord, blockId] of Object.entries(blocks)) {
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
            chunk = { x: chunkX, z: chunkZ, blocks: Array(CHUNK_VOLUME).fill(0) };
            chunks[chunkKey] = chunk;
        }
        chunk.blocks[blockIndex] = blockId;
    }

    return Object.values(chunks).sort((a, b) => a.x - b.x || a.z - b.z);
}
