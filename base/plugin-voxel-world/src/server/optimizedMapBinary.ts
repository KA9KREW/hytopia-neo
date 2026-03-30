/**
 * Versioned binary sidecar for optimized voxel maps (`*.optimized.bin`).
 * Chunk payloads match JSON sidecar: gzip of little-endian u32 block IDs (CHUNK_VOLUME words).
 * Reads use per-chunk I/O with bigint offsets so multi-GB files work without loading the whole file.
 */
import { open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";

import type { ThinProceduralMeta } from "./mapJsonStreaming.js";

export const OPTIMIZED_BIN_MAGIC = Buffer.from("HYMAPB1\0", "ascii");
export const OPTIMIZED_BIN_FORMAT_VERSION = 1;
/** Fixed header size (bytes). */
export const OPTIMIZED_BIN_HEADER_BYTES = 64;
/** One index entry: chunkX, chunkZ, payloadOffset u64, payloadLength u32 */
export const OPTIMIZED_BIN_INDEX_ENTRY_BYTES = 24;
/** Trailing u64: byte offset where the index array starts. */
export const OPTIMIZED_BIN_FOOTER_BYTES = 8;

/** Node `FileHandle.write`/`read` position typing is `number` in this toolchain; offsets stay < 2^53 for real maps. */
function posNumber(pos: bigint): number {
    if (pos > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("optimized .bin: offset exceeds Number.MAX_SAFE_INTEGER");
    }
    return Number(pos);
}

export type RawBlockType = {
    id: number;
    name: string;
    textureUri: string;
    isMultiTexture?: boolean;
    transparent?: boolean;
    isLiquid?: boolean;
    isCustom?: boolean;
};

export type OptimizedBinHeaderInfo = {
    formatVersion: number;
    blockTypes: RawBlockType[];
    thinProcedural?: ThinProceduralMeta;
    chunkCount: number;
    /** Byte offset of first chunk gzip payload (after header + JSON + alignment). */
    dataSectionStart: bigint;
    /** Byte offset of first index entry. */
    indexOffset: bigint;
    fileSize: bigint;
};

function isThinProceduralMeta(value: unknown): value is ThinProceduralMeta {
    if (!value || typeof value !== "object") {
        return false;
    }
    const o = value as Record<string, unknown>;
    return (
        typeof o.seed === "string"
        && typeof o.widthBlocks === "number"
        && typeof o.depthBlocks === "number"
        && typeof o.heightBlocks === "number"
    );
}

function parseBlockTypesJson(json: string): RawBlockType[] {
    const v = JSON.parse(json) as unknown;
    if (!Array.isArray(v)) {
        throw new Error("optimized .bin: blockTypes JSON is not an array");
    }
    return v as RawBlockType[];
}

export function decodeGzipChunkToBlockIds(compressed: Buffer, chunkVolume: number): number[] {
    try {
        const raw = gunzipSync(compressed);
        const blocks = Array(chunkVolume).fill(0);
        const maxBlocks = Math.min(chunkVolume, Math.floor(raw.length / 4));
        for (let i = 0; i < maxBlocks; i++) {
            blocks[i] = raw.readUInt32LE(i * 4);
        }
        return blocks;
    } catch {
        return Array(chunkVolume).fill(0);
    }
}

export function encodeChunkBlocksToGzip(blocks: number[], chunkVolume: number): Buffer {
    const raw = Buffer.alloc(chunkVolume * 4);
    for (let i = 0; i < chunkVolume; i++) {
        raw.writeUInt32LE((blocks[i] ?? 0) >>> 0, i * 4);
    }
    return gzipSync(raw);
}

async function readExactly(
    fh: FileHandle,
    length: number,
    position: bigint,
): Promise<Buffer> {
    const buf = Buffer.allocUnsafe(length);
    let off = 0;
    let pos = position;
    while (off < length) {
        const { bytesRead } = await fh.read(buf, off, length - off, posNumber(pos));
        if (bytesRead === 0) {
            throw new Error(`optimized .bin: unexpected EOF at offset ${pos}`);
        }
        off += bytesRead;
        pos += BigInt(bytesRead);
    }
    return buf;
}

/**
 * Validate magic + parse header and small JSON payloads (does not read chunk blobs).
 */
export async function readOptimizedBinHeaderInfo(binPath: string): Promise<OptimizedBinHeaderInfo> {
    const st = await stat(binPath);
    const fileSize = BigInt(st.size);
    if (fileSize < BigInt(OPTIMIZED_BIN_HEADER_BYTES + OPTIMIZED_BIN_FOOTER_BYTES)) {
        throw new Error(`optimized .bin: file too small (${binPath})`);
    }

    const fh = await open(binPath, "r");
    try {
        const head = await readExactly(fh, OPTIMIZED_BIN_HEADER_BYTES, 0n);
        if (!head.subarray(0, 8).equals(OPTIMIZED_BIN_MAGIC)) {
            throw new Error(`optimized .bin: bad magic (${binPath})`);
        }
        const formatVersion = head.readUInt32LE(8);
        if (formatVersion !== OPTIMIZED_BIN_FORMAT_VERSION) {
            throw new Error(`optimized .bin: unsupported format version ${formatVersion} (${binPath})`);
        }
        const blockTypesLen = head.readUInt32LE(24);
        const thinLen = head.readUInt32LE(28);
        const chunkCount = head.readUInt32LE(32);
        if (blockTypesLen > 256 * 1024 * 1024) {
            throw new Error("optimized .bin: blockTypes JSON length unreasonable");
        }
        if (thinLen > 1024 * 1024) {
            throw new Error("optimized .bin: thinProcedural JSON length unreasonable");
        }

        const btStart = BigInt(OPTIMIZED_BIN_HEADER_BYTES);
        const btBuf = await readExactly(fh, blockTypesLen, btStart);
        const blockTypesJson = btBuf.toString("utf8");
        const blockTypes = parseBlockTypesJson(blockTypesJson);

        let thinProcedural: ThinProceduralMeta | undefined;
        let dataStart = btStart + BigInt(blockTypesLen);
        if (thinLen > 0) {
            const thinBuf = await readExactly(fh, thinLen, dataStart);
            const parsed = JSON.parse(thinBuf.toString("utf8")) as unknown;
            if (!isThinProceduralMeta(parsed)) {
                throw new Error("optimized .bin: invalid thinProcedural JSON");
            }
            thinProcedural = parsed;
            dataStart += BigInt(thinLen);
        }

        const misalign = Number(dataStart % 8n);
        if (misalign !== 0) {
            dataStart += BigInt(8 - misalign);
        }

        const footerPos = fileSize - BigInt(OPTIMIZED_BIN_FOOTER_BYTES);
        const footer = await readExactly(fh, OPTIMIZED_BIN_FOOTER_BYTES, footerPos);
        const indexOffset = footer.readBigUInt64LE(0);

        const indexBytes = BigInt(chunkCount) * BigInt(OPTIMIZED_BIN_INDEX_ENTRY_BYTES);
        if (indexOffset + indexBytes + BigInt(OPTIMIZED_BIN_FOOTER_BYTES) !== fileSize) {
            throw new Error("optimized .bin: index size / file size mismatch");
        }
        if (indexOffset < dataStart) {
            throw new Error("optimized .bin: index overlaps data section");
        }

        return {
            formatVersion,
            blockTypes,
            thinProcedural,
            chunkCount,
            dataSectionStart: dataStart,
            indexOffset,
            fileSize,
        };
    } finally {
        await fh.close();
    }
}

export type BinChunkIndexEntry = {
    chunkX: number;
    chunkZ: number;
    payloadOffset: bigint;
    payloadLength: number;
};

export async function readOptimizedBinIndex(binPath: string, info: OptimizedBinHeaderInfo): Promise<BinChunkIndexEntry[]> {
    if (info.chunkCount === 0) {
        return [];
    }
    const fh = await open(binPath, "r");
    try {
        const total = info.chunkCount * OPTIMIZED_BIN_INDEX_ENTRY_BYTES;
        const buf = await readExactly(fh, total, info.indexOffset);
        const out: BinChunkIndexEntry[] = [];
        let o = 0;
        for (let i = 0; i < info.chunkCount; i++) {
            const chunkX = buf.readInt32LE(o);
            const chunkZ = buf.readInt32LE(o + 4);
            const payloadOffset = buf.readBigUInt64LE(o + 8);
            const payloadLength = buf.readUInt32LE(o + 16);
            o += OPTIMIZED_BIN_INDEX_ENTRY_BYTES;
            out.push({ chunkX, chunkZ, payloadOffset, payloadLength });
        }
        return out;
    } finally {
        await fh.close();
    }
}

/**
 * Stream each chunk: read gzip payload from disk, decode, invoke callback. Bounded RAM.
 */
export async function forEachOptimizedBinChunk(
    binPath: string,
    info: OptimizedBinHeaderInfo,
    chunkVolume: number,
    onChunk: (chunkX: number, chunkZ: number, blockIds: number[]) => Promise<void>,
    onProgress?: (done: number, total: number) => void,
): Promise<void> {
    if (info.chunkCount === 0) {
        return;
    }
    const index = await readOptimizedBinIndex(binPath, info);
    const fh = await open(binPath, "r");
    try {
        for (let i = 0; i < index.length; i++) {
            const e = index[i]!;
            const compressed = await readExactly(fh, e.payloadLength, e.payloadOffset);
            const blockIds = decodeGzipChunkToBlockIds(compressed, chunkVolume);
            await onChunk(e.chunkX, e.chunkZ, blockIds);
            onProgress?.(i + 1, index.length);
        }
    } finally {
        await fh.close();
    }
}

function writeHeaderPlaceholder(): Buffer {
    const h = Buffer.alloc(OPTIMIZED_BIN_HEADER_BYTES);
    OPTIMIZED_BIN_MAGIC.copy(h, 0);
    h.writeUInt32LE(OPTIMIZED_BIN_FORMAT_VERSION, 8);
    h.writeUInt32LE(0, 12);
    h.writeBigUInt64LE(0n, 16);
    h.writeUInt32LE(0, 24);
    h.writeUInt32LE(0, 28);
    h.writeUInt32LE(0, 32);
    h.writeUInt32LE(OPTIMIZED_BIN_HEADER_BYTES, 36);
    return h;
}

function patchHeader(
    buf: Buffer,
    fileSize: bigint,
    blockTypesLen: number,
    thinLen: number,
    chunkCount: number,
): void {
    buf.writeBigUInt64LE(fileSize, 16);
    buf.writeUInt32LE(blockTypesLen, 24);
    buf.writeUInt32LE(thinLen, 28);
    buf.writeUInt32LE(chunkCount, 32);
}

/**
 * Write `*.optimized.bin` from in-memory chunk builders (streaming seed / exporters).
 */
export async function writeOptimizedMapBinaryFile(
    binPath: string,
    args: {
        blockTypes: RawBlockType[];
        thinProcedural?: ThinProceduralMeta;
        chunks: Array<{ x: number; z: number; blocks: number[] }>;
        chunkVolume: number;
    },
    hooks?: { onProgress?: (percent: number, detail: string) => void },
): Promise<void> {
    const { blockTypes, thinProcedural, chunks, chunkVolume } = args;
    const blockTypesJson = Buffer.from(JSON.stringify(blockTypes), "utf8");
    const thinBuf = thinProcedural
        ? Buffer.from(JSON.stringify(thinProcedural), "utf8")
        : Buffer.alloc(0);

    const fh = await open(binPath, "w");
    let pos = 0n;
    try {
        const header = writeHeaderPlaceholder();
        await fh.write(header, 0, header.length, posNumber(pos));
        pos += BigInt(header.length);

        await fh.write(blockTypesJson, 0, blockTypesJson.length, posNumber(pos));
        pos += BigInt(blockTypesJson.length);

        if (thinBuf.length > 0) {
            await fh.write(thinBuf, 0, thinBuf.length, posNumber(pos));
            pos += BigInt(thinBuf.length);
        }

        const misalign = Number(pos % 8n);
        if (misalign !== 0) {
            const pad = Buffer.alloc(8 - misalign);
            await fh.write(pad, 0, pad.length, posNumber(pos));
            pos += BigInt(pad.length);
        }

        const indexEntries: BinChunkIndexEntry[] = [];
        const n = chunks.length;
        const stride = Math.max(1, Math.floor(n / 40));

        for (let i = 0; i < n; i++) {
            const ch = chunks[i]!;
            const gzipPayload = encodeChunkBlocksToGzip(ch.blocks, chunkVolume);
            const payloadOffset = pos;
            await fh.write(gzipPayload, 0, gzipPayload.length, posNumber(pos));
            pos += BigInt(gzipPayload.length);
            indexEntries.push({
                chunkX: ch.x,
                chunkZ: ch.z,
                payloadOffset,
                payloadLength: gzipPayload.length,
            });

            if (hooks?.onProgress && (i % stride === 0 || i === n - 1)) {
                const pct = 88 + Math.floor(((i + 1) / Math.max(1, n)) * 8);
                hooks.onProgress(Math.min(96, pct), `Writing optimized .bin… ${i + 1} / ${n} chunks`);
            }
        }

        const indexOffset = pos;
        const indexLen = n * OPTIMIZED_BIN_INDEX_ENTRY_BYTES;
        if (indexLen > 0) {
            const indexBuf = Buffer.allocUnsafe(indexLen);
            let o = 0;
            for (const e of indexEntries) {
                indexBuf.writeInt32LE(e.chunkX, o);
                indexBuf.writeInt32LE(e.chunkZ, o + 4);
                indexBuf.writeBigUInt64LE(e.payloadOffset, o + 8);
                indexBuf.writeUInt32LE(e.payloadLength, o + 16);
                o += OPTIMIZED_BIN_INDEX_ENTRY_BYTES;
            }
            await fh.write(indexBuf, 0, indexBuf.length, posNumber(pos));
            pos += BigInt(indexBuf.length);
        }

        const footer = Buffer.alloc(OPTIMIZED_BIN_FOOTER_BYTES);
        footer.writeBigUInt64LE(indexOffset, 0);
        await fh.write(footer, 0, footer.length, posNumber(pos));
        pos += BigInt(footer.length);

        const fileSize = pos;
        patchHeader(header, fileSize, blockTypesJson.length, thinBuf.length, n);
        await fh.write(header, 0, header.length, 0);

        hooks?.onProgress?.(100, `Wrote optimized .bin (${fileSize.toString()} bytes)`);
    } finally {
        await fh.close();
    }
}

/** Column-section volume: 16×256×16 (matches voxel plugin). */
export const OPTIMIZED_MAP_CHUNK_VOLUME = 16 * 256 * 16;

/** Tiny stub for thin procedural maps (no baked chunks). */
export async function writeThinProceduralOptimizedBin(
    binPath: string,
    blockTypes: RawBlockType[],
    thin: ThinProceduralMeta,
): Promise<void> {
    await writeOptimizedMapBinaryFile(
        binPath,
        { blockTypes, thinProcedural: thin, chunks: [], chunkVolume: OPTIMIZED_MAP_CHUNK_VOLUME },
        undefined,
    );
}
