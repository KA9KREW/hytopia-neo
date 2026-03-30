"use strict";

/**
 * Loads the N-API binding when present; never throws (world editor falls back to JS flatten).
 */
try {
    const m = require("./index.js");
    const toObject = m.flattenPackedRegionsToObject;
    const toJson = m.flattenPackedRegionsToJson;
    module.exports = {
        isNativeFlattenAvailable: typeof toObject === "function" || typeof toJson === "function",
        flattenPackedRegionsToObject: typeof toObject === "function" ? toObject : null,
        flattenPackedRegionsToJson: typeof toJson === "function" ? toJson : null,
    };
} catch {
    module.exports = {
        isNativeFlattenAvailable: false,
        flattenPackedRegionsToObject: null,
        flattenPackedRegionsToJson: null,
    };
}
