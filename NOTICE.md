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

## Per-Asset Provenance Manifest (`assets/pack-default/` - 89 WebPs)

> Every visual asset shipped in `assets/pack-default/` (mirrored into `apps/web/public/assets/pack-default/` for Vite serving) is recorded below with dimensions, generator, reference inputs, 16-character SHA-256 digest prefix, and clearance status.

| Asset Path | Category | Dimensions | Generator / Author | Reference Inputs | SHA-256 (16-hex) | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-default/characters/claude/armFar.webp` | Character Rig (claude) | 190x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `9fbd8555ca290252` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/armNear.webp` | Character Rig (claude) | 186x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `c41c175c19d67c70` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backHair.webp` | Character Rig (claude) | 260x251 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `d59709dd078a3a6b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backHead.webp` | Character Rig (claude) | 229x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `b73f77da1bd04294` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backLeg.webp` | Character Rig (claude) | 74x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `18ab6680ccd5520b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/backTorso.webp` | Character Rig (claude) | 219x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `fb190928abb0e4dc` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/book.webp` | Character Rig (claude) | 169x240 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `1c7d5f42f3816e1f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/drag.webp` | Character Rig (claude) | 228x300 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `1915de0262a25f03` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/head.webp` | Character Rig (claude) | 251x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `6852c72abe0b7bd6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/legFar.webp` | Character Rig (claude) | 92x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `6e791dd805b23d0a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/legNear.webp` | Character Rig (claude) | 86x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `44bbe519ac6fc274` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/torso.webp` | Character Rig (claude) | 231x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet claude reference | `0fd017ec87056193` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/armFar.webp` | Character Rig (gemini) | 177x256 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `1893d66904310536` | `CC BY-NC-SA 4.0` | Pending public-release audit |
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
| `assets/pack-default/characters/gemini/tail.webp` | Character Rig (gemini) | 236x180 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `e36c9910ec3c7026` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gemini/torso.webp` | Character Rig (gemini) | 242x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gemini reference | `da4e194dc3a9fdc3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/armFar.webp` | Character Rig (gpt) | 181x260 | `gpt-6.2-astra` / `gpt-6.2-sol` (`rigging-poc-v4-assets`) | CrossPet gpt reference | `a18e23a6a731b5f4` | `CC BY-NC-SA 4.0` | Pending public-release audit |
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
| `assets/pack-default/tiles/tile_accent.webp` | Campus Tile | 416x222 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 floor palette | `462e60d51b8004a7` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/tile_stone.webp` | Campus Tile | 415x222 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `cfb76576ddebdd56` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/tile_wood.webp` | Campus Tile | 416x222 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `f3680dfe06fba43c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/wall_window.webp` | Guildhouse Wall | 408x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `6b050dbb804f63e5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/wall_wood.webp` | Guildhouse Wall | 408x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `3e997605a120c2bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/browser_bay.webp` | Furniture Station (4-Dir 2:1 Iso) | 486x509 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `338d8c191a4cf326` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/browser_bay_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 486x479 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `6d7c1b89165fc8b1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/browser_bay_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 486x509 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `338d8c191a4cf326` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_back.webp` | Furniture Station (4-Dir 2:1 Iso) | 248x296 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `7cc480472ca97b14` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_back_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 248x296 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `7cc480472ca97b14` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/chair_front_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 226x331 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `bc1c9a0677b579ed` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/desk_front.webp` | Furniture Station (4-Dir 2:1 Iso) | 472x441 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `6cc68a532e08a0f3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/desk_front_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 472x486 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `f079f015092aa74f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/desk_front_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 472x441 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `6cc68a532e08a0f3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/drawing_corner.webp` | Furniture Station (4-Dir 2:1 Iso) | 263x504 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `4b5dccf548ade903` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/drawing_corner_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 274x504 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `b198ef6f50349fa5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/drawing_corner_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 263x504 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `4b5dccf548ade903` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_arcade_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 208x507 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `ea579077a6f0372e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_arcade_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 209x498 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `5e29b779677ee5bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_cafe.webp` | Guildhouse Prop | 470x502 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `306f451f7bb01fc9` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_cat_tree.webp` | Guildhouse Prop | 306x502 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4f57b9a4bc3bd132` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_coffee_bar_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 468x512 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `c5189465d003a3e5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_coffee_bar_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 449x508 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `e10398b2d7aa1199` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_divider_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 400x508 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `a85859c7f0e99e89` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_divider_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 406x509 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `c79c45ab559bcb3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_lantern.webp` | Guildhouse Prop | 147x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `5790963d907c7a3c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_plant.webp` | Guildhouse Prop | 398x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `d8cbf050ba0cb71b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_sofa_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 459x438 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `22ba18ea0a937c7c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_sofa_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 467x497 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `b10a14ce0e77bb65` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_trophy_case_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 245x512 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `320cbf0ed8c64e3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/prop_trophy_case_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 245x511 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4c8199ebd33fe024` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/quest_bell.webp` | Furniture Station (4-Dir 2:1 Iso) | 334x476 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `11de32822262fb2b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/quest_bell_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 338x476 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `f3318a838ca9ced8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/quest_bell_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 334x476 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `11de32822262fb2b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/research_nook.webp` | Furniture Station (4-Dir 2:1 Iso) | 229x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `92299993b58a1673` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/research_nook_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 238x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `4b16afad33d3cafb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/research_nook_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 229x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `92299993b58a1673` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/whiteboard.webp` | Furniture Station (4-Dir 2:1 Iso) | 325x468 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `e356869230861fc8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/whiteboard_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 320x468 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `ade37b46e00501ab` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/whiteboard_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 325x468 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + PCR Guildhouse style ref | `e356869230861fc8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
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

> Each theme scene pack provides 42 theme-specific WebPs (6 tiles + 35 furniture/prop sprites + 1 themed Guild Crest icon, mirrored into `apps/web/public/assets/<pack-id>/` for Vite serving) with per-file dimensions and 16-character SHA-256 digest prefixes tracked in its `manifest.json`. Shared character rigs, portraits, and remaining UI icons resolve from `assets/pack-default/`.

| Pack Path | Theme | Asset Count | Manifest | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-modern/` | Modern Studio (`modern`, default) | 42 WebPs (6 tiles, 35 furniture, 1 icon) | `assets/pack-modern/manifest.json` | `CC BY-NC-SA 4.0` | Original generated studio pack |
| `assets/pack-cyberpunk/` | Cyberpunk Loft (`cyberpunk`) | 42 WebPs (6 tiles, 35 furniture, 1 icon) | `assets/pack-cyberpunk/manifest.json` | `CC BY-NC-SA 4.0` | Original generated cyberpunk pack |

---

## Pre-Release Verification Checklist

- [ ] Confirm upstream written/explicit license compatibility for all derived character references.
- [x] Verify every generated/imported asset file (89/89 in `pack-default`, 42/42 in `pack-modern`, 42/42 in `pack-cyberpunk`) is tracked in this notice or its pack manifest.
- [ ] Replace any unverified asset with independently cleared originals prior to public v1.0 distribution.
