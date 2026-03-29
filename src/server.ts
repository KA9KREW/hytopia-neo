import "./server/env.ts";
import { ServerBuilder } from "@hytopia.com/neo-core/server";
import { AuthPluginServer } from "@hytopia.com/neo-plugin-auth/server";
import PluginMovementServer from "@hytopia.com/neo-plugin-movement/server";
import PluginVoxelWorldServer from "@hytopia.com/neo-plugin-voxel-world/server";
import PluginVoxelWorldRendererServer from "@hytopia.com/neo-plugin-voxel-world-renderer/server";
import PluginGradientSkyboxServer from "@hytopia.com/neo-plugin-gradient-skybox/server";
import PluginSimpleHotbarServer from "@hytopia.com/neo-plugin-simple-hotbar/server";
import PluginBlockInteractionServer from "@hytopia.com/neo-plugin-block-interaction/server";
import PluginCreativeInventoryServer from "@hytopia.com/neo-plugin-creative-inventory/server";
import PluginSimplePlayerRendererServer from "@hytopia.com/neo-plugin-simple-player-renderer/server";
import PluginPlayerCosmeticsServer from "@hytopia.com/neo-plugin-player-cosmetics/server";
import PluginQRCodeServer from "@hytopia.com/neo-plugin-qr-code/server";
import PluginSandboxWorldSelectServer from "./server/sandboxWorldSelectServer.ts";
import PluginSurvivalModeServer from "./server/survivalModeServer.ts";

const port = process.env.PORT ? parseInt(process.env.PORT) : 8181;
async function main() {
    const core = new ServerBuilder();
    core.addPlugin(AuthPluginServer());
    core.addPlugin(PluginVoxelWorldServer());
    core.addPlugin(PluginVoxelWorldRendererServer());
    core.addPlugin(PluginMovementServer());
    core.addPlugin(PluginGradientSkyboxServer());
    core.addPlugin(PluginSimpleHotbarServer());
    core.addPlugin(PluginBlockInteractionServer());
    core.addPlugin(PluginCreativeInventoryServer());
    core.addPlugin(PluginSimplePlayerRendererServer());
    core.addPlugin(PluginPlayerCosmeticsServer());
    core.addPlugin(PluginQRCodeServer());
    core.addPlugin(PluginSandboxWorldSelectServer());
    core.addPlugin(PluginSurvivalModeServer());

    const runtime = await core.build();
    await runtime.start(port);
}

main();