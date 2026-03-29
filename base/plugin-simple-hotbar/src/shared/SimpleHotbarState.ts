import { ArraySchema, MapSchema, Schema, type } from "@colyseus/schema";
import { PluginState } from "@hytopia.com/neo-core/shared";
import {
    EMPTY_HOTBAR_SLOT_VALUE,
    HOTBAR_SIZE,
    STASH_SIZE,
    WEARABLE_SIZE,
} from "./hotbarConstants";

function createEmptyHotbarSlots() {
    return new ArraySchema<number>(
        ...Array.from({ length: HOTBAR_SIZE }, () => EMPTY_HOTBAR_SLOT_VALUE),
    );
}

function createEmptyStashSlots() {
    return new ArraySchema<number>(
        ...Array.from({ length: STASH_SIZE }, () => EMPTY_HOTBAR_SLOT_VALUE),
    );
}

function createEmptyWearableSlots() {
    return new ArraySchema<number>(
        ...Array.from({ length: WEARABLE_SIZE }, () => EMPTY_HOTBAR_SLOT_VALUE),
    );
}

export class PlayerHotbarState extends Schema {
    @type(["number"]) slots = createEmptyHotbarSlots();
    @type("number") selectedSlot = 0;
    @type(["number"]) stash = createEmptyStashSlots();
    @type(["number"]) wearables = createEmptyWearableSlots();
}

export class SimpleHotbarState extends PluginState {
    @type({ map: PlayerHotbarState })
    players = new MapSchema<PlayerHotbarState>();
}
