# Third-Party Notices & Asset Provenance Manifest

## Dual-License Boundary

- **Source Code (`crates/`, `apps/`, `packages/`, `tools/`, `docs/`):** Licensed under the **MIT License** (see [`LICENSE`](./LICENSE)).
- **Default Character, Furniture & Campus Art (`assets/pack-default/`):** Licensed under **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (`CC BY-NC-SA 4.0`)** unless an individual entry below specifies a more permissive license.
- **Modular Asset Packs:** All visual assets load dynamically from open packs (`~/.agent-connect/packs/`), enabling clean replacement for custom themes or commercial distributions.

---

## Upstream Attributions

| Component / Inspiration | Upstream Source | License / Status | Notes |
| :--- | :--- | :--- | :--- |
| CrossPet Character Concepts | [CrossPet](https://github.com/lokicorvus/crosspet) community AI Gijinka references | `CC BY-NC-SA 4.0` (verify upstream grant before public v1.0 release) | Basis for default Gemini (Hagemi), Claude, and GPT character designs. |

---

## Per-Asset Provenance Manifest (`assets/pack-default/`)

> Every visual asset shipped in `assets/pack-default/` MUST be recorded below before public release, noting its source model/author, reference inputs, license, and clearance status.

| Asset Path | Category | Generator / Author | Reference Inputs | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-default/characters/gemini/*` | Character Rig | *Populated by Art Pipeline* | CrossPet Gemini reference | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/claude/*` | Character Rig | *Populated by Art Pipeline* | CrossPet Claude reference | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/characters/gpt/*` | Character Rig | *Populated by Art Pipeline* | CrossPet GPT reference | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/tiles/*` | Campus Tiles | *Populated by Art Pipeline* | Guildhouse style guide | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/furniture/*` | Furniture Stations | *Populated by Art Pipeline* | Guildhouse style guide | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-default/ui/*` | Portraits & Icons | *Populated by Art Pipeline* | Guildhouse style guide | `CC BY-NC-SA 4.0` | Pending public-release audit |

---

## Pre-Release Verification Checklist

- [ ] Confirm upstream written/explicit license compatibility for all derived character references.
- [ ] Verify every generated asset file has a matching row in the provenance table above.
- [ ] Replace any unverified asset with independently cleared originals prior to public v1.0 distribution.
