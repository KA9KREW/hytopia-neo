import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ClientRuntime } from "@hytopia.com/neo-core/client";
import type { ThreeJSRendererInterface } from "@hytopia.com/neo-plugin-threejs-renderer/client";
import { COMBAT_VFX, SURVIVAL_AUDIO } from "../shared/survivalDayzAssets.ts";
import {
    SURVIVAL_CLIENT_EVENT_MESSAGE,
    type SurvivalClientEventPayload,
} from "../shared/survivalModeState.ts";
import { resolveGltfAssetUrl } from "./gltfAssetUrl.ts";

type ConnectionLike = {
    room?: {
        onMessage?(type: string, cb: (payload: unknown) => void): (() => void) | undefined;
    };
};

function playUrlOnce(assetPath: string, volume = 0.55): void {
    try {
        const a = new Audio(resolveGltfAssetUrl(assetPath));
        a.volume = volume;
        void a.play().catch(() => {});
    }
    catch {
        /* ignore */
    }
}

/** Server-driven hit VFX + hurt SFX; call `playMeleeSwing` from input for woosh. */
export function registerSurvivalCombatFeedback(runtime: ClientRuntime): void {
    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;
    const loader = new GLTFLoader();
    let impactTpl: THREE.Object3D | null = null;
    let impactLoadFailed = false;

    async function ensureImpact(): Promise<THREE.Object3D | null> {
        if (impactTpl) {
            return impactTpl;
        }
        if (impactLoadFailed) {
            return null;
        }
        try {
            const gltf = await loader.loadAsync(resolveGltfAssetUrl(COMBAT_VFX.impact));
            impactTpl = gltf.scene;
            return impactTpl;
        }
        catch {
            impactLoadFailed = true;
            return null;
        }
    }

    room?.onMessage?.(SURVIVAL_CLIENT_EVENT_MESSAGE, (payload: unknown) => {
        const p = payload as SurvivalClientEventPayload;
        if (p.kind !== "combat_fx" || !p.hit) {
            return;
        }
        const hitX = p.x;
        const hitY = p.y;
        const hitZ = p.z;
        if (typeof hitX === "number" && typeof hitY === "number" && typeof hitZ === "number") {
            void (async () => {
                const renderer = runtime.getInterface<ThreeJSRendererInterface>("renderer");
                if (!renderer?.isInitialized()) {
                    return;
                }
                const scene = renderer.getScene();
                const t = await ensureImpact();
                if (!t) {
                    return;
                }
                const inst = t.clone(true);
                inst.position.set(hitX, hitY, hitZ);
                inst.scale.setScalar(0.85);
                scene.add(inst);
                window.setTimeout(() => {
                    scene.remove(inst);
                }, 650);
            })();
        }
        if (!p.killed) {
            playUrlOnce(SURVIVAL_AUDIO.zombieHurt, 0.62);
        }
    });
}

export function playMeleeSwingSound(): void {
    playUrlOnce(SURVIVAL_AUDIO.meleeSwing, 0.45);
}

export function playLootSearchSound(): void {
    playUrlOnce(SURVIVAL_AUDIO.chestSearch, 0.42);
}

export function playConsumeMedpackSound(): void {
    playUrlOnce(SURVIVAL_AUDIO.medpack, 0.5);
}

export function playDrinkSound(): void {
    playUrlOnce(SURVIVAL_AUDIO.drink, 0.45);
}

export function playEatSound(): void {
    playUrlOnce("/assets/audio/sfx/chest-open-2.mp3", 0.28);
}
