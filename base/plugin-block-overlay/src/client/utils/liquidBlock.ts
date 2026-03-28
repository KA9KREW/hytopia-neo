import type { VoxelWorldClientInterface } from "@hytopia.com/neo-plugin-voxel-world/client";
import type { Vector3 } from "three";

function blockTypeIsLiquidLike(
    info: { isLiquid: boolean; name: string; textureUri: string } | undefined,
): boolean {
    if (!info) {
        return false;
    }
    if (info.isLiquid) {
        return true;
    }
    const n = info.name.toLowerCase();
    const t = info.textureUri.toLowerCase();
    return n.includes("water") || n.includes("lava") || t.includes("water") || t.includes("lava");
}

export function isEyePositionInLiquid(voxelWorld: VoxelWorldClientInterface, eye: Vector3): boolean {
    const bx = Math.floor(eye.x);
    const by = Math.floor(eye.y);
    const bz = Math.floor(eye.z);
    const id = voxelWorld.getBlock(bx, by, bz);
    if (id === 0) {
        return false;
    }
    return blockTypeIsLiquidLike(voxelWorld.getBlockTypes().get(id));
}

export function isLiquidBlockAt(
    voxelWorld: VoxelWorldClientInterface,
    bx: number,
    by: number,
    bz: number,
): boolean {
    const id = voxelWorld.getBlock(bx, by, bz);
    if (id === 0) {
        return false;
    }
    return blockTypeIsLiquidLike(voxelWorld.getBlockTypes().get(id));
}
