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
/** When chunk streaming is on, wait longer before rescuing so columns can arrive (reduces false trips to spawn). */
const MIN_SAFE_CAMERA_Y_STREAMING = -112;
const MAX_SAFE_CAMERA_Y = 320;
/** Always rescue below this, even during cooldown (prevents endless free-fall). */
const RESCUE_HARD_FLOOR_Y = -256;
/** After a rescue, ignore soft-min rescues briefly so a bad placement does not hammer trySetAt / origin every frame. */
const RESCUE_COOLDOWN_MS = 2500;
const SURFACE_SEARCH_RADIUS_BLOCKS = 96;
const SURFACE_SEARCH_STEP = 6;
/** Must match voxel column chunk width (see VoxelWorldStore). */
const COLUMN_CHUNK_SIZE = 16;
/** When streaming, try this many nearest loaded chunks before sky-fallback at origin. */
const RESCUE_MAX_LOADED_CHUNKS_TO_SAMPLE = 48;

const THIRD_PERSON_DISTANCE = 4.2;
const THIRD_PERSON_HEIGHT = 0.45;

/** World-space eye used for collision, swimming, networking — not the rendered camera when third-person is on. */
export const localPlayerLogicalEyeRef = { current: new THREE.Vector3() };

/** Updated every tick — use to show/hide a local body mesh (third person). */
export const localThirdPersonActiveRef = { current: false };

function rescueCameraAboveTerrain(
    eye: THREE.Vector3,
    voxelWorld: VoxelWorldClientInterface,
    physics: PlayerPhysicsState,
    lastGroundedGx: number | null,
    lastGroundedGz: number | null,
): void {
    const gx = Math.floor(eye.x);
    const gz = Math.floor(eye.z);

    const trySetAt = (wx: number, wz: number): boolean => {
        const h = voxelWorld.getColumnHeight(wx, wz);
        if (h < 0) {
            return false;
        }
        eye.x = wx + 0.5;
        eye.z = wz + 0.5;
        eye.y = h + 1 + PLAYER_EYE_HEIGHT;
        physics.velocityY = 0;
        physics.grounded = true;
        return true;
    };

    if (trySetAt(gx, gz)) {
        return;
    }

    if (
        lastGroundedGx != null &&
        lastGroundedGz != null &&
        (lastGroundedGx !== gx || lastGroundedGz !== gz)
    ) {
        if (trySetAt(lastGroundedGx, lastGroundedGz)) {
            return;
        }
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

    if (voxelWorld.isChunkStreamingActive()) {
        const loaded = voxelWorld.listLoadedChunksForStreaming();
        if (loaded.length > 0) {
            const scored = loaded.map((c) => {
                const cx = c.x * COLUMN_CHUNK_SIZE + COLUMN_CHUNK_SIZE / 2;
                const cz = c.z * COLUMN_CHUNK_SIZE + COLUMN_CHUNK_SIZE / 2;
                const d = Math.max(Math.abs(cx - gx), Math.abs(cz - gz));
                return { c, d };
            });
            scored.sort((a, b) => a.d - b.d);
            const sampleLocal = [8, 3, 13];
            for (const { c } of scored.slice(0, RESCUE_MAX_LOADED_CHUNKS_TO_SAMPLE)) {
                const bx = c.x * COLUMN_CHUNK_SIZE;
                const bz = c.z * COLUMN_CHUNK_SIZE;
                for (const lx of sampleLocal) {
                    for (const lz of sampleLocal) {
                        if (trySetAt(bx + lx, bz + lz)) {
                            return;
                        }
                    }
                }
            }
        }
    }

    if (trySetAt(0, 0)) {
        return;
    }

    eye.set(0, 120 + PLAYER_EYE_HEIGHT, 0);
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

function isBodyInLiquid(eye: THREE.Vector3, voxelWorld: VoxelWorldClientInterface): boolean {
    const px = Math.floor(eye.x);
    const pz = Math.floor(eye.z);
    const feetY = eye.y - PLAYER_EYE_HEIGHT;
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

/** Set `.current` to snap the local player next movement tick (feet Y, not camera Y). Cleared after apply. */
export type LocalTeleportRef = {
    current: { feetX: number; feetY: number; feetZ: number; yaw?: number } | null;
};

export function createPlayerMovementSystem(
    camera: PerspectiveCamera,
    keysPressed: Set<string>,
    joystickInput: { strafe: number; forward: number },
    voxelWorld: VoxelWorldClientInterface,
    teleportRef: LocalTeleportRef = { current: null },
) {
    const physics: PlayerPhysicsState = { velocityY: 0, grounded: false };
    let lastSpaceTapAtMs = -Infinity;
    let lastForwardTapAtMs = -Infinity;
    let sprinting = false;
    const baseFov = camera.fov;
    let currentFov = baseFov;
    let lastGroundedGx: number | null = null;
    let lastGroundedGz: number | null = null;
    let lastRescueAtMs = -Infinity;
    let thirdPerson = false;

    const logicalEye = new THREE.Vector3().copy(camera.position);
    localPlayerLogicalEyeRef.current.copy(logicalEye);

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

    const isInLiquidNow = () => isBodyInLiquid(logicalEye, voxelWorld);

    document.addEventListener("keydown", (event) => {
        if (event.code === "KeyV" && !event.repeat) {
            const t = event.target;
            if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) {
                return;
            }
            thirdPerson = !thirdPerson;
            return;
        }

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
        const tp = teleportRef.current;
        if (tp) {
            logicalEye.set(tp.feetX, tp.feetY + PLAYER_EYE_HEIGHT, tp.feetZ);
            if (tp.yaw !== undefined) {
                camera.rotation.y = tp.yaw;
            }
            physics.velocityY = 0;
            physics.grounded = false;
            teleportRef.current = null;
        }

        const dt = context.deltaMs / 1000;
        const now = performance.now();

        if (!flying) {
            const y = logicalEye.y;
            if (y > MAX_SAFE_CAMERA_Y) {
                rescueCameraAboveTerrain(logicalEye, voxelWorld, physics, lastGroundedGx, lastGroundedGz);
                lastRescueAtMs = now;
            }
            else {
                const streaming = voxelWorld.isChunkStreamingActive();
                const softMin = streaming ? MIN_SAFE_CAMERA_Y_STREAMING : MIN_SAFE_CAMERA_Y;
                const needRescue =
                    y < RESCUE_HARD_FLOOR_Y ||
                    (y < softMin && now - lastRescueAtMs >= RESCUE_COOLDOWN_MS);
                if (needRescue) {
                    rescueCameraAboveTerrain(logicalEye, voxelWorld, physics, lastGroundedGx, lastGroundedGz);
                    lastRescueAtMs = now;
                }
            }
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

        const inWater = !flying && isBodyInLiquid(logicalEye, voxelWorld);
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

        moveAndCollide(logicalEye, moveX, dy, moveZ, physics, isSolid);

        if (!flying && physics.grounded) {
            lastGroundedGx = Math.floor(logicalEye.x);
            lastGroundedGz = Math.floor(logicalEye.z);
        }

        const isSprintActive = sprinting && keysPressed.has("KeyW");
        const targetFov = isSprintActive ? baseFov + SPRINT_FOV_BOOST_DEGREES : baseFov;
        currentFov += (targetFov - currentFov) * SPRINT_FOV_SMOOTHING;
        if (Math.abs(targetFov - currentFov) < 0.01) currentFov = targetFov;

        if (Math.abs(camera.fov - currentFov) > 0.001) {
            camera.fov = currentFov;
            camera.updateProjectionMatrix();
        }

        localPlayerLogicalEyeRef.current.copy(logicalEye);

        if (thirdPerson) {
            camera.position.set(
                logicalEye.x - forward.x * THIRD_PERSON_DISTANCE,
                logicalEye.y + THIRD_PERSON_HEIGHT,
                logicalEye.z - forward.z * THIRD_PERSON_DISTANCE,
            );
        } else {
            camera.position.copy(logicalEye);
        }

        localThirdPersonActiveRef.current = thirdPerson;
    };
}
