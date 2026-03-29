import { ClientPlugin, type ClientRuntime } from "@hytopia.com/neo-core/client";
import type { PluginState } from "@hytopia.com/neo-core/shared";
import { Logger } from "@hytopia.com/neo-core/shared/utils";
import CreativeInventoryUI from "./ui";
import { initCreativeInventoryGame } from "./game";

const logger = new Logger("CreativeInventoryClient");

type ConnectionLike = {
    room?: {
        state?: {
            plugins?: {
                get(id: string): unknown;
            };
        };
    };
};

export default function PluginCreativeInventoryClient(): ClientPlugin {
    return new ClientPlugin({
        id: "plugin-creative-inventory",
        name: "Creative Inventory",
        version: "0.0.1",
        description: "Browse blocks and drag them into the hotbar",
        author: "Hytopia",
        dependencies: ["plugin-simple-hotbar", "plugin-voxel-world", "plugin-voxel-world-renderer", "plugin-simple-fake-cursor"],
        init: async (runtime: ClientRuntime, _state: PluginState) => {
            const connection = runtime.getInterface<ConnectionLike>("connection");
            const survival = connection?.room?.state?.plugins?.get("sandbox-survival") as
                | { hideCreativeInventory?: boolean }
                | undefined;
            const hideCreative = survival?.hideCreativeInventory === true;
            if (!hideCreative) {
                runtime.addOverlay(<CreativeInventoryUI />);
            }
            else {
                logger.info("Creative inventory UI hidden (sandbox-survival.hideCreativeInventory)");
            }
            initCreativeInventoryGame(runtime);
            logger.info("Creative inventory client plugin initialized");
        },
    });
}
