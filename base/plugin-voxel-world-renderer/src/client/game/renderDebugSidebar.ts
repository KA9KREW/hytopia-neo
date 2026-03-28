import type { MeshSectionState } from "./systems/rebuildDirtyChunks";

const LS_KEY = "hytopia.neo.voxelRenderDistanceChunks";

export type RenderDistanceRef = { value: number };

export type RenderDebugSidebar = {
    element: HTMLDivElement;
    setPanelVisible: (visible: boolean) => void;
    isPanelVisible: () => boolean;
    update: (opts: {
        deltaMs: number;
        meshSections: Map<string, MeshSectionState>;
        chunkGeometryCacheSize: number;
        playerChunkX: number;
        playerChunkZ: number;
        chunkSize: number;
    }) => void;
    dispose: () => void;
};

function loadStoredRenderDistance(fallback: number, minRd: number, maxRd: number): number {
    try {
        const raw = localStorage.getItem(LS_KEY);
        if (raw === null) {
            return fallback;
        }
        const n = Number.parseInt(raw, 10);
        if (!Number.isFinite(n)) {
            return fallback;
        }
        return Math.min(maxRd, Math.max(minRd, n));
    } catch {
        return fallback;
    }
}

function countVisibleMeshStats(meshSections: Map<string, MeshSectionState>) {
    let drawCalls = 0;
    let triangles = 0;
    let vertices = 0;
    let sectionsVisible = 0;

    for (const [, state] of meshSections) {
        let thisSectionVisible = false;
        for (const mesh of [state.opaqueMesh, state.transparentMesh]) {
            if (!mesh || !mesh.visible) {
                continue;
            }
            thisSectionVisible = true;
            drawCalls++;
            const geo = mesh.geometry;
            const index = geo.getIndex();
            if (index) {
                triangles += index.count / 3;
            } else {
                const pos = geo.getAttribute("position");
                if (pos) {
                    triangles += pos.count / 3;
                }
            }
            const pos = geo.getAttribute("position");
            if (pos) {
                vertices += pos.count;
            }
        }
        if (thisSectionVisible) {
            sectionsVisible++;
        }
    }

    return {
        drawCalls,
        triangles: Math.round(triangles),
        vertices,
        sectionsVisible,
        sectionsTotal: meshSections.size,
    };
}

export function createRenderDebugSidebar(
    renderDistance: RenderDistanceRef,
    defaults: { fallback: number; min: number; max: number },
): RenderDebugSidebar {
    const { fallback, min: minRd, max: maxRd } = defaults;
    renderDistance.value = loadStoredRenderDistance(fallback, minRd, maxRd);

    const root = document.createElement("div");
    root.id = "voxel-render-debug-sidebar";
    Object.assign(root.style, {
        position: "fixed",
        top: "12px",
        right: "12px",
        width: "min(320px, calc(100vw - 24px))",
        maxHeight: "calc(100vh - 24px)",
        overflowY: "auto",
        padding: "12px 14px",
        background: "rgba(12, 14, 22, 0.92)",
        color: "#e8ecf4",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: "12px",
        lineHeight: "1.45",
        borderRadius: "8px",
        border: "1px solid rgba(255,255,255,0.12)",
        boxShadow: "0 8px 32px rgba(0,0,0,0.45)",
        zIndex: "10000",
        pointerEvents: "auto",
        display: "none",
    });

    const title = document.createElement("div");
    title.textContent = "Voxel render debug";
    Object.assign(title.style, {
        fontWeight: "600",
        marginBottom: "10px",
        letterSpacing: "0.02em",
        borderBottom: "1px solid rgba(255,255,255,0.1)",
        paddingBottom: "8px",
    });
    root.appendChild(title);

    const hint = document.createElement("div");
    hint.textContent = "Toggle: F4 · Light HUD: F3";
    Object.assign(hint.style, {
        opacity: "0.65",
        fontSize: "11px",
        marginBottom: "12px",
    });
    root.appendChild(hint);

    const rdLabel = document.createElement("label");
    rdLabel.textContent = "Render distance (chunks)";
    Object.assign(rdLabel.style, { display: "block", marginBottom: "4px" });
    root.appendChild(rdLabel);

    const rdRow = document.createElement("div");
    Object.assign(rdRow.style, {
        display: "flex",
        alignItems: "center",
        gap: "10px",
        marginBottom: "12px",
    });

    const rdRange = document.createElement("input");
    rdRange.type = "range";
    rdRange.min = String(minRd);
    rdRange.max = String(maxRd);
    rdRange.step = "1";
    rdRange.value = String(renderDistance.value);
    rdRange.style.flex = "1";

    const rdValue = document.createElement("span");
    rdValue.textContent = String(renderDistance.value);
    rdValue.style.minWidth = "28px";
    rdValue.style.textAlign = "right";

    rdRange.addEventListener("input", () => {
        const n = Number.parseInt(rdRange.value, 10);
        if (!Number.isFinite(n)) {
            return;
        }
        const clamped = Math.min(maxRd, Math.max(minRd, n));
        renderDistance.value = clamped;
        rdValue.textContent = String(clamped);
        try {
            localStorage.setItem(LS_KEY, String(clamped));
        } catch {
            /* ignore */
        }
    });

    rdRow.appendChild(rdRange);
    rdRow.appendChild(rdValue);
    root.appendChild(rdRow);

    const statsEl = document.createElement("pre");
    statsEl.style.margin = "0";
    statsEl.style.whiteSpace = "pre-wrap";
    statsEl.style.wordBreak = "break-word";
    root.appendChild(statsEl);

    let panelVisible = false;
    let smoothedFps = 0;

    const onKey = (e: KeyboardEvent) => {
        if (e.key === "F4") {
            e.preventDefault();
            panelVisible = !panelVisible;
            root.style.display = panelVisible ? "block" : "none";
        }
    };
    window.addEventListener("keydown", onKey);
    document.body.appendChild(root);

    return {
        element: root,
        setPanelVisible(visible: boolean) {
            panelVisible = visible;
            root.style.display = visible ? "block" : "none";
        },
        isPanelVisible() {
            return panelVisible;
        },
        update(opts) {
            if (!panelVisible) {
                return;
            }

            const dt = Math.max(0.001, opts.deltaMs);
            const instFps = 1000 / dt;
            smoothedFps = smoothedFps === 0 ? instFps : smoothedFps * 0.9 + instFps * 0.1;

            const m = countVisibleMeshStats(opts.meshSections);
            const rd = renderDistance.value;
            const blockRadiusApprox = rd * opts.chunkSize;

            statsEl.textContent =
                `FPS (smoothed)     ${smoothedFps.toFixed(1)}\n` +
                `Frame ms           ${dt.toFixed(2)}\n` +
                `—\n` +
                `Render dist        ${rd} chunks (~${blockRadiusApprox} blocks plane radius)\n` +
                `Player chunk       ${opts.playerChunkX}, ${opts.playerChunkZ}\n` +
                `—\n` +
                `Mesh sections      ${m.sectionsVisible} visible / ${m.sectionsTotal} loaded\n` +
                `Draw calls (world) ${m.drawCalls}\n` +
                `Triangles (approx)   ${m.triangles.toLocaleString()}\n` +
                `Vertices (approx)  ${m.vertices.toLocaleString()}\n` +
                `Chunks w/ geometry ${opts.chunkGeometryCacheSize}\n` +
                `\n` +
                `Note: triangles ≈ merged mesh quads (2 tris per face), not block count.`;

            rdRange.value = String(renderDistance.value);
            rdValue.textContent = String(renderDistance.value);
        },
        dispose() {
            window.removeEventListener("keydown", onKey);
            root.remove();
        },
    };
}
