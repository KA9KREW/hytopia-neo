import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cachedRoot: string | null = null;

/**
 * Walk upward from this module to find `assets/map.json` (template repo root).
 */
function walkToProjectRoot(startDir: string): string | null {
    let dir = startDir;
    for (let i = 0; i < 10; i++) {
        if (existsSync(path.join(dir, "assets", "map.json"))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            break;
        }
        dir = parent;
    }
    return null;
}

/** Call from `env.ts` before plugins load so `HYTOPIA_PROJECT_ROOT` is set when cwd is wrong. */
export function primeProjectRoot(): void {
    if (process.env.HYTOPIA_PROJECT_ROOT?.trim()) {
        return;
    }
    const found = walkToProjectRoot(path.dirname(fileURLToPath(import.meta.url)));
    if (found) {
        process.env.HYTOPIA_PROJECT_ROOT = found;
    }
}

/**
 * Repo root for `assets/` and `data/` (sandbox saves, map catalog, seed output).
 */
export function findProjectRoot(): string {
    if (cachedRoot) {
        return cachedRoot;
    }

    primeProjectRoot();

    const env = process.env.HYTOPIA_PROJECT_ROOT?.trim();
    if (env && existsSync(path.join(env, "assets", "map.json"))) {
        cachedRoot = path.resolve(env);
        return cachedRoot;
    }

    const again = walkToProjectRoot(path.dirname(fileURLToPath(import.meta.url)));
    cachedRoot = again ?? process.cwd();
    return cachedRoot;
}
