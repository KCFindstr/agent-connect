# Third-Party Notices & Asset Provenance Manifest

## Dual-License Boundary

- **Source Code (`crates/`, `apps/`, `packages/`, `tools/`, `docs/`):** Licensed under the **MIT License** (see [`LICENSE`](./LICENSE)).
- **Default & Bundled Theme Art Packs (`assets/pack-default/`, `assets/pack-modern/`, `assets/pack-cyberpunk/`):** Licensed under **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (`CC BY-NC-SA 4.0`)** unless an individual entry below specifies a more permissive license.
- **Bundled Modular Asset Packs:** Visual assets are organized into self-contained bundled packs (`assets/pack-default/`, `assets/pack-modern/`, `assets/pack-cyberpunk/`, mirrored into `apps/web/public/assets/` for Vite serving), with per-file dimensions and 16-character SHA-256 digest prefixes recorded in each pack's `manifest.json`.

---

## Upstream Attributions

| Component / Inspiration | Upstream Source | License / Status | Notes |
| :--- | :--- | :--- | :--- |
| CrossPet Character Concepts | [CrossPet](https://github.com/lokicorvus/crosspet) community AI Gijinka references | `CC BY-NC-SA 4.0` (verify upstream grant before public v1.0 release) | Basis for default Gemini, Claude, and GPT character designs. |

---

## Per-Asset Provenance Manifest (`assets/pack-default/` - 126 WebPs)

> Every visual asset shipped in `assets/pack-default/` (mirrored into `apps/web/public/assets/pack-default/` for Vite serving) is recorded below with dimensions, generator, reference inputs, 16-character SHA-256 digest prefix, and clearance status.

| Asset Path | Category | Dimensions | Generator / Author | Reference Inputs | SHA-256 (16-hex) | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-default/characters/claude/armFar.webp` | Character Rig (claude) | 190x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `9fbd8555ca290252` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backArmFar.webp` | Character Rig (claude) | 131x260 | Unrecorded | - | `988228ffdf672e38` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backArmNear.webp` | Character Rig (claude) | 167x260 | Unrecorded | - | `db3b2d70fa637ae2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/eye_alert.webp` | Character Rig (claude) | 139x85 | Unrecorded | - | `0d4311e641bf6d5c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/eye_blink.webp` | Character Rig (claude) | 139x85 | Unrecorded | - | `dd2de57aa5287b7d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/eye_focused.webp` | Character Rig (claude) | 139x85 | Unrecorded | - | `ae064b4c680465cc` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/eye_happy.webp` | Character Rig (claude) | 139x85 | Unrecorded | - | `b00e7622e6667244` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/eye_sleep.webp` | Character Rig (claude) | 139x85 | Unrecorded | - | `dd2de57aa5287b7d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/openArmNear.webp` | Character Rig (claude) | 179x260 | Unrecorded | - | `44501723cb14225c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/armNear.webp` | Character Rig (claude) | 186x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `c41c175c19d67c70` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backHair.webp` | Character Rig (claude) | 260x251 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `d59709dd078a3a6b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backHead.webp` | Character Rig (claude) | 229x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `b73f77da1bd04294` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backLeg.webp` | Character Rig (claude) | 74x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `18ab6680ccd5520b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backTorso.webp` | Character Rig (claude) | 219x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `fb190928abb0e4dc` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/book.webp` | Character Rig (claude) | 169x240 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `b45540231c5308d1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/drag.webp` | Character Rig (claude) | 228x300 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `1915de0262a25f03` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/head.webp` | Character Rig (claude) | 251x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `6852c72abe0b7bd6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/legFar.webp` | Character Rig (claude) | 92x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `6e791dd805b23d0a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/legNear.webp` | Character Rig (claude) | 86x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `44bbe519ac6fc274` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/torso.webp` | Character Rig (claude) | 231x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `0fd017ec87056193` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/armFar.webp` | Character Rig (gemini) | 177x256 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `0b4342f141f7a741` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/backArmFar.webp` | Character Rig (gemini) | 131x256 | Unrecorded | - | `a1efa27f43b37f73` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/backArmNear.webp` | Character Rig (gemini) | 167x260 | Unrecorded | - | `f3e8b40d4f156f2d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_alert.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `9a87e88592cc58a9` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_alert_left.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `707d0756fe091d9d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_blink.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `f49abdaef4df70c4` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_focused.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `6f94253ed8039760` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_focused_left.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `42a971814d9ca50b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_happy.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `9f2a20487fd70b2d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/eye_sleep.webp` | Character Rig (gemini) | 147x86 | Unrecorded | - | `f49abdaef4df70c4` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/openArmNear.webp` | Character Rig (gemini) | 170x260 | Unrecorded | - | `0d2f086387e35a99` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/armNear.webp` | Character Rig (gemini) | 187x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `0558d60ae457b5ac` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/backHair.webp` | Character Rig (gemini) | 260x244 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `b6eed875fad7109a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/backHead.webp` | Character Rig (gemini) | 188x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `52ee08a382001026` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/backLeg.webp` | Character Rig (gemini) | 117x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `f324551590170ade` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/backTorso.webp` | Character Rig (gemini) | 220x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `9347a9c6a6d23b39` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/drag.webp` | Character Rig (gemini) | 226x300 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `985c92c0cde61e3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/head.webp` | Character Rig (gemini) | 257x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `1acad37778d38076` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/head_left.webp` | Character Rig (gemini) | 257x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `dc51045b3e4f1621` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/legFar.webp` | Character Rig (gemini) | 108x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `5484edc25e54cd89` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/legNear.webp` | Character Rig (gemini) | 102x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `3225f89f892b8934` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/tail.webp` | Character Rig (gemini) | 236x180 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `62584ec172c082f8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/torso.webp` | Character Rig (gemini) | 242x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `da4e194dc3a9fdc3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/armFar.webp` | Character Rig (gpt) | 181x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `a18e23a6a731b5f4` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/backArmFar.webp` | Character Rig (gpt) | 152x260 | Unrecorded | - | `35a69019fda98721` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/backArmNear.webp` | Character Rig (gpt) | 180x260 | Unrecorded | - | `e4fd89e9fe5be07a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/eye_alert.webp` | Character Rig (gpt) | 139x83 | Unrecorded | - | `6e9fccbba2ac5acb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/eye_blink.webp` | Character Rig (gpt) | 139x83 | Unrecorded | - | `39a65807b9395eaa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/eye_focused.webp` | Character Rig (gpt) | 139x83 | Unrecorded | - | `41aba46ef4c59249` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/eye_happy.webp` | Character Rig (gpt) | 139x83 | Unrecorded | - | `1714f1d0bc76e34b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/eye_sleep.webp` | Character Rig (gpt) | 139x83 | Unrecorded | - | `39a65807b9395eaa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/openArmNear.webp` | Character Rig (gpt) | 172x260 | Unrecorded | - | `a7f792612255852f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/armNear.webp` | Character Rig (gpt) | 180x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `51585480ef5b6c01` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/backHair.webp` | Character Rig (gpt) | 260x238 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `7f15e5201543f89e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/backHead.webp` | Character Rig (gpt) | 192x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `4374309118b49b63` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/backLeg.webp` | Character Rig (gpt) | 74x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `b91ffe0ba0f49701` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/backTorso.webp` | Character Rig (gpt) | 260x254 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `6c058905366dea40` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/drag.webp` | Character Rig (gpt) | 244x300 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `f2956756c8bec9bb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/head.webp` | Character Rig (gpt) | 238x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `7e623b195d2c99a2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/legFar.webp` | Character Rig (gpt) | 102x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `349b24c817736103` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/legNear.webp` | Character Rig (gpt) | 102x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `349b24c817736103` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/tail.webp` | Character Rig (gpt) | 260x174 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `8ed52ef50a7a980a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/torso.webp` | Character Rig (gpt) | 231x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `e1075faa8afba1bb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/wing.webp` | Character Rig (gpt) | 260x180 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `a3c6dd8b54bf1c82` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/rug_pod.webp` | Project Pod Rug | 512x256 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `rug_pod.webp`, `guide_rug_pod.png` | `906762ab1ff3e556` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/tile_accent.webp` | Campus Tile | 416x222 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 floor palette | `0bf2f025cbd0c19e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/tile_stone.webp` | Campus Tile | 416x222 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `0ee2ee8c02e68302` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/tile_wood.webp` | Campus Tile | 416x222 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `d82abcd34582cab2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/wall_window.webp` | Guildhouse Wall | 408x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `6b050dbb804f63e5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/wall_wood.webp` | Guildhouse Wall | 408x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `3e997605a120c2bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/browser_bay.webp` | Furniture Station (4-Dir 2:1 Iso) | 490x586 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `83eb225708ab7813` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/browser_bay_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 490x526 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `d311aaa38fbfc983` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/browser_bay_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 490x586 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `83eb225708ab7813` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_back.webp` | Furniture Station (4-Dir 2:1 Iso) | 248x296 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `7cc480472ca97b14` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_back_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 248x296 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `7cc480472ca97b14` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_back_se_backrest.webp` | Chair Slice | 248x296 | Derived chair slice | `furniture/chair_back_se.webp` | `00d5d081668d7567` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_back_se_seat_base.webp` | Chair Slice | 248x296 | Derived chair slice | `furniture/chair_back_se.webp` | `22ce4542484ea4b6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_front_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 226x331 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `bc1c9a0677b579ed` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_front_nw_backrest.webp` | Chair Slice | 226x331 | Derived chair slice | `furniture/chair_front_nw.webp` | `39f3058da0c96188` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_front_nw_seat_base.webp` | Chair Slice | 226x331 | Derived chair slice | `furniture/chair_front_nw.webp` | `f2044e99b07a558d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/desk_front.webp` | Furniture Station (4-Dir 2:1 Iso) | 476x531 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `2a2e4decf3602b6f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/desk_front_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 476x582 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `69b5e8acce275247` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/desk_front_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 476x531 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `2a2e4decf3602b6f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/drawing_corner.webp` | Furniture Station (4-Dir 2:1 Iso) | 267x523 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `0345635d884f5468` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/drawing_corner_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 278x525 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `79a515e90b725587` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/drawing_corner_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 267x523 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `0345635d884f5468` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_aquarium.webp` | Guildhouse Prop | 296x440 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `801933ccf3f9e0de` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_arcade_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 208x583 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `b49162216d053311` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_arcade_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 209x498 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `5e29b779677ee5bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_bulletin_kiosk_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 306x504 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `1e0bf89f903c37ab` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_bulletin_kiosk_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 313x504 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `20b2b08ca95105ba` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_cafe.webp` | Guildhouse Prop | 470x502 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `306f451f7bb01fc9` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_cat_tree.webp` | Guildhouse Prop | 306x502 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4f57b9a4bc3bd132` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_coffee_bar_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 468x581 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `b8050ffe17b7320d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_coffee_bar_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 449x577 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `61df151ad2a7a48b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_divider_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 400x508 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `a85859c7f0e99e89` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_divider_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 406x509 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `c79c45ab559bcb3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_lantern.webp` | Guildhouse Prop | 147x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `5790963d907c7a3c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_plant.webp` | Guildhouse Prop | 398x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `d8cbf050ba0cb71b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_snack_bar_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 350x494 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `a39bf9783cd13c38` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_snack_bar_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 346x516 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `e1a9c935a35c10de` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_sofa_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 459x500 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `2eefc78f5839f514` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_sofa_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 467x521 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4191271f5897b8c1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_trophy_case_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 245x512 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `320cbf0ed8c64e3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_trophy_case_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 245x511 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4c8199ebd33fe024` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_vinyl_deck_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 232x541 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `2ba7636a1596b769` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_vinyl_deck_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 239x582 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `2cecf5a02cb8d44d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/quest_bell.webp` | Furniture Station (4-Dir 2:1 Iso) | 338x489 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `a414a5e123a69397` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/quest_bell_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 342x491 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `ec3fddb2d193a28f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/quest_bell_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 338x489 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `a414a5e123a69397` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/research_nook.webp` | Furniture Station (4-Dir 2:1 Iso) | 233x525 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `cc9ca2c7e6072f73` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/research_nook_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 242x522 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `12860c476f583188` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/research_nook_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 233x525 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `cc9ca2c7e6072f73` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/whiteboard.webp` | Furniture Station (4-Dir 2:1 Iso) | 329x502 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `4f357ef153e043bf` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/whiteboard_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 324x492 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `31b9b38ed78dd020` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/whiteboard_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 329x502 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `4f357ef153e043bf` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/portraits/portrait_claude.webp` | Character Portrait | 507x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `characters/claude/head.webp` | `db072e5e448a3e38` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/portraits/portrait_gemini.webp` | Character Portrait | 464x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `characters/gemini/head.webp` | `ffbf4f45b7981b92` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/portraits/portrait_gpt.webp` | Character Portrait | 495x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `characters/gpt/head.webp` | `9197730cd1a3a00e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_build.webp` | UI Icon | 219x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `80fbb5620f6a7312` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_coin.webp` | UI Icon | 247x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `b0fee0e11b2ec3fa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_crown.webp` | UI Icon | 256x233 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `bea68b8ae49d8616` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_quest.webp` | UI Icon | 256x228 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `39e95683afa1aaec` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_scone.webp` | UI Icon | 254x256 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `icon_snack.webp`, `icon_coin.webp`, `icon_crown.webp` | `3e545a74be071bba` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_shield.webp` | UI Icon | 235x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `4446d7937ace7443` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/icons/icon_snack.webp` | UI Icon | 195x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `26a684daf6df0e31` | `CC BY-NC-SA 4.0` | Pending public-release audit |

---

## Bundled Theme Scene Packs (`assets/pack-modern/` & `assets/pack-cyberpunk/`)

> Each theme scene pack provides 53 WebPs (6 tiles, 46 furniture sprites, and 1 Guild Crest icon). The pack manifests record dimensions and SHA-256 prefixes for every file. Both packs are mirrored into `apps/web/public/assets/` for Vite serving. Characters, portraits, and other icons resolve from `assets/pack-default/`.

| Pack Path | Theme | Asset Count | Manifest | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-modern/` | Modern Studio (`modern`, default) | 53 WebPs (6 tiles, 46 furniture, 1 icon) | `assets/pack-modern/manifest.json` | `CC BY-NC-SA 4.0` | Original generated studio pack |
| `assets/pack-cyberpunk/` | Cyberpunk Loft (`cyberpunk`) | 53 WebPs (6 tiles, 46 furniture, 1 icon) | `assets/pack-cyberpunk/manifest.json` | `CC BY-NC-SA 4.0` | Original generated cyberpunk pack |

### Updated Theme Assets

| Asset Path | Dimensions | SHA-256 (16-hex) |
| :--- | :--- | :--- |
| `assets/pack-modern/furniture/browser_bay_nw.webp` | 490x448 | `0eb8e0285150e6c3` |
| `assets/pack-modern/furniture/chair_back_se_backrest.webp` | 208x310 | `b0da4debe347ab27` |
| `assets/pack-modern/furniture/chair_back_se_seat_base.webp` | 208x310 | `c7b0bed3d1921e74` |
| `assets/pack-modern/furniture/chair_front_nw_backrest.webp` | 208x320 | `eb1ce4f86393e85f` |
| `assets/pack-modern/furniture/chair_front_nw_seat_base.webp` | 208x320 | `79365ab796434e7c` |
| `assets/pack-modern/furniture/desk_front.webp` | 476x449 | `ce31cde0c9508415` |
| `assets/pack-modern/furniture/desk_front_nw.webp` | 476x484 | `bff2f0acc6573c00` |
| `assets/pack-modern/furniture/desk_front_se.webp` | 476x449 | `ce31cde0c9508415` |
| `assets/pack-modern/furniture/prop_aquarium.webp` | 248x590 | `72d4ec39a21bf87c` |
| `assets/pack-modern/furniture/prop_arcade_nw.webp` | 332x407 | `8afb3feb87e7d13d` |
| `assets/pack-modern/furniture/prop_arcade_se.webp` | 340x414 | `3f2425e3f6bb7f67` |
| `assets/pack-modern/furniture/prop_bulletin_kiosk_nw.webp` | 250x512 | `51a554ec5d31a744` |
| `assets/pack-modern/furniture/prop_bulletin_kiosk_se.webp` | 266x512 | `484465d19b1d068c` |
| `assets/pack-modern/furniture/prop_coffee_bar_nw.webp` | 457x591 | `2b0946d0fb5df8d9` |
| `assets/pack-modern/furniture/prop_coffee_bar_se.webp` | 470x544 | `36b3c13d7942a4a4` |
| `assets/pack-modern/furniture/prop_snack_bar_nw.webp` | 375x483 | `48e98e910ce835d6` |
| `assets/pack-modern/furniture/prop_snack_bar_se.webp` | 373x478 | `ef924e88f4a5db2c` |
| `assets/pack-modern/furniture/prop_sofa_nw.webp` | 472x477 | `792e0f3d693ce6eb` |
| `assets/pack-modern/furniture/prop_sofa_se.webp` | 476x501 | `092a68d24c3b0f34` |
| `assets/pack-modern/furniture/prop_trophy_case_se.webp` | 294x570 | `c2b7cdb369c5fddb` |
| `assets/pack-modern/furniture/prop_vinyl_deck_nw.webp` | 371x442 | `433dbdf796d697e0` |
| `assets/pack-modern/furniture/prop_vinyl_deck_se.webp` | 376x475 | `fdc86f06317b5561` |
| `assets/pack-modern/furniture/quest_bell.webp` | 238x489 | `41a5ce43f89efdfe` |
| `assets/pack-modern/furniture/quest_bell_nw.webp` | 238x489 | `c3a08879adf255e5` |
| `assets/pack-modern/furniture/quest_bell_se.webp` | 238x489 | `41a5ce43f89efdfe` |
| `assets/pack-modern/furniture/research_nook.webp` | 263x536 | `a87629fe124a80c3` |
| `assets/pack-modern/furniture/research_nook_nw.webp` | 266x532 | `48abe592c8a7e222` |
| `assets/pack-modern/furniture/research_nook_se.webp` | 263x536 | `a87629fe124a80c3` |
| `assets/pack-modern/furniture/whiteboard.webp` | 424x486 | `510317f639e564b8` |
| `assets/pack-modern/furniture/whiteboard_nw.webp` | 424x493 | `96fb929e10660ce1` |
| `assets/pack-modern/furniture/whiteboard_se.webp` | 424x486 | `510317f639e564b8` |
| `assets/pack-cyberpunk/furniture/browser_bay.webp` | 467x569 | `4ea106c0f909d510` |
| `assets/pack-cyberpunk/furniture/browser_bay_nw.webp` | 455x586 | `adf46f3fd1f6c919` |
| `assets/pack-cyberpunk/furniture/browser_bay_se.webp` | 467x569 | `4ea106c0f909d510` |
| `assets/pack-cyberpunk/furniture/chair_back_se_backrest.webp` | 210x320 | `8ceff6f2090dd12f` |
| `assets/pack-cyberpunk/furniture/chair_back_se_seat_base.webp` | 210x320 | `3a3e4db77309ce84` |
| `assets/pack-cyberpunk/furniture/chair_front_nw_backrest.webp` | 211x336 | `47306c1b05c33cb3` |
| `assets/pack-cyberpunk/furniture/chair_front_nw_seat_base.webp` | 211x336 | `81889b1dfcc2ab92` |
| `assets/pack-cyberpunk/furniture/desk_front.webp` | 455x541 | `107adadffec55885` |
| `assets/pack-cyberpunk/furniture/desk_front_nw.webp` | 476x574 | `836540f47a4bf3ea` |
| `assets/pack-cyberpunk/furniture/desk_front_se.webp` | 455x541 | `107adadffec55885` |
| `assets/pack-cyberpunk/furniture/drawing_corner.webp` | 394x506 | `e54ca15d387c3ff0` |
| `assets/pack-cyberpunk/furniture/drawing_corner_nw.webp` | 394x534 | `e029217f2f69bab3` |
| `assets/pack-cyberpunk/furniture/drawing_corner_se.webp` | 394x506 | `e54ca15d387c3ff0` |
| `assets/pack-cyberpunk/furniture/prop_aquarium.webp` | 251x500 | `8c47c43378ff6191` |
| `assets/pack-cyberpunk/furniture/prop_bulletin_kiosk_nw.webp` | 211x508 | `e4204abc50af3c1e` |
| `assets/pack-cyberpunk/furniture/prop_bulletin_kiosk_se.webp` | 211x508 | `dffa7e0ccb66bd27` |
| `assets/pack-cyberpunk/furniture/prop_coffee_bar_nw.webp` | 445x579 | `f571099730a256f8` |
| `assets/pack-cyberpunk/furniture/prop_coffee_bar_se.webp` | 445x567 | `f9ef780baec86219` |
| `assets/pack-cyberpunk/furniture/prop_snack_bar_nw.webp` | 242x504 | `2878922f0ba3b16d` |
| `assets/pack-cyberpunk/furniture/prop_snack_bar_se.webp` | 248x504 | `ffc5a0921f679624` |
| `assets/pack-cyberpunk/furniture/prop_trophy_case_nw.webp` | 279x594 | `e0e822947364b9e8` |
| `assets/pack-cyberpunk/furniture/prop_trophy_case_se.webp` | 278x593 | `d53f00e94835a17c` |
| `assets/pack-cyberpunk/furniture/prop_vinyl_deck_nw.webp` | 273x500 | `237912daad5168f6` |
| `assets/pack-cyberpunk/furniture/prop_vinyl_deck_se.webp` | 280x500 | `9c28a5b2b2bcba16` |
| `assets/pack-cyberpunk/furniture/quest_bell.webp` | 364x450 | `f0767592f1095608` |
| `assets/pack-cyberpunk/furniture/quest_bell_nw.webp` | 364x456 | `2c654e11d7274261` |
| `assets/pack-cyberpunk/furniture/quest_bell_se.webp` | 364x450 | `f0767592f1095608` |
| `assets/pack-cyberpunk/furniture/research_nook.webp` | 214x522 | `71c16ea5fc51f707` |
| `assets/pack-cyberpunk/furniture/research_nook_nw.webp` | 214x523 | `1309c7e2b89345bd` |
| `assets/pack-cyberpunk/furniture/research_nook_se.webp` | 214x522 | `71c16ea5fc51f707` |
| `assets/pack-cyberpunk/furniture/whiteboard.webp` | 364x457 | `dbb93ec9cf614ce8` |
| `assets/pack-cyberpunk/furniture/whiteboard_nw.webp` | 364x442 | `9910eff3118d41df` |
| `assets/pack-cyberpunk/furniture/whiteboard_se.webp` | 364x457 | `dbb93ec9cf614ce8` |

---

## Pre-Release Verification Checklist

- [ ] Confirm upstream written/explicit license compatibility for all derived character references.
- [x] Verify every generated/imported asset file (126/126 in `pack-default`, 53/53 in `pack-modern`, 53/53 in `pack-cyberpunk`) is tracked in this notice or its pack manifest.
- [ ] Replace any unverified asset with independently cleared originals prior to public v1.0 distribution.
