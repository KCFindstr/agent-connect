---
layout: page
title: 文档首页
heading: 公会档案馆
lede: 从装好应用、交出第一份委托，到驱动协议和 3D 引擎的内部结构，都在这里。
start:
  - { text: 从安装开始, link: /guide/install }
  - { text: 参与开发, link: /dev/ }
shelves:
  - title: 用户指南
    all: { text: 查看全部, link: /guide/ }
    cards:
      - { art: desk, title: 交出第一份委托, text: 从一句话开始，走完执行、审批、审阅和提交。, link: /guide/first-task }
      - { art: portal, title: 信任与审批, text: 哪些操作会自动执行，哪些会先问你。, link: /guide/approvals }
      - { art: easel, title: 改动、审阅与 Git, text: 逐行评论、请伙伴审阅，再暂存、提交和推送。, link: /guide/changes }
      - { art: whiteboard, title: 多代理协作, text: 白板、项目对话、私信和子代理各在什么时候用。, link: /guide/teamwork }
      - { art: bell, title: 自动唤醒与额度, text: 让代理定时醒来，额度恢复后自己接着做。, link: /guide/automation }
      - { art: plant, title: 建造模式, text: 摆放家具、铺项目地毯，换一套房间布局。, link: /guide/build-mode }
  - title: 开发文档
    all: { text: 查看全部, link: /dev/ }
    cards:
      - { art: server, title: 系统架构, text: 进程、分层和数据流，先看这一页。, link: /dev/architecture }
      - { art: cafe, title: 一条消息的旅程, text: 从按下发送到回复落库，中间经过了什么。, link: /dev/turn }
      - { art: arcade, title: CLI 驱动, text: 四个 CLI 各用什么协议，怎样启动和收尾。, link: /dev/drivers }
---

<Landing />
