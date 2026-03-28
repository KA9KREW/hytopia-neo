import type { VoxelWorldClientInterface } from "@hytopia.com/neo-plugin-voxel-world/client";
import * as THREE from "three";
import type { PerspectiveCamera, Scene, ShaderMaterial } from "three";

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

export function isCameraEyeInLiquid(voxelWorld: VoxelWorldClientInterface, cam: THREE.Vector3): boolean {
    const bx = Math.floor(cam.x);
    const by = Math.floor(cam.y);
    const bz = Math.floor(cam.z);
    const id = voxelWorld.getBlock(bx, by, bz);
    if (id === 0) {
        return false;
    }
    return blockTypeIsLiquidLike(voxelWorld.getBlockTypes().get(id));
}

let underwaterFog: THREE.FogExp2 | null = null;
let smoothedSubmerged = 0;

function getUnderwaterFog(): THREE.FogExp2 {
    if (!underwaterFog) {
        underwaterFog = new THREE.FogExp2(0xb5e8f5, 0.014);
    }
    return underwaterFog;
}

function setSubmergedUniform(mat: THREE.Material, v: number) {
    const u = (mat as ShaderMaterial).uniforms;
    if (u?.uSubmergedFactor) {
        u.uSubmergedFactor.value = v;
    }
}

/**
 * Minecraft / shader-pack style cues: exponential cyan fog + red absorption in the block shader.
 * Call each frame before render while the voxel world is active.
 */
export function applyUnderwaterVisuals(
    scene: Scene,
    voxelWorld: VoxelWorldClientInterface,
    camera: PerspectiveCamera,
    opaqueMaterial: THREE.Material,
    transparentMaterial: THREE.Material,
    deltaSeconds: number,
) {
    const target = isCameraEyeInLiquid(voxelWorld, camera.position) ? 1 : 0;
    const k = 1 - Math.exp(-deltaSeconds * 5.5);
    smoothedSubmerged += (target - smoothedSubmerged) * k;

    if (smoothedSubmerged > 0.02) {
        const fog = getUnderwaterFog();
        fog.density = 0.014 + smoothedSubmerged * 0.038;
        scene.fog = fog;
    } else {
        scene.fog = null;
    }

    setSubmergedUniform(opaqueMaterial, smoothedSubmerged);
    setSubmergedUniform(transparentMaterial, smoothedSubmerged);
}
