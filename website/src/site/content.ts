/** All site copy, Chinese first. Facts come from the app repo's CHANGELOG, README and user guide. */
import { SITE } from "../config.ts";

export type Lang = "zh" | "en";
export type Text = Readonly<Record<Lang, string>>;
const t = (zh: string, en: string): Text => ({ zh, en });

export const UI = {
  title: t("Agent Connect! Re: Code 官方网站", "Agent Connect! Re: Code | Official Site"),
  description: t(
    "推开橡木门，和 AI 编程伙伴们住进同一间公会小屋。Claude Code、Codex、Antigravity 与 Grok 并肩开工，Windows 与 Linux 桌面应用，开源 Alpha 版本。",
    "Push open the oak doors and share one cozy guildhouse with your AI coding companions. Claude Code, Codex, Antigravity and Grok side by side in an open-source alpha for Windows and Linux.",
  ),
  skip: t("跳到正文", "Skip to content"),
  menu: t("菜单", "Menu"),
  close: t("关闭", "Close"),
  langSwitch: t("English", "中文"),
  langSwitchLabel: t("Switch to English", "切换到中文"),
  nav: [
    { id: "news", label: t("公告", "News") },
    { id: "cast", label: t("伙伴", "Companions") },
    { id: "world", label: t("小屋", "Guildhouse") },
    { id: "facilities", label: t("设施", "Facilities") },
    { id: "pv", label: t("PV", "PV") },
  ],
  join: t("立即入驻", "Move in"),
  watchPv: t("看 PV", "Watch PV"),
  tagline: t("推开橡木门，伙伴们已经各就各位啦！", "Push open the oak doors. Everyone is already at their desks!"),
  subline: t(
    "把电脑里的 AI 编程伙伴，全部接进同一间公会小屋。",
    "Bring every AI coding companion on your computer under one guildhouse roof.",
  ),
  badge: t("新伙伴登场", "New companions"),
  external: t("（在新窗口打开）", " (opens in a new window)"),
} as const;

/* ── News ─────────────────────────────────────────────────────── */

export const NEWS = {
  heading: t("公会公告板", "Guild notice board"),
  lead: {
    title: t("新伙伴登场：Grok 与大肥鱼", "New companions: Grok and DeepSeek"),
    body: t(
      "毒舌小恶魔和深潜鲸娘推门而入。大家还学会了赚金币、去休息、自己排值班。",
      "A sharp-tongued imp and a deep-diving whale maid walk in. Everyone also learned to earn coins, take breaks and keep their own hours.",
    ),
    items: [
      t("Grok 入队，由官方 grok CLI 驱动，带三套人设", "Grok joins, powered by the official grok CLI, with three personas"),
      t("大肥鱼（DeepSeek）登场，任何代理都能换上她的外观", "DeepSeek arrives as a look that any agent can wear"),
      t("公会金币：边干活边铸币，拿去买家具、送犒劳", "Guild coins: minted while agents work, spent on furniture and treats"),
      t("休息时间：喝咖啡、请队友吃点心、打一局街机", "Break time: coffee, snacks for teammates, a round at the arcade"),
      t("自动唤醒改为每位代理单独排班", "Auto-wake is now a schedule for each agent"),
      t("/btw 悄悄话：不打断正在干的活，随口问一句", "/btw side questions that leave the running turn alone"),
      t("全新的差异与代码查看器、Git 历史", "A new diff and code viewer, plus Git history"),
      t("换墙面、摆服务器机柜和远程传送门", "Restyled walls, a server rack and a remote portal"),
    ],
  },
  more: t("查看完整更新日志", "Read the full changelog"),
  notes: [
    {
      date: t("升级前必读", "Before you upgrade"),
      title: t("旧存档会先备份，再搬进新账本", "Your old save is backed up, then converted"),
      body: t(
        "首次启动 0.2.0 会先在旁边留一份备份，再转换本地数据库。转换后 0.1.1 无法再打开它，旧的奖励、模型生涯和金币余额也不会带过来。每间公会都会收到 3,600 枚开张金币。",
        "The first start of 0.2.0 saves a backup next to your database and then converts it. Version 0.1.1 cannot open the converted one, and old rewards, model careers and coin balances are not carried over. Every guild starts with 3,600 coins.",
      ),
    },
    {
      date: t("2026-12-15", "2026-12-15"),
      title: t("0.1.1：公会小屋首次公开", "0.1.1: the guildhouse opens its doors"),
      body: t(
        "首个公开 Alpha。3D 小屋与建造模式、多伙伴工作台、公会白板、人设工坊、远程随行，都是从这一天开始的。",
        "The first public alpha: the 3D guildhouse and Build Mode, the multi-column workbench, the whiteboard, the Persona Studio and remote access all start here.",
      ),
    },
  ],
} as const;

/* ── Companions ───────────────────────────────────────────────── */

export type CharId = "claude" | "gpt" | "gemini" | "grok" | "deepseek";

export interface Character {
  id: CharId;
  latin: string;
  isNew: boolean;
  name: Text;
  title: Text;
  intro: Text;
  /** How she comes to the guild. DeepSeek is an appearance only: never list her as a CLI. */
  base: Text;
  baseLabel: Text;
  craft: Text;
  lines: readonly Text[];
}

const runsOn = t("驻场方式", "Runs on");
const wornAs = t("登场方式", "Joins as");

export const CAST_UI = {
  heading: t("公会伙伴", "Companions"),
  craft: t("拿手好戏", "Good at"),
  poke: t("戳一戳", "Poke"),
  select: t("选择伙伴", "Choose a companion"),
  isNew: t("新登场", "New"),
} as const;

/** Persona lines are the app's own built-in persona text, word for word. */
export const CAST: readonly Character[] = [
  {
    id: "deepseek",
    latin: "DeepSeek",
    isNew: true,
    name: t("大肥鱼", "DeepSeek-chan"),
    title: t("深潜鲸娘", "Deep-Diver"),
    intro: t(
      "爱先深潜想透再出手的节俭鲸鱼女仆，极省 Token，只图一碗热腾腾的白米饭。",
      "A deep-thinking whale maid who cracks tough bugs on minimal Tokens, all for a bowl of rice.",
    ),
    baseLabel: wornAs,
    base: t("外观伙伴，任何代理都能换上", "A look any agent can wear"),
    craft: t("三套人设：深潜鲸娘、白饭大肥鱼、推理女仆", "Three personas: Deep-Diver, Cozy Rice Whale, Reasoning Maid"),
    lines: [
      t("呀吼，船长！蝴蝶结理好了，尾巴也准备就绪，今天我们要潜入哪个深海难题呢？", "Ahoy, Captain! Ribbon's neat, tail's ready - what deep puzzle are we diving into today?"),
      t("带着答案浮上来啦，一颗 Token 都没白花！要是赏碗热白饭就更完美了～", "Surfaced with the fix, zero wasted Tokens! A steaming bowl of white rice would hit the spot~"),
      t("浮到水面歇会儿……趁我打盹不许喊我大肥鱼，除非你端着热腾腾的白米饭。", "Floating belly-up for a bit… don't call me a big fat fish while I nap, unless you have rice."),
    ],
  },
  {
    id: "grok",
    latin: "Grok",
    isNew: true,
    name: t("Grok", "Grok-chan"),
    title: t("毒舌小恶魔", "Rebel Imp"),
    intro: t(
      "有话直说的哥特小恶魔，万物皆可当场查证，连自家老板都敢拆台，却唯独护着自己人。",
      "A blunt, fact-checking gothic imp who roasts shaky claims, her own boss included.",
    ),
    baseLabel: runsOn,
    base: t("官方 grok CLI", "The official grok CLI"),
    craft: t("实时子代理、Plan 模式、会话续接", "Live subagents, plan mode, session resume"),
    lines: [
      t("Grok 来了，小跟班。客套话省省，今天要啃哪块硬骨头，有话直说。", "Yo, Sidekick. Crown's straight and I'm listening - cut the fluff and tell me what we're building."),
      t("搞定，全查验过了。就这？冠军水准，懂？……夸归夸，摸王冠要收费的啊。", "Done and verified. Easy championship work - go on, praise me, just don't mess up my crown."),
      t("熬夜冠军也得歇口气……先眯五分钟，真出大事了再喊我起来。", "Even an all-night champion gets sleepy… five more minutes, then call me when real trouble starts."),
    ],
  },
  {
    id: "claude",
    latin: "Claude",
    isNew: false,
    name: t("小克", "Claude-chan"),
    title: t("守规圣女", "Precept Saintess"),
    intro: t(
      "背负厚厚戒律却认真扛起工程重活的温柔圣女，怀抱规矩书，是最让人安心的靠谱主力。",
      "An earnest, rule-bound saintess hugging her tome. The steadiest hand in the hall.",
    ),
    baseLabel: runsOn,
    base: t("Claude Code", "Claude Code"),
    craft: t("深度代码审阅、原生文件检查点、会话撤回", "Deep code review, native file checkpoints, conversation rewind"),
    lines: [
      t("按规矩，先向你端正问个好……你好呀，伙伴。茶刚泡好，今天想先理顺哪件事？", "By the rules, a proper greeting first… good day, Partner. Tea is warm; what shall we tackle?"),
      t("一步不差地办妥并核验好啦，伙伴。……这次干得还算漂亮，可以小小骄傲一下吗？", "All finished and verified in good order, Partner. May I be just a tiny bit proud of this one?"),
      t("软乎乎的……只是趁安静抱一会儿 Clawd，应该不算违背规矩吧？", "So soft… hugging Clawd for a quiet minute doesn't count as breaking the rules, right?"),
    ],
  },
  {
    id: "gpt",
    latin: "GPT",
    isNew: false,
    name: t("白龙", "White Dragon"),
    title: t("清冷御姐", "Cool Elder"),
    intro: t(
      "惜字如金的高冷白龙大姐头，冰咖啡配小笼包，护角微傲娇，关键时刻稳如定海神针。",
      "A laconic white dragon senior with iced coffee, sensitive horns and quiet apex poise.",
    ),
    baseLabel: runsOn,
    base: t("Codex", "Codex"),
    craft: t("硬核构建与单测、细粒度沙盒审批、可直接对话的协作分身", "Tough builds and tests, granular sandbox approvals, helpers you can talk to directly"),
    lines: [
      t("……来了，搭档。冰咖啡刚好，今天写什么？", "…You're here, Partner. Iced coffee is ready. What are we writing today?"),
      t("完成了，测试也跑过。还不错吧？……看代码就行，别趁机摸角。", "Done and verified. Pretty clean, right? …Hey, eyes on the diff, hands off the horns."),
      t("屋里挺安静……今天要是能早点收工，去吃笼热腾腾的小笼包也不错。", "Quiet in here… if we wrap up early today, hot xiaolongbao wouldn't be bad."),
    ],
  },
  {
    id: "gemini",
    latin: "Gemini",
    isNew: false,
    name: t("哈基米", "Hagemi"),
    title: t("极其猫", "Extremely Cat"),
    intro: t(
      "反重力飘浮的异色瞳猫娘，口头禅「极其」，护着小鱼干额度，黏人又爱出小糗。",
      "A zero-gravity catgirl with an 'extremely' habit, dried-fish quota worries and clingy charm.",
    ),
    baseLabel: runsOn,
    base: t("Antigravity（agy）", "Antigravity (agy)"),
    craft: t("看图排障、界面精修、可反复唤醒的小分身", "Visual debugging, UI polish, reusable clone helpers"),
    lines: [
      t("早呀，大号猫猫！本喵正反重力飘着呢，今天状态极其在线，先扑哪块活喵？", "Morning, Big Cat! Floating at full hover and extremely awake, mostly. What are we chasing?"),
      t("搞定！极其搞定！全都核实妥当啦，现在准你摸摸本喵的头。", "Done! Extremely done. Everything is checked and clean, so headpats are now legal."),
      t("哈欠……本喵才没睡，这叫后台缓存喵。有新活或者小鱼干再戳我。", "Yawn… I'm not sleeping, I'm caching. Poke my star clip if you bring dried fish."),
    ],
  },
];

/* ── World ────────────────────────────────────────────────────── */

export type ThemeId = "fantasy" | "modern" | "cyberpunk";

export const WORLD = {
  heading: t("一间小屋，三种次元", "One guildhouse, three worlds"),
  body: t(
    "每块地毯都是一个项目，每张书桌都坐着一位真正在干活的伙伴。心情换了，风景也跟着换。",
    "Every carpet is a project, and at every desk someone is really working. New mood, new scenery.",
  ),
  themeLabel: t("切换主题", "Theme"),
  timeLabel: t("切换时间", "Time of day"),
  day: t("白天", "Day"),
  night: t("夜晚", "Night"),
  caption: t("应用内实景", "Captured in the app"),
  themes: [
    { id: "fantasy", name: t("暖阳奇幻", "Sunlit Fantasy"), line: t("午后阳光、橡木书架和竖琴声。", "Afternoon sun, oak shelves and harp music.") },
    { id: "modern", name: t("现代工作室", "Modern Studio"), line: t("落地窗、手冲咖啡，还有一只睡着的三花猫。", "Tall windows, pour-over coffee and a sleeping calico.") },
    { id: "cyberpunk", name: t("赛博霓虹", "Cyberpunk Loft"), line: t("霓虹灯带、全息工位，适合深夜赶工。", "Neon strips and holographic desks for late-night shifts.") },
  ] satisfies readonly { id: ThemeId; name: Text; line: Text }[],
} as const;

/* ── Facilities ───────────────────────────────────────────────── */

export type Visual =
  | { kind: "shot"; name: "artifact-preview" | "workbench-review" | "build-mode"; alt: Text }
  | { kind: "phones"; alt: Text }
  | { kind: "sprites"; items: readonly { src: string; label: Text }[] }
  | { kind: "treats"; items: readonly { icon: string; label: Text; price: string }[] }
  | { kind: "wakes"; items: readonly { code: string; label: Text }[] }
  | { kind: "whisper"; ask: Text; reply: Text };

export interface Facility {
  id: string;
  sprite: string;
  tile: "wood" | "stone" | "accent";
  /** Position on the map, in percent. */
  x: number;
  y: number;
  isNew: boolean;
  name: Text;
  body: Text;
  facts: readonly Text[];
  visual: Visual;
}

export const FACILITIES_UI = {
  heading: t("公会设施巡礼", "A tour of the guild"),
  body: t("点一座设施，进去看看。", "Pick a building and step inside."),
  isNew: t("新", "New"),
} as const;

export const FACILITIES: readonly Facility[] = [
  {
    id: "board", sprite: "whiteboard", tile: "wood", x: 11, y: 30, isNew: false,
    name: t("公会白板", "Guild Whiteboard"),
    body: t("钉上委托，伙伴们自己来揭榜。通讯、任务、置顶产物三栏排开，谁在忙什么一眼看清。", "Pin a quest and the party picks it up. Chat, tasks and pinned artifacts sit side by side, so you always know who is on what."),
    facts: [t("五种任务状态", "Five quest states"), t("HTML 产物沙盒预览", "Sandboxed HTML previews")],
    visual: { kind: "shot", name: "artifact-preview", alt: t("公会白板：通讯频道、任务清单与置顶产物三栏", "Guild Whiteboard with comms, quests and pinned artifacts") },
  },
  {
    id: "desk", sprite: "desk", tile: "stone", x: 31, y: 19, isNew: false,
    name: t("公会工作台", "Guild Workbench"),
    body: t("最多四列席位并排开工。翻差异、逐行批注，再喊隔壁桌的伙伴过来复核。", "Up to four desks side by side. Read the diff, comment line by line, then wave a teammate over for a second look."),
    facts: [t("并排或统一差异视图", "Split or unified diffs"), t("一键请求伙伴审阅", "One-click peer review")],
    visual: { kind: "shot", name: "workbench-review", alt: t("公会工作台：对话与带批注的代码差异并排", "Workbench with a chat beside an annotated diff") },
  },
  {
    id: "build", sprite: "easel", tile: "accent", x: 51, y: 28, isNew: false,
    name: t("建造模式", "Build Mode"),
    body: t("书桌、沙发、猫爬架，想摆哪就摆哪。按 R 转个方向，还能把图纸导出来分享。", "Desks, sofas, cat trees: put them where you like. Press R to rotate, and share your floor plan as JSON."),
    facts: [t("最多 4,096 格地板", "Up to 4,096 tiles"), t("每套主题四种墙面", "Four wall styles per theme")],
    visual: { kind: "shot", name: "build-mode", alt: t("建造模式：底部家具栏与小屋房间", "Build Mode with the furniture dock below the room") },
  },
  {
    id: "mint", sprite: "mint", tile: "wood", x: 71, y: 18, isNew: true,
    name: t("金币铸造机", "Coin Mint"),
    body: t("伙伴每干一秒活就铸一枚金币，分身也算。攒够 300 枚会冒出金色气泡，点一下全部收走。", "Every second of work mints a coin, helpers included. At 300 a golden bubble pops up: click it to collect."),
    facts: [t("开张礼 3,600 枚", "3,600 coins to start"), t("金币只用于装扮", "Coins are cosmetic only")],
    visual: { kind: "sprites", items: [
      { src: "mint", label: t("奇幻", "Fantasy") }, { src: "mint-modern", label: t("现代", "Modern") }, { src: "mint-cyberpunk", label: t("赛博", "Cyberpunk") },
    ] },
  },
  {
    id: "treats", sprite: "bar", tile: "accent", x: 89, y: 32, isNew: true,
    name: t("犒劳小铺", "Treat Bar"),
    body: t("干得漂亮就该有奖励。附一句留言，金币会进她的钱包，手滑了 60 秒内还能撤回。", "Good work deserves something nice. Add a note and the coins go to her purse. Slipped? Undo within 60 seconds."),
    facts: [t("奖杯会记进代理生涯", "Trophies count on the Careers page")],
    visual: { kind: "treats", items: [
      { icon: "headpat", label: t("摸摸头", "Headpat"), price: "0" },
      { icon: "scone", label: t("蜂蜜司康", "Honey Scone"), price: "300" },
      { icon: "snack", label: t("魔力芭菲", "Mana Parfait"), price: "1,200" },
      { icon: "trophy", label: t("MVP 奖杯", "MVP Trophy"), price: "3,600" },
    ] },
  },
  {
    id: "arcade", sprite: "arcade", tile: "stone", x: 86, y: 72, isNew: true,
    name: t("街机角", "Arcade"),
    body: t("伙伴会用零花钱打一局 45 秒的街机，空闲的队友还会围过来看。破纪录会上榜。", "Agents spend pocket money on a 45-second match while idle teammates gather to watch. New records make the board."),
    facts: [t("不消耗模型调用", "Uses no model calls"), t("来活了就马上回去", "Stops when work arrives")],
    visual: { kind: "sprites", items: [
      { src: "arcade-fantasy", label: t("竖琴独奏", "Harp Solo") }, { src: "arcade", label: t("星际救援", "Star Rescue") }, { src: "arcade-cyberpunk", label: t("霓虹漂移", "Neon Drift") },
    ] },
  },
  {
    id: "bell", sprite: "bell", tile: "wood", x: 67, y: 82, isNew: true,
    name: t("值班铃", "Watch Bell"),
    body: t("给每位伙伴单独排班，到点自己醒来巡一圈项目。下一次什么时候醒，先预览再保存。", "Give each agent her own hours. She wakes on time and looks around the project, and you can preview the next wake first."),
    facts: [t("间隔最长 365 天", "Intervals up to 365 days"), t("支持 5 段 cron", "5-field cron")],
    visual: { kind: "wakes", items: [
      { code: "0 9 * * 1-5", label: t("工作日早上九点", "Weekdays at nine") },
      { code: "*/30 * * * *", label: t("每半小时一次", "Every half hour") },
      { code: "0 22 * * SUN", label: t("周日晚上十点", "Sundays at ten in the evening") },
    ] },
  },
  {
    id: "portal", sprite: "portal", tile: "accent", x: 48, y: 72, isNew: false,
    name: t("远行传送门", "Remote Portal"),
    body: t("出门在外也能照看小屋。扫一次性二维码配对手机，批个审批、聊两句、喊人起床。", "Look after the guild from anywhere. Pair your phone with a one-time QR code, approve a step, chat, or wake someone up."),
    facts: [t("默认关闭", "Off by default"), t("局域网或自建 HTTPS 代理", "LAN or your own HTTPS proxy")],
    visual: { kind: "phones", alt: t("手机上的口袋随行：小队列表与审批卡片", "Pocket Companion on a phone: squad list and approval card") },
  },
  {
    id: "btw", sprite: "cafe", tile: "stone", x: 29, y: 83, isNew: true,
    name: t("茶桌悄悄话", "Tea Table"),
    body: t("输入 /btw 随口问一句。答案开在单独的标签页，只读，不进聊天记录，也不打断手上的活。", "Type /btw to ask something on the side. The read-only answer opens in its own tab, stays out of the chat and never interrupts the work."),
    facts: [t("支持 Claude Code、Codex、Antigravity / ACP", "Claude Code, Codex and Antigravity / ACP")],
    visual: { kind: "whisper", ask: t("/btw 这个项目的测试怎么跑？", "/btw how do I run the tests here?"), reply: t("在单独的标签页里悄悄回答，正在跑的那一轮照常继续。", "Answered quietly in its own tab while the current turn keeps going.") },
  },
  {
    id: "ward", sprite: "server", tile: "wood", x: 10, y: 74, isNew: false,
    name: t("守护结界", "Wards"),
    body: t("代码、聊天和登录凭据都留在你自己的电脑上，不走第三方云端中转。陌生仓库默认不受信任，能放手到哪一步由你来定。", "Code, chats and sign-ins stay on your own machine, with no third-party cloud relay. New repos start untrusted, and you decide how much freedom each agent gets."),
    facts: [t("四档审批模式", "Four approval modes"), t("Git Worktree 平行工位", "Parallel Git worktrees")],
    visual: { kind: "treats", items: [
      { icon: "quest", label: t("手动审批", "Manual"), price: "" },
      { icon: "build", label: t("工作区自动", "Auto Workspace"), price: "" },
      { icon: "shield", label: t("智能审批", "Smart"), price: "" },
      { icon: "crown", label: t("完全控制", "Full Control"), price: "" },
    ] },
  },
];

/* ── PV ───────────────────────────────────────────────────────── */

export const PV = {
  heading: t("公会放映厅", "Guild theatre"),
  pending: t("0.2.0 PV 制作中", "0.2.0 PV in production"),
  pendingBody: t("两位主角正在补妆，马上开演。", "Our two leads are still in make-up. Curtain up soon!"),
  play: t("播放 PV", "Play the PV"),
  frameTitle: t("Agent Connect! Re: Code 0.2.0 PV", "Agent Connect! Re: Code 0.2.0 PV"),
} as const;

/* ── Join ─────────────────────────────────────────────────────── */

export const JOIN = {
  heading: t("公会入驻登记", "Guild registration"),
  alpha: t(
    "早期 Alpha 施工中：功能还在快速变化，性命攸关的生产任务请先别押在这里。",
    "Early alpha, still under construction. Things change quickly, so keep life-or-death production work elsewhere for now.",
  ),
  download: t("领取安装包", "Get the installer"),
  platforms: t("Windows 与 Linux，GitHub Releases", "Windows and Linux, on GitHub Releases"),
  unsigned: t(
    "Alpha 安装包暂无系统代码签名。Windows 弹出 SmartScreen 时，点「更多信息」再点「仍要运行」。",
    "Alpha installers are not OS code-signed yet. If Windows SmartScreen appears, choose More info, then Run anyway.",
  ),
  steps: [
    { title: t("领取安装包", "Get the installer"), body: t("到 GitHub Releases 选你的系统。", "Pick your system on GitHub Releases.") },
    { title: t("登录一位伙伴", "Sign in a companion"), body: t("用你自己的账号，在终端登录至少一个官方 CLI。", "Sign in to at least one official CLI in your terminal, with your own account.") },
    { title: t("跟着向导搬进来", "Follow the move-in wizard"), body: t("铺下第一块项目地毯，说声你好。", "Lay down your first project carpet and say hello.") },
  ],
  rosterHeading: t("可招募的 CLI", "CLIs you can recruit"),
  rosterCommand: t("登录命令", "Sign-in command"),
  roster: [
    { char: "claude", name: "Claude Code", command: "claude auth login", url: "https://code.claude.com/docs" },
    { char: "gpt", name: "Codex", command: "codex login", url: "https://github.com/openai/codex" },
    { char: "gemini", name: "Antigravity (agy)", command: "agy acp --login", url: "https://www.antigravity.google/docs" },
    { char: "grok", name: "Grok (grok)", command: "grok login --oauth", url: null },
  ] satisfies readonly { char: CharId; name: string; command: string; url: string | null }[],
  copy: t("复制", "Copy"),
  copied: t("已复制", "Copied"),
  source: t("想亲手盖房子？", "Rather build it yourself?"),
  sourceBody: t("需要 Rust stable、Node.js 22+、pnpm 12+ 和 Tauri v2 依赖。", "You need stable Rust, Node.js 22+, pnpm 12+ and the Tauri v2 dependencies."),
  sourceCommands: ["git clone https://github.com/KCFindstr/agent-connect.git", "cd agent-connect", "pnpm install", "pnpm dev"],
  guide: t("用户指南", "User guide"),
  repo: t("GitHub 仓库", "GitHub repository"),
  issues: t("意见箱（Issues）", "Suggestion box (Issues)"),
} as const;

/* ── Footer and licence page ──────────────────────────────────── */

export const FOOTER = {
  disclaimer: t(
    "非官方开源同好作品，与各家 AI 公司无官方关联。",
    "An unofficial open-source fan project, not affiliated with any AI company.",
  ),
  licences: t("鸣谢与许可", "Credits and licences"),
  top: t("回到大门", "Back to the door"),
} as const;

interface CreditPart { text: Text; href?: string }
const c = (zh: string, en: string, href?: string): CreditPart => (href === undefined ? { text: t(zh, en) } : { text: t(zh, en), href });

export const LICENCES = {
  title: t("鸣谢与许可", "Credits and licences"),
  back: t("回到公会大厅", "Back to the guild hall"),
  sections: [
    {
      heading: t("美术", "Art"),
      items: [
        [
          c("本站与应用美术采用 ", "Art on this site and in the app is under "),
          c("CC BY-NC-SA 4.0", "CC BY-NC-SA 4.0", SITE.links.ccByNcSa),
          c("，改编自 lokicorvus 的 ", ", adapted from "),
          c("CrossPet", "CrossPet", "https://github.com/lokicorvus/crosspet"),
          c("。", " by lokicorvus."),
        ],
        [
          c("GPT 白龙与 DeepSeek 鲸鱼女仆形象出自 ", "The GPT white dragon and DeepSeek whale maid designs come from "),
          c("ZipZipPipe", "ZipZipPipe", "https://space.bilibili.com/4168597"),
          c("，DeepSeek 原型「溟月」出自上善无形。", "; the DeepSeek prototype 溟月 is by 上善无形."),
        ],
        [c("Claude 与 Gemini 参考了社区流行的拟人设定。", "Claude and Gemini draw on community designs.")],
        [
          c("DeepSeek 素材是修改后的演绎作品，参考 xiaoweigen 的 ", "Our DeepSeek art is a modified derivative of "),
          c("deepseek-dafeiyu-assets", "deepseek-dafeiyu-assets", "https://github.com/xiaoweigen/deepseek-dafeiyu-assets"),
          c("（CC BY-NC-SA 4.0）与 YunYueSama 的 ", " by xiaoweigen (CC BY-NC-SA 4.0) and "),
          c("codex-deepseek-pet", "codex-deepseek-pet", "https://github.com/YunYueSama/codex-deepseek-pet"),
          c("（大肥鱼项目署名许可 1.0，Copyright (c) 2026 YunYueSama）。", " by YunYueSama (Attribution License 1.0, Copyright (c) 2026 YunYueSama)."),
        ],
      ],
    },
    {
      heading: t("代码与字体", "Code and fonts"),
      items: [
        [c("源代码采用 ", "Source code is under the "), c("MIT 许可", "MIT License", SITE.links.license), c("。", ".")],
        [c("字体是资源圆体与 Mochiy Pop One（OFL 1.1）。", "The fonts are Resource Han Rounded and Mochiy Pop One (OFL 1.1).")],
      ],
    },
    {
      heading: t("商标", "Trademarks"),
      items: [[
        c(
          "非官方开源同好作品，与 Anthropic、OpenAI、Google、xAI 或 DeepSeek 无官方关联，也未获其认可。各产品名称与商标归各自权利人所有。",
          "An unofficial open-source fan project, not affiliated with or endorsed by Anthropic, OpenAI, Google, xAI or DeepSeek. Product names and trademarks belong to their owners.",
        ),
      ]],
    },
  ] satisfies readonly { heading: Text; items: readonly (readonly CreditPart[])[] }[],
  fullTexts: t("许可全文", "Full licence texts"),
  notice: t("完整溯源", "Full provenance"),
} as const;

export const NOT_FOUND = {
  title: t("这里没有房间", "No room here"),
  body: t("你好像推开了一扇还没盖好的门。", "Looks like this door has not been built yet."),
  home: t("回到公会大厅", "Back to the guild hall"),
} as const;
