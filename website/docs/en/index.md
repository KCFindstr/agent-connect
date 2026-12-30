---
layout: page
title: Documentation home
heading: The Guild Archive
lede: From installing the app and handing over a first task to the driver protocols and the inside of the 3D engine, it is all here.
start:
  - { text: Start with the install, link: /en/guide/install }
  - { text: Contribute code, link: /en/dev/ }
shelves:
  - title: User guide
    all: { text: See all, link: /en/guide/ }
    cards:
      - { art: desk, title: Your first task, text: "One request from start to finish: work, approval, review and commit.", link: /en/guide/first-task }
      - { art: portal, title: Trust and approvals, text: Which actions run on their own and which ones ask you first., link: /en/guide/approvals }
      - { art: easel, title: "Changes, review and Git", text: "Comment on lines, ask a peer to review, then stage, commit and push.", link: /en/guide/changes }
      - { art: whiteboard, title: Agent teamwork, text: "When to use the whiteboard, Project Talk, direct messages and subagents.", link: /en/guide/teamwork }
      - { art: bell, title: Auto-wake and usage limits, text: Wake agents on a schedule and let them continue after a limit resets., link: /en/guide/automation }
      - { art: plant, title: Build Mode, text: "Place furniture, lay project carpets and change the room.", link: /en/guide/build-mode }
  - title: Developer docs
    all: { text: See all, link: /en/dev/ }
    cards:
      - { art: server, title: System overview, text: "Processes, layers and data flow. Read this page first.", link: /en/dev/architecture }
      - { art: cafe, title: The path of a message, text: What happens between Send and the saved reply., link: /en/dev/turn }
      - { art: arcade, title: CLI drivers, text: "Which protocol each of the four CLIs uses, and how it starts and stops.", link: /en/dev/drivers }
---

<Landing />
