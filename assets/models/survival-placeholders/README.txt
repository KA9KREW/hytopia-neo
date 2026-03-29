Survival POI placeholder models (glTF 2.0, embedded geometry)
==============================================================

Legacy files: city.gltf (gray cube), town.gltf (brown cube), farm.gltf (green cube).

Seeded worlds with no environment manifest now spawn DayZ NPC traders instead:
city → merchant (materials), town → blacksmith (gear), farm → cook (food).

Maps that still reference these URLs get them swapped at load time for the same
NPC models + `traderId` / `traderSpecialty` so **T** (trade) works in survival.

For hand-authored sidecars, use `/assets/models/dayz/npcs/*.gltf` and set
`traderId`, `traderSpecialty` ("food" | "gear" | "materials"), and `isTrader: true`.

Trading (survival): vendors charge **Hyscrap** (`hyscrap` block — same stacking rules as
other items; icon is a stand-in texture until a coin mesh is wired to the HUD). Hyscrap
drops rarely from zombies, can surface when searching loot piles, and is not normal
salvage fodder. See `src/shared/survivalEconomy.ts` and `resolveTraderCurrencyBlockId`
in `src/shared/traderNpcs.ts`. Each offer has a **price** (2–6 units) and limited
**stock**; stock is saved in the world save file.

What the numbers meant (simple)
-------------------------------

(1) Sidecar file: map.json can be huge. The editor also writes a SMALL file
    next to it, e.g. mymap.environment-features.json, with only POI positions
    and model URLs. The server reads that small file instead of parsing the
    whole map again.

(3) Client rendering: each modelUrl is a path the browser loads (HTTP). The
    game client uses a GLTF loader to download that file and draw the mesh in
    the 3D world. If the URL 404s, nothing appears — placeholders fix that.
