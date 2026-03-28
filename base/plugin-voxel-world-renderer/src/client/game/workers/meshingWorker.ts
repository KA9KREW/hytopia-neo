import type { BlockFace, BlockFaceUvs, UvRect } from "../resources/TextureAtlas";
import type {
    ChunkMeshLayerBuffers,
    MeshingWorkerMessage,
    MeshingWorkerResponse,
    NeighborChunkBlocks,
    NeighborChunkSunlight,
} from "./meshingWorkerTypes";
import {
    CHUNK_AREA,
    CHUNK_HEIGHT,
    CHUNK_SIZE,
    SECTION_COUNT,
} from "./meshingWorkerTypes";

type FaceDefinition = {
    dir: readonly [number, number, number];
    corners: readonly (readonly [number, number, number])[];
    face: BlockFace;
    shade: number;
};

const EAST_WEST_SHADE = 1;
const MAX_SUNLIGHT = 15;
const FALLBACK_UV: UvRect = { uMin: 0, vMin: 0, uMax: 1, vMax: 1 };

const FACES: FaceDefinition[] = [
    { dir: [1, 0, 0], corners: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]], face: "PX", shade: EAST_WEST_SHADE },
    { dir: [-1, 0, 0], corners: [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]], face: "NX", shade: EAST_WEST_SHADE },
    { dir: [0, 1, 0], corners: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]], face: "PY", shade: 1 },
    { dir: [0, -1, 0], corners: [[0, 0, 1], [0, 0, 0], [1, 0, 0], [1, 0, 1]], face: "NY", shade: 1 },
    { dir: [0, 0, 1], corners: [[1, 0, 1], [1, 1, 1], [0, 1, 1], [0, 0, 1]], face: "PZ", shade: 1 },
    { dir: [0, 0, -1], corners: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]], face: "NZ", shade: 1 },
];

type Vec3 = [number, number, number];
type AOVertexNeighbors = [Vec3, Vec3, Vec3];
type AOFaceNeighbors = [AOVertexNeighbors, AOVertexNeighbors, AOVertexNeighbors, AOVertexNeighbors];

const AO_FACE_NEIGHBORS: Record<BlockFace, AOFaceNeighbors> = {
    PX: [
        [[1, -1, 0], [1, 0, -1], [1, -1, -1]],
        [[1, 1, 0], [1, 0, -1], [1, 1, -1]],
        [[1, 1, 0], [1, 0, 1], [1, 1, 1]],
        [[1, -1, 0], [1, 0, 1], [1, -1, 1]],
    ],
    NX: [
        [[-1, -1, 0], [-1, 0, 1], [-1, -1, 1]],
        [[-1, 1, 0], [-1, 0, 1], [-1, 1, 1]],
        [[-1, 1, 0], [-1, 0, -1], [-1, 1, -1]],
        [[-1, -1, 0], [-1, 0, -1], [-1, -1, -1]],
    ],
    PY: [
        [[-1, 1, 0], [0, 1, -1], [-1, 1, -1]],
        [[-1, 1, 0], [0, 1, 1], [-1, 1, 1]],
        [[1, 1, 0], [0, 1, 1], [1, 1, 1]],
        [[1, 1, 0], [0, 1, -1], [1, 1, -1]],
    ],
    NY: [
        [[-1, -1, 0], [0, -1, -1], [-1, -1, -1]],
        [[1, -1, 0], [0, -1, -1], [1, -1, -1]],
        [[1, -1, 0], [0, -1, 1], [1, -1, 1]],
        [[-1, -1, 0], [0, -1, 1], [-1, -1, 1]],
    ],
    PZ: [
        [[1, 0, 1], [0, -1, 1], [1, -1, 1]],
        [[1, 0, 1], [0, 1, 1], [1, 1, 1]],
        [[-1, 0, 1], [0, 1, 1], [-1, 1, 1]],
        [[-1, 0, 1], [0, -1, 1], [-1, -1, 1]],
    ],
    NZ: [
        [[-1, 0, -1], [0, -1, -1], [-1, -1, -1]],
        [[-1, 0, -1], [0, 1, -1], [-1, 1, -1]],
        [[1, 0, -1], [0, 1, -1], [1, 1, -1]],
        [[1, 0, -1], [0, -1, -1], [1, -1, -1]],
    ],
};

const blockRenderConfigs = new Map<number, BlockFaceUvs>();

type MeshBucket = {
    positions: number[];
    uvs: number[];
    uvBoundsMinValues: number[];
    uvBoundsMaxValues: number[];
    aoValues: number[];
    shadeValues: number[];
    sunlightValues: number[];
    liquidMaskValues: number[] | null;
    indices: number[];
    vertexOffset: number;
};

function createBucket(withLiquidMask: boolean): MeshBucket {
    return {
        positions: [],
        uvs: [],
        uvBoundsMinValues: [],
        uvBoundsMaxValues: [],
        aoValues: [],
        shadeValues: [],
        sunlightValues: [],
        liquidMaskValues: withLiquidMask ? [] : null,
        indices: [],
        vertexOffset: 0,
    };
}

function pushFace(
    bucket: MeshBucket,
    lx: number,
    ly: number,
    lz: number,
    corners: readonly (readonly [number, number, number])[],
    uvRect: UvRect,
    faceAO: [number, number, number, number],
    faceSunlight: [number, number, number, number],
    shade: number,
    liquidMask: number,
) {
    for (const [cx, cy, cz] of corners) {
        bucket.positions.push(lx + cx, ly + cy, lz + cz);
    }

    bucket.uvs.push(
        uvRect.uMax, uvRect.vMax,
        uvRect.uMax, uvRect.vMin,
        uvRect.uMin, uvRect.vMin,
        uvRect.uMin, uvRect.vMax,
    );

    for (let i = 0; i < faceAO.length; i++) {
        bucket.uvBoundsMinValues.push(uvRect.uMin, uvRect.vMin);
        bucket.uvBoundsMaxValues.push(uvRect.uMax, uvRect.vMax);
        bucket.aoValues.push(faceAO[i] / 3);
        bucket.shadeValues.push(shade);
        bucket.sunlightValues.push(faceSunlight[i]);
        if (bucket.liquidMaskValues) {
            bucket.liquidMaskValues.push(liquidMask);
        }
    }

    const v = bucket.vertexOffset;
    if (faceAO[0] + faceAO[2] > faceAO[1] + faceAO[3]) {
        bucket.indices.push(v, v + 1, v + 3, v + 1, v + 2, v + 3);
    } else {
        bucket.indices.push(v, v + 1, v + 2, v, v + 2, v + 3);
    }
    bucket.vertexOffset += 4;
}

function bucketToLayerBuffers(bucket: MeshBucket): ChunkMeshLayerBuffers {
    const base: ChunkMeshLayerBuffers = {
        positions: new Float32Array(bucket.positions),
        uvs: new Float32Array(bucket.uvs),
        uvBoundsMin: new Float32Array(bucket.uvBoundsMinValues),
        uvBoundsMax: new Float32Array(bucket.uvBoundsMaxValues),
        ao: new Float32Array(bucket.aoValues),
        shade: new Float32Array(bucket.shadeValues),
        sunlight: new Float32Array(bucket.sunlightValues),
        indices: new Uint32Array(bucket.indices),
    };
    if (bucket.liquidMaskValues && bucket.liquidMaskValues.length > 0) {
        base.liquidMask = new Float32Array(bucket.liquidMaskValues);
    }
    return base;
}

function getNeighborKey(cx: number, cz: number): keyof NeighborChunkBlocks | null {
    if (cx === 1 && cz === 0) return "px";
    if (cx === -1 && cz === 0) return "nx";
    if (cx === 0 && cz === 1) return "pz";
    if (cx === 0 && cz === -1) return "nz";
    if (cx === 1 && cz === 1) return "pxpz";
    if (cx === 1 && cz === -1) return "pxnz";
    if (cx === -1 && cz === 1) return "nxpz";
    if (cx === -1 && cz === -1) return "nxnz";
    return null;
}

function readChunkBlock(blocks: number[] | undefined, lx: number, ly: number, lz: number): number {
    if (!blocks || ly < 0 || ly >= CHUNK_HEIGHT) return 0;
    if (lx < 0 || lx >= CHUNK_SIZE || lz < 0 || lz >= CHUNK_SIZE) return 0;
    return blocks[ly * CHUNK_AREA + lz * CHUNK_SIZE + lx] ?? 0;
}

function getBlockAtLocal(
    centerBlocks: number[],
    neighborBlocks: NeighborChunkBlocks,
    lx: number,
    ly: number,
    lz: number,
): number {
    if (ly < 0 || ly >= CHUNK_HEIGHT) return 0;

    const cx = lx < 0 ? -1 : lx >= CHUNK_SIZE ? 1 : 0;
    const cz = lz < 0 ? -1 : lz >= CHUNK_SIZE ? 1 : 0;

    if (cx === 0 && cz === 0) {
        return readChunkBlock(centerBlocks, lx, ly, lz);
    }

    const key = getNeighborKey(cx, cz);
    if (!key) return 0;
    const neighbor = neighborBlocks[key];
    const nlx = lx - cx * CHUNK_SIZE;
    const nlz = lz - cz * CHUNK_SIZE;
    return readChunkBlock(neighbor, nlx, ly, nlz);
}

function readChunkSunlight(sunlight: Uint8Array | undefined, lx: number, ly: number, lz: number): number {
    if (!sunlight || ly < 0 || ly >= CHUNK_HEIGHT) return MAX_SUNLIGHT;
    if (lx < 0 || lx >= CHUNK_SIZE || lz < 0 || lz >= CHUNK_SIZE) return MAX_SUNLIGHT;
    return sunlight[ly * CHUNK_AREA + lz * CHUNK_SIZE + lx] ?? MAX_SUNLIGHT;
}

function getSunlightAtLocal(
    centerSunlight: Uint8Array | undefined,
    neighborSunlight: NeighborChunkSunlight,
    lx: number,
    ly: number,
    lz: number,
): number {
    if (ly < 0 || ly >= CHUNK_HEIGHT) return MAX_SUNLIGHT;

    const cx = lx < 0 ? -1 : lx >= CHUNK_SIZE ? 1 : 0;
    const cz = lz < 0 ? -1 : lz >= CHUNK_SIZE ? 1 : 0;

    if (cx === 0 && cz === 0) {
        return readChunkSunlight(centerSunlight, lx, ly, lz);
    }

    const key = getNeighborKey(cx, cz);
    if (!key) return MAX_SUNLIGHT;
    const neighbor = neighborSunlight[key];
    const nlx = lx - cx * CHUNK_SIZE;
    const nlz = lz - cz * CHUNK_SIZE;
    return readChunkSunlight(neighbor, nlx, ly, nlz);
}

function vertexAO(side1: boolean, side2: boolean, corner: boolean): number {
    if (side1 && side2) return 0;
    return 3 - (Number(side1) + Number(side2) + Number(corner));
}

function computeFaceAO(
    centerBlocks: number[],
    neighborBlocks: NeighborChunkBlocks,
    lx: number,
    ly: number,
    lz: number,
    face: BlockFace,
): [number, number, number, number] {
    const neighbors = AO_FACE_NEIGHBORS[face];
    const result: [number, number, number, number] = [0, 0, 0, 0];

    for (let i = 0; i < 4; i++) {
        const offsets = neighbors[i];
        const s1 = getBlockAtLocal(centerBlocks, neighborBlocks, lx + offsets[0][0], ly + offsets[0][1], lz + offsets[0][2]) !== 0;
        const s2 = getBlockAtLocal(centerBlocks, neighborBlocks, lx + offsets[1][0], ly + offsets[1][1], lz + offsets[1][2]) !== 0;
        const c = getBlockAtLocal(centerBlocks, neighborBlocks, lx + offsets[2][0], ly + offsets[2][1], lz + offsets[2][2]) !== 0;
        result[i] = vertexAO(s1, s2, c);
    }

    return result;
}

function computeFaceSunlight(
    centerSunlight: Uint8Array | undefined,
    neighborSunlight: NeighborChunkSunlight,
    lx: number,
    ly: number,
    lz: number,
    dir: readonly [number, number, number],
    corners: readonly (readonly [number, number, number])[],
): [number, number, number, number] {
    const [dx, dy, dz] = dir;
    const normalAxis = dx !== 0 ? 0 : dy !== 0 ? 1 : 2;
    const base: [number, number, number] = [lx + dx, ly + dy, lz + dz];
    const result: [number, number, number, number] = [0, 0, 0, 0];

    for (let i = 0; i < 4; i++) {
        const corner = corners[i];
        const ranges: [number, number][] = [
            [0, 0],
            [0, 0],
            [0, 0],
        ];

        for (let axis = 0; axis < 3; axis++) {
            if (axis === normalAxis) continue;
            const c = corner[axis];
            ranges[axis] = [c - 1, c];
        }

        let maxSample = 0;
        if (normalAxis === 0) {
            for (let oy = ranges[1][0]; oy <= ranges[1][1]; oy++) {
                for (let oz = ranges[2][0]; oz <= ranges[2][1]; oz++) {
                    maxSample = Math.max(
                        maxSample,
                        getSunlightAtLocal(centerSunlight, neighborSunlight, base[0], base[1] + oy, base[2] + oz),
                    );
                }
            }
        } else if (normalAxis === 1) {
            for (let ox = ranges[0][0]; ox <= ranges[0][1]; ox++) {
                for (let oz = ranges[2][0]; oz <= ranges[2][1]; oz++) {
                    maxSample = Math.max(
                        maxSample,
                        getSunlightAtLocal(centerSunlight, neighborSunlight, base[0] + ox, base[1], base[2] + oz),
                    );
                }
            }
        } else {
            for (let ox = ranges[0][0]; ox <= ranges[0][1]; ox++) {
                for (let oy = ranges[1][0]; oy <= ranges[1][1]; oy++) {
                    maxSample = Math.max(
                        maxSample,
                        getSunlightAtLocal(centerSunlight, neighborSunlight, base[0] + ox, base[1] + oy, base[2]),
                    );
                }
            }
        }

        result[i] = maxSample / MAX_SUNLIGHT;
    }

    return result;
}

self.onmessage = (e: MessageEvent<MeshingWorkerMessage>) => {
    const msg = e.data;

    if (msg.type === "initBlockRenderConfigs") {
        blockRenderConfigs.clear();
        for (const [id, uvs] of msg.entries) {
            blockRenderConfigs.set(id, uvs);
        }
        return;
    }

    const sectionIndexes = Array.from(new Set(msg.sectionIndexes))
        .filter(sectionIndex => sectionIndex >= 0 && sectionIndex < SECTION_COUNT)
        .sort((a, b) => a - b);
    const transparentIds = new Set(msg.transparentBlockIds);
    const liquidIds = new Set(msg.liquidBlockIds);
    const clampedHighestEverBlockY = Math.max(-1, Math.min(CHUNK_HEIGHT - 1, msg.highestEverBlockY));
    const clampedLowestEverBlockY = Math.max(-1, Math.min(CHUNK_HEIGHT - 1, msg.lowestEverBlockY));
    const hasEverBlocks =
        clampedHighestEverBlockY >= 0 &&
        clampedLowestEverBlockY >= 0 &&
        clampedLowestEverBlockY <= clampedHighestEverBlockY;

    const opaqueBucket = createBucket(false);
    const transparentBucket = createBucket(true);

    if (hasEverBlocks) {
        for (const sectionIndex of sectionIndexes) {
            const yStart = sectionIndex * 16;
            const yEnd = yStart + 16;
            const yMin = Math.max(yStart, clampedLowestEverBlockY);
            const yMaxExclusive = Math.min(yEnd, clampedHighestEverBlockY + 1);
            if (yMaxExclusive <= yMin) {
                continue;
            }

            for (let ly = yMin; ly < yMaxExclusive; ly++) {
                for (let lz = 0; lz < CHUNK_SIZE; lz++) {
                    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
                        const blockId = msg.chunkBlocks[ly * CHUNK_AREA + lz * CHUNK_SIZE + lx] ?? 0;
                        if (blockId === 0) continue;

                        const faceUvs = blockRenderConfigs.get(blockId);
                        const blockIsTransparent = transparentIds.has(blockId);
                        const bucket = blockIsTransparent ? transparentBucket : opaqueBucket;
                        const liquidMask = liquidIds.has(blockId) ? 1 : 0;

                        for (const { dir, corners, face, shade } of FACES) {
                            const [dx, dy, dz] = dir;
                            const neighborBlockId = getBlockAtLocal(
                                msg.chunkBlocks,
                                msg.neighborBlocks,
                                lx + dx,
                                ly + dy,
                                lz + dz,
                            );
                            if (neighborBlockId !== 0 && !transparentIds.has(neighborBlockId)) {
                                continue;
                            }

                            const uvRect = faceUvs?.[face] ?? FALLBACK_UV;
                            let faceAO = computeFaceAO(msg.chunkBlocks, msg.neighborBlocks, lx, ly, lz, face);
                            if (liquidIds.has(blockId)) {
                                faceAO = [3, 3, 3, 3];
                            }
                            const faceSunlight = computeFaceSunlight(
                                msg.chunkSunlight,
                                msg.neighborSunlight,
                                lx,
                                ly,
                                lz,
                                dir,
                                corners,
                            );

                            pushFace(
                                bucket,
                                lx,
                                ly,
                                lz,
                                corners,
                                uvRect,
                                faceAO,
                                faceSunlight,
                                shade,
                                liquidMask,
                            );
                        }
                    }
                }
            }
        }
    }

    const hasOpaqueGeometry = opaqueBucket.positions.length > 0;
    const hasTransparentGeometry = transparentBucket.positions.length > 0;

    const response: MeshingWorkerResponse = {
        type: "chunkMeshResult",
        requestId: msg.requestId,
        chunkIndex: msg.chunkIndex,
        hasOpaqueGeometry,
        hasTransparentGeometry,
        opaque: hasOpaqueGeometry ? bucketToLayerBuffers(opaqueBucket) : undefined,
        transparent: hasTransparentGeometry ? bucketToLayerBuffers(transparentBucket) : undefined,
    };

    const transferables: Transferable[] = [];
    const pushLayer = (layer: ChunkMeshLayerBuffers | undefined) => {
        if (!layer) return;
        transferables.push(layer.positions.buffer);
        transferables.push(layer.uvs.buffer);
        transferables.push(layer.uvBoundsMin.buffer);
        transferables.push(layer.uvBoundsMax.buffer);
        transferables.push(layer.ao.buffer);
        transferables.push(layer.shade.buffer);
        transferables.push(layer.sunlight.buffer);
        transferables.push(layer.indices.buffer);
        if (layer.liquidMask) transferables.push(layer.liquidMask.buffer);
    };
    pushLayer(response.opaque);
    pushLayer(response.transparent);

    (self as unknown as Worker).postMessage(response, transferables);
};
