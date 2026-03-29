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

/** Humanoid “infected” stand-in (swap for animated zombie when rig matches). */
const ZOMBIE_STANDIN_GLTF = "/assets/models/dayz/npcs/gravekeeper.gltf";

function tintInfected(mesh: THREE.Object3D): void {
    mesh.traverse(obj => {
        if (!(obj instanceof THREE.Mesh)) {
            return;
        }
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const raw of mats) {
            const m = raw as THREE.MeshStandardMaterial;
            if (m.color) {
                m.color.multiply(new THREE.Color(0.72, 0.82, 0.68));
            }
            if ("emissive" in m && m.emissive) {
                m.emissive.setHex(0x1a2030);
                m.emissiveIntensity = Math.max(m.emissiveIntensity ?? 0, 0.1);
            }
        }
    });
}

function addCapsuleFallback(group: THREE.Group, x: number, y: number, z: number): void {
    const mat = new THREE.MeshStandardMaterial({
        color: 0x4a7a3a,
        emissive: 0x1a3010,
        emissiveIntensity: 0.35,
        roughness: 0.75,
        metalness: 0.08,
    });
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.38, 0.95, 4, 8), mat);
    body.position.set(x, y + 0.55, z);
    group.add(body);
}

/** World-space infected markers (server sync). Loads GLTF once, clones per zombie. */
export function registerSurvivalZombieMarkers(runtime: ClientRuntime, getSurvivalState: () => SurvivalModeState) {
    const group = new THREE.Group();
    group.name = "sandbox-survival-zombies";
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
            const gltf = await loader.loadAsync(resolveGltfAssetUrl(ZOMBIE_STANDIN_GLTF));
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
        st.zombies.forEach((z, k) => {
            if (z.health > 0) {
                sig += `${k}:${z.x.toFixed(2)},${z.y.toFixed(2)},${z.z.toFixed(2)},${z.health}|`;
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
            st.zombies.forEach(z => {
                if (z.health <= 0) {
                    return;
                }
                if (!useGltf) {
                    addCapsuleFallback(group, z.x, z.y, z.z);
                    return;
                }
                const inst = root.clone(true);
                tintInfected(inst);
                inst.position.set(z.x, z.y, z.z);
                inst.scale.setScalar(1.02);
                const yawSeed = Math.floor(z.x * 31 + z.z * 17);
                inst.rotation.y = ((yawSeed % 360) / 180) * Math.PI;
                group.add(inst);
            });
        })();
    });
}
