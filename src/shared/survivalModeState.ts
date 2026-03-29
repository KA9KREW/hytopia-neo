import { MapSchema, Schema, type } from "@colyseus/schema";
import { PluginState } from "@hytopia.com/neo-core/shared";

/** Client → server: eat / drink / search nearby loot. */
export const SURVIVAL_ACTION_MESSAGE = "sandbox-survival:action";

/** Client → server: melee / “weapon” ray along current look (uses movement yaw/pitch on server). */
export const SURVIVAL_MELEE_MESSAGE = "sandbox-survival:melee";

/** Client → server: bow shot (consumes one arrow from hotbar/stash when using a bow-class item). */
export const SURVIVAL_RANGED_MESSAGE = "sandbox-survival:ranged";

/**
 * Drop held inventory to the world at the player’s feet (authoritative).
 * Replaces vanilla hotbar `dropItem` (delete only) when survival is active — see backpack client bridge.
 */
export const SURVIVAL_DROP_WORLD_MESSAGE = "sandbox-survival:drop-world";

/** Client → server: open trader catalog or buy one offer (near matching environment trader). */
export const SURVIVAL_TRADER_MESSAGE = "sandbox-survival:trader";

/** Server → client: toasts, respawn locomotion, combat FX. */
export const SURVIVAL_CLIENT_EVENT_MESSAGE = "sandbox-survival:client-event";

export type SurvivalActionKind = "eat" | "drink" | "search" | "bandage";

export type SurvivalActionPayload = {
    kind: SurvivalActionKind;
};

export type SurvivalTraderPayload =
    | { op: "open"; traderId: string }
    | { op: "buy"; traderId: string; slot: number };

export type SurvivalClientEventPayload =
    | { kind: "toast"; message: string }
    | {
          kind: "respawn";
          message: string;
          feetX: number;
          feetY: number;
          feetZ: number;
          yaw: number;
      }
    /** Melee hit feedback for local SFX / VFX (world-space). */
    | {
          kind: "combat_fx";
          hit: boolean;
          x?: number;
          y?: number;
          z?: number;
          killed?: boolean;
      }
    | {
          kind: "trader_catalog";
          traderId: string;
          specialty: string;
          label: string;
          /** Block id used as currency (0 = map had no suitable scrap type). */
          currencyBlockId: number;
          currencyName: string;
          offers: { blockId: number; name: string; qty: number; price: number }[];
      };

/** World loot pile (synced for client proximity hints). */
export class LootSiteState extends Schema {
    @type("number") x = 0;
    @type("number") y = 0;
    @type("number") z = 0;
    @type("number") searchesLeft = 3;
    /** Loot bias for `rollLootForTable` (see `survivalLootTables.ts`). */
    @type("string") lootTable = "default";
}

/** Single block item on the ground (corpse scatter, player drops). */
export class WorldPickupState extends Schema {
    @type("number") x = 0;
    @type("number") y = 0;
    @type("number") z = 0;
    @type("number") blockId = 0;
}

/** Simple server-driven hostile (chase + melee). */
export class ZombieState extends Schema {
    @type("number") x = 0;
    @type("number") y = 0;
    @type("number") z = 0;
    @type("number") health = 100;
}

export class PlayerSurvivalState extends Schema {
    @type("number") health = 100;
    @type("number") hunger = 100;
    @type("number") thirst = 100;
    /** 0 = none; >0 loses health over time until bandaged or decays. */
    @type("number") bleeding = 0;
    /** Once per map epoch — used to grant starter hotbar without wiping refills. */
    @type("string") starterKitLootKey = "";
}

export class SurvivalModeState extends PluginState {
    /** When true, creative block browser UI is hidden (see creative-inventory client). */
    @type("boolean") hideCreativeInventory = false;

    @type({ map: PlayerSurvivalState }) players = new MapSchema<PlayerSurvivalState>();

    @type({ map: LootSiteState }) lootSites = new MapSchema<LootSiteState>();

    @type({ map: ZombieState }) zombies = new MapSchema<ZombieState>();

    @type({ map: WorldPickupState }) worldPickups = new MapSchema<WorldPickupState>();
}
