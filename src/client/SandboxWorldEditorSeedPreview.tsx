import { useEffect, useRef } from "react";
import {
    computePreviewData,
    deriveWorldFromSeed,
    PREVIEW_3D_VOXEL_BUDGET,
    seedStringToNumber,
} from "../shared/worldEditorSeed/index.ts";

const PREVIEW_COLORS: Record<string, [number, number, number]> = {
    blue: [21, 101, 192],
    green: [74, 150, 66],
    grey: [120, 120, 130],
    white: [255, 255, 255],
    sand: [210, 180, 120],
};

const DEFAULT_MAX_PREVIEW_PIXELS = 50_000;
/** Hard cap for Perlin + smoothing in `computePreviewData` (avoids main-thread freezes on huge X×Z). */
const PREVIEW_MAX_SIM_AXIS = 384;

function previewGridSize(width: number, depth: number, maxPx: number): { pw: number; pd: number } {
    let pw = Math.max(16, Math.floor(width));
    let pd = Math.max(16, Math.floor(depth));
    if (pw * pd <= maxPx) {
        return { pw, pd };
    }
    const s = Math.sqrt(maxPx / (pw * pd));
    return { pw: Math.max(16, Math.floor(pw * s)), pd: Math.max(16, Math.floor(pd * s)) };
}

function terrainRgbAt(
    wx: number,
    wz: number,
    gw: number,
    gd: number,
    blockY: Int32Array,
    biomeMap: string[],
    seaLevel: number,
): [number, number, number] {
    const i = wz * gw + wx;
    const y = blockY[i]!;
    const biome = biomeMap[i]!;
    const snowY = seaLevel + 20;
    if (biome === "ocean" || y < seaLevel) {
        return PREVIEW_COLORS.blue;
    }
    if (biome === "desert") {
        return PREVIEW_COLORS.sand;
    }
    if (y >= snowY) {
        return PREVIEW_COLORS.white;
    }
    if (y >= seaLevel + 12) {
        return PREVIEW_COLORS.grey;
    }
    let hasWaterNeighbor = false;
    for (let dz = -1; dz <= 1 && !hasWaterNeighbor; dz++) {
        for (let dx = -1; dx <= 1 && !hasWaterNeighbor; dx++) {
            if (!dx && !dz) {
                continue;
            }
            const nx = wx + dx;
            const nz = wz + dz;
            if (nx >= 0 && nx < gw && nz >= 0 && nz < gd) {
                if (blockY[nz * gw + nx]! < seaLevel) {
                    hasWaterNeighbor = true;
                }
            }
        }
    }
    return hasWaterNeighbor ? PREVIEW_COLORS.sand : PREVIEW_COLORS.green;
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
 * Topography preview using the same `computePreviewData` pipeline as the server.
 * When the world fits the 3D preview budget, simulation uses full width×depth so noise matches generated maps;
 * the canvas is still downscaled for display only.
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
    const surfaceNoteRef = useRef<HTMLSpanElement>(null);

    useEffect(() => {
        const c = canvasRef.current;
        if (!c || widthBlocks < 1 || depthBlocks < 1 || heightBlocks < 16) {
            return;
        }
        const { pw: cw, pd: cd } = previewGridSize(widthBlocks, depthBlocks, maxPreviewPixels);
        const voxelBudget = widthBlocks * depthBlocks * heightBlocks;
        const useFullSimGrid = voxelBudget <= PREVIEW_3D_VOXEL_BUDGET;
        let simW = useFullSimGrid ? widthBlocks : cw;
        let simD = useFullSimGrid ? depthBlocks : cd;
        if (simW > PREVIEW_MAX_SIM_AXIS || simD > PREVIEW_MAX_SIM_AXIS) {
            const f = Math.min(PREVIEW_MAX_SIM_AXIS / simW, PREVIEW_MAX_SIM_AXIS / simD);
            simW = Math.max(16, Math.floor(simW * f));
            simD = Math.max(16, Math.floor(simD * f));
        }

        const seedNum = seedStringToNumber(seed.trim() || "0");
        const derived = deriveWorldFromSeed(seed.trim() || "0", {
            width: simW,
            length: simD,
            maxHeight: heightBlocks,
            clearMap: true,
            hollowWorld: false,
            _maxWorldEdge: maxWorldEdge,
            _maxWorldHeight: maxWorldHeight,
        });
        const settings = {
            ...derived,
            width: simW,
            length: simD,
            maxHeight: heightBlocks,
        };
        const { blockY, biomeMap, seaLevel, previewMatchesWorldSurface } = computePreviewData(settings, seedNum);

        const ctx = c.getContext("2d");
        if (!ctx) {
            return;
        }
        c.width = cw;
        c.height = cd;
        const img = ctx.createImageData(cw, cd);

        for (let z = 0; z < cd; z++) {
            for (let x = 0; x < cw; x++) {
                const wx = Math.min(simW - 1, Math.floor((x * simW) / cw));
                const wz = Math.min(simD - 1, Math.floor((z * simD) / cd));
                const [r, g, b] = terrainRgbAt(wx, wz, simW, simD, blockY, biomeMap, seaLevel);
                const o = (z * cw + x) * 4;
                img.data[o] = r;
                img.data[o + 1] = g;
                img.data[o + 2] = b;
                img.data[o + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);

        const noteEl = surfaceNoteRef.current;
        if (noteEl) {
            const simNote = useFullSimGrid
                ? `Simulation grid ${simW}×${simD} (same as world); canvas ${cw}×${cd} for display. `
                : `Simulation grid ${simW}×${simD} (downscaled — world exceeds ${PREVIEW_3D_VOXEL_BUDGET.toLocaleString()} voxel budget). `;
            noteEl.textContent =
                simNote
                + (previewMatchesWorldSurface
                    ? "Surface uses 3D density isosurface like full generation."
                    : "Quick heightmap pass only; full map may differ where 3D density applies.");
        }
    }, [seed, widthBlocks, depthBlocks, heightBlocks, maxPreviewPixels, maxWorldEdge, maxWorldHeight]);

    const maxDim = 220;
    const { pw: cw, pd: cd } = previewGridSize(
        Math.max(1, widthBlocks),
        Math.max(1, depthBlocks),
        maxPreviewPixels,
    );
    const scale = Math.min(1, maxDim / Math.max(cw, cd, 1));
    const fitsBudget = widthBlocks * depthBlocks * heightBlocks <= PREVIEW_3D_VOXEL_BUDGET;

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
            <span style={{ fontSize: 10, color: "#888" }}>
                Terrain preview ({fitsBudget ? "full-size simulation" : "downscaled simulation"}; canvas {cw}×{cd} · world{" "}
                {widthBlocks}×{depthBlocks})
            </span>
            <span ref={surfaceNoteRef} style={{ fontSize: 9, color: "#6a9", lineHeight: 1.4 }} />
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
                <canvas
                    ref={canvasRef}
                    width={cw}
                    height={cd}
                    style={{
                        width: cw * scale,
                        height: cd * scale,
                        imageRendering: "pixelated",
                        border: "2px solid #444",
                        borderRadius: 4,
                        background: "#111",
                    }}
                    title="HYTOPIA World Editor seed pipeline (computePreviewData)"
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
