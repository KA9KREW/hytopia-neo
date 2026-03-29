/** Browser URL for GLTF paths like `/assets/models/...` (same as environment POIs). */
export function resolveGltfAssetUrl(modelUrl: string): string {
    const t = modelUrl.trim();
    if (t.startsWith("http://") || t.startsWith("https://")) {
        return t;
    }
    if (t.startsWith("/")) {
        return `${window.location.origin}${t}`;
    }
    return `${window.location.origin}/${t.replace(/^\/+/, "")}`;
}
