import type { ClientSystemContext } from "@hytopia.com/neo-core/client";
import * as THREE from "three";
import type { PerspectiveCamera } from "three";
import type { VoxelWorldClientInterface } from "@hytopia.com/neo-plugin-voxel-world/client";
import {
    moveAndCollide,
    PLAYER_EYE_HEIGHT,
    PLAYER_HEIGHT,
    type PlayerPhysicsState,
} from "../utils/voxelCollision";

const WALK_SPEED = 8;
const SPRINT_SPEED_MULTIPLIER = 1.5;
const SPRINT_DOUBLE_TAP_WINDOW_MS = 300;
const SPRINT_FOV_BOOST_DEGREES = 6;
const SPRINT_FOV_SMOOTHING = 0.15;
const FLY_SPEED = 16;
const FLY_VERTICAL_SPEED = 12;
const GRAVITY = -20;
const JUMP_VELOCITY = 8;
const FLY_TOGGLE_DOUBLE_TAP_WINDOW_MS = 300;

const IN_WATER_GRAVITY = -5.5;
const SWIM_RISE_ACCEL = 38;
const SWIM_SINK_ACCEL = 30;
const SWIM_VELOCITY_MIN = -5.5;
const SWIM_VELOCITY_MAX = 5.5;
const IN_WATER_HORIZONTAL_MULT = 0.52;

/** Below this (or above MAX_SAFE_CAMERA_Y), relocate above ground — avoids infinite void fall before chunks load or from bad saves. */
const MIN_SAFE_CAMERA_Y = -48;
const MAX_SAFE_CAMERA_Y = 320;
const SURFACE_SEARCH_RADIUS_BLOCKS = 96;
const SURFACE_SEARCH_STEP = 6;

function rescueCameraAboveTerrain(
    camera: PerspectiveCamera,
    voxelWorld: VoxelWorldClientInterface,
    physics: PlayerPhysicsState,
): void {
    const gx = Math.floor(camera.position.x);
    const gz = Math.floor(camera.position.z);

    const trySetAt = (wx: number, wz: number): boolean => {
        const h = voxelWorld.getColumnHeight(wx, wz);
        if (h < 0) {
            return false;
        }
        camera.position.x = wx + 0.5;
        camera.position.z = wz + 0.5;
        camera.position.y = h + 1 + PLAYER_EYE_HEIGHT;
        physics.velocityY = 0;
        physics.grounded = true;
        return true;
    };

    if (trySetAt(gx, gz)) {
        return;
    }

    for (let r = SURFACE_SEARCH_STEP; r <= SURFACE_SEARCH_RADIUS_BLOCKS; r += SURFACE_SEARCH_STEP) {
        const steps = Math.max(8, Math.ceil((2 * Math.PI * r) / SURFACE_SEARCH_STEP));
        for (let i = 0; i < steps; i++) {
            const angle = (i / steps) * Math.PI * 2;
            const wx = gx + Math.round(Math.cos(angle) * r);
            const wz = gz + Math.round(Math.sin(angle) * r);
            if (trySetAt(wx, wz)) {
                return;
            }
        }
    }

    if (trySetAt(0, 0)) {
        return;
    }

    camera.position.set(0, 120 + PLAYER_EYE_HEIGHT, 0);
    physics.velocityY = 0;
    physics.grounded = false;
}

let flying = false;

/** Matches old SDK `isLiquid` plus legacy maps that only tag water/lava by name or texture. */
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

function isLiquidBlockAt(voxelWorld: VoxelWorldClientInterface, bx: number, by: number, bz: number): boolean {
    const id = voxelWorld.getBlock(bx, by, bz);
    if (id === 0) {
        return false;
    }
    return blockTypeIsLiquidLike(voxelWorld.getBlockTypes().get(id));
}

function isBodyInLiquid(camera: PerspectiveCamera, voxelWorld: VoxelWorldClientInterface): boolean {
    const px = Math.floor(camera.position.x);
    const pz = Math.floor(camera.position.z);
    const feetY = camera.position.y - PLAYER_EYE_HEIGHT;
    const topY = feetY + PLAYER_HEIGHT - 0.08;
    const lowBy = Math.floor(feetY + 0.08);
    const highBy = Math.floor(topY);

    for (const [ox, oz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const sx = px + ox;
        const sz = pz + oz;
        for (let by = lowBy; by <= highBy; by++) {
            if (isLiquidBlockAt(voxelWorld, sx, by, sz)) {
                return true;
            }
        }
    }
    return false;
}

export function isLocalPlayerInFlyMode() {
    return flying;
}

export function createPlayerMovementSystem(
    camera: PerspectiveCamera,
    keysPressed: Set<string>,
    joystickInput: { strafe: number; forward: number },
    voxelWorld: VoxelWorldClientInterface,
) {
    const physics: PlayerPhysicsState = { velocityY: 0, grounded: false };
    let lastSpaceTapAtMs = -Infinity;
    let lastForwardTapAtMs = -Infinity;
    let sprinting = false;
    const baseFov = camera.fov;
    let currentFov = baseFov;

    const forward = new THREE.Vector3();
    const right = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);

    const isSolid = (bx: number, by: number, bz: number) => {
        const id = voxelWorld.getBlock(bx, by, bz);
        if (id === 0) {
            return false;
        }
        return !blockTypeIsLiquidLike(voxelWorld.getBlockTypes().get(id));
    };

    const isInLiquidNow = () => isBodyInLiquid(camera, voxelWorld);

    document.addEventListener("keydown", (event) => {
        if (event.code === "KeyW" && !event.repeat) {
            const now = performance.now();
            if (now - lastForwardTapAtMs <= SPRINT_DOUBLE_TAP_WINDOW_MS) {
                sprinting = true;
                lastForwardTapAtMs = -Infinity;
            } else {
                lastForwardTapAtMs = now;
            }
        }

        if (event.code !== "Space" || event.repeat) return;

        if (isInLiquidNow()) {
            lastSpaceTapAtMs = -Infinity;
            return;
        }

        const now = performance.now();
        if (now - lastSpaceTapAtMs <= FLY_TOGGLE_DOUBLE_TAP_WINDOW_MS) {
            flying = !flying;
            physics.velocityY = 0;
            lastSpaceTapAtMs = -Infinity;
            return;
        }

        lastSpaceTapAtMs = now;
    });

    document.addEventListener("keyup", (event) => {
        if (event.code === "KeyW") sprinting = false;
    });

    window.addEventListener("blur", () => {
        lastSpaceTapAtMs = -Infinity;
        lastForwardTapAtMs = -Infinity;
        sprinting = false;
    });

    return (context: ClientSystemContext) => {
        const dt = context.deltaMs / 1000;

        if (!flying && (camera.position.y < MIN_SAFE_CAMERA_Y || camera.position.y > MAX_SAFE_CAMERA_Y)) {
            rescueCameraAboveTerrain(camera, voxelWorld, physics);
        }

        camera.getWorldDirection(forward);
        forward.y = 0;
        forward.normalize();
        right.crossVectors(forward, up).normalize();

        const keyboardForward = (keysPressed.has("KeyW") ? 1 : 0) - (keysPressed.has("KeyS") ? 1 : 0);
        const keyboardStrafe = (keysPressed.has("KeyD") ? 1 : 0) - (keysPressed.has("KeyA") ? 1 : 0);
        const inputForward = keyboardForward + joystickInput.forward;
        const inputStrafe = keyboardStrafe + joystickInput.strafe;

        let moveX = forward.x * inputForward + right.x * inputStrafe;
        let moveZ = forward.z * inputForward + right.z * inputStrafe;

        const baseSpeed = flying ? FLY_SPEED : WALK_SPEED;
        const speed = sprinting && keysPressed.has("KeyW") ? baseSpeed * SPRINT_SPEED_MULTIPLIER : baseSpeed;
        const len = Math.sqrt(moveX * moveX + moveZ * moveZ);
        if (len > 0) {
            const scaledMagnitude = Math.min(len, 1);
            moveX = (moveX / len) * speed * dt * scaledMagnitude;
            moveZ = (moveZ / len) * speed * dt * scaledMagnitude;
        }

        const inWater = !flying && isBodyInLiquid(camera, voxelWorld);
        if (inWater) {
            moveX *= IN_WATER_HORIZONTAL_MULT;
            moveZ *= IN_WATER_HORIZONTAL_MULT;
        }

        let dy: number;

        if (flying) {
            physics.velocityY = 0;

            let verticalInput = 0;
            if (keysPressed.has("Space")) verticalInput += 1;
            if (keysPressed.has("ShiftLeft") || keysPressed.has("ShiftRight")) verticalInput -= 1;

            dy = verticalInput * FLY_VERTICAL_SPEED * dt;
        }
        else if (inWater) {
            physics.velocityY += IN_WATER_GRAVITY * dt;
            if (keysPressed.has("Space")) {
                physics.velocityY += SWIM_RISE_ACCEL * dt;
            }
            if (keysPressed.has("ShiftLeft") || keysPressed.has("ShiftRight")) {
                physics.velocityY -= SWIM_SINK_ACCEL * dt;
            }
            physics.velocityY = Math.max(
                SWIM_VELOCITY_MIN,
                Math.min(SWIM_VELOCITY_MAX, physics.velocityY),
            );
            dy = physics.velocityY * dt;
        }
        else {
            if (physics.grounded && keysPressed.has("Space")) {
                physics.velocityY = JUMP_VELOCITY;
                physics.grounded = false;
            }

            physics.velocityY += GRAVITY * dt;
            dy = physics.velocityY * dt;
        }

        moveAndCollide(camera.position, moveX, dy, moveZ, physics, isSolid);

        const isSprintActive = sprinting && keysPressed.has("KeyW");
        const targetFov = isSprintActive ? baseFov + SPRINT_FOV_BOOST_DEGREES : baseFov;
        currentFov += (targetFov - currentFov) * SPRINT_FOV_SMOOTHING;
        if (Math.abs(targetFov - currentFov) < 0.01) currentFov = targetFov;

        if (Math.abs(camera.fov - currentFov) > 0.001) {
            camera.fov = currentFov;
            camera.updateProjectionMatrix();
        }
    };
}
