import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ClientRuntime } from "@hytopia.com/neo-core/client";
import type { ThreeJSRendererInterface } from "@hytopia.com/neo-plugin-threejs-renderer/client";
import { SandboxWorldSelectState } from "../shared/sandboxWorldSelectState.ts";
import type { SurvivalModeState } from "../shared/survivalModeState.ts";
import { resolveGltfAssetUrl } from "./gltfAssetUrl.ts";

type ConnectionLike = {
    room?: {
        state?: {
            plugins?: {
                get(id: string): unknown;
            };
        };
    };
};

/**
 * Hytgrounds-style loot chests are not in this repo. City `trash-bin` reads as a small container;
 * drop in a chest.gltf and change this path when you have the asset.
 */
const LOOT_CHEST_STANDIN_GLTF = "/assets/models/dayz/environment/chest.gltf";

function addConeFallback(group: THREE.Group, x: number, y: number, z: number): void {
    const geo = new THREE.ConeGeometry(0.32, 0.85, 6);
    const mat = new THREE.MeshStandardMaterial({
        color: 0xe8c020,
        emissive: 0x5a4508,
        emissiveIntensity: 0.45,
        roughness: 0.45,
        metalness: 0.15,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y + 0.55, z);
    mesh.rotation.x = Math.PI;
    group.add(mesh);
}

/** Smaller marker for scattered / dropped world pickups. */
function addPickupConeFallback(group: THREE.Group, x: number, y: number, z: number): void {
    const geo = new THREE.ConeGeometry(0.18, 0.42, 5);
    const mat = new THREE.MeshStandardMaterial({
        color: 0x6cd070,
        emissive: 0x1a4020,
        emissiveIntensity: 0.35,
        roughness: 0.5,
        metalness: 0.1,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y + 0.28, z);
    mesh.rotation.x = Math.PI;
    group.add(mesh);
}

/** Loot pile markers — GLTF prop at site (server positions unchanged). */
export function registerSurvivalLootMarkers(runtime: ClientRuntime, getSurvivalState: () => SurvivalModeState) {
    const group = new THREE.Group();
    group.name = "sandbox-survival-loot";
    let parentScene: THREE.Scene | null = null;
    let lastSig = "";
    let rebuildGen = 0;
    const loader = new GLTFLoader();
    let template: THREE.Object3D | null = null;
    let templateFailed = false;

    async function ensureTemplate(): Promise<THREE.Object3D | null> {
        if (template) {
            return template;
        }
        if (templateFailed) {
            return null;
        }
        try {
            const gltf = await loader.loadAsync(resolveGltfAssetUrl(LOOT_CHEST_STANDIN_GLTF));
            template = gltf.scene;
            return template;
        }
        catch {
            templateFailed = true;
            return null;
        }
    }

    runtime.addSystem("POST_UPDATE", () => {
        const renderer = runtime.getInterface<ThreeJSRendererInterface>("renderer");
        if (!renderer?.isInitialized()) {
            return;
        }
        const scene = renderer.getScene();
        if (parentScene !== scene) {
            if (group.parent) {
                group.parent.remove(group);
            }
            scene.add(group);
            parentScene = scene;
            lastSig = "";
        }

        const connection = runtime.getInterface<ConnectionLike>("connection");
        const sandbox = connection?.room?.state?.plugins?.get("sandbox-world-select") as
            | SandboxWorldSelectState
            | undefined;
        if (!sandbox?.worldReady) {
            if (group.children.length > 0) {
                while (group.children.length > 0) {
                    group.remove(group.children[0]!);
                }
                lastSig = "";
            }
            return;
        }

        const st = getSurvivalState();
        let sig = "";
        st.worldPickups.forEach((wp, k) => {
            if (wp.blockId > 0) {
                sig += `w:${k}:${wp.x.toFixed(2)},${wp.y.toFixed(2)},${wp.z.toFixed(2)}|`;
            }
        });
        st.lootSites.forEach((site, k) => {
            if (site.searchesLeft > 0) {
                sig += `s:${k}:${site.x.toFixed(2)},${site.y.toFixed(2)},${site.z.toFixed(2)}|`;
            }
        });
        if (sig === lastSig) {
            return;
        }
        lastSig = sig;

        const gen = ++rebuildGen;
        void (async () => {
            const root = await ensureTemplate();
            if (gen !== rebuildGen) {
                return;
            }
            while (group.children.length > 0) {
                group.remove(group.children[0]!);
            }
            const useGltf = root !== null;
            st.worldPickups.forEach(wp => {
                if (wp.blockId <= 0) {
                    return;
                }
                if (!useGltf) {
                    addPickupConeFallback(group, wp.x, wp.y, wp.z);
                    return;
                }
                const inst = root.clone(true);
                inst.position.set(wp.x, wp.y, wp.z);
                inst.scale.setScalar(0.52);
                group.add(inst);
            });
            st.lootSites.forEach(site => {
                if (site.searchesLeft <= 0) {
                    return;
                }
                if (!useGltf) {
                    addConeFallback(group, site.x, site.y, site.z);
                    return;
                }
                const inst = root.clone(true);
                inst.position.set(site.x, site.y, site.z);
                inst.scale.setScalar(1.55);
                group.add(inst);
            });
        })();
    });
}
