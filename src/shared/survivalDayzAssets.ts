/** Central URLs for DayZ-style survival polish (browser-served under `/assets/...`). */

export const DAYZ_NPC_MODEL_BY_ROLE = {
    trader: "/assets/models/dayz/npcs/merchant.gltf",
    medic: "/assets/models/dayz/npcs/cook.gltf",
    mechanic: "/assets/models/dayz/npcs/mechanic.gltf",
    blacksmith: "/assets/models/dayz/npcs/blacksmith.gltf",
    questGiver: "/assets/models/dayz/npcs/adventurer.gltf",
    guard: "/assets/models/dayz/npcs/knight.gltf",
    generic: "/assets/models/dayz/npcs/villager.gltf",
    hunter: "/assets/models/dayz/npcs/hunter.gltf",
    farmer: "/assets/models/dayz/npcs/farmer.gltf",
    banker: "/assets/models/dayz/npcs/banker.gltf",
} as const;

export type DayzNpcRole = keyof typeof DAYZ_NPC_MODEL_BY_ROLE;

export const SURVIVAL_AUDIO = {
    meleeSwing: "/assets/audio/sfx/player/player-swing-woosh.mp3",
    zombieHurt: "/assets/audio/sfx/entity/zombie/zombie-hurt.mp3",
    zombieIdle: "/assets/audio/sfx/zombie-idle.mp3",
    ripperIdle: "/assets/audio/sfx/ripper-idle.mp3",
    chestSearch: "/assets/audio/sfx/chest-open-1.mp3",
    medpack: "/assets/audio/sfx/medpack-consume.mp3",
    drink: "/assets/audio/sfx/potion-consume.mp3",
    ambientTheme: "/assets/audio/music/hytopia-main-theme.mp3",
} as const;

/** Hotbar slot → gunfire SFX (server could mirror tiers later). */
export const HOTBAR_WEAPON_SHOOT_AUDIO: Record<number, string> = {
    // Example slot indices if you align hotbar order with these later
    0: "/assets/audio/sfx/pistol-shoot.mp3",
    1: "/assets/audio/sfx/rifle-shoot.mp3",
    2: "/assets/audio/sfx/shotgun-shoot.mp3",
    3: "/assets/audio/sfx/sniper-shoot.mp3",
    4: "/assets/audio/sfx/machine-gun-shoot.mp3",
    5: "/assets/audio/sfx/rocket-launcher-shoot.mp3",
};

export const COMBAT_VFX = {
    impact: "/assets/models/dayz/vfx/impact.gltf",
    smoke: "/assets/models/dayz/vfx/smoke-puff.gltf",
} as const;

/** Cubemap folder: six faces `+x -x +y -y +z -z.png` under this URL path. */
export const SKYBOX_PARTLY_CLOUDY_BASE = "/assets/skybox/partly-cloudy";

/** Real-time seconds for one full day → night → day loop (client sky + light sync). */
export const SKY_DAY_CYCLE_SECONDS = 480;
