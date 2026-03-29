import type { Group } from "three";

export type SimplePlayerRendererInterface = {
    getRemotePlayerObject(sessionId: string): Group | null;
    /** Remote avatars plus local third-person body when present (for cosmetics / attachments). */
    getPlayerAppearanceRoot(sessionId: string): Group | null;
    getRemotePlayerObjects(): Iterable<[string, Group]>;
};
