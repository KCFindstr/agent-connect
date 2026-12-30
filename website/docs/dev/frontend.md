---
description: 前端的分层、三种传输、状态管理、乐观更新、国际化和无障碍。
---

# 前端

`apps/web` 是一套代码，运行在三个地方：桌面窗口、远程浏览器和演示沙盒。技术栈是 React 19、Zustand、Tailwind CSS 4、Three.js 和 Vite。

## 分层

```mermaid
flowchart TB
  features[features/<br/>聊天、白板、设置等功能] --> stores[stores/<br/>Zustand 状态和操作]
  campus[campus/<br/>3D 小屋] --> stores
  stores --> client[services/<br/>统一的 DaemonClient]
  client --> t1[Tauri IPC]
  client --> t2[HTTP + WebSocket]
  client --> t3[演示沙盒]
  features --> ui[ui/<br/>基础控件和主题]
```

| 目录 | 内容 |
| :--- | :--- |
| `features/` | 一个功能一个目录，包括界面和它自己的模型 |
| `stores/` | 全局状态。`guildStore` 是守护进程的数据，`uiStore` 是界面状态 |
| `services/` | 三种传输的实现、数据守卫、事件分发 |
| `campus/` | [3D 引擎](./campus)，不依赖 React |
| `ui/` | 按钮、对话框、主题变量 |
| `persona/` | 内置人设和编辑 |
| `i18n/` | 两种语言的文案 |

## 三种传输，一个接口

`connectDaemonClient` 根据环境选择实现，其余代码只使用 `DaemonClient` 接口：

| 环境 | 实现 |
| :--- | :--- |
| 在 Tauri 里 | `tauriBridge.ts`，类型化的 `invoke` |
| 在远程浏览器里 | `companionClient.ts` |
| 都不是 | `demoSandbox.ts`，全部在浏览器内模拟 |

某个传输不支持的能力写在 `capabilities.ts`。界面根据能力决定是否显示一个功能，不要在组件里判断「是不是手机」。

增加一个接口时，三种实现都要补上，类型检查会提醒你。

## 状态怎样更新

1. 连接后取一份 `CampusSnapshot`，写入 `guildStore`。
2. 之后的事件只含变化的部分，由 `snapshotPatch.ts` 合并。
3. 组件用选择器订阅自己需要的一小部分，避免整棵树重新渲染。

每个响应都要核对 `daemonEpoch`。连接换代之后，旧的响应直接丢弃。

### 乐观更新

建造、设置和重命名这类操作先显示结果，再等守护进程确认：

```mermaid
flowchart TB
  act[你的操作] --> show[立刻显示] --> send[发送请求]
  send --> ok{{守护进程的回答}}
  ok -- 接受 --> keep[保留]
  ok -- 拒绝 --> back[退回原样，并说明原因]
```

提示词、审批和 Git 操作不使用乐观更新，它们的结果必须是真实的。

## 界面约定

- **少而精**。一个好的默认值，加上一次点击，胜过多个选项。相关的选择放在一起。
- **三套主题**。颜色、圆角和阴影都来自 `styles/` 里的变量，不写死颜色。
- **键盘和屏幕阅读器**。能点的东西就能用键盘操作，图标按钮要有名称，弹窗要管理焦点（`useFocusScope`）。
- **减少动态效果**。动画要响应 `useReducedMotion`。
- **触屏**。右键菜单要有长按方式，悬停才能看到的信息要有别的入口。
- **输入法**。处理 <kbd>Enter</kbd> 时使用 `useImeGuard`，否则中文输入时会误发送。

## 性能

- 长列表和长文件只渲染可见的行。
- 语法高亮在 Web Worker 里完成。
- 短时间内的多个事件只触发一次快照刷新。
- 3D 场景和界面分开渲染，工作台铺满全屏时，场景会停止绘制。

## 内容安全

- 代理的输出一律当作不可信的内容。Markdown 由自己的解析器转换成 React 元素，不使用 `dangerouslySetInnerHTML`。
- HTML 产物只能放在沙盒里，见[安全模型](./security#html-产物)。
- 外部链接通过 `openExternalUrl` 打开。
