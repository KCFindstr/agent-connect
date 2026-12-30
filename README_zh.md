# Agent Connect! Re: Code

[English](./README.md) | **简体中文**

[![源代码许可：MIT](https://img.shields.io/badge/Code-MIT-blue.svg)](./LICENSE)
[![美术包许可：CC BY-NC-SA 4.0](https://img.shields.io/badge/Art%20Packs-CC%20BY--NC--SA%204.0-gold.svg)](./NOTICE.md)
[![技术栈：Rust + Tauri v2 + React + Three.js](https://img.shields.io/badge/Stack-Rust%20%7C%20Tauri%20v2%20%7C%20React%20%7C%20Three.js-teal.svg)](#公会档案馆文档导航)

> *「欢迎回来，公会会长！今天的委托板已经挂满新任务，茶水刚泡好，大家也都就位了哦！」*

不必再守着七八个孤零零的黑框终端来回奔波了！推开这扇橡木门，把平日各自驻扎在你电脑里的 **Claude Code**、**Codex**、**Antigravity（`agy`）** 和 **Grok** 伙伴悉数迎进同一间 3D **公会小屋**。屋檐之下，大家守在各自的书桌前潜心写代码、到公会白板前揭榜汇报、凑在一起交叉审阅补丁，忙不过来时还会召唤迷你 Q 版小分身四处探路与跑单测；而整座小屋的灯火与秩序，皆由驻守你本机的纯 Rust 守护中枢安静维系。

> [!WARNING]
> **公会扩建施工告示（不稳定 Alpha）**：这座公会小屋目前仍处于早期 Alpha 修筑阶段，房舍陈设、机关功能与契约协议都在快速更迭中。非常欢迎各位会长入驻体验、往意见箱投递反馈（Issue），但暂且先别把性命攸关的核心生产重任押在小屋里哦。

![暖阳奇幻公会小屋：午后阳光洒进窗台，公会伙伴们在各自的书桌前并肩赶工](./docs/images/zh-theme-fantasy.png)

> **纯本地领地结界，绝无云端驿站中转**：小屋里的每一位伙伴都直接衔接你本机已安装并登录个人账户的官方 CLI 施展本领。你的代码卷轴、闲聊记录与通行凭据始终留在自己的领地之内，绝不外流至任何第三方云服务。

---

## 第一章：今日出勤的公会小队

在公会小屋里，每一座 Git 仓库或本地文件夹都是一块专属的 **项目地毯**。踏上地毯、接下委托的，是来自不同家族的得力伙伴们：

- **小克 · Claude（怀抱典籍的暖橘系圣女）**
  > *「按规矩，先向会长问好……茶刚泡好，我先把这处架构的来龙去脉细细读清，再一笔一画稳妥动笔吧。」*
  恪守规矩又温柔可靠的顶梁柱，擅长深度代码审阅、严密逻辑推演与边界把关，自带原生文件检查点回滚与会话撤回本领，是小队里最让人安心的定心丸。
- **白龙 · GPT / Codex（清冷寡言的银白龙娘前辈）**
  > *「……来了。冰咖啡刚好，构建与单测交给我，改干净了再叫你。……看代码就行，别摸角。」*
  稳坐头把交椅的高冷实力派大姐头，配备细粒度沙盒审批与可直接对话调度的协作子代理线程，专啃硬核工程与棘手疑难。
- **哈基米 · Gemini / Antigravity（`agy`，反重力异色瞳猫娘）**
  > *「早呀！本喵今天状态极其在线，大段日志还是界面截图尽管丢过来，耳朵竖好准备扑上去开工喵！」*
  会反重力飘浮的多模态元气猫娘，看图排障、前端精修与挥舞画笔样样拿手，还能随时放出可反复唤醒的小号分身子代理。
- **毒舌小恶魔 · Grok（有话直说的哥特系小恶魔）**
  > *「Grok 来了，会长。客套话省省，今天要啃哪块硬骨头，有话直说。」*
  头戴小王冠、说话从不绕弯的哥特小恶魔，自带官方 `grok` CLI 入队，能先列 Plan 再动手，也能派出实时可见的小分身，还记得上次聊到哪儿，随时接着干。
- **迷你小分身出勤中！**
  每当桌前的主力伙伴把翻代码、查日志或写测试的支线差事派出去，迷你 Q 版小帮手就会带着柔和的入场光芒「砰」地冒进房间！点开她的独立对话流，能实时看到她领到的差事、思考嘀咕和每一步行动；办妥之后她也不会凭空消失，而是乖乖趴下打盹待命（头顶冒着 `Zzz`），随时等下一封传讯唤醒，直到被正式遣散才挥手退场。

---

## 第二章：一间小屋，三种次元

心情换了，公会的风景当然也要跟着换装！内置 **三套完整的 3D 场景美术包与界面主题**，配合「晨光明媚」「蜂蜜午后」「灯笼夜晚」或随昼夜流转自动变换的窗外光影，从暖阳洒落的奇幻木屋、通透明亮的现代工作室，一路切换到霓虹闪烁的深夜赛博阁楼：

| 现代工作室（Modern Studio） | 赛博霓虹阁楼（Cyberpunk Loft） |
| :---: | :---: |
| ![现代工作室公会小屋：落地窗外的晴空、咖啡吧台与猫爬架](./docs/images/zh-guildhouse-overview.png) | ![赛博霓虹阁楼公会小屋：深夜霓虹灯带与全息工位](./docs/images/zh-theme-cyberpunk.png) |

---

## 第三章：在公会里接下一张「大委托」的一天

### Scene 01：白板揭榜，全员集结！
拉开三栏式 **公会白板**，把今天要讨伐的 Bug 和新构想钉成委托卡：支持多状态组合筛选（待办 / 进行中 / 审核中 / 受阻 / 已完成）、批量指派，以及在卡片描述里直接嵌附图画与预览卡。左侧传讯栏实时滚动伙伴们的 `[Guild]` 议事讨论，同时自动映出 Codex 作战计划与 Claude `TodoWrite` 清单；右侧 **置顶产物** 则在独立结界沙盒（桌面端专用只读 `acr-artifact://` 协议）中直接展开可交互的 HTML 战报、架构图与数据图表，一键翻面切换「渲染预览 / 源代码」。

![公会白板三栏视图：左侧通讯频道、中间多选任务清单、右侧沙盒 HTML 产物预览](./docs/images/zh-artifact-preview.png)

### Scene 02：并排席位合力赶工，交叉审阅补丁
按 `Ctrl/Cmd+B` 或轻点任意伙伴，即可在 3D 房间旁展开 **公会工作台**，也能一键铺满全屏、拆成最多 **4 列自由调宽的并排席位**（切页自动记住阅读位置，收起标签按最近造访顺序贴心回退）：

- **清爽易读的行动胶囊**：小屋替不同伙伴整理好了各自的工具轨迹，把冗长拗口的原始 JSON 收纳成一目了然的文件翻阅、代码改写、终端指令、检索与 MCP 胶囊，需要深究时仍可一键翻开「查看原始 JSON」。
- **实时作战清单与伙伴传话笺**：输入框上方实时同步当前伙伴的行动步骤；当伙伴们互相 `ask` 请教或 `handoff` 交接工作时，时间线会呈上清晰的「发给 @伙伴 / 来自 @伙伴」双向信笺，不再被重复的工具杂音刷屏。
- **逐行与画框交叉审阅**：在 **更改与产物** 里翻看逐轮或未提交 Diff，直接在旧版/新版代码行号槽或图片画面上拉框批注，再点一下 **请求伙伴审阅**，就能喊隔壁桌的另一位伙伴过来帮忙复核把关！

![多分栏公会工作台：实时任务进度、伙伴双向消息与带行号差异批注](./docs/images/zh-workbench-review.png)

### Scene 03：委托达成！摸头犒劳，亲手布置秘密基地
代理工作时会铸造公会金币：从 **金币铸造机** 收取金币，用来购买家具，或在 **犒劳** 页给辛苦赶工的伙伴送点心、摸摸头；代理也会用自己的零花钱去喝咖啡、玩街机！闲暇时随时按 `Ctrl/Cmd+Shift+B` 开启 **建造模式**，从编程书桌、绘画角、研究角、任务铃、咖啡茶点吧台、软沙发、猫爬架到绿植与项目地毯，在最多 4,096 格地板上随心摆放、按 `R` 四向旋转，套用精选房型或导入导出 JSON 图纸分享你的专属公会秘密基地。

![建造模式：自由挑选家具与地毯，打造专属 3D 编程秘密基地](./docs/images/zh-build-mode.png)

---

## 第四章：公会章程与守护结界

炉火再暖、茶点再香，公会接单也自有严明的契约章程与守护结界，由驻守地底的纯 Rust 中枢默默看护每一道门禁：

- **陌生委托地先立结界（默认未信任隔离）**：每一处新铺上地毯的陌生代码库默认处于「未信任 · 手动审批」结界之下，自动封存仓库内自带的 Hook、MCP 与自定义权限机关（会长本人的全局配置安然无恙）。待你亲自巡视并赐予信任印记后，方可在六页 **项目展厅** 按需放行「工作区自动」「智能审批」或单席位「完全控制」，也能随时为伙伴开辟互不干扰的 **Git Worktree** 独立分身工位。
- **底部小队栏 5h / 7d 体力额度环**：每位出勤伙伴的头像外圈都会实时映出 5 小时与 7 天窗口中较吃紧一侧的剩余额度比例；鼠标轻停即可浮现与小屋画风一体的角色名牌，看清当前模型、忙碌状态与精确到 2 位小数的剩余额度。
- **晨钟巡值与百变性情（定时唤醒与自由人设）**：可为伙伴排定值班钟点按时醒来巡检项目，也能在人设工坊里自由挑选或定制每人的自称、对会长的称呼与说话腔调；无论伙伴平日里多爱撒娇或拌嘴，一旦触及权限红线与审批门禁，公会契约皆寸步不让。
- **远行传讯水晶（可选口袋随行与远程电脑）**：默认封存关闭。会长外出时开启后，可经局域网或自建 HTTPS 反向代理连回小屋：**口袋随行（Pocket Companion）** 通过桌面端签发的一次性二维码/配对链接免口令绑定受限移动设备并保持刷新不掉线；完整 **远程电脑（Remote PC）** 凭 Argon2id 封印的强口令（至少 8 位字母与数字混合）登录并支持「保持登录状态」。远程翻阅工作区外宿主机文件时更有规范路径禁地名册严密把守，亦支持无桌面环境的 `acr-daemon` + `acr companion` 驻守模式。
- **公会信使自动修缮（原生签名更新）**：信使通过 Tauri 原生更新机关核验 GitHub Releases 上的 `latest.json` 与 `minisign` 封印签名，安静在后台备好修缮包，并在闭门重启前稳妥落盘 SQLite WAL 账本与守护中枢状态。

想摸清小屋里的每一处机关与秘籍？请翻开完整的 **[会长入驻指南（用户指南）](./docs/user-guide.zh-CN.md)**！

---

## 会长入驻指南（Quick Start）

### 方式一：直接拎包入驻（预编译安装包）

1. 前往 **[GitHub Releases](https://github.com/KCFindstr/agent-connect/releases)** 领取对应系统（Windows 或 Linux）的最新入驻安装包（附 `SHA256SUMS.txt` 校验纹章）。
2. 推门启动 **Agent Connect! Re: Code**，跟随 **入驻向导** 清点本机 CLI、铺下第一块项目地毯、迎接你的公会小队并搭上第一句话吧！

> [!NOTE]
> **未签名 Alpha 安装包首次启动说明**：早期 `0.2.x` 安装包暂未购买系统代码签名证书。**Windows** 若弹出 SmartScreen 提示，点击 **更多信息 -> 仍要运行** 即可。

### 方式二：亲手筑造小屋（从源码启动）

筑屋工具准备：**Rust**（stable）、**Node.js 22+**、**pnpm 12+** 及对应平台的 Tauri v2 依赖（详见 [工匠营造指南（开发者指南）](./docs/dev-guide.zh-CN.md#1-环境准备)）。

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` 会在 `http://localhost:1420` 点亮前端画卷、锻造本地 `acr` 侧车与桌面程序，并推开内嵌 Rust 守护中枢的公会大门。想先不配 CLI、空手进屋溜达一圈？直接运行 `pnpm dev:web` 即可步入免配置的 **公会体验庭院（演示沙盒）**！

---

## 冒险者名册：可招募的 CLI 伙伴

在终端安置并登录至少一位官方 CLI 伙伴，随后打开小屋内的 **设置 -> 工具与信任** 点击「重新检查」即可完成入队报到：

| 伙伴运行契约 | 官方卷轴 / 安装 | 终端报到口令 | 已测 / 最低版本 | 招牌本领 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | [Claude Code](https://code.claude.com/docs) | `claude auth login` | `2.1.346`（最低 `2.1.340`） | 轮次中实时传音引导（Steer）、技能、Plan 筹划模式、会话撤回与原生文件检查点回溯 |
| **Codex** | [OpenAI Codex CLI](https://github.com/openai/codex) | `codex login` | `0.180.0-alpha.5.1`（最低 `0.167.0`） | 轮次中实时传音引导（Steer）、技能、Plan 筹划模式、会话撤回、细粒度沙盒审批与协作分身直连 |
| **Antigravity（`agy`）** | [Antigravity CLI](https://www.antigravity.google/docs) | `agy acp --login` | `1.6.3`（最低 `1.5.26`） | 经 ACP 契约连携（`agy acp --stdio`），支持轮次中实时引导（Steer）、打盹待命可复用小分身与逐轮差异 |
| **Grok** | xAI 的 `grok` CLI | `grok login --oauth` | `1.0.116`（最低 `1.0.0`） | 经 ACP 契约连携（`grok agent stdio`），支持 Plan 筹划模式、实时小分身与会话续接。在 `~/.grok/config.toml` 打开审批前，她会不经询问直接运行工具 |

- **同桌共改 vs 平行分身工位（Worktree）**：默认大伙儿共用你铺定的项目目录，一笔一画即时呈现在你的编辑器里；多人并肩怕撞车？去 **项目展厅 -> 工作区与 Git** 一键点亮 **使用 Worktree** 即可各自开辟平行工位！
- **会长常用咏唱（快捷键）**：`Ctrl/Cmd+K` 呼出 **命令面板**、`Ctrl/Cmd+B` 展开 **公会工作台**、`Ctrl/Cmd+Shift+B` 切换 **建造模式**、`Ctrl/Cmd+Shift+F` 翻查全部历史卷宗、`H` 进入 **清净沉浸视野**（完整键位见 **设置 -> 快捷键**）。

---

## 公会档案馆（文档导航）

| 馆藏卷宗 | 简体中文 | English |
| :--- | :--- | :--- |
| **用户指南**（全流程日常、Worktree、审批结界、置顶产物、建造模式、自动修缮、远行传讯） | [`docs/user-guide.zh-CN.md`](./docs/user-guide.zh-CN.md) | [`docs/user-guide.md`](./docs/user-guide.md) |
| **开发者指南**（营造环境、开发与试炼指令、桌面封包、CI 发布、双语规范与结界守则） | [`docs/dev-guide.zh-CN.md`](./docs/dev-guide.zh-CN.md) | [`docs/dev-guide.md`](./docs/dev-guide.md) |
| **系统架构与契约协议**（守护中枢、五轴状态流转、通信约定、原生审批映射、各族驱动、`acr_world` MCP） | [`docs/architecture.zh-CN.md`](./docs/architecture.zh-CN.md) | [`docs/architecture.md`](./docs/architecture.md) |

---

## 鸣谢名录与契约许可

- **初代会长（作者）**：[@KCFindstr](https://github.com/KCFindstr)（[公会驻地（仓库）](https://github.com/KCFindstr/agent-connect) | [投递委托单（Issue）](https://github.com/KCFindstr/agent-connect/issues)）
- **源代码契约**：[MIT License](./LICENSE)
- **内置美术包契约**：`CC BY-NC-SA 4.0`（完整素材溯源卷宗与使用边界见 [`NOTICE.md`](./NOTICE.md)）
- GPT 白龙与 DeepSeek 鲸鱼女仆形象出自 [ZipZipPipe](https://space.bilibili.com/4168597)，DeepSeek 六视图参考来自 `xiaoweigen` 的 [deepseek-dafeiyu-assets](https://github.com/xiaoweigen/deepseek-dafeiyu-assets)（CC BY-NC-SA 4.0），其改编自 `YunYueSama` 的 [codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet) Q 版设定图（大肥鱼项目署名许可 1.0，全文见 [NOTICE.md](NOTICE.md#yunyuesama-attribution-license-10)）。我们的 DeepSeek 素材是在两者基础上修改的演绎作品。Claude 和 Gemini 参考了社区流行的拟人设定。伙伴立绘与头像根据 `lokicorvus` 的 [CrossPet](https://github.com/lokicorvus/crosspet) 素材改编，遵循 [CC BY-NC-SA 4.0](https://github.com/lokicorvus/crosspet/blob/main/characters/LICENSE.md)。
- **声明**：本公会为非官方开源同好作品，与 Anthropic、OpenAI、Google 或 xAI 无官方隶属关系。
