import { ClientBuilder } from "@hytopia.com/neo-core/client";
import AuthPluginClient from "@hytopia.com/neo-plugin-auth/client";
import PluginMovementClient from "@hytopia.com/neo-plugin-movement/client";
import PluginPlayerNameplatesClient from "@hytopia.com/neo-plugin-player-nameplates/client";
import PluginThreeJSRendererClient from "@hytopia.com/neo-plugin-threejs-renderer/client";
import PluginVoxelWorldRendererClient from "@hytopia.com/neo-plugin-voxel-world-renderer/client";
import PluginVoxelWorldClient from "@hytopia.com/neo-plugin-voxel-world/client";
import PluginSandboxWorldSelectClient from "./client/sandboxWorldSelectClient.tsx";
import PluginSurvivalModeClient from "./client/survivalModeClient.tsx";
import PluginGradientSkyboxClient from "@hytopia.com/neo-plugin-gradient-skybox/client";
import PluginBlockOverlayClient from "@hytopia.com/neo-plugin-block-overlay/client";
import PluginSimpleHotbarClient from "@hytopia.com/neo-plugin-simple-hotbar/client";
import PluginSimpleFakeCursorClient from "@hytopia.com/neo-plugin-simple-fake-cursor/client";
import PluginBlockInteractionClient from "@hytopia.com/neo-plugin-block-interaction/client";
import PluginCreativeInventoryClient from "@hytopia.com/neo-plugin-creative-inventory/client";
import PluginSimplePlayerRendererClient from "@hytopia.com/neo-plugin-simple-player-renderer/client";
import PluginPlayerCosmeticsClient from "@hytopia.com/neo-plugin-player-cosmetics/client";
import PluginCrosshairClient from "@hytopia.com/neo-plugin-crosshair/client";
import PluginBackpackMenuClient from "./client/backpackMenuClient.tsx";

/** When set (and URL does not override `serverPort`), use this Colyseus URL. Must match server `PORT`. */
function gameServerWsUrlFromViteEnv(): string | undefined {
    if (new URLSearchParams(window.location.search).get("serverPort")) {
        return undefined;
    }
    const raw = import.meta.env.VITE_COLYSEUS_PORT;
    if (raw === undefined || raw === "") {
        return undefined;
    }
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
        return undefined;
    }
    const ws = window.location.protocol === "https:" ? "wss" : "ws";
    return `${ws}://${window.location.hostname}:${n}`;
}

async function main() {
    const builder = new ClientBuilder(gameServerWsUrlFromViteEnv());
    builder.addPlugin(AuthPluginClient());
    builder.addPlugin(PluginThreeJSRendererClient());
    builder.addPlugin(PluginVoxelWorldClient());
    builder.addPlugin(PluginVoxelWorldRendererClient());
    builder.addPlugin(PluginMovementClient());
    builder.addPlugin(PluginPlayerNameplatesClient());
    builder.addPlugin(PluginGradientSkyboxClient());
    builder.addPlugin(PluginBlockOverlayClient());
    builder.addPlugin(PluginSimpleHotbarClient());
    builder.addPlugin(PluginBackpackMenuClient());
    builder.addPlugin(PluginSimpleFakeCursorClient());
    builder.addPlugin(PluginBlockInteractionClient());
    builder.addPlugin(PluginCreativeInventoryClient());
    builder.addPlugin(PluginSimplePlayerRendererClient());
    builder.addPlugin(PluginPlayerCosmeticsClient());
    builder.addPlugin(PluginCrosshairClient());
    builder.addPlugin(PluginSandboxWorldSelectClient());
    builder.addPlugin(PluginSurvivalModeClient());

    const runtime = await builder.build();
    runtime.start();
}

main();