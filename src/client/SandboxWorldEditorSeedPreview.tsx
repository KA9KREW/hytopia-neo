import { useEffect, useRef } from "react";
import { computePreviewData, deriveWorldFromSeed, seedStringToNumber } from "../shared/worldEditorSeed/index.ts";

const PREVIEW_COLORS: Record<string, [number, number, number]> = {
    blue: [21, 101, 192],
    green: [74, 150, 66],
    grey: [120, 120, 130],
    white: [255, 255, 255],
    sand: [210, 180, 120],
};

const DEFAULT_MAX_PREVIEW_PIXELS = 50_000;

function previewGridSize(width: number, depth: number, maxPx: number): { pw: number; pd: number } {
    let pw = Math.max(16, Math.floor(width));
    let pd = Math.max(16, Math.floor(depth));
    if (pw * pd <= maxPx) {
        return { pw, pd };
    }
    const s = Math.sqrt(maxPx / (pw * pd));
    return { pw: Math.max(16, Math.floor(pw * s)), pd: Math.max(16, Math.floor(pd * s)) };
}

export type SandboxWorldEditorSeedPreviewProps = {
    seed: string;
    /** World X extent (blocks). */
    widthBlocks: number;
    /** World Z extent (blocks). */
    depthBlocks: number;
    /** World Y height (blocks) — affects sea level in derive. */
    heightBlocks: number;
    maxPreviewPixels?: number;
    maxWorldEdge?: number;
    maxWorldHeight?: number;
};

/**
 * 1:1 topography preview matching HYTOPIA World Editor `SeedGeneratorToolOptionsSection` / `computePreviewData`.
 */
export function SandboxWorldEditorSeedPreview(props: SandboxWorldEditorSeedPreviewProps) {
    const {
        seed,
        widthBlocks,
        depthBlocks,
        heightBlocks,
        maxPreviewPixels = DEFAULT_MAX_PREVIEW_PIXELS,
        maxWorldEdge = 8192,
        maxWorldHeight = 512,
    } = props;
    const canvasRef = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const c = canvasRef.current;
        if (!c || widthBlocks < 1 || depthBlocks < 1 || heightBlocks < 16) {
            return;
        }
        const { pw, pd } = previewGridSize(widthBlocks, depthBlocks, maxPreviewPixels);
        const seedNum = seedStringToNumber(seed.trim() || "0");
        const derived = deriveWorldFromSeed(seed.trim() || "0", {
            width: pw,
            length: pd,
            maxHeight: heightBlocks,
            clearMap: true,
            hollowWorld: false,
            _maxWorldEdge: maxWorldEdge,
            _maxWorldHeight: maxWorldHeight,
        });
        const settings = {
            ...derived,
            width: pw,
            length: pd,
            maxHeight: heightBlocks,
        };
        const { blockY, biomeMap, seaLevel } = computePreviewData(settings, seedNum);
        const snowY = seaLevel + 20;

        const ctx = c.getContext("2d");
        if (!ctx) {
            return;
        }
        c.width = pw;
        c.height = pd;
        const img = ctx.createImageData(pw, pd);

        for (let z = 0; z < pd; z++) {
            for (let x = 0; x < pw; x++) {
                const i = z * pw + x;
                const y = blockY[i]!;
                const biome = biomeMap[i]!;
                let r: number;
                let g: number;
                let b: number;
                if (biome === "ocean" || y < seaLevel) {
                    [r, g, b] = PREVIEW_COLORS.blue;
                }
                else if (biome === "desert") {
                    [r, g, b] = PREVIEW_COLORS.sand;
                }
                else if (y >= snowY) {
                    [r, g, b] = PREVIEW_COLORS.white;
                }
                else if (y >= seaLevel + 12) {
                    [r, g, b] = PREVIEW_COLORS.grey;
                }
                else {
                    let hasWaterNeighbor = false;
                    for (let dz = -1; dz <= 1 && !hasWaterNeighbor; dz++) {
                        for (let dx = -1; dx <= 1 && !hasWaterNeighbor; dx++) {
                            if ((dx || dz) && z + dz >= 0 && z + dz < pd && x + dx >= 0 && x + dx < pw) {
                                if (blockY[(z + dz) * pw + (x + dx)]! < seaLevel) {
                                    hasWaterNeighbor = true;
                                }
                            }
                        }
                    }
                    [r, g, b] = hasWaterNeighbor ? PREVIEW_COLORS.sand : PREVIEW_COLORS.green;
                }
                const o = i * 4;
                img.data[o] = r;
                img.data[o + 1] = g;
                img.data[o + 2] = b;
                img.data[o + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);
    }, [seed, widthBlocks, depthBlocks, heightBlocks, maxPreviewPixels, maxWorldEdge, maxWorldHeight]);

    const maxDim = 220;
    const { pw, pd } = previewGridSize(
        Math.max(1, widthBlocks),
        Math.max(1, depthBlocks),
        maxPreviewPixels,
    );
    const scale = Math.min(1, maxDim / Math.max(pw, pd, 1));

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
            <span style={{ fontSize: 10, color: "#888" }}>
                Terrain preview (World Editor — scaled to {pw}×{pd} when large; full generation uses {widthBlocks}×{depthBlocks})
            </span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
                <canvas
                    ref={canvasRef}
                    width={pw}
                    height={pd}
                    style={{
                        width: pw * scale,
                        height: pd * scale,
                        imageRendering: "pixelated",
                        border: "2px solid #444",
                        borderRadius: 4,
                        background: "#111",
                    }}
                    title="1:1 topography preview (HYTOPIA World Editor seed pipeline)"
                />
                <div style={{ fontSize: 9, color: "#666", lineHeight: 1.5, maxWidth: 200 }}>
                    <div>
                        <span style={{ color: "#1565c0" }}>■</span> water
                    </div>
                    <div>
                        <span style={{ color: "#4a963c" }}>■</span> land
                    </div>
                    <div>
                        <span style={{ color: "#787882" }}>■</span> high / stone
                    </div>
                    <div>
                        <span style={{ color: "#fff" }}>■</span> snow
                    </div>
                    <div>
                        <span style={{ color: "#d2b478" }}>■</span> desert / beach
                    </div>
                </div>
            </div>
        </div>
    );
}
