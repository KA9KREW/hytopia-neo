/** Port of HYTOPIA World Editor `PerlinNoiseGenerator.js` (client preview). */

function createSeededRandom(seedInit: number): () => number {
    let seed = seedInit;
    return () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };
}

function generatePermutationTable(seed: number): Uint8Array {
    const random = createSeededRandom(seed);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
        p[i] = i;
    }
    for (let i = 255; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        const tmp = p[i]!;
        p[i] = p[j]!;
        p[j] = tmp;
    }
    const perm = new Uint8Array(512);
    for (let i = 0; i < 512; i++) {
        perm[i] = p[i & 255]!;
    }
    return perm;
}

function fade(t: number): number {
    return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
    return a + t * (b - a);
}

function grad2D(hash: number, x: number, y: number): number {
    const h = hash & 7;
    const u = h < 4 ? x : y;
    const v = h < 4 ? y : x;
    return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
}

function perlin2D(x: number, y: number, perm: Uint8Array): number {
    const X = Math.floor(x) & 255;
    const Y = Math.floor(y) & 255;
    x -= Math.floor(x);
    y -= Math.floor(y);
    const u = fade(x);
    const v = fade(y);
    const A = perm[X]! + Y;
    const B = perm[X + 1]! + Y;
    const AA = perm[A]!;
    const BA = perm[B]!;
    const AB = perm[A + 1]!;
    const BB = perm[B + 1]!;
    const g1 = grad2D(perm[AA]!, x, y);
    const g2 = grad2D(perm[BA]!, x - 1, y);
    const g3 = grad2D(perm[AB]!, x, y - 1);
    const g4 = grad2D(perm[BB]!, x - 1, y - 1);
    return lerp(lerp(g1, g2, u), lerp(g3, g4, u), v);
}

export type PerlinNoise2DOptions = {
    octaveCount?: number;
    scale?: number;
    persistence?: number;
    amplitude?: number;
    seed?: number;
};

export function generatePerlinNoise(width: number, height: number, options: PerlinNoise2DOptions = {}): Float32Array {
    const octaveCount = options.octaveCount ?? 1;
    const scale = options.scale ?? 0.01;
    const persistence = options.persistence ?? 0.5;
    const amplitude = options.amplitude ?? 1.0;
    const seed = options.seed ?? 0;
    const perm = generatePermutationTable(seed);
    const noise = new Float32Array(width * height);
    let totalAmplitude = 0;
    for (let octave = 0; octave < octaveCount; octave++) {
        const frequency = 2 ** octave;
        const currentAmplitude = persistence ** octave * amplitude;
        totalAmplitude += currentAmplitude;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const nx = x * scale * frequency;
                const ny = y * scale * frequency;
                const index = y * width + x;
                noise[index] += perlin2D(nx, ny, perm) * currentAmplitude;
            }
        }
    }
    for (let i = 0; i < noise.length; i++) {
        noise[i] = (noise[i]! / totalAmplitude + 1) * 0.5;
    }
    return noise;
}
