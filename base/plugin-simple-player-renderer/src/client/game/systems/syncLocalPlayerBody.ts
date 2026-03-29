import type { Group, Scene } from "three";
import type { PerspectiveCamera } from "three";
import { clone as cloneSkeleton } from "three/examples/jsm/utils/SkeletonUtils.js";
import {
    localPlayerLogicalEyeRef,
    localThirdPersonActiveRef,
    PLAYER_EYE_HEIGHT,
} from "@hytopia.com/neo-plugin-movement/client";
import { ensurePlayerTemplateLoaded, getPlayerTemplate } from "../utils/playerModel";
import { createPlayerShadow } from "../utils/playerShadow";
import type { RemotePlayerRenderData } from "../utils/remotePlayerState";

/**
 * Local avatar for third person only (remote players use {@link createSyncRemotePlayersSystem}).
 * First-person leaves the mesh hidden so the camera stays clean.
 */
export function createSyncLocalPlayerBodySystem(
    scene: Scene,
    getCamera: () => PerspectiveCamera,
    localBodyRef: { current: Group | null },
) {
    return () => {
        ensurePlayerTemplateLoaded();
        const tmpl = getPlayerTemplate();
        if (!tmpl) {
            return;
        }

        let g = localBodyRef.current;
        if (!g) {
            g = new Group();
            g.name = "local-player-body";
            g.add(cloneSkeleton(tmpl));
            const shadow = createPlayerShadow();
            g.add(shadow);
            (g.userData as RemotePlayerRenderData).shadow = shadow;
            scene.add(g);
            localBodyRef.current = g;
        }

        const third = localThirdPersonActiveRef.current;
        g.visible = third;
        if (!third) {
            return;
        }

        const eye = localPlayerLogicalEyeRef.current;
        const cam = getCamera();
        g.position.set(eye.x, eye.y - PLAYER_EYE_HEIGHT, eye.z);
        g.rotation.y = cam.rotation.y;
        const data = g.userData as RemotePlayerRenderData;
        data.renderPitch = cam.rotation.x;
    };
}
