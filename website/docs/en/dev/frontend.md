---
description: Layers, three transports, state, optimistic updates, languages and accessibility of the front end.
---

# Front end

`apps/web` is one code base for three places: the desktop window, a remote browser and the demo sandbox. It uses React 19, Zustand, Tailwind CSS 4, Three.js and Vite.

## Layers

```mermaid
flowchart TB
  features[features/<br/>chat, whiteboard, settings and more] --> stores[stores/<br/>Zustand state and actions]
  campus[campus/<br/>3D guildhouse] --> stores
  stores --> client[services/<br/>one DaemonClient]
  client --> t1[Tauri IPC]
  client --> t2[HTTP + WebSocket]
  client --> t3[Demo sandbox]
  features --> ui[ui/<br/>controls and themes]
```

| Folder | Content |
| :--- | :--- |
| `features/` | One folder for each feature, with its interface and its own model |
| `stores/` | Global state. `guildStore` has the data of the daemon, `uiStore` the state of the interface. |
| `services/` | The three transports, data guards, events |
| `campus/` | The [3D engine](./campus), independent of React |
| `ui/` | Buttons, dialogs, theme variables |
| `persona/` | Built-in personas and their editor |
| `i18n/` | Texts in two languages |

## Three transports, one interface

`connectDaemonClient` selects the implementation. All other code uses only the `DaemonClient` interface:

| Environment | Implementation |
| :--- | :--- |
| Inside Tauri | `tauriBridge.ts`, a typed `invoke` |
| In a remote browser | `companionClient.ts` |
| Neither | `demoSandbox.ts`, everything simulated in the browser |

`capabilities.ts` says what a transport does not support. The interface shows or hides features by capability. Do not ask "Is this a phone?" in a component.

When you add a method, add it to all three. The type check reminds you.

## How state changes

1. After the connection, get a `CampusSnapshot` and put it into `guildStore`.
2. Later events contain only what changed, and `snapshotPatch.ts` merges them.
3. Components use selectors for the small part that they need, so that the whole tree does not render again.

Each response is compared with `daemonEpoch`. After a new connection, old responses are dropped.

### Optimistic updates

Building, settings and renaming show the result first and then wait for the daemon:

```mermaid
flowchart TB
  act[You do something] --> show[It shows at once] --> send[The request goes out]
  send --> ok{{What does the daemon say?}}
  ok -- Accepted --> keep[Keep it]
  ok -- Refused --> back[Go back and say why]
```

Prompts, approvals and Git do not use this. Their result must be real.

## Interface rules

- **Little, but good.** A good default and one click are better than several options. Related choices stay together.
- **Three themes.** Colors, corners and shadows come from the variables in `styles/`. Do not write fixed colors.
- **Keyboard and screen readers.** If you can click it, you can use it with the keyboard. Icon buttons have names, and dialogs manage the focus (`useFocusScope`).
- **Reduced motion.** Animations follow `useReducedMotion`.
- **Touch.** Each context menu also opens with a long press, and what shows on hover has another way in.
- **Input methods.** Use `useImeGuard` for <kbd>Enter</kbd>. Otherwise a message goes out while somebody types Chinese.

## Performance

- Long lists and files render only the visible lines.
- Syntax highlighting runs in a Web Worker.
- Several events in a short time cause only one snapshot refresh.
- The 3D scene and the interface render separately. When the workbench fills the screen, the scene stops drawing.

## Safe content

- All output of agents counts as untrusted. Our own parser turns Markdown into React elements, without `dangerouslySetInnerHTML`.
- HTML artifacts stay in the sandbox. See [Security model](./security#html-artifacts).
- External links open with `openExternalUrl`.
