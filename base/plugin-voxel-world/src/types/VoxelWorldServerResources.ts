type Chunk = {
    x: number;
    z: number;
    blocks: number[];
    highestEverBlockY: number;
    lowestEverBlockY: number;
};

export type BlockChange = { x: number; y: number; z: number; blockId: number };

export class VoxelWorld {
    public chunks: Record<number, Chunk> = {};
    public loaded: boolean = false;
    /** Block IDs that spread like Minecraft water (excludes lava). Filled from loaded block types. */
    public readonly waterFlowBlockIds: Set<number> = new Set();
    /** When > 0, placing liquids does not trigger flood-fill (map load / bulk edits). */
    public bulkUpdateDepth: number = 0;
    private _inWaterSpread: boolean = false;
    private readonly _pendingChanges: BlockChange[] = [];

    public getChunk(x: number, z: number) {
        return this.chunks[this.getChunkIndex(x, z)];
    }

    public getChunkIndex(x: number, z: number) {
        return x * 100_000 + z;
    }

    public getOrCreateChunk(x: number, z: number) {
        const chunk = this.getChunk(x, z);
        if (chunk) {
            return chunk;
        }

        const newChunk = {
            x,
            z,
            blocks: Array(CHUNK_VOLUME).fill(0),
            highestEverBlockY: -1,
            lowestEverBlockY: -1,
        };
        this.chunks[this.getChunkIndex(x, z)] = newChunk;
        return newChunk;
    }

    public getBlockIndex(x: number, y: number, z: number) {
        return y * CHUNK_SIZE * CHUNK_SIZE + z * CHUNK_SIZE + x;
    }

    private getChunkCoordsAndLocal(x: number, z: number) {
        const chunkX = Math.floor(x / CHUNK_SIZE);
        const chunkZ = Math.floor(z / CHUNK_SIZE);
        const localX = x - chunkX * CHUNK_SIZE;
        const localZ = z - chunkZ * CHUNK_SIZE;
        return { chunkX, chunkZ, localX, localZ };
    }

    public setBlock(x: number, y: number, z: number, id: number) {
        if (y < 0 || y >= CHUNK_HEIGHT) {
            return;
        }

        const { chunkX, chunkZ, localX, localZ } = this.getChunkCoordsAndLocal(x, z);
        const chunk = this.getOrCreateChunk(chunkX, chunkZ);
        chunk.blocks[this.getBlockIndex(localX, y, localZ)] = id;
        if (id !== 0) {
            if (y > chunk.highestEverBlockY) {
                chunk.highestEverBlockY = y;
            }
            if (chunk.lowestEverBlockY === -1 || y < chunk.lowestEverBlockY) {
                chunk.lowestEverBlockY = y;
            }
        }

        this._pendingChanges.push({ x, y, z, blockId: id });
        this.maybeSpreadWater(x, y, z, id);
    }

    private maybeSpreadWater(x: number, y: number, z: number, id: number) {
        if (
            this.bulkUpdateDepth > 0
            || this._inWaterSpread
            || id === 0
            || !this.waterFlowBlockIds.has(id)
        ) {
            return;
        }
        this._inWaterSpread = true;
        try {
            spreadWaterFromSource(this, x, y, z, id);
            settleWaterToLevel(this, x, z);
            fillBasinToSharedSurface(this, x, y, z, id);
            settleWaterToLevel(this, x, z);
        } finally {
            this._inWaterSpread = false;
        }
    }

    public drainPendingChanges(): BlockChange[] {
        if (this._pendingChanges.length === 0) return [];
        return this._pendingChanges.splice(0);
    }

    public clearAllChunks(): void {
        this.chunks = {};
        this._pendingChanges.length = 0;
    }

    public getBlock(x: number, y: number, z: number) {
        if (y < 0 || y >= CHUNK_HEIGHT) {
            return 0;
        }

        const { chunkX, chunkZ, localX, localZ } = this.getChunkCoordsAndLocal(x, z);
        const chunk = this.getChunk(chunkX, chunkZ);
        if (!chunk) {
            return 0;
        }

        return chunk.blocks[this.getBlockIndex(localX, y, localZ)];
    }

    public isSolidAt(x: number, y: number, z: number) {
        const blockX = Math.floor(x);
        const blockY = Math.floor(y);
        const blockZ = Math.floor(z);
        return this.getBlock(blockX, blockY, blockZ) !== 0;
    }

    /**
     * Install one column-chunk from optimized map decode. Map load uses this instead of {@link setBlock} per voxel
     * so we avoid enqueuing millions of pending deltas (the loader drains and discards them anyway).
     */
    public applyBulkDecodedChunk(chunkX: number, chunkZ: number, flat: number[]): void {
        const chunk = this.getOrCreateChunk(chunkX, chunkZ);
        const dst = chunk.blocks;
        const n = Math.min(CHUNK_VOLUME, flat.length);
        let high = -1;
        let low = -1;
        for (let i = 0; i < n; i++) {
            const u = (flat[i] ?? 0) >>> 0;
            dst[i] = u;
            if (u !== 0) {
                const y = (i / (CHUNK_SIZE * CHUNK_SIZE)) | 0;
                if (y > high) {
                    high = y;
                }
                if (low === -1 || y < low) {
                    low = y;
                }
            }
        }
        for (let i = n; i < CHUNK_VOLUME; i++) {
            dst[i] = 0;
        }
        chunk.highestEverBlockY = high;
        chunk.lowestEverBlockY = low;
    }
}

export const CHUNK_SIZE = 16;
export const CHUNK_HEIGHT = 256;
export const CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;
export const CHUNK_VOLUME = CHUNK_SIZE * CHUNK_HEIGHT * CHUNK_SIZE;

const HORIZONTAL_WATER_DIRS: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const MAX_WATER_BLOCKS_PER_PLACE = 24_000;
/** Local area (blocks) around the placement to run level-settling in. */
const WATER_SETTLE_RADIUS_BLOCKS = 56;
/** Alternating gravity + horizontal spread until stable or cap (enough for deep pools). */
const MAX_WATER_SETTLE_PASSES = 96;
/** Max gravity sub-iterations per settle pass (single stack needs at most CHUNK_HEIGHT steps). */
const GRAVITY_CASCADE_CAP = CHUNK_HEIGHT + 8;

/**
 * Flood-fill from a water source: prefer flowing down, then spread in XZ (Minecraft-like, bounded).
 */
function spreadWaterFromSource(world: VoxelWorld, sx: number, sy: number, sz: number, waterId: number) {
    let placed = 0;
    const visited = new Set<string>();
    const q: [number, number, number][] = [[sx, sy, sz]];
    let qi = 0;

    const key = (x: number, y: number, z: number) => `${x},${y},${z}`;

    while (qi < q.length && placed < MAX_WATER_BLOCKS_PER_PLACE) {
        const [x, y, z] = q[qi++]!;
        const k = key(x, y, z);
        if (visited.has(k)) {
            continue;
        }
        visited.add(k);

        if (world.getBlock(x, y, z) !== waterId) {
            continue;
        }

        if (y > 0) {
            const below = world.getBlock(x, y - 1, z);
            if (below === 0) {
                world.setBlock(x, y - 1, z, waterId);
                placed++;
                q.push([x, y - 1, z]);
            }
        }

        for (const [dx, dz] of HORIZONTAL_WATER_DIRS) {
            if (placed >= MAX_WATER_BLOCKS_PER_PLACE) {
                break;
            }
            const nx = x + dx;
            const ny = y;
            const nz = z + dz;
            if (ny < 0 || ny >= CHUNK_HEIGHT) {
                continue;
            }
            if (world.getBlock(nx, ny, nz) === 0) {
                world.setBlock(nx, ny, nz, waterId);
                placed++;
                q.push([nx, ny, nz]);
            }
        }
    }
}

/**
 * Relax water toward a flat surface: drain unsupported columns (gravity), then grow the shared
 * surface into same-height air that already has support below (solid or water).
 */
function settleWaterToLevel(world: VoxelWorld, cx: number, cz: number) {
    const minX = cx - WATER_SETTLE_RADIUS_BLOCKS;
    const maxX = cx + WATER_SETTLE_RADIUS_BLOCKS;
    const minZ = cz - WATER_SETTLE_RADIUS_BLOCKS;
    const maxZ = cz + WATER_SETTLE_RADIUS_BLOCKS;

    for (let pass = 0; pass < MAX_WATER_SETTLE_PASSES; pass++) {
        let changed = false;

        for (let cascade = 0; cascade < GRAVITY_CASCADE_CAP; cascade++) {
            let fell = false;
            for (let y = CHUNK_HEIGHT - 1; y >= 1; y--) {
                for (let x = minX; x <= maxX; x++) {
                    for (let z = minZ; z <= maxZ; z++) {
                        const id = world.getBlock(x, y, z);
                        if (id === 0 || !world.waterFlowBlockIds.has(id)) {
                            continue;
                        }
                        if (world.getBlock(x, y - 1, z) !== 0) {
                            continue;
                        }
                        world.setBlock(x, y, z, 0);
                        world.setBlock(x, y - 1, z, id);
                        fell = true;
                        changed = true;
                    }
                }
            }
            if (!fell) {
                break;
            }
        }

        for (let y = 1; y < CHUNK_HEIGHT; y++) {
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    const id = world.getBlock(x, y, z);
                    if (id === 0 || !world.waterFlowBlockIds.has(id)) {
                        continue;
                    }
                    if (world.getBlock(x, y - 1, z) === 0) {
                        continue;
                    }
                    for (const [dx, dz] of HORIZONTAL_WATER_DIRS) {
                        const nx = x + dx;
                        const nz = z + dz;
                        if (nx < minX || nx > maxX || nz < minZ || nz > maxZ) {
                            continue;
                        }
                        if (world.getBlock(nx, y, nz) !== 0) {
                            continue;
                        }
                        world.setBlock(nx, y, nz, id);
                        changed = true;
                    }
                }
            }
        }

        for (let y = 1; y < CHUNK_HEIGHT; y++) {
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    if (world.getBlock(x, y, z) !== 0) {
                        continue;
                    }
                    const below = world.getBlock(x, y - 1, z);
                    if (below === 0 || world.waterFlowBlockIds.has(below)) {
                        continue;
                    }
                    let wId = 0;
                    for (const [dx, dz] of HORIZONTAL_WATER_DIRS) {
                        const nx = x + dx;
                        const nz = z + dz;
                        if (nx < minX || nx > maxX || nz < minZ || nz > maxZ) {
                            continue;
                        }
                        const nid = world.getBlock(nx, y, nz);
                        if (nid !== 0 && world.waterFlowBlockIds.has(nid)) {
                            wId = nid;
                            break;
                        }
                    }
                    if (wId === 0) {
                        continue;
                    }
                    world.setBlock(x, y, z, wId);
                    changed = true;
                }
            }
        }

        if (!changed) {
            break;
        }
    }
}

function isPassableForLakeFlow(world: VoxelWorld, blockId: number): boolean {
    return blockId === 0 || world.waterFlowBlockIds.has(blockId);
}

/** True if two adjacent columns can share water at some Y ≤ surface (air/water tunnel at lake depth). */
function columnsConnectHorizontally(
    world: VoxelWorld,
    x: number,
    z: number,
    nx: number,
    nz: number,
    surfaceY: number,
): boolean {
    const cap = Math.min(surfaceY, CHUNK_HEIGHT - 1);
    for (let yy = 1; yy <= cap; yy++) {
        const a = world.getBlock(x, yy, z);
        const b = world.getBlock(nx, yy, nz);
        if (isPassableForLakeFlow(world, a) && isPassableForLakeFlow(world, b)) {
            return true;
        }
    }
    return false;
}

function columnContainsWater(world: VoxelWorld, x: number, z: number): boolean {
    for (let yy = 1; yy < CHUNK_HEIGHT; yy++) {
        const bid = world.getBlock(x, yy, z);
        if (bid !== 0 && world.waterFlowBlockIds.has(bid)) {
            return true;
        }
    }
    return false;
}

function computeLakeSurfaceY(
    world: VoxelWorld,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    sourceY: number,
): number {
    let surfaceY = Math.max(1, Math.min(sourceY, CHUNK_HEIGHT - 1));
    for (let xx = minX; xx <= maxX; xx++) {
        for (let zz = minZ; zz <= maxZ; zz++) {
            for (let yy = 1; yy < CHUNK_HEIGHT; yy++) {
                const bid = world.getBlock(xx, yy, zz);
                if (bid !== 0 && world.waterFlowBlockIds.has(bid) && yy > surfaceY) {
                    surfaceY = yy;
                }
            }
        }
    }
    return Math.min(surfaceY, CHUNK_HEIGHT - 1);
}

/**
 * One shared "sea level" for the connected body: flood air up to that Y only in XZ columns reachable
 * through some passable layer at ≤ surface (fills underwater pockets; won't cross solid dams; avoids
 * filling the whole square when the middle is land).
 */
function fillBasinToSharedSurface(
    world: VoxelWorld,
    centerX: number,
    sourceY: number,
    centerZ: number,
    waterId: number,
) {
    const minX = centerX - WATER_SETTLE_RADIUS_BLOCKS;
    const maxX = centerX + WATER_SETTLE_RADIUS_BLOCKS;
    const minZ = centerZ - WATER_SETTLE_RADIUS_BLOCKS;
    const maxZ = centerZ + WATER_SETTLE_RADIUS_BLOCKS;

    const surfaceY = computeLakeSurfaceY(world, minX, maxX, minZ, maxZ, sourceY);

    world.bulkUpdateDepth++;
    try {
        const xzKey = (xx: number, zz: number) => `${xx},${zz}`;
        const visited = new Set<string>();
        const q: [number, number][] = [];

        for (let xx = minX; xx <= maxX; xx++) {
            for (let zz = minZ; zz <= maxZ; zz++) {
                if (columnContainsWater(world, xx, zz)) {
                    const k = xzKey(xx, zz);
                    if (!visited.has(k)) {
                        visited.add(k);
                        q.push([xx, zz]);
                    }
                }
            }
        }

        if (q.length === 0) {
            const k = xzKey(centerX, centerZ);
            visited.add(k);
            q.push([centerX, centerZ]);
        }

        let qi = 0;
        while (qi < q.length) {
            const [xx, zz] = q[qi++]!;

            for (let yy = 1; yy <= surfaceY; yy++) {
                if (world.getBlock(xx, yy, zz) === 0) {
                    world.setBlock(xx, yy, zz, waterId);
                }
            }

            for (const [dx, dz] of HORIZONTAL_WATER_DIRS) {
                const nx = xx + dx;
                const nz = zz + dz;
                if (nx < minX || nx > maxX || nz < minZ || nz > maxZ) {
                    continue;
                }
                const nk = xzKey(nx, nz);
                if (visited.has(nk)) {
                    continue;
                }
                if (!columnsConnectHorizontally(world, xx, zz, nx, nz, surfaceY)) {
                    continue;
                }
                visited.add(nk);
                q.push([nx, nz]);
            }
        }
    } finally {
        world.bulkUpdateDepth--;
    }
}

export interface VoxelWorldServerResources {
    world: VoxelWorld;
}
