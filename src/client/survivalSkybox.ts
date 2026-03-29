import * as THREE from "three";
import type { ClientRuntime } from "@hytopia.com/neo-core/client";
import type { ThreeJSRendererInterface } from "@hytopia.com/neo-plugin-threejs-renderer/client";
import { SKYBOX_PARTLY_CLOUDY_BASE, SKY_DAY_CYCLE_SECONDS } from "../shared/survivalDayzAssets.ts";

const SKY_MESH_NAME = "sandbox-survival-daynight-sky";
const SKY_RADIUS = 4500;

function cubeFaceUrls(base: string): string[] {
    const o = window.location.origin;
    const b = base.endsWith("/") ? base.slice(0, -1) : base;
    return [`+x`, `-x`, `+y`, `-y`, `+z`, `-z`].map(f => `${o}${b}/${f}.png`);
}

/** t ∈ [0,1): 0 and 1 = midnight, 0.5 = noon, 0.25 ≈ sunrise, 0.75 ≈ sunset */
export function getLiveSurvivalDayPhase(): number {
    return ((performance.now() / 1000) / SKY_DAY_CYCLE_SECONDS) % 1;
}

/** When `overridePhase` is set (0..1), sky + sun use this instead of the live cycle (debug). */
export const survivalDayTimeDebugRef: { overridePhase: number | null } = {
    overridePhase: null,
};

/** Sky cubemap brightness: dim at night, bright at noon. */
function skyExposure(t: number): number {
    const c = Math.cos((t - 0.5) * Math.PI * 2);
    return THREE.MathUtils.clamp(THREE.MathUtils.mapLinear(c, -1, 1, 0.06, 1.08), 0.06, 1.08);
}

/** Warm multiplier near horizon times (sunrise / sunset). */
function warmMix(t: number): number {
    const c = Math.cos((t - 0.5) * Math.PI * 2);
    const edge = 1 - Math.abs(c);
    return THREE.MathUtils.clamp(edge * edge * 2.4, 0, 0.88);
}

/** Cool night bias when sun is well below horizon. */
function nightMix(t: number): number {
    const c = Math.cos((t - 0.5) * Math.PI * 2);
    if (c >= -0.18) {
        return 0;
    }
    return THREE.MathUtils.clamp(THREE.MathUtils.mapLinear(c, -1, -0.18, 0.52, 0), 0, 0.52);
}

type CachedLights = {
    ambient: THREE.AmbientLight;
    directional: THREE.DirectionalLight;
    baseAmbient: number;
    baseDir: number;
};

function removeGradientSkybox(scene: THREE.Scene): void {
    const grad = scene.getObjectByName("hytopia-gradient-skybox");
    if (!grad) {
        return;
    }
    scene.remove(grad);
    grad.traverse(obj => {
        const m = obj as THREE.Mesh;
        if (m.isMesh) {
            m.geometry?.dispose();
            const mat = m.material as THREE.Material | THREE.Material[] | undefined;
            if (Array.isArray(mat)) {
                mat.forEach(x => x.dispose());
            }
            else {
                mat?.dispose();
            }
        }
    });
}

function cacheMainLights(scene: THREE.Scene): CachedLights | null {
    let ambient: THREE.AmbientLight | undefined;
    let directional: THREE.DirectionalLight | undefined;
    scene.traverse(obj => {
        if (obj instanceof THREE.AmbientLight && !ambient) {
            ambient = obj;
        }
        if (obj instanceof THREE.DirectionalLight && !directional) {
            directional = obj;
        }
    });
    if (!ambient || !directional) {
        return null;
    }
    return {
        ambient,
        directional,
        baseAmbient: ambient.intensity,
        baseDir: directional.intensity,
    };
}

function makeSkyMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
        uniforms: {
            tCube: { value: null as THREE.CubeTexture | null },
            exposure: { value: 1 },
            warmMix: { value: 0 },
            nightMix: { value: 0 },
            warmTint: { value: new THREE.Vector3(1.12, 0.95, 0.78) },
            nightTint: { value: new THREE.Vector3(0.62, 0.72, 1.05) },
        },
        vertexShader: `
            varying vec3 vWorldPosition;
            void main() {
                vec4 wp = modelMatrix * vec4(position, 1.0);
                vWorldPosition = wp.xyz;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: `
            uniform samplerCube tCube;
            uniform float exposure;
            uniform float warmMix;
            uniform float nightMix;
            uniform vec3 warmTint;
            uniform vec3 nightTint;
            varying vec3 vWorldPosition;
            void main() {
                vec3 worldDir = normalize(vWorldPosition - cameraPosition);
                vec3 c = textureCube(tCube, worldDir).rgb;
                c *= exposure;
                c *= mix(vec3(1.0), warmTint, warmMix);
                c = mix(c, c * nightTint, nightMix);
                gl_FragColor = vec4(c, 1.0);
            }
        `,
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: true,
    });
}

/**
 * Partly-cloudy cubemap sky with a smooth day/night cycle (exposure + warm dusk/dawn + blue night),
 * synced to main ambient + directional intensities and sun direction.
 */
export function registerSurvivalDayzSkybox(runtime: ClientRuntime): void {
    let gradientRemoved = false;
    let skyMesh: THREE.Mesh | null = null;
    let cubeTexture: THREE.CubeTexture | null = null;
    let loadStarted = false;
    let lights: CachedLights | null = null;

    runtime.addSystem("POST_UPDATE", () => {
        const renderer = runtime.getInterface<ThreeJSRendererInterface>("renderer");
        if (!renderer?.isInitialized()) {
            return;
        }
        const scene = renderer.getScene();
        const camera = renderer.getCamera();

        if (!gradientRemoved) {
            removeGradientSkybox(scene);
            gradientRemoved = true;
            scene.background = null;
        }

        if (!loadStarted) {
            loadStarted = true;
            const loader = new THREE.CubeTextureLoader();
            loader.load(
                cubeFaceUrls(SKYBOX_PARTLY_CLOUDY_BASE),
                tex => {
                    tex.colorSpace = THREE.SRGBColorSpace;
                    tex.needsUpdate = true;
                    cubeTexture = tex;
                    const r = runtime.getInterface<ThreeJSRendererInterface>("renderer");
                    const cam = r?.getCamera();
                    if (cam && cam.far < SKY_RADIUS * 1.5) {
                        cam.far = Math.max(SKY_RADIUS * 1.5, 6000);
                        cam.updateProjectionMatrix();
                    }
                    const mat = makeSkyMaterial();
                    mat.uniforms.tCube.value = tex;
                    const geo = new THREE.SphereGeometry(SKY_RADIUS, 32, 24);
                    skyMesh = new THREE.Mesh(geo, mat);
                    skyMesh.name = SKY_MESH_NAME;
                    skyMesh.frustumCulled = false;
                    skyMesh.renderOrder = -1000;
                    scene.add(skyMesh);
                },
                undefined,
                () => {
                    scene.background = new THREE.Color(0x070b18);
                },
            );
        }

        if (!skyMesh || !cubeTexture) {
            return;
        }

        if (!lights) {
            lights = cacheMainLights(scene);
        }

        const t =
            survivalDayTimeDebugRef.overridePhase !== null
                ? THREE.MathUtils.euclideanModulo(survivalDayTimeDebugRef.overridePhase, 1)
                : getLiveSurvivalDayPhase();
        const exp = skyExposure(t);
        const wMix = warmMix(t);
        const nMix = nightMix(t);

        const mat = skyMesh.material as THREE.ShaderMaterial;
        mat.uniforms.exposure.value = exp;
        mat.uniforms.warmMix.value = wMix;
        mat.uniforms.nightMix.value = nMix;

        skyMesh.position.copy(camera.position);

        if (lights) {
            const lightMul = THREE.MathUtils.clamp(
                THREE.MathUtils.mapLinear(exp, 0.06, 1.08, 0.22, 1),
                0.18,
                1,
            );
            lights.ambient.intensity = lights.baseAmbient * lightMul;
            lights.directional.intensity = lights.baseDir * lightMul;

            const orbit = t * Math.PI * 2;
            const ax = Math.sin(orbit);
            const ay = -Math.cos(orbit);
            const az = 0.4;
            lights.directional.position.set(ax * 90, ay * 95 + 25, az * 55 + 12);
        }
    });
}
