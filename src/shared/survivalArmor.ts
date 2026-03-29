import { EMPTY_HOTBAR_SLOT_VALUE } from "@hytopia.com/neo-plugin-simple-hotbar/shared";
import type { VoxelWorldState } from "@hytopia.com/neo-plugin-voxel-world/shared";

/**
 * Maps equipped voxel block "names" to melee damage mitigation (infected + other players).
 * Wrong-slot items still contribute a little so improvised loadouts aren’t useless.
 */

const MAX_MITIGATION = 0.58;

function normName(name: string): string {
    return name.trim().toLowerCase().replace(/\s+/g, "-");
}

/** Material / piece strength 0–5 (0 = not treated as armor). */
export function survivalArmorTierFromBlockName(name: string): number {
    const n = normName(name);
    if (!n) {
        return 0;
    }
    if (/barrier|command|structure|void|air/.test(n)) {
        return 0;
    }
    let tier = 0;
    if (/netherite/.test(n)) {
        tier = Math.max(tier, 5);
    }
    if (/diamond/.test(n)) {
        tier = Math.max(tier, 4);
    }
    if (/iron|steel/.test(n)) {
        tier = Math.max(tier, 3);
    }
    if (/chain(mail)?/.test(n)) {
        tier = Math.max(tier, 2);
    }
    if (/golden|^gold-|gold_/.test(n)) {
        tier = Math.max(tier, 2);
    }
    if (/leather|hide|studded/.test(n)) {
        tier = Math.max(tier, 1);
    }
    if (/shield|buckler|kite-shield/.test(n)) {
        tier = Math.max(tier, 3);
    }
    if (/turtle|scute|turtle-shell/.test(n)) {
        tier = Math.max(tier, 2);
    }
    if (tier === 0 && /(helmet|chestplate|chest-plate|leggings|boots|cuirass|greaves|sabatons|gauntlet|pauldron)(?:$|-)/.test(n)) {
        tier = 2;
    }
    return tier;
}

type ArmorPieceKind = "helm" | "chest" | "hands" | "legs" | "feet" | "shield" | "trinket";

const SLOT_KIND: readonly ArmorPieceKind[] = ["helm", "chest", "hands", "legs", "feet", "trinket"];

/** Best-guess armor piece kind for slot fit (accessory row accepts shield + trinket). */
function armorPieceKindFromName(name: string): ArmorPieceKind | null {
    const n = normName(name);
    if (!n || survivalArmorTierFromBlockName(name) <= 0) {
        return null;
    }
    if (/shield|buckler|kite-shield/.test(n)) {
        return "shield";
    }
    if (/totem|amulet|necklace|ring-|cloak|cape|elytra|belt|charm|orb(?![a-z])/.test(n)) {
        return "trinket";
    }
    if (/helm|helmet|skull|(?<!iron-)crown|hood|mask|turtle-shell|scute|cap$/.test(n)) {
        return "helm";
    }
    if (/leggings|greaves|pants|trousers|chaps/.test(n)) {
        return "legs";
    }
    if (/boots|shoes|sabatons|slippers|foot-armor/.test(n)) {
        return "feet";
    }
    if (/gloves|gauntlet|hand-wraps|bracers?/.test(n)) {
        return "hands";
    }
    if (/chestplate|chest-plate|cuirass|breastplate|chainmail|scale-mail|body-armor|tunic$|vest$|robe$/.test(n)) {
        return "chest";
    }
    return "trinket";
}

/** 1 = correct slot, 0.35 = wrong slot. 0 = not armor. */
function slotFitMultiplier(slotIndex: number, name: string): number {
    const kind = armorPieceKindFromName(name);
    if (!kind) {
        return 0;
    }
    if (slotIndex === 5) {
        if (kind === "shield" || kind === "trinket") {
            return 1;
        }
        return 0.35;
    }
    if (kind === "shield") {
        return 0.35;
    }
    const expected = SLOT_KIND[slotIndex]!;
    if (kind === expected) {
        return 1;
    }
    return 0.35;
}

/**
 * Aggregate mitigation [0, MAX_MITIGATION] from wearables array (length 6: helmet, chest, gloves, legs, boots, accessory).
 */
export function mitigationFromWearables(
    wearables: ArrayLike<number> | undefined,
    voxelState: VoxelWorldState | undefined,
): number {
    const len = wearables && typeof wearables === "object" ? wearables.length : 0;
    if (!len || !voxelState) {
        return 0;
    }
    let score = 0;
    for (let i = 0; i < len; i++) {
        const id = wearables![i] ?? 0;
        if (id <= 0 || id === EMPTY_HOTBAR_SLOT_VALUE) {
            continue;
        }
        const bt = voxelState.blockTypes.get(`${id}`);
        const name = bt?.name ?? "";
        const tier = survivalArmorTierFromBlockName(name);
        if (tier <= 0) {
            continue;
        }
        const fit = slotFitMultiplier(i, name);
        if (fit <= 0) {
            continue;
        }
        score += tier * fit;
    }
    return Math.min(MAX_MITIGATION, score * 0.062);
}

/** Multiplier applied to raw damage (e.g. 0.7 means 30% of damage is ignored). */
export function survivalDamageMultiplierFromWearables(
    wearables: ArrayLike<number> | undefined,
    voxelState: VoxelWorldState | undefined,
): number {
    const m = mitigationFromWearables(wearables, voxelState);
    return Math.max(1 - MAX_MITIGATION, 1 - m);
}

/** Final incoming melee damage from another entity (zombie or player) after armor. */
export function survivalMitigatedMeleeDamage(
    rawDamage: number,
    wearables: ArrayLike<number> | undefined,
    voxelState: VoxelWorldState | undefined,
): number {
    return rawDamage * survivalDamageMultiplierFromWearables(wearables, voxelState);
}

/** One-line hint for inventory tooltips (client); empty string if block is not armor. */
export function survivalArmorTooltipSubtitle(blockName: string): string {
    const t = survivalArmorTierFromBlockName(blockName);
    if (t <= 0) {
        return "";
    }
    return `Armor tier ${t}/5 · reduces survivor & infected melee when equipped`;
}
