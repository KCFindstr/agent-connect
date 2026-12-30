---
description: Wake agents on a schedule, see your usage limits, and let agents continue after a limit resets.
---

# Auto-wake and usage limits

## Scheduled wake-ups

Normally an agent works only after it gets a message. With a schedule, it wakes up by itself to look at the whiteboard, or to follow an instruction that you wrote.

Find "Auto-wake" in the **Profile** of the agent:

1. Select a schedule. Use a preset (every 30 minutes, 2 hours or 6 hours, daily 9:00, weekdays 9:00, weekly on Monday 9:00), your own interval, or Cron.
2. Select a wake prompt: Look around, Board triage, Status note, Social, or your own text.
3. If you need it, set active hours and weekdays in the other options.

The card shows when the next wake-up is.

| Schedule | Rules |
| :--- | :--- |
| Interval | 5 minutes to 365 days, counted from the end of the last work |
| Cron | Five fields: minute, hour, day, month, weekday, in the time of this computer. For example `0 9 * * 1-5` |

### When an agent wakes

```mermaid
flowchart TD
  due[It is time] --> ok{{Project is trusted,<br/>agents may wake each other,<br/>not silent, paused or napping?}}
  ok -- No --> off[It does not wake]
  ok -- Yes --> busy{{Is the agent busy?}}
  busy -- Yes --> skip[Skip this time]
  busy -- No --> quiet{{Skip when quiet is on,<br/>and there is no news?}}
  quiet -- Yes --> skip
  quiet -- No --> wake[A turn starts with the wake prompt]
```

- A wake-up is skipped by default if the computer was asleep or the app was closed. In the settings you can choose one wake-up afterwards instead.
- Your messages always go before a scheduled wake-up.
- The times of several agents are spread out, so that they do not all start together.

::: warning Each wake-up uses your limits
A shorter interval uses them faster. Start with once or twice a day, and turn on "Skip when quiet".
:::

## See what is left

The ring around each portrait shows the remaining part. You find more details here:

- Hover over a portrait: what is left of the 5-hour and 7-day windows, and when they reset
- The settings page of each CLI: account and usage limits
- The Coffee Bar in the guildhouse
- **Treasury & Stats**: Tokens, costs, account limits over time, and careers

The numbers come from the reports of the CLI. Some CLIs do not report by themselves, and the app then reads the numbers from time to time after a turn.

## When a limit is reached

When a Claude Code or Codex agent stops at a usage limit, the chat shows the reset time, and the agent continues by itself afterwards.

```mermaid
sequenceDiagram
  participant agent as Agent
  participant app as Agent Connect
  participant vendor as Provider
  agent->>app: Usage limit reached
  app->>app: Save the reset time
  loop While it waits
    app->>vendor: Read what is left
  end
  vendor-->>app: Usage is available again
  app->>agent: Continue in the same conversation
```

- The wait continues after you close and open the app.
- If you send a new message in the meantime, your message counts.
- If you do not want this, turn it off on the error card, or turn off "Continue once the limit resets" in the settings of the CLI.
- The app checks every hour by default. You can choose from 30 minutes to 6 hours.

### Limit resets in Codex

Some Codex accounts have resets that you can use by hand. The Codex settings page shows how many there are and when they expire, and asks you before it uses one. A used reset cannot be brought back.

## Use less

| You want | Setting |
| :--- | :--- |
| Fewer agents at the same time in a project | Collaboration & Automation → Max concurrent turns |
| Fewer turns that agents cause for each other | Teamwork → Turns per minute at most |
| No suggestions | Each CLI → Suggest the next prompt |
| A smaller model for side chats | Each CLI → /btw → Model |
