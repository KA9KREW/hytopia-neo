function traderStockKey(mapId: string, traderId: string): string {
    return `${mapId}::${traderId}`;
}

const registry = new Map<string, number[]>();

function mulberry32(seed: number): () => number {
    return () => {
        let t = (seed += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hashString(s: string): number {
    let h = 0;
    for (let i = 0; i < s.length; i++) {
        h = Math.imul(31, h) + s.charCodeAt(i)!;
        h |= 0;
    }
    return h;
}

/** Fresh stock counts per offer slot (session or restored from save). */
export function initTraderSlotStock(offerCount: number, seedStr: string): number[] {
    const rng = mulberry32((hashString(seedStr) ^ 0x9e3779b9) >>> 0);
    return Array.from({ length: offerCount }, () => 3 + Math.floor(rng() * 7));
}

export function getOrInitTraderStock(
    mapId: string,
    traderId: string,
    offerCount: number,
    seedStr: string,
): number[] {
    const k = traderStockKey(mapId, traderId);
    const cur = registry.get(k);
    if (cur && cur.length === offerCount) {
        return cur;
    }
    const next = initTraderSlotStock(offerCount, seedStr);
    registry.set(k, next);
    return next;
}

export function snapshotTraderStockForMap(mapId: string): Record<string, number[]> | undefined {
    const prefix = `${mapId}::`;
    const out: Record<string, number[]> = {};
    for (const [key, arr] of registry) {
        if (key.startsWith(prefix)) {
            const tid = key.slice(prefix.length);
            out[tid] = [...arr];
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

export function applyTraderStockFromSave(mapId: string, data: Record<string, number[]> | undefined): void {
    if (!data) {
        return;
    }
    for (const tid of Object.keys(data)) {
        const arr = data[tid];
        if (!Array.isArray(arr) || arr.length === 0) {
            continue;
        }
        registry.set(
            traderStockKey(mapId, tid),
            arr.map(x => Math.max(0, Math.floor(Number(x) || 0))),
        );
    }
}

export function clearTraderStockForMap(mapId: string): void {
    const prefix = `${mapId}::`;
    for (const k of [...registry.keys()]) {
        if (k.startsWith(prefix)) {
            registry.delete(k);
        }
    }
}
