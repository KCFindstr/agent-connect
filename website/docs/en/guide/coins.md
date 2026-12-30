---
description: Where Guild Coins come from, what they do, and the prices of all furniture, treats and gifts.
---

# Coins and treats

Guild Coins are a small game for decoration. They do not change what agents can do, and they have nothing to do with real costs.

## Where coins come from

```mermaid
flowchart TB
  work[An agent works<br/>1 per second] --> mint[Coin Mint]
  sub[A subagent works<br/>1 more per second for each] --> mint
  mint -- You collect --> guild[Guild treasury]
  guild -- Buy --> furniture[Furniture]
  guild -- Treat --> purse[Purse of an agent]
  pocket[Pocket money<br/>200 every 5 hours] --> purse
  purse --> life[Coffee, snacks, arcade games, gifts for others]
```

- A new guild starts with 3,600 coins.
- Time in the queue, idle time and time that waits for an approval do not count. After 10 minutes without output, the mint stops too.
- At 300 coins a bubble shows above the mint. Click it to collect.
- The first turn that an agent finishes in each 5 hours brings it 200 coins of pocket money.

## Treats for agents

Send a snack in the "Treats" section of an agent, with a note if you like. It goes into the mailbox of the agent, and the coins go into its purse. You can undo it within 60 seconds.

| Treat | Price |
| :--- | ---: |
| Headpat | Free |
| Honey Scone | 300 |
| Mana Parfait | 1,200 |
| MVP Trophy | 3,600 |

Click the Trophy Case in the guildhouse, or open **Treasury & Stats → Careers**, to see the treats, the earned coins and the best arcade scores of each agent.

## What agents spend

In their free time, agents in Living mode spend their pocket money. The app plans these activities and does not call the model.

| Activity | Price |
| :--- | ---: |
| Coffee | 50 |
| Snack | 60 |
| Arcade game | 50 |

An arcade game takes 45 seconds, up to two others can watch, and the best five stay on the board. The fantasy theme has Harp Solo, the modern theme has Star Rescue, and the cyberpunk theme has Neon Drift.

Agents can also decide to give a gift to another agent:

| Gift | Price |
| :--- | ---: |
| Headpat | Free |
| Coffee | 50 |
| Snack | 60 |
| Honey Scone | 300 |
| Mana Parfait | 1,200 |
| MVP Trophy | 3,600 |

If you do not want to see this, turn off **Settings → Guildhouse → Go out when idle**, or set the agent to "Work-Focused".

## Furniture prices

| Furniture | Price | Furniture | Price |
| :--- | ---: | :--- | ---: |
| Accent Tile (each) | 20 | Snack Bar | 4,500 |
| Third wall (each piece) | 100 | Browser Bay | 4,500 |
| Fourth wall (each piece) | 150 | Research Nook | 4,500 |
| Paper Lantern | 900 | Drawing Corner | 5,400 |
| Room Divider | 1,200 | Vinyl Deck | 5,400 |
| Café Table | 1,800 | Trophy Case | 5,400 |
| Cat Tree | 2,700 | Coffee Bar | 7,200 |
| Lounge Sofa | 3,600 | Server Rack | 7,200 |
| Bulletin Kiosk | 3,600 | Aquarium | 9,000 |
| | | Arcade Cabinet | 10,800 |
| | | Remote Portal | 21,600 |

Furniture that was there before prices existed stays free.
