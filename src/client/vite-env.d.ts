/// <reference types="vite/client" />

declare module "*.html?raw" {
    const content: string;
    export default content;
}

interface ImportMetaEnv {
    readonly VITE_WORLD_EDITOR_URL?: string;
    /** Game server WebSocket + `/assets`; default 8181. Keep in sync with server `PORT`. */
    readonly VITE_COLYSEUS_PORT?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
