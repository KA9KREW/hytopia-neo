import { BlockType } from "@hytopia.com/neo-plugin-voxel-world/shared";
import type { VoxelWorldState } from "@hytopia.com/neo-plugin-voxel-world/shared";
import { HYSCRAP_BLOCK_NAME } from "../shared/survivalEconomy.ts";

/**
 * Static block IDs for synthetic survival items (armor + melee) not authored in map JSON.
 * Kept in a high range to avoid collisions with normal maps.
 */
export const SURVIVAL_ARMOR_BLOCK_ID_MIN = 60100;

const DEFS: readonly { id: number; name: string; textureUri: string; isMultiTexture?: boolean }[] = [
    { id: 60100, name: "leather-helmet", textureUri: "blocks/oak-planks.png" },
    { id: 60101, name: "leather-chestplate", textureUri: "blocks/spruce-planks.png" },
    { id: 60102, name: "leather-leggings", textureUri: "blocks/spruce-log", isMultiTexture: true },
    { id: 60103, name: "leather-boots", textureUri: "blocks/dirt-coarse.png" },
    { id: 60104, name: "leather-gloves", textureUri: "blocks/wool-light-gray.png" },
    { id: 60105, name: "chainmail-helmet", textureUri: "blocks/andesite.png" },
    { id: 60106, name: "chainmail-chestplate", textureUri: "blocks/cobblestone.png" },
    { id: 60107, name: "iron-helmet", textureUri: "blocks/light-gray-concrete.png" },
    { id: 60108, name: "iron-chestplate", textureUri: "blocks/deepslate.png" },
    { id: 60109, name: "iron-leggings", textureUri: "blocks/cracked-blackstone.png" },
    { id: 60110, name: "iron-boots", textureUri: "blocks/cobbled-deepslate.png" },
    { id: 60111, name: "iron-shield", textureUri: "blocks/bricks.png" },
    { id: 60112, name: "golden-chestplate", textureUri: "blocks/yellow-concrete.png" },
    { id: 60120, name: "iron-sword", textureUri: "blocks/light-blue-concrete.png" },
    { id: 60121, name: "wooden-club", textureUri: "blocks/oak-planks.png" },
    { id: 60130, name: "hunting-bow", textureUri: "blocks/spruce-planks.png" },
    { id: 60131, name: "wooden-arrow", textureUri: "blocks/lime-concrete.png" },
    /**
     * RUST-style scrap: sole vendor currency. Icon uses atlas tex; world pickup can be retextured later.
     * (Requested art: `assets/models/environment/City/manhole-cover.gltf` — needs hotbar GLTF path if desired.)
     */
    { id: 60132, name: HYSCRAP_BLOCK_NAME, textureUri: "blocks/yellow-concrete.png" },
];

/** Fixed id when synthetic defs are registered (avoid magic numbers elsewhere). */
export const HYSCRAP_BLOCK_ID = 60132;

/**
 * Injects armor item block types into the live voxel palette (server + synced clients).
 * Safe to call after every map swap; skips IDs already taken by non-armor blocks.
 */
export function registerSurvivalArmorBlockTypes(state: VoxelWorldState | undefined): void {
    if (!state) {
        return;
    }
    for (const def of DEFS) {
        const key = String(def.id);
        const existing = state.blockTypes.get(key);
        if (existing) {
            if (existing.name === def.name) {
                continue;
            }
            continue;
        }
        const bt = new BlockType();
        bt.name = def.name;
        bt.textureUri = def.textureUri;
        bt.isMultiTexture = Boolean(def.isMultiTexture);
        bt.transparent = false;
        bt.isLiquid = false;
        state.blockTypes.set(key, bt);
    }
}
