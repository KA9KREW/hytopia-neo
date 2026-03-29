import type { ClientRuntime, ClientSystemContext } from "@hytopia.com/neo-core/client";
import { Euler } from "three";
import type { ThreeJSRendererInterface } from "@hytopia.com/neo-plugin-threejs-renderer/client";
import { MOVEMENT_UPDATE_POSITION_MESSAGE } from "../../shared";
import { localPlayerLogicalEyeRef } from "./playerMovement";
import { PLAYER_EYE_HEIGHT } from "../utils/voxelCollision";

const POSITION_SEND_INTERVAL_MS = 50;

export function createSendLocalPositionSystem(runtime: ClientRuntime) {
    const cameraEuler = new Euler(0, 0, 0, "YXZ");
    let accumulatedMs = 0;

    const rendererInterface = runtime.getInterface<ThreeJSRendererInterface>("renderer");
    if (!rendererInterface) {
        throw new Error("ThreeJS renderer interface not found");
    }
    
    return (context: ClientSystemContext) => {
        accumulatedMs += context.deltaMs;
        if (accumulatedMs < POSITION_SEND_INTERVAL_MS) {
            return;
        }

        accumulatedMs -= POSITION_SEND_INTERVAL_MS;

        const camera = rendererInterface.getCamera();
        const eye = localPlayerLogicalEyeRef.current;
        cameraEuler.setFromQuaternion(camera.quaternion);
        runtime.sendMessage(MOVEMENT_UPDATE_POSITION_MESSAGE, {
            x: eye.x,
            y: eye.y - PLAYER_EYE_HEIGHT,
            z: eye.z,
            yaw: cameraEuler.y,
            pitch: cameraEuler.x,
        });
    };
}
