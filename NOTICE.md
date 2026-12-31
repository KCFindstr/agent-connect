# Third-Party Notices & Asset Provenance Manifest

## Dual-License Boundary

- **Source Code (`crates/`, `apps/`, `packages/`, `tools/`, `docs/`):** Licensed under the **MIT License** (see [`LICENSE`](./LICENSE)), excluding the visual assets enumerated below.
- **Application Icons, Installer Artwork, and Documentation Screenshots:** Application icons (`apps/desktop/src-tauri/icons/`, `apps/web/public/favicon.*`, `apps/web/public/app-icon*.png`), Windows installer artwork ([`apps/desktop/src-tauri/windows/artwork/`](./apps/desktop/src-tauri/windows/artwork/)), and documentation screenshots (`docs/images/`) adapt the character and Guildhouse art credited below and are licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/).
- **Default & Bundled Theme Art Packs (`assets/pack-fantasy/`, `assets/pack-modern/`, `assets/pack-cyberpunk/`):** Licensed under **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (`CC BY-NC-SA 4.0`)** unless an individual entry below specifies a more permissive license.
- **Bundled Modular Asset Packs:** Visual assets are organized into self-contained bundled packs (`assets/pack-fantasy/`, `assets/pack-modern/`, `assets/pack-cyberpunk/`, mirrored into `apps/web/public/assets/` for Vite serving), with per-file dimensions and 16-character SHA-256 digest prefixes recorded in each pack's `manifest.json`.

---

## Upstream Attributions

| Component / Inspiration | Upstream Source | License / Status | Notes |
| :--- | :--- | :--- | :--- |
| GPT white dragon concept | [ZipZipPipe @ Bilibili](https://space.bilibili.com/4168597) | Community design credited by CrossPet | Rights in the underlying design remain with its creator. |
| DeepSeek whale maid concept (大肥鱼 / 鲸鱼娘) | [ZipZipPipe @ Bilibili](https://space.bilibili.com/4168597); prototype 「溟月」 by 上善无形 | Community design credited by CrossPet (溟月: CC BY-NC-SA 4.0) | Rights in the underlying design remain with its creators. Appearance only: no DeepSeek harness ships. |
| DeepSeek 大肥鱼 six-view reference | [deepseek-dafeiyu-assets](https://github.com/xiaoweigen/deepseek-dafeiyu-assets) by `xiaoweigen` | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) for xiaoweigen's adaptation | We used its six-view turnaround (hair gradient, ear-fins, back view, whale tail) as a reference for the DeepSeek rig. xiaoweigen adapted it from YunYueSama's chibi character sheet (next row). See [DeepSeek license layers](#deepseek-license-layers). |
| DeepSeek chibi character sheet | [codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet) by `YunYueSama`, Copyright (c) 2026 YunYueSama | 大肥鱼项目署名许可 1.0 (Dafeiyu Project Attribution License 1.0), [full text](#yunyuesama-attribution-license-10) | It reached us through xiaoweigen's six-view adaptation. This license covers only YunYueSama's own contributions. |
| Claude and Gemini concepts | [Community sources identified by CrossPet](https://github.com/lokicorvus/crosspet#致谢与授权) | Community designs | CrossPet identifies no single original designer for these two concepts. |
| CrossPet character references | [CrossPet](https://github.com/lokicorvus/crosspet) by `lokicorvus` | [CC BY-NC-SA 4.0](https://github.com/lokicorvus/crosspet/blob/main/characters/LICENSE.md) | We adapted the references into portraits and layered character rigs for Gemini, Claude, GPT, Grok, and DeepSeek. The same license covers our adaptations. CrossPet limits its grant to rights it holds. |
| CLI logos (Codex, Claude, Antigravity, Grok) | [Lobe Icons](https://github.com/lobehub/lobe-icons) by LobeHub, Copyright (c) 2023 LobeHub | MIT, [full text](#lobe-icons-mit-license) | The paths in `apps/web/src/ui/primitives/CliLogo.tsx` show which CLI an agent runs on. The logos are trademarks of their owners (OpenAI, Anthropic, Google and xAI), who do not endorse this project. |

### DeepSeek License Layers

- **Our files are modified derivatives.** The DeepSeek rig parts and portrait (`assets/pack-fantasy/characters/deepseek/`, `assets/pack-fantasy/portraits/portrait_deepseek.webp`) were initially redrawn by `gpt-6.3-astra` from the references above, with the portrait, head, eye expression patches, drag face, torso, backTorso, backHair, tail, and arm sleeves subsequently redrawn with Nano Banana, then fitted, cleaned and converted to WebP. No upstream image ships unmodified.
- **xiaoweigen's adaptation (`CC BY-NC-SA 4.0`).** Our derivatives keep this license: credit, no commercial use, share alike.
- **YunYueSama's Attribution License 1.0.** It applies only to the material YunYueSama owns or may license. For that material, credit the author `YunYueSama` and the repository https://github.com/YunYueSama/codex-deepseek-pet, keep the copyright notice and the [full license text](#yunyuesama-attribution-license-10), and state that the work was modified. It grants no rights in the underlying 上善无形 and ZipZipPipe designs, which stay under their own terms, so the stricter `CC BY-NC-SA 4.0` terms still govern our DeepSeek art.
- **No endorsement.** Neither the upstream creators nor DeepSeek endorse this project.

---

## Per-Asset Provenance Manifest (`assets/pack-fantasy/` - 235 WebPs)

> All 235 visual assets shipped in `assets/pack-fantasy/` (144 character rig parts, 69 furniture sprites, 8 tiles, 5 portraits, and 9 UI icons, mirrored into `apps/web/public/assets/pack-fantasy/` for Vite serving) are tracked with dimensions and 16-character SHA-256 digest prefixes in `assets/pack-fantasy/manifest.json`. The primary per-asset provenance table is recorded below.

| Asset Path | Category | Dimensions | Generator / Author | Reference Inputs | SHA-256 (16-hex) | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-fantasy/characters/claude/armFar.webp` | Character Rig (claude) | 227x180 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `739d5d84651dcb9e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/backArmFar.webp` | Character Rig (claude) | 205x177 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `1562f5221feb69d8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/backArmNear.webp` | Character Rig (claude) | 205x177 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `7014c1b027312443` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/eye_alert.webp` | Character Rig (claude) | 155x96 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `7b2955c12cdce8e0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/eye_blink.webp` | Character Rig (claude) | 155x96 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `142af3c7e838ae79` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/eye_focused.webp` | Character Rig (claude) | 155x96 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `da19b75354ad99fb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/eye_happy.webp` | Character Rig (claude) | 155x96 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `2f169220b5e46236` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/eye_sleep.webp` | Character Rig (claude) | 155x96 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `3f1ca78eecdb41fe` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/openArmNear.webp` | Character Rig (claude) | 235x174 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `b3b97ba258773a91` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/armNear.webp` | Character Rig (claude) | 227x174 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `6d68b00016beb001` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/backHair.webp` | Character Rig (claude) | 362x250 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `5d520486afe6793f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/backHead.webp` | Character Rig (claude) | 306x324 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `6f22d300e8002409` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/backLeg.webp` | Character Rig (claude) | 108x288 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `61c6c66cdef189e4` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/backTorso.webp` | Character Rig (claude) | 244x225 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `8d2323af5b6f0d79` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/book.webp` | Character Rig (claude) | 255x364 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `938f003ab31345c6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/drag.webp` | Character Rig (claude) | 295x477 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `09aef250be1059ba` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/head.webp` | Character Rig (claude) | 288x278 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `310ac0f3c6d655fe` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/legFar.webp` | Character Rig (claude) | 138x288 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `5fe8068fc02de316` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/legNear.webp` | Character Rig (claude) | 140x288 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `cdff6636affa1f66` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/torso.webp` | Character Rig (claude) | 285x267 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `5fb95afb2705b91d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/cup.webp` | Character Rig (claude) | 101x87 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `1a2f7e1c42177d90` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/mouthArm.webp` | Character Rig (claude) | 250x277 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `73f61af5b183f946` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/raisedArmFar.webp` | Character Rig (claude) | 191x275 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `9f2dcbfa615ec2b8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/raisedArmNear.webp` | Character Rig (claude) | 181x277 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `f78cf26758ca96b6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/raisedBackArmFar.webp` | Character Rig (claude) | 182x265 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `d0529a8a75249724` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/claude/raisedBackArmNear.webp` | Character Rig (claude) | 187x265 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet claude reference by lokicorvus | `1504166b43fc1b82` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/armFar.webp` | Character Rig (deepseek) | 227x180 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `b413d2e3446dd672` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/armNear.webp` | Character Rig (deepseek) | 227x175 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `f00fb5b8f7fc51c8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/backArmFar.webp` | Character Rig (deepseek) | 205x177 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `1a40333f444d8605` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/backArmNear.webp` | Character Rig (deepseek) | 205x177 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `6cc8b8ac034017e6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/backHair.webp` | Character Rig (deepseek) | 383x273 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `f1a5f5e8eb0f23d3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/backHead.webp` | Character Rig (deepseek) | 310x346 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `f9c31a4eee61107e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/backLeg.webp` | Character Rig (deepseek) | 119x289 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `18b66aa83b1c7c22` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/backTorso.webp` | Character Rig (deepseek) | 244x225 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `ff245f6ecda5a41f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/cup.webp` | Character Rig (deepseek) | 104x89 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `c1d1fa0622f818e1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/drag.webp` | Character Rig (deepseek) | 321x496 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `70a6b90d8d50cf67` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/eye_alert.webp` | Character Rig (deepseek) | 182x128 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `d5a30ca39bd29fa0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/eye_blink.webp` | Character Rig (deepseek) | 182x128 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `77290b2ec550c0ac` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/eye_focused.webp` | Character Rig (deepseek) | 182x128 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `e6519b4d96c0d3f2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/eye_happy.webp` | Character Rig (deepseek) | 182x128 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `f3b20a344f9bc7d0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/eye_sleep.webp` | Character Rig (deepseek) | 182x128 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `d987df3921633c17` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/head.webp` | Character Rig (deepseek) | 321x310 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `4a430f481ce677b1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/holdArm.webp` | Character Rig (deepseek) | 248x234 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `651c9a162ec0808a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/legFar.webp` | Character Rig (deepseek) | 145x290 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `a1dc19d9ac909098` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/legNear.webp` | Character Rig (deepseek) | 146x289 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `45883c87db68e019` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/mouthArm.webp` | Character Rig (deepseek) | 250x225 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `868e15c3df3b7dfb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/openArmNear.webp` | Character Rig (deepseek) | 235x175 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `beccee45a1aa03d5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/raisedArmFar.webp` | Character Rig (deepseek) | 192x275 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `b9bdc5d464b79aba` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/raisedArmNear.webp` | Character Rig (deepseek) | 182x277 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `b6ebc6c2169d188a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/raisedBackArmFar.webp` | Character Rig (deepseek) | 183x265 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `15c6a3ce7f9e830e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/raisedBackArmNear.webp` | Character Rig (deepseek) | 188x265 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `57eed10ed1b1fadd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/sipArm.webp` | Character Rig (deepseek) | 355x196 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `54cfa99c2c43f44f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/tail.webp` | Character Rig (deepseek) | 400x297 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `e5f7111553451a3e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/deepseek/torso.webp` | Character Rig (deepseek) | 286x267 | Redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `a7ddc7af1648389a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/armFar.webp` | Character Rig (gemini) | 214x236 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `8bfd10d3e1a27e57` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/backArmFar.webp` | Character Rig (gemini) | 212x246 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `2ae8cf36431f8690` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/backArmNear.webp` | Character Rig (gemini) | 211x246 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `19c898b1932286b0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_alert.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `6625fd825ce9d2ff` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_alert_left.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `031d84307e80391e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_blink.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `6f3ef023d1573d52` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_focused.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `854bb85767935728` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_focused_left.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `b994cbcb683cf63d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_happy.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `4a5c376cc82c8177` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/eye_sleep.webp` | Character Rig (gemini) | 208x100 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `03b78ecb2ec36291` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/openArmNear.webp` | Character Rig (gemini) | 216x247 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `64bbc49af10516da` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/armNear.webp` | Character Rig (gemini) | 208x236 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `26c6a8154d64b147` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/backHair.webp` | Character Rig (gemini) | 362x319 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `e978023f3c6bdc17` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/backHead.webp` | Character Rig (gemini) | 237x338 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `4470e3db5fb05509` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/backLeg.webp` | Character Rig (gemini) | 139x299 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `50fde4ad8754472e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/backTorso.webp` | Character Rig (gemini) | 167x195 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `9048dc12d2103a74` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/drag.webp` | Character Rig (gemini) | 296x496 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `6f34dde2f199e8ec` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/head.webp` | Character Rig (gemini) | 323x312 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `8e1c91a50d61d354` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/head_left.webp` | Character Rig (gemini) | 323x312 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `3e8418b16bf6d851` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/legFar.webp` | Character Rig (gemini) | 146x298 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `319172719daaad66` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/legNear.webp` | Character Rig (gemini) | 158x298 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `a6c41048b3f85628` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/tail.webp` | Character Rig (gemini) | 387x297 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `980896fb46605f51` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/torso.webp` | Character Rig (gemini) | 239x228 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `549732ad2af53337` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/cup.webp` | Character Rig (gemini) | 91x63 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `54d282c24f7dcd0f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/mouthArm.webp` | Character Rig (gemini) | 184x251 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `fac28116f3100cab` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/raisedArmFar.webp` | Character Rig (gemini) | 182x335 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `e6b6378d4cafddc5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/raisedArmNear.webp` | Character Rig (gemini) | 141x334 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `f46c529516acec45` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/raisedBackArmFar.webp` | Character Rig (gemini) | 182x330 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `492e880e9825ce87` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gemini/raisedBackArmNear.webp` | Character Rig (gemini) | 208x332 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gemini reference by lokicorvus | `5461aee82cadeb88` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/armFar.webp` | Character Rig (gpt) | 184x195 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `81e09fe35a6678d8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/backArmFar.webp` | Character Rig (gpt) | 218x265 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `b7f2f3c06b814f0a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/backArmNear.webp` | Character Rig (gpt) | 210x260 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `3c1eb96ec73a7839` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/eye_alert.webp` | Character Rig (gpt) | 195x94 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `9efd52110ef85314` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/eye_blink.webp` | Character Rig (gpt) | 195x94 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `527dc47183cd3c57` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/eye_focused.webp` | Character Rig (gpt) | 195x94 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `5a61612d51a5d0b8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/eye_happy.webp` | Character Rig (gpt) | 195x94 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `bfe4c27dd948ac41` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/eye_sleep.webp` | Character Rig (gpt) | 195x94 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `ba78a78042e40327` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/openArmNear.webp` | Character Rig (gpt) | 198x214 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `80bb45ba8743d7b1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/armNear.webp` | Character Rig (gpt) | 187x195 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `4ed576bdebcda478` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/backHair.webp` | Character Rig (gpt) | 365x173 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `e7de5352602302bc` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/backHead.webp` | Character Rig (gpt) | 325x407 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `48ea199f953e2789` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/backLeg.webp` | Character Rig (gpt) | 118x258 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `f5855f03499f4b03` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/backTorso.webp` | Character Rig (gpt) | 249x250 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `6165ec7d4ad747aa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/drag.webp` | Character Rig (gpt) | 300x494 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `b94450b38dcbff90` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/head.webp` | Character Rig (gpt) | 297x312 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `bc857dd6debc6732` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/legFar.webp` | Character Rig (gpt) | 146x259 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `20f237c6b27e316e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/legNear.webp` | Character Rig (gpt) | 148x258 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `20dea3f67c1a19a3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/tail.webp` | Character Rig (gpt) | 332x224 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `c7d62ef38aab70cd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/torso.webp` | Character Rig (gpt) | 228x215 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `3a9bb144cf9e368c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/wing.webp` | Character Rig (gpt) | 322x223 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `cdd87364581c58bb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/cup.webp` | Character Rig (gpt) | 104x77 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `c55f157773a7f599` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/mouthArm.webp` | Character Rig (gpt) | 230x237 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `943ccf8c39c89cd5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/raisedArmFar.webp` | Character Rig (gpt) | 165x218 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `59e94140c8cd63e9` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/raisedArmNear.webp` | Character Rig (gpt) | 165x218 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `336dde25e96bf0d8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/raisedBackArmFar.webp` | Character Rig (gpt) | 164x218 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `b1398d8c62544769` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/raisedBackArmNear.webp` | Character Rig (gpt) | 164x217 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `432e28a62f248713` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/gpt/wingFar.webp` | Character Rig (gpt) | 322x223 | `gpt-6.2-sol` built-in image_gen, keyed, cut into parts and resized | CrossPet gpt reference by lokicorvus | `72a0e561198537d5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/armFar.webp` | Character Rig (grok) | 227x180 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `0fbe0b572a1df405` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/armNear.webp` | Character Rig (grok) | 227x174 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `f068645f29875fbb` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/backArmFar.webp` | Character Rig (grok) | 205x177 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `d6f76cc6f067e868` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/backArmNear.webp` | Character Rig (grok) | 205x177 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `178476ea9926328f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/backHair.webp` | Character Rig (grok) | 362x260 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `2e99ddf4ed325d35` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/backHead.webp` | Character Rig (grok) | 310x330 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `14d7f4365157c1fa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/backLeg.webp` | Character Rig (grok) | 108x288 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `fafa29474f577b48` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/backTorso.webp` | Character Rig (grok) | 244x225 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `c3e322d41727812e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/cup.webp` | Character Rig (grok) | 101x87 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `1e666e1faee5083d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/drag.webp` | Character Rig (grok) | 295x480 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `76eeee08699c91d0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/eye_alert.webp` | Character Rig (grok) | 162x120 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `a97578a74a755649` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/eye_blink.webp` | Character Rig (grok) | 162x120 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `15e6bafeff35147e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/eye_focused.webp` | Character Rig (grok) | 162x120 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `2f6faa237a4e327e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/eye_happy.webp` | Character Rig (grok) | 162x120 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `f1b9adf0022358d7` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/eye_sleep.webp` | Character Rig (grok) | 162x120 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `080ece84fd375623` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/head.webp` | Character Rig (grok) | 300x310 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `65b627770bce741c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/holdArm.webp` | Character Rig (grok) | 248x233 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `414ff8f33ad1732c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/legFar.webp` | Character Rig (grok) | 138x288 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `c320557dcb283ee9` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/legNear.webp` | Character Rig (grok) | 140x288 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `82acfc52a1b8cac4` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/mouthArm.webp` | Character Rig (grok) | 249x225 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `0cd0b797719ac7ec` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/openArmNear.webp` | Character Rig (grok) | 235x174 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `c571802d5404c6df` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/raisedArmFar.webp` | Character Rig (grok) | 191x275 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `d646278d3aa4fd9d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/raisedArmNear.webp` | Character Rig (grok) | 181x277 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `288c58ef0215c820` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/raisedBackArmFar.webp` | Character Rig (grok) | 182x265 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `4fd240197be0f42d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/raisedBackArmNear.webp` | Character Rig (grok) | 187x265 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `9c40ff36e0084dc3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/sipArm.webp` | Character Rig (grok) | 353x192 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `c875e387ff500796` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/characters/grok/torso.webp` | Character Rig (grok) | 285x267 | `gpt-6.3-astra` built-in image_gen, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `ec62ccb5099a4cbd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/tiles/rug_pod.webp` | Project Pod Rug | 512x256 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `rug_pod.webp`, `guide_rug_pod.png` | `906762ab1ff3e556` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/tiles/tile_accent.webp` | Campus Tile | 416x222 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 floor palette | `0bf2f025cbd0c19e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/tiles/tile_stone.webp` | Campus Tile | 416x222 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `0ee2ee8c02e68302` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/tiles/tile_wood.webp` | Campus Tile | 416x222 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `d82abcd34582cab2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/tiles/wall_window.webp` | Guildhouse Wall | 408x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `6b050dbb804f63e5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/tiles/wall_wood.webp` | Guildhouse Wall | 408x512 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `3e997605a120c2bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/browser_bay.webp` | Furniture (4 views) | 490x519 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `d3f5cb227554f4a0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/browser_bay_ne.webp` | Furniture (4 views) | 490x519 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `d8def50d9a3e82c1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/browser_bay_nw.webp` | Furniture (4 views) | 490x519 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `d44e947bb5e1d404` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/browser_bay_se.webp` | Furniture (4 views) | 490x519 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `d3f5cb227554f4a0` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/browser_bay_sw.webp` | Furniture (4 views) | 490x519 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `48041edbdaae8126` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_back.webp` | Furniture Station (4-Dir 2:1 Iso) | 248x296 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `7cc480472ca97b14` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_back_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 248x296 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `7cc480472ca97b14` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_back_se_backrest.webp` | Chair Slice | 248x296 | Derived chair slice | `furniture/chair_back_se.webp` | `00d5d081668d7567` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_back_se_seat_base.webp` | Chair Slice | 248x296 | Derived chair slice | `furniture/chair_back_se.webp` | `22ce4542484ea4b6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_front_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 226x331 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `bc1c9a0677b579ed` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_front_nw_backrest.webp` | Chair Slice | 226x331 | Derived chair slice | `furniture/chair_front_nw.webp` | `39f3058da0c96188` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/chair_front_nw_seat_base.webp` | Chair Slice | 226x331 | Derived chair slice | `furniture/chair_front_nw.webp` | `f2044e99b07a558d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/desk_front.webp` | Furniture (4 views) | 476x514 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `2c749a8314f15fcf` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/desk_front_ne.webp` | Furniture (4 views) | 476x514 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `1191f10a3368f62e` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/desk_front_nw.webp` | Furniture (4 views) | 476x514 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `b60e402facf85689` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/desk_front_se.webp` | Furniture (4 views) | 476x514 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `2c749a8314f15fcf` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/desk_front_sw.webp` | Furniture (4 views) | 476x514 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `108c53e300315820` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/drawing_corner.webp` | Furniture Station (4-Dir 2:1 Iso) | 267x523 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `0345635d884f5468` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/drawing_corner_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 278x525 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `79a515e90b725587` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/drawing_corner_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 267x523 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `0345635d884f5468` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_aquarium.webp` | Guildhouse Prop | 296x440 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso)` | `prop_arcade_se.webp`, `prop_cat_tree.webp`, `prop_trophy_case_se.webp` | `801933ccf3f9e0de` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_arcade_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 208x583 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `b49162216d053311` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_arcade_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 209x498 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `5e29b779677ee5bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_bulletin_kiosk_ne.webp` | Furniture (4 views) | 316x497 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `78e22150ce6fb0de` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_bulletin_kiosk_nw.webp` | Furniture (4 views) | 316x497 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `2d220f89349bfe08` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_bulletin_kiosk_se.webp` | Furniture (4 views) | 316x497 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `2d810e876f55fee3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_bulletin_kiosk_sw.webp` | Furniture (4 views) | 316x497 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `d3fb893a04c5d88a` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cafe.webp` | Furniture (4 views) | 468x440 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `04c717a82e82f0f8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cafe_ne.webp` | Furniture (4 views) | 468x440 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `0ffc1c67f1d53d39` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cafe_nw.webp` | Furniture (4 views) | 468x440 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `bd1357f874cbf9bd` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cafe_sw.webp` | Furniture (4 views) | 468x440 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `9a1980596e3b3fb3` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cat_tree.webp` | Furniture (4 views) | 324x479 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `ed56463004900272` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cat_tree_ne.webp` | Furniture (4 views) | 324x479 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `bcaf9b6888978be5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cat_tree_nw.webp` | Furniture (4 views) | 324x479 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `af47998a509690de` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_cat_tree_sw.webp` | Furniture (4 views) | 324x479 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `82ae4368ec9e1829` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_coffee_bar_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 468x581 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `b8050ffe17b7320d` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_coffee_bar_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 449x577 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `61df151ad2a7a48b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_divider_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 400x508 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `a85859c7f0e99e89` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_divider_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 406x509 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `c79c45ab559bcb3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_lantern.webp` | Guildhouse Prop | 147x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `5790963d907c7a3c` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_plant.webp` | Guildhouse Prop | 398x512 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `astra_lineup_v4.png`, `batch_a1_floors.png` | `d8cbf050ba0cb71b` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_snack_bar_ne.webp` | Furniture (4 views) | 346x482 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `6030bb181e76efe7` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_snack_bar_nw.webp` | Furniture (4 views) | 346x482 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `e55d88d27379cee2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_snack_bar_se.webp` | Furniture (4 views) | 346x482 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `130ffb13924192a8` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_snack_bar_sw.webp` | Furniture (4 views) | 346x482 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `e7cd5845111fa893` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_sofa_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 459x500 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `2eefc78f5839f514` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_sofa_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 467x521 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4191271f5897b8c1` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_trophy_case_nw.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 245x512 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `320cbf0ed8c64e3f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_trophy_case_se.webp` | Guildhouse Prop (4-Dir 2:1 Iso) | 245x511 | `Wave 2 art pipeline (RGBA, 2:1 iso)` | Guildhouse Wave 2 decor palette | `4c8199ebd33fe024` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_vinyl_deck_ne.webp` | Furniture (4 views) | 264x528 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `4359f451d7dd07f2` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_vinyl_deck_nw.webp` | Furniture (4 views) | 264x528 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `d37452fad005f2c6` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_vinyl_deck_se.webp` | Furniture (4 views) | 264x528 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `9c9beb6cc7eba8b5` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/prop_vinyl_deck_sw.webp` | Furniture (4 views) | 264x528 | Built-in image generation | Isometric rotation guides and original Guildhouse art | `afc352ff96bed8c9` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/quest_bell.webp` | Furniture Station (4-Dir 2:1 Iso) | 338x489 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `a414a5e123a69397` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/quest_bell_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 342x491 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `ec3fddb2d193a28f` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/quest_bell_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 338x489 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `a414a5e123a69397` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/research_nook.webp` | Furniture Station (4-Dir 2:1 Iso) | 233x525 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `cc9ca2c7e6072f73` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/research_nook_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 242x522 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `12860c476f583188` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/research_nook_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 233x525 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `cc9ca2c7e6072f73` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/whiteboard.webp` | Furniture Station (4-Dir 2:1 Iso) | 329x502 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `4f357ef153e043bf` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/whiteboard_nw.webp` | Furniture Station (4-Dir 2:1 Iso) | 324x492 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `31b9b38ed78dd020` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/furniture/whiteboard_se.webp` | Furniture Station (4-Dir 2:1 Iso) | 329x502 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA, 2:1 iso v2)` | `make_iso_guide.py` 26.565 deg blueprint + Guildhouse style ref | `4f357ef153e043bf` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/portraits/portrait_claude.webp` | Character Portrait | 512x512 | Cropped and resized from the CrossPet original, no other change | CrossPet `claude__idle-2` by lokicorvus | `6fed6a5bbe238c67` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/portraits/portrait_deepseek.webp` | Character Portrait | 512x512 | Redrawn with Nano Banana, keyed and converted to WebP | CrossPet deepseek reference by lokicorvus, `deepseek-dafeiyu-assets` turnaround by xiaoweigen | `993c179a39e13920` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/portraits/portrait_gemini.webp` | Character Portrait | 512x512 | Cropped and resized from the CrossPet original, no other change | CrossPet `gemini__idle` by lokicorvus | `f021bf2e4d9e58fa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/portraits/portrait_gpt.webp` | Character Portrait | 512x512 | Cropped and resized from the CrossPet original, no other change | CrossPet `gpt__idle-2` by lokicorvus | `ec45440ca8e5ec17` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/portraits/portrait_grok.webp` | Character Portrait | 512x512 | Face redrawn with Nano Banana from `gpt-6.3-astra` built-in image_gen art, fitted and converted to WebP | CrossPet grok reference by lokicorvus | `2b1dbcf669efe108` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_build.webp` | UI Icon | 219x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `80fbb5620f6a7312` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_coin.webp` | UI Icon | 247x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `b0fee0e11b2ec3fa` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_crown.webp` | UI Icon | 256x233 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `bea68b8ae49d8616` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_quest.webp` | UI Icon | 256x228 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `39e95683afa1aaec` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_scone.webp` | UI Icon | 254x256 | `gpt-6.2-sol (xhigh) built-in image_gen (RGBA)` | `icon_snack.webp`, `icon_coin.webp`, `icon_crown.webp` | `3e545a74be071bba` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_shield.webp` | UI Icon | 235x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `4446d7937ace7443` | `CC BY-NC-SA 4.0` | Pending public-release audit |
| `assets/pack-fantasy/icons/icon_snack.webp` | UI Icon | 195x256 | `gpt-6.2-sol (xhigh) built-in image_gen` | `astra_lineup_v4.png` | `26a684daf6df0e31` | `CC BY-NC-SA 4.0` | Pending public-release audit |

---

## Bundled Theme Scene Packs (`assets/pack-modern/` & `assets/pack-cyberpunk/`)

> Each scene pack includes six tiles, furniture and a Guild Crest icon. The pack manifests record dimensions and SHA-256 prefixes for every file. Both packs are mirrored into `apps/web/public/assets/` for Vite serving. Characters, portraits, and other icons resolve from `assets/pack-fantasy/`.

| Pack Path | Theme | Asset Count | Manifest | License | Clearance Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `assets/pack-modern/` | Modern Studio (`modern`, default) | 80 WebPs (6 tiles, 73 furniture, 1 icon) | `assets/pack-modern/manifest.json` | `CC BY-NC-SA 4.0` | Original generated studio pack |
| `assets/pack-cyberpunk/` | Cyberpunk Loft (`cyberpunk`) | 70 WebPs (6 tiles, 63 furniture, 1 icon) | `assets/pack-cyberpunk/manifest.json` | `CC BY-NC-SA 4.0` | Original generated cyberpunk pack |

### Updated Theme Assets

The new four-view illustrations use built-in image generation with isometric rotation guides and the existing theme sprites as style references. After scaling, we cleared alpha values below 16/255 and removed isolated faint specks while preserving the compressed color data. Original and updated pack art share the same license.

| Asset Path | Dimensions | SHA-256 (16-hex) |
| :--- | :--- | :--- |
| `assets/pack-modern/furniture/browser_bay.webp` | 462x436 | `c7dac0f6c5d6b0f1` |
| `assets/pack-modern/furniture/browser_bay_ne.webp` | 462x436 | `7aeb0356ccefaea0` |
| `assets/pack-modern/furniture/browser_bay_nw.webp` | 462x436 | `4d4d97303fca14db` |
| `assets/pack-modern/furniture/browser_bay_se.webp` | 462x436 | `c7dac0f6c5d6b0f1` |
| `assets/pack-modern/furniture/browser_bay_sw.webp` | 462x436 | `4ae839b12cf596c1` |
| `assets/pack-modern/furniture/chair_back_se_backrest.webp` | 208x310 | `b0da4debe347ab27` |
| `assets/pack-modern/furniture/chair_back_se_seat_base.webp` | 208x310 | `c7b0bed3d1921e74` |
| `assets/pack-modern/furniture/chair_front_nw_backrest.webp` | 208x320 | `eb1ce4f86393e85f` |
| `assets/pack-modern/furniture/chair_front_nw_seat_base.webp` | 208x320 | `79365ab796434e7c` |
| `assets/pack-modern/furniture/desk_front.webp` | 444x456 | `636da9ab289e7b0c` |
| `assets/pack-modern/furniture/desk_front_ne.webp` | 444x456 | `f7a96978b0086cdf` |
| `assets/pack-modern/furniture/desk_front_nw.webp` | 444x456 | `05d947fc68363b79` |
| `assets/pack-modern/furniture/desk_front_se.webp` | 444x456 | `636da9ab289e7b0c` |
| `assets/pack-modern/furniture/desk_front_sw.webp` | 444x456 | `ccacfec427c8df9d` |
| `assets/pack-modern/furniture/prop_aquarium.webp` | 248x590 | `72d4ec39a21bf87c` |
| `assets/pack-modern/furniture/prop_arcade_ne.webp` | 344x524 | `c1efbb67897be487` |
| `assets/pack-modern/furniture/prop_arcade_nw.webp` | 344x524 | `b0bce2b1cea926df` |
| `assets/pack-modern/furniture/prop_arcade_se.webp` | 344x524 | `e0c66752bc0b2d33` |
| `assets/pack-modern/furniture/prop_arcade_sw.webp` | 344x524 | `8fe139ed8ba72d9b` |
| `assets/pack-modern/furniture/prop_bulletin_kiosk_nw.webp` | 250x512 | `51a554ec5d31a744` |
| `assets/pack-modern/furniture/prop_bulletin_kiosk_se.webp` | 266x512 | `484465d19b1d068c` |
| `assets/pack-modern/furniture/prop_cafe.webp` | 466x466 | `18b0ec3e3cf5dfc4` |
| `assets/pack-modern/furniture/prop_cafe_ne.webp` | 466x466 | `460cda33f20d04eb` |
| `assets/pack-modern/furniture/prop_cafe_nw.webp` | 466x466 | `e426dd90fded3515` |
| `assets/pack-modern/furniture/prop_cafe_sw.webp` | 466x466 | `9fc3d13ced283bb2` |
| `assets/pack-modern/furniture/prop_cat_tree.webp` | 284x484 | `d585923f602e9ab8` |
| `assets/pack-modern/furniture/prop_cat_tree_ne.webp` | 284x484 | `a4991e58284b8ea7` |
| `assets/pack-modern/furniture/prop_cat_tree_nw.webp` | 284x484 | `9a7ab7dadc999244` |
| `assets/pack-modern/furniture/prop_cat_tree_sw.webp` | 284x484 | `44fd7604ebde8a4a` |
| `assets/pack-modern/furniture/prop_coffee_bar_ne.webp` | 470x502 | `9a3f902a399d98b3` |
| `assets/pack-modern/furniture/prop_coffee_bar_nw.webp` | 470x502 | `647bf02af6465d66` |
| `assets/pack-modern/furniture/prop_coffee_bar_se.webp` | 470x502 | `0b2f41475492c5f9` |
| `assets/pack-modern/furniture/prop_coffee_bar_sw.webp` | 470x502 | `038a7eab32645b57` |
| `assets/pack-modern/furniture/prop_plant.webp` | 390x505 | `1b66633ec0dfb1a4` |
| `assets/pack-modern/furniture/prop_plant_ne.webp` | 390x505 | `ad23c40384ca6696` |
| `assets/pack-modern/furniture/prop_plant_nw.webp` | 390x505 | `5f62d5c56c5eaf64` |
| `assets/pack-modern/furniture/prop_plant_sw.webp` | 390x505 | `ac1aadf9ff347274` |
| `assets/pack-modern/furniture/prop_snack_bar_nw.webp` | 375x483 | `48e98e910ce835d6` |
| `assets/pack-modern/furniture/prop_snack_bar_se.webp` | 373x478 | `ef924e88f4a5db2c` |
| `assets/pack-modern/furniture/prop_sofa_ne.webp` | 476x415 | `b2aa4290c61d0fc3` |
| `assets/pack-modern/furniture/prop_sofa_nw.webp` | 476x415 | `9e70f9b7893d406f` |
| `assets/pack-modern/furniture/prop_sofa_se.webp` | 476x415 | `40170f5fcb5a7cad` |
| `assets/pack-modern/furniture/prop_sofa_sw.webp` | 476x415 | `00dac87cf75ab583` |
| `assets/pack-modern/furniture/prop_trophy_case_ne.webp` | 272x556 | `76ae14553a7d0db7` |
| `assets/pack-modern/furniture/prop_trophy_case_nw.webp` | 272x556 | `4659738719912125` |
| `assets/pack-modern/furniture/prop_trophy_case_se.webp` | 272x556 | `321d49b6187cef8d` |
| `assets/pack-modern/furniture/prop_trophy_case_sw.webp` | 272x556 | `4da30d10960f5ec5` |
| `assets/pack-modern/furniture/prop_vinyl_deck_ne.webp` | 402x420 | `f3bb9b3c75cc495d` |
| `assets/pack-modern/furniture/prop_vinyl_deck_nw.webp` | 402x420 | `96c98a5621f6a4e3` |
| `assets/pack-modern/furniture/prop_vinyl_deck_se.webp` | 402x420 | `f999858725bb0678` |
| `assets/pack-modern/furniture/prop_vinyl_deck_sw.webp` | 402x420 | `e51c9e1fd2bf866a` |
| `assets/pack-modern/furniture/quest_bell.webp` | 238x489 | `41a5ce43f89efdfe` |
| `assets/pack-modern/furniture/quest_bell_nw.webp` | 238x489 | `c3a08879adf255e5` |
| `assets/pack-modern/furniture/quest_bell_se.webp` | 238x489 | `41a5ce43f89efdfe` |
| `assets/pack-modern/furniture/research_nook.webp` | 286x526 | `e8870395d6b9229b` |
| `assets/pack-modern/furniture/research_nook_ne.webp` | 286x526 | `02a94ca752fd0b21` |
| `assets/pack-modern/furniture/research_nook_nw.webp` | 286x526 | `baf5fa3adf3486ce` |
| `assets/pack-modern/furniture/research_nook_se.webp` | 286x526 | `e8870395d6b9229b` |
| `assets/pack-modern/furniture/research_nook_sw.webp` | 286x526 | `9cbf85c1aa56e138` |
| `assets/pack-modern/furniture/whiteboard.webp` | 424x486 | `510317f639e564b8` |
| `assets/pack-modern/furniture/whiteboard_nw.webp` | 424x493 | `96fb929e10660ce1` |
| `assets/pack-modern/furniture/whiteboard_se.webp` | 424x486 | `510317f639e564b8` |
| `assets/pack-cyberpunk/furniture/browser_bay.webp` | 478x471 | `5925999d3ce77e25` |
| `assets/pack-cyberpunk/furniture/browser_bay_ne.webp` | 478x471 | `fded174f47e5b68a` |
| `assets/pack-cyberpunk/furniture/browser_bay_nw.webp` | 478x471 | `1b555df10eb1bfc8` |
| `assets/pack-cyberpunk/furniture/browser_bay_se.webp` | 478x471 | `5925999d3ce77e25` |
| `assets/pack-cyberpunk/furniture/browser_bay_sw.webp` | 478x471 | `627efc3a0ab208fd` |
| `assets/pack-cyberpunk/furniture/chair_back_se_backrest.webp` | 210x320 | `8ceff6f2090dd12f` |
| `assets/pack-cyberpunk/furniture/chair_back_se_seat_base.webp` | 210x320 | `3a3e4db77309ce84` |
| `assets/pack-cyberpunk/furniture/chair_front_nw_backrest.webp` | 211x336 | `47306c1b05c33cb3` |
| `assets/pack-cyberpunk/furniture/chair_front_nw_seat_base.webp` | 211x336 | `81889b1dfcc2ab92` |
| `assets/pack-cyberpunk/furniture/desk_front.webp` | 470x472 | `8d705b756b2893fe` |
| `assets/pack-cyberpunk/furniture/desk_front_ne.webp` | 470x472 | `3f148f3de92b3f39` |
| `assets/pack-cyberpunk/furniture/desk_front_nw.webp` | 470x472 | `ff5f2f023911b253` |
| `assets/pack-cyberpunk/furniture/desk_front_se.webp` | 470x472 | `8d705b756b2893fe` |
| `assets/pack-cyberpunk/furniture/desk_front_sw.webp` | 470x472 | `1583cfe49d05eb9a` |
| `assets/pack-cyberpunk/furniture/drawing_corner.webp` | 394x506 | `e54ca15d387c3ff0` |
| `assets/pack-cyberpunk/furniture/drawing_corner_nw.webp` | 394x534 | `e029217f2f69bab3` |
| `assets/pack-cyberpunk/furniture/drawing_corner_se.webp` | 394x506 | `e54ca15d387c3ff0` |
| `assets/pack-cyberpunk/furniture/prop_aquarium.webp` | 251x500 | `8c47c43378ff6191` |
| `assets/pack-cyberpunk/furniture/prop_bulletin_kiosk_nw.webp` | 211x508 | `e4204abc50af3c1e` |
| `assets/pack-cyberpunk/furniture/prop_bulletin_kiosk_se.webp` | 211x508 | `dffa7e0ccb66bd27` |
| `assets/pack-cyberpunk/furniture/prop_cafe.webp` | 464x475 | `3ea81782661f342d` |
| `assets/pack-cyberpunk/furniture/prop_cafe_ne.webp` | 464x475 | `ac50e2fd1bc5dc59` |
| `assets/pack-cyberpunk/furniture/prop_cafe_nw.webp` | 464x475 | `125ea834b1d8b92a` |
| `assets/pack-cyberpunk/furniture/prop_cafe_sw.webp` | 464x475 | `dc502f96ee6cd237` |
| `assets/pack-cyberpunk/furniture/prop_cat_tree.webp` | 296x528 | `59a763fee54e8dbc` |
| `assets/pack-cyberpunk/furniture/prop_cat_tree_ne.webp` | 296x528 | `bd07065274286745` |
| `assets/pack-cyberpunk/furniture/prop_cat_tree_nw.webp` | 296x528 | `52f1237f9a219aad` |
| `assets/pack-cyberpunk/furniture/prop_cat_tree_sw.webp` | 296x528 | `46868f411cba9b69` |
| `assets/pack-cyberpunk/furniture/prop_coffee_bar_nw.webp` | 445x579 | `f571099730a256f8` |
| `assets/pack-cyberpunk/furniture/prop_coffee_bar_se.webp` | 445x567 | `f9ef780baec86219` |
| `assets/pack-cyberpunk/furniture/prop_snack_bar_nw.webp` | 242x504 | `2878922f0ba3b16d` |
| `assets/pack-cyberpunk/furniture/prop_snack_bar_se.webp` | 248x504 | `ffc5a0921f679624` |
| `assets/pack-cyberpunk/furniture/prop_sofa_ne.webp` | 476x419 | `a3f20bf41b9e14f7` |
| `assets/pack-cyberpunk/furniture/prop_sofa_nw.webp` | 476x419 | `f32c91fe08abba78` |
| `assets/pack-cyberpunk/furniture/prop_sofa_se.webp` | 476x419 | `13915eaf5d0928fa` |
| `assets/pack-cyberpunk/furniture/prop_sofa_sw.webp` | 476x419 | `0be4b1da5e8a7ec3` |
| `assets/pack-cyberpunk/furniture/prop_trophy_case_nw.webp` | 279x594 | `e0e822947364b9e8` |
| `assets/pack-cyberpunk/furniture/prop_trophy_case_se.webp` | 278x593 | `d53f00e94835a17c` |
| `assets/pack-cyberpunk/furniture/prop_vinyl_deck_ne.webp` | 310x453 | `70ce8d053550a184` |
| `assets/pack-cyberpunk/furniture/prop_vinyl_deck_nw.webp` | 310x453 | `16ae4470ea27a769` |
| `assets/pack-cyberpunk/furniture/prop_vinyl_deck_se.webp` | 310x453 | `4827f182bae22efa` |
| `assets/pack-cyberpunk/furniture/prop_vinyl_deck_sw.webp` | 310x453 | `347b243a6259af06` |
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

- [x] Check CrossPet’s published character license and credit the sources it lists.
- [ ] Confirm any additional permissions needed for underlying community designs.
- [x] Verify every generated/imported asset file (170 in `pack-fantasy`, 80 in `pack-modern`, 70 in `pack-cyberpunk`) is tracked in this notice or its pack manifest.
- [ ] Replace any unverified asset with independently cleared originals prior to public v1.0 distribution.

---

## Third-Party License Texts

### YunYueSama Attribution License 1.0

Reproduced verbatim from [codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet), as preserved by [deepseek-dafeiyu-assets](https://github.com/xiaoweigen/deepseek-dafeiyu-assets). It covers only YunYueSama's own contributions (see [DeepSeek license layers](#deepseek-license-layers)).

```text
大肥鱼项目署名许可 1.0（自定义许可，非标准 MIT）

Copyright (c) 2026 YunYueSama
作者：YunYueSama
仓库：https://github.com/YunYueSama/codex-deepseek-pet

1. 适用范围

本许可适用于本仓库中由项目作者拥有或有权授予许可的所有材料，包括源代码、文档、角色设定、图片、设计图、动画与其他资源（以下称“材料”）。第三方材料及另有许可声明的部分不在本授权范围内，详见 ASSET_LICENSE.md。

2. 授予的权利

在遵守以下条件的前提下，任何人均可免费使用、复制、修改、合并、展示、发布、分发、再许可及出售材料或其衍生作品，包括用于商业目的，无需另行向项目作者申请许可。修改后的作品无需公开源代码。

3. 必须保留的署名

使用、展示、发布或分发材料或其衍生作品时，必须清楚标明以下两项：

作者：YunYueSama
仓库：https://github.com/YunYueSama/codex-deepseek-pet

署名可以放在作品的 README、关于页面、致谢、随附说明或图片/视频发布说明等使用者或接收者容易找到的位置；无需在角色画面上添加水印。私人使用时，保留随附的署名与许可文件即可。署名不得仅写“来源网络”或只列作者而省略仓库地址。

分发材料或其实质性部分时，须同时保留本版权声明及完整许可文本。修改后的作品须说明经过修改，不得将修改内容冒称为原作者作品。再许可不得取消原材料的上述署名和许可保留义务；不得暗示原作者或 DeepSeek 官方认可或代言衍生作品。

4. 第三方权利与旧版本

本许可不授予第三方参考作品、字体、依赖、商标或其他第三方内容的额外权利。此类内容仍遵守各自的授权；对衍生素材的授权仅及于作者有权授权的贡献，不替代底层参考作品可能需要的许可。使用 AI 生成或处理素材不扩大授权范围。

此前已按 MIT 或其他许可发布的版本，其已授予的权利不因本许可变更而撤销；请以取得的相应版本所附许可为准。

5. 免责声明

材料按“现状”提供，不作任何明示或默示保证，包括适销性、特定用途适用性或不侵权的保证。在适用法律允许的范围内，作者或版权持有人不对因使用材料或与材料有关的行为所产生的任何索赔、损害或其他责任负责。
```

### Lobe Icons MIT License

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
