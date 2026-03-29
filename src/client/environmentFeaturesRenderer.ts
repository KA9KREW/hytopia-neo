import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ClientRuntime } from "@hytopia.com/neo-core/client";
import type { ThreeJSRendererInterface } from "@hytopia.com/neo-plugin-threejs-renderer/client";
import {
    SANDBOX_ENVIRONMENT_FEATURES_MESSAGE,
    type SandboxEnvironmentFeature,
} from "../shared/sandboxWorldSelectState.ts";
import { resolveGltfAssetUrl } from "./gltfAssetUrl.ts";

type ConnectionLike = {
    room?: {
        onMessage?(type: string, cb: (payload: unknown) => void): (() => void) | undefined;
    };
};

const MAX_PLACEMENTS = 160;

/**
 * Loads GLTF/GLB placements from the server (map sidecar). Safe to call once at plugin init.
 */
export function registerEnvironmentFeaturesRenderer(runtime: ClientRuntime) {
    const connection = runtime.getInterface<ConnectionLike>("connection");
    const room = connection?.room;

    let placements: SandboxEnvironmentFeature[] = [];
    const group = new THREE.Group();
    group.name = "sandbox-environment-features";
    let parentAttached: THREE.Scene | null = null;
    let generation = 0;
    const loader = new GLTFLoader();
    const templateCache = new Map<string, THREE.Object3D>();

    const getScene = (): THREE.Scene | null => {
        const r = runtime.getInterface<ThreeJSRendererInterface>("renderer");
        return r?.isInitialized() ? r.getScene() : null;
    };

    async function rebuild(gen: number) {
        const scene = getScene();
        if (!scene) {
            return;
        }
        if (parentAttached !== scene) {
            if (group.parent) {
                group.parent.remove(group);
            }
            scene.add(group);
            parentAttached = scene;
        }

        while (group.children.length > 0) {
            group.remove(group.children[0]!);
        }

        const list = placements.slice(0, MAX_PLACEMENTS);
        for (const f of list) {
            if (gen !== generation) {
                return;
            }
            const url = resolveGltfAssetUrl(f.modelUrl);
            let tmpl = templateCache.get(url);
            if (!tmpl) {
                try {
                    const gltf = await loader.loadAsync(url);
                    tmpl = gltf.scene;
                    templateCache.set(url, tmpl);
                }
                catch (err) {
                    console.warn("[environment-features] GLTF load failed:", url, err);
                    continue;
                }
            }
            if (gen !== generation) {
                return;
            }
            const inst = tmpl.clone(true);
            inst.position.set(f.x, f.y, f.z);
            inst.rotation.set(0, (f.yawDeg * Math.PI) / 180, 0);
            inst.scale.setScalar(Math.max(0.05, f.scale));
            group.add(inst);
        }
    }

    if (room?.onMessage) {
        room.onMessage(SANDBOX_ENVIRONMENT_FEATURES_MESSAGE, (payload: unknown) => {
            const p = payload as { features?: unknown };
            placements = Array.isArray(p.features) ? (p.features as SandboxEnvironmentFeature[]) : [];
            generation++;
            void rebuild(generation);
        });
    }

    runtime.addSystem("POST_UPDATE", () => {
        const scene = getScene();
        if (!scene) {
            return;
        }
        if (!group.parent) {
            scene.add(group);
            parentAttached = scene;
            void rebuild(generation);
        }
    });
}
