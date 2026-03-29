import { useEffect, useRef } from "react";
import { getBlockMeta, useVoxelWorldRendererInterface } from "../hotbarStore";
import { drawBlockIsometricIconToContext } from "./blockIconCanvas";

type BlockIsometricIconProps = {
    blockId: number;
    size?: number;
    className?: string;
};

export function BlockIsometricIcon({ blockId, size = 38, className }: BlockIsometricIconProps) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const voxelWorldRenderer = useVoxelWorldRendererInterface();

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }

        const context = canvas.getContext("2d");
        if (!context) {
            return;
        }

        const dpr = Math.max(1, window.devicePixelRatio || 1);
        const canvasSize = Math.max(1, Math.floor(size * dpr));
        if (canvas.width !== canvasSize) {
            canvas.width = canvasSize;
        }
        if (canvas.height !== canvasSize) {
            canvas.height = canvasSize;
        }

        if (!voxelWorldRenderer) {
            context.clearRect(0, 0, canvasSize, canvasSize);
            return;
        }

        const { textureUri } = getBlockMeta(blockId);
        const faceUvs = voxelWorldRenderer.getFaceUvs(textureUri);
        drawBlockIsometricIconToContext(context, canvasSize, voxelWorldRenderer.getAtlasImage(), {
            top: faceUvs.PY,
            left: faceUvs.NX,
            right: faceUvs.PZ,
        });
    }, [blockId, size, voxelWorldRenderer]);

    return (
        <canvas
            ref={canvasRef}
            className={className}
            style={{ width: `${size}px`, height: `${size}px`, imageRendering: "pixelated" }}
        />
    );
}
