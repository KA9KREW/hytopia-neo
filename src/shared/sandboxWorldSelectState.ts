import { ArraySchema, type } from "@colyseus/schema";
import { PluginState } from "@hytopia.com/neo-core/shared";

export const SANDBOX_WORLD_SELECT_MESSAGE = "sandbox-world-select:choose";
export const SANDBOX_SAVE_NOW_MESSAGE = "sandbox-world-select:save-now";
export const SANDBOX_LOAD_SAVE_MESSAGE = "sandbox-world-select:load-save";
export const SANDBOX_EXIT_TO_MENU_MESSAGE = "sandbox-world-select:exit-to-menu";
export const SANDBOX_MENU_NOTIFY_MESSAGE = "sandbox-world-select:menu-notify";
export const SANDBOX_GENERATE_SEED_MAP_MESSAGE = "sandbox-world-select:generate-seed-map";
/** Server → client while building/writing a seed map (large worlds take minutes). */
export const SANDBOX_SEED_GENERATION_PROGRESS_MESSAGE = "sandbox-world-select:seed-gen-progress";

/** Server → client: GLTF placements from map sidecar (see `.environment-features.json`). */
export const SANDBOX_ENVIRONMENT_FEATURES_MESSAGE = "sandbox-world-select:environment-features";

/** One instanced environment model (matches seed `environmentFeatures` / sidecar). */
export type SandboxEnvironmentFeature = {
    kind: string;
    modelUrl: string;
    x: number;
    y: number;
    z: number;
    yawDeg: number;
    scale: number;
    /** Present when this POI is a vendor (survival trade UI). */
    traderId?: string;
    /** food | gear | materials */
    traderSpecialty?: string;
    isTrader?: boolean;
};

export class SandboxWorldSelectState extends PluginState {
    @type("boolean") worldReady = false;
    @type(["string"]) availableMaps = new ArraySchema<string>();
    @type("string") currentMapId = "";
    /** True while the server is reading/parsing a map (large JSON can take a while). */
    @type("boolean") mapLoading = false;
    /** Set when map resolution or load fails; cleared on the next choose attempt. */
    @type("string") mapLoadError = "";
    /** 0–100 from server while loading; use for the progress bar. */
    @type("number") mapLoadPercent = 0;
    @type("string") mapLoadPhase = "";
    @type("string") mapLoadDetail = "";
    /** Whole seconds since load started (wall clock on server; synced with map progress). */
    @type("number") mapLoadHeartbeat = 0;
}
