import type { SimpleHotbarState } from "../../../shared";
import {
    EMPTY_HOTBAR_SLOT_VALUE,
    HOTBAR_SIZE,
    STASH_SIZE,
    WEARABLE_SIZE,
} from "../../../shared";
import { setHotbarSlots, setSelectedSlot, setStashSlots, setWearablesSlots } from "../../hotbarStore";

export function createSyncHotbarStateSystem(state: SimpleHotbarState, sessionId: string) {
    const slotsSnapshot = Array.from({ length: HOTBAR_SIZE }, () => EMPTY_HOTBAR_SLOT_VALUE);
    const stashSnapshot = Array.from({ length: STASH_SIZE }, () => EMPTY_HOTBAR_SLOT_VALUE);
    const wearablesSnapshot = Array.from({ length: WEARABLE_SIZE }, () => EMPTY_HOTBAR_SLOT_VALUE);
    let selectedSnapshot = 0;

    return () => {
        const playerState = state.players.get(sessionId);
        if (!playerState) return;

        let slotsChanged = false;
        for (let i = 0; i < HOTBAR_SIZE; i++) {
            const value = playerState.slots[i] ?? EMPTY_HOTBAR_SLOT_VALUE;
            if (slotsSnapshot[i] !== value) {
                slotsSnapshot[i] = value;
                slotsChanged = true;
            }
        }
        if (slotsChanged) {
            setHotbarSlots([...slotsSnapshot]);
        }

        let stashChanged = false;
        for (let i = 0; i < STASH_SIZE; i++) {
            const value = playerState.stash[i] ?? EMPTY_HOTBAR_SLOT_VALUE;
            if (stashSnapshot[i] !== value) {
                stashSnapshot[i] = value;
                stashChanged = true;
            }
        }
        if (stashChanged) {
            setStashSlots([...stashSnapshot]);
        }

        let wearablesChanged = false;
        for (let i = 0; i < WEARABLE_SIZE; i++) {
            const value = playerState.wearables[i] ?? EMPTY_HOTBAR_SLOT_VALUE;
            if (wearablesSnapshot[i] !== value) {
                wearablesSnapshot[i] = value;
                wearablesChanged = true;
            }
        }
        if (wearablesChanged) {
            setWearablesSlots([...wearablesSnapshot]);
        }

        const nextSelected = Number.isInteger(playerState.selectedSlot)
            ? playerState.selectedSlot
            : 0;
        if (nextSelected !== selectedSnapshot) {
            selectedSnapshot = nextSelected;
            setSelectedSlot(selectedSnapshot);
        }
    };
}
