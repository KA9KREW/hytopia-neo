import { ClientPlugin, type ClientRuntime } from "@hytopia.com/neo-core/client";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import type { PluginState } from "@hytopia.com/neo-core/shared";
import type { ThreeJSRendererInterface } from "@hytopia.com/neo-plugin-threejs-renderer/client";
import type { VoxelWorldClientInterface } from "@hytopia.com/neo-plugin-voxel-world/client";
import type { MovementState } from "../shared";
import MovementUI from "./ui";
import { setupCameraLook } from "./systems/cameraLook";
import {
    createPlayerMovementSystem,
    localPlayerLogicalEyeRef,
    type LocalTeleportRef,
} from "./systems/playerMovement";
import { createSendLocalPositionSystem } from "./systems/sendLocalPosition";
import { MovementStateInterfaceImpl as MovementInterfaceImpl } from "./interfaces/MovementInterfaceImpl";

const logger = new Logger("MovementClient");
export default function PluginMovementClient(): ClientPlugin {
    return new ClientPlugin({
        id: "plugin-movement",
        name: "Movement",
        version: "0.0.1",
        description: "Player camera and movement controls",
        author: "Hytopia",
        dependencies: ["plugin-threejs-renderer", "plugin-voxel-world"],
        init: async (runtime: ClientRuntime, state: PluginState) => {
            const rendererInterface = runtime.getInterface<ThreeJSRendererInterface>("renderer");
            const voxelWorldInterface = runtime.getInterface<VoxelWorldClientInterface>("voxel-world");
            if (!rendererInterface || !voxelWorldInterface) {
                logger.error("Missing dependencies: renderer and voxel-world interfaces are required");
                return;
            }

            const camera = rendererInterface.getCamera();
            const renderer = rendererInterface.getRenderer();
            const cameraLook = setupCameraLook(camera, renderer);

            const teleportRef: LocalTeleportRef = { current: null };
            runtime.addInterface("movement-teleport", {
                teleportToFeet(feetX: number, feetY: number, feetZ: number, yawRad?: number) {
                    teleportRef.current = { feetX, feetY, feetZ, yaw: yawRad };
                },
            });

            runtime.addInterface("movement-local-eye", {
                /** World-space eye used for physics/networking; do not mutate the returned vector. */
                getLogicalEye() {
                    return localPlayerLogicalEyeRef.current;
                },
            });

            // Input
            const keysPressed = new Set<string>();
            const joystickInput = { strafe: 0, forward: 0 };
            document.addEventListener("keydown", (event) => keysPressed.add(event.code));
            document.addEventListener("keyup", (event) => keysPressed.delete(event.code));

            // Overlays
            runtime.addOverlay(<MovementUI />);

            // Systems
            runtime.addSystem("PRE_UPDATE", cameraLook.update);
            runtime.addSystem("FIXED_UPDATE", createSendLocalPositionSystem(runtime));
            runtime.addSystem(
                "PRE_UPDATE",
                createPlayerMovementSystem(camera, keysPressed, joystickInput, voxelWorldInterface, teleportRef),
            );

            // Interfaces
            const movementInterfaceImpl = new MovementInterfaceImpl(state as MovementState);
            runtime.addInterface("movement", movementInterfaceImpl);

            logger.info("Movement initialized (click to capture pointer; V toggles third person)");
        },
    });
}

export type { MovementPlayerTransform, MovementInterface } from "./interfaces/MovementInterface";
export { localPlayerLogicalEyeRef, localThirdPersonActiveRef } from "./systems/playerMovement";
export { PLAYER_EYE_HEIGHT } from "./utils/voxelCollision";
