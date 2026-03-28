import { type } from "@colyseus/schema";
import { PluginState } from "@hytopia.com/neo-core/shared";

export class TemplateState extends PluginState {
    @type("string") message = "";
}
