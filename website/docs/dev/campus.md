---
description: 等距坐标、渲染顺序、家具清单、角色骨骼、美术包，以及怎样增加家具和角色。
---

# 3D 小屋引擎

小屋用 Three.js 渲染。场景是真实的三维空间，用固定角度的正交相机观看，画面则由二维插画组成，所以看起来像一幅可以走进去的插图。

代码在 `apps/web/src/campus/`。React 只负责创建它，并在上面叠加名牌和气泡，看不到任何 Three.js 对象。

## 组成

```mermaid
flowchart TB
  store[(guildStore)] --> model[sceneModel<br/>把快照变成场景]
  model --> engine[CampusEngine<br/>总调度]
  input[InputRouter<br/>鼠标和触控] --> engine
  engine --> parts
  engine -- 屏幕坐标 --> overlay[DOM 覆盖层<br/>名牌、气泡、按钮]
  subgraph parts [场景]
    tiles[TileMapLayer<br/>地板、地毯、墙面] ~~~ light[LightingRig<br/>光照]
    furn[FurnitureLayer<br/>家具] ~~~ cam[CameraController<br/>镜头]
    chars[CharacterLayer<br/>角色和走动] --> rig[RigAnimator<br/>骨骼动画]
  end
```

## 坐标

一格地板是一个单位。`gx` 向屏幕右下增加，`gz` 向左下增加，高度向上。

```text
屏幕 x = (gx - gz) × 64
屏幕 y = (gx + gz) × 32 - 高度
```

也就是标准的 2:1 等距投影，每格 128 × 64 像素。换算函数都在 `IsoMath.ts`，请不要在别处重写。

朝向有四个：`0 = SE`、`1 = SW`、`2 = NW`、`3 = NE`，每次旋转顺时针 90°。

## 一帧画面

每一帧按固定顺序画四遍：

1. **背景**：地板、地毯、光柱、网格
2. **墙面**
3. **贴花**：接触阴影、高亮、光圈
4. **场景**：家具、角色和特效，由深度缓冲逐像素决定前后

家具能挡住角色，角色也能挡住家具，靠的是第四遍的深度。占两格的家具会切成竖条，每条有自己的深度。

## 美术包

```text
assets/pack-modern/
├── manifest.json    名称和版本
├── furniture.json   地板、墙面和家具的定义
├── furniture/       图片
├── icons/
└── tiles/
```

角色和骨骼只有一份，放在 `pack-fantasy`，三套主题共用。

::: warning 资源有两份
应用从 `apps/web/public/assets/` 读取图片。改动 `assets/` 之后，要把同样的文件复制过去，两边必须一致。
:::

### 增加一件家具

1. 画好四个朝向，或两个朝向加水平翻转。底边必须符合 2:1 的斜率，`tools/asset-pipeline/make_iso_guide.py` 可以生成参考线。
2. 在每个主题的 `furniture.json` 里加上占地、图片、锚点和阴影。
3. 用 `tools/asset-pipeline/verify_iso_composite.py` 检查对齐。
4. 在 `coinEconomy.json` 设置价格，不写就是免费。
5. 补上两种语言的名称（`build.item.*`）。
6. 需要点击功能时，登记到 `functionalFurniture.ts`。

## 角色

每个角色由分层的图片组成：头、身体、两只手臂、两条腿、头发或尾巴。`rigs.json` 为每一层写明父级、支点、缩放和变形方式：

| 变形 | 用于 |
| :--- | :--- |
| `elbow`、`knee` | 手臂和腿的弯曲 |
| `hair` | 头发、尾巴、翅膀，带有弹簧般的摆动 |

`RigAnimator` 根据代理的状态混合动作：打字、思考、走路、喝咖啡、庆祝、打盹。动作是计算出来的，没有逐帧图片，所以可以平滑地过渡。

正面和背面是两套图片。朝向镜头的方向用正面，背对时用背面。

### 检查动画

```bash
node tools/rig-film/render.mjs                # 所有动作
node tools/rig-film/render.mjs claude sip     # 一个角色的一个动作
python tools/rig-film/assemble.py             # 合成为循环动图
```

结果在 `tools/rig-film/out/`。重点看关节是否断开、手里的东西是否贴合，以及背面的层次。

### 增加一个角色

1. 按已有角色的分层方式准备正面和背面的图片。
2. 在 `rigs.json` 加上它的骨骼、表情和杯子的位置。
3. 准备头像，并在 `ui/lib/assets.ts` 登记。
4. 在 `persona/presets.ts` 写三套人设，两种语言。
5. 更新 `rigAnimator.test.ts` 里每个角色的期望值。
6. 在 `NOTICE.md` 写明美术的来源和许可。

## 性能

`framePacing.ts` 决定什么时候画下一帧：

| 情况 | 帧率 |
| :--- | :--- |
| 移动镜头、拖动、有动画 | 最高，受设置里的上限约束 |
| 空闲 | 降低 |
| 窗口在后台 | 大幅降低，或停止 |
| 工作台铺满全屏 | 不绘制 |

像素倍率受图形性能设置和显卡 `maxTextureSize` 的限制。平板和手机上，角色自己走动不会提高帧率，避免发热。

## 街机与金币

`arcade/` 是三款小游戏，用到时才加载。比赛的结果由随机种子决定，每个窗口看到的都一样，守护进程只保存最高分。`coins/` 负责铸造机、外出和犒劳的演出。
