import { primeProjectRoot } from "./projectPaths.ts";

primeProjectRoot();

process.env.VOXEL_DEFER_MAP_LOAD ??= "0";
