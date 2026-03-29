import { EMPTY_HOTBAR_SLOT_VALUE } from "@hytopia.com/neo-plugin-simple-hotbar/shared";
import type { VoxelWorldState } from "@hytopia.com/neo-plugin-voxel-world/shared";
import { survivalArmorTierFromBlockName } from "./survivalArmor.ts";

const FIST_MULT = 0.42;
const MAX_MULT = 1.48;
const MIN_MULT = 0.38;

function normName(name: string): string {
    return name.trim().toLowerCase().replace(/\s+/g, "-");
}

/**
 * Damage multiplier vs baseline `MELEE_DAMAGE` from the block held in the selected hotbar slot.
 * Fists / empty use ~0.42×; sharp / metal tools scale up toward ~1.48×.
 */
export function survivalMeleeWeaponMultiplierFromBlockName(name: string): number {
    const n = normName(name);
    if (!n) {
        return FIST_MULT;
    }

    if (/barrier|command|structure|void|^air$/.test(n)) {
        return FIST_MULT;
    }

    if (
        /mushroom|bread|apple|carrot|potato|melon|berr|beef|pork|chicken|cod|salmon|cookie|stew|soup|fish|sweet|pumpkin|chorus|dried|kelp|hay-block|egg|sugar|spider-eye/.test(
            n,
        )
    ) {
        return 0.4;
    }
    if (/potion|bottle|brew|nectar|juice|canteen|flask|honey|water$|flowing-water/.test(n)) {
        return 0.38;
    }

    if (/bow$|crossbow|longbow/.test(n)) {
        let mult = 1.06;
        if (/netherite/.test(n)) {
            mult += 0.22;
        }
        else if (/diamond/.test(n)) {
            mult += 0.16;
        }
        else if (/iron|steel/.test(n)) {
            mult += 0.1;
        }
        return Math.min(MAX_MULT, mult);
    }

    let mult = 0.72;

    if (/sword|machete|dagger|blade|cutlass|rapier|falchion|katana/.test(n)) {
        mult = 1.08;
    }
    else if (/axe/.test(n) && !/pickaxe/.test(n)) {
        mult = 1.02;
    }
    else if (/pickaxe|shovel|hoe/.test(n)) {
        mult = 0.88;
    }
    else if (/hammer|maul|club|bat$|mace/.test(n)) {
        mult = 0.96;
    }
    else if (/stick|^bone|^arrow/.test(n)) {
        mult = 0.52;
    }
    else if (/plank|log$|-log(?!-)|wood$|bamboo/.test(n)) {
        mult = 0.62;
    }
    else if (/cobble|stone|andesite|diorite|granite|blackstone|deepslate|brick|concrete|obsidian/.test(n)) {
        mult = 0.84;
    }

    if (/netherite/.test(n)) {
        mult += 0.26;
    }
    else if (/diamond/.test(n)) {
        mult += 0.18;
    }
    else if (/iron|steel/.test(n)) {
        mult += 0.12;
    }
    else if (/golden|^gold-|gold_/.test(n)) {
        mult += 0.06;
    }

    return Math.min(MAX_MULT, Math.max(MIN_MULT, mult));
}

/** Raw melee damage before victim armor mitigation. */
export function survivalMeleeOutgoingDamage(
    baseDamage: number,
    hb: { slots: number[]; selectedSlot: number } | undefined,
    voxelState: VoxelWorldState | undefined,
): number {
    if (!hb || !voxelState) {
        return baseDamage * FIST_MULT;
    }
    const slotCount = hb.slots.length;
    const sel = Math.max(0, Math.min(slotCount > 0 ? slotCount - 1 : 0, Math.floor(Number(hb.selectedSlot) || 0)));
    const id = hb.slots[sel] ?? EMPTY_HOTBAR_SLOT_VALUE;
    if (id === EMPTY_HOTBAR_SLOT_VALUE || id <= 0) {
        return baseDamage * FIST_MULT;
    }
    const nm = voxelState.blockTypes.get(`${id}`)?.name ?? "";
    return baseDamage * survivalMeleeWeaponMultiplierFromBlockName(nm);
}

export function survivalIsRangedWeaponBlockName(name: string): boolean {
    return /bow$|crossbow|longbow/.test(normName(name));
}

export function survivalIsArrowBlockName(name: string): boolean {
    const n = normName(name);
    return /(^|-)arrow($|-)|^bolt$|quiver|wooden-arrow/.test(n);
}

/** Backpack / UI one-liner; empty when not meaningful. */
export function survivalWeaponTooltipSubtitle(blockName: string): string {
    const n = normName(blockName);
    if (!n) {
        return "";
    }
    if (
        survivalArmorTierFromBlockName(blockName) > 0
        && !/sword|axe|pickaxe|shovel|hoe|mace|club|hammer|dagger|blade|shield|buckler/.test(n)
    ) {
        return "";
    }
    const m = survivalMeleeWeaponMultiplierFromBlockName(blockName);
    if (m <= FIST_MULT + 0.04) {
        return "";
    }
    return `Melee ×${m.toFixed(2)} · vs survivors & infected`;
}
