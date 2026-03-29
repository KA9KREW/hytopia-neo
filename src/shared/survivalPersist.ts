/** Serialized in world save JSON (data/world-saves/*.json) alongside chunks. */
export type SurvivalPersistSnapshot = {
    lootSites: Array<{
        x: number;
        y: number;
        z: number;
        searchesLeft: number;
        /** @see `LootSiteState.lootTable` */
        lootTable?: string;
    }>;
    zombies: Array<{ id: string; x: number; y: number; z: number; health: number }>;
    /** Ground drops / corpse scatter (optional for older saves). */
    worldPickups?: Array<{ id: string; x: number; y: number; z: number; blockId: number }>;
    /**
     * Remaining stock per trader (`traderId` → counts per offer slot).
     * Optional; absent in older saves.
     */
    traderStock?: Record<string, number[]>;
};
