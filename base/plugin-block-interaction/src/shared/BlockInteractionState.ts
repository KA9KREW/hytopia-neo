import { type } from "@colyseus/schema";
import { PluginState } from "@hytopia.com/neo-core/shared";

export class BlockInteractionState extends PluginState {
    @type("boolean") __registered = true;
}
