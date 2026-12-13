# Windows installer artwork

To switch sets, change the folder in both `bundle.windows.nsis.headerImage` and `bundle.windows.nsis.sidebarImage` in [tauri.conf.json](../../tauri.conf.json). The next Windows installer build uses the selected images.

| A · Strawberry break | B · Five more minutes | C · One umbrella | Classic |
| --- | --- | --- | --- |
| ![Tea break](strawberry-break/sidebar.bmp) | ![Late-night coding](five-more-minutes/sidebar.bmp) | ![Rainy walk](one-umbrella/sidebar.bmp) | ![Guildhouse](classic/sidebar.bmp) |
| ![Dessert](strawberry-break/header.bmp) | ![Asleep at the desk](five-more-minutes/header.bmp) | ![Running through puddles](one-umbrella/header.bmp) | ![Gemini](classic/header.bmp) |
| `strawberry-break` | `five-more-minutes` | `one-umbrella` | `classic` |

Use 24-bit RGB BMPs at 164 × 314 for Welcome and Finish and 150 × 57 for the header on intermediate pages.

Sets A–C were generated with OpenAI image generation using the [CrossPet](https://github.com/lokicorvus/crosspet/tree/43eaeffad8463bcdb19f186603ac87cd35975e2a/characters) Claude, GPT, and Gemini idle sprites by lokicorvus as references. See [NOTICE.md](../../../../../NOTICE.md) for credits and licensing.
