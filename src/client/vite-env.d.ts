/// <reference types="vite/client" />

declare module "*.html?raw" {
    const content: string;
    export default content;
}

interface ImportMetaEnv {
    readonly VITE_WORLD_EDITOR_URL?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
