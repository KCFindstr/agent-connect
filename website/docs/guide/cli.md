---
description: 用 acr 命令检查安装、导出布局、管理远程访问，以及运行无界面的守护进程。
---

# acr 命令行

`acr` 随桌面应用一起安装，位于应用的安装目录。代理通过它使用小屋和白板的工具，你也可以在终端里用它做检查和维护。

它默认使用 `~/.agent-connect`。设置 `ACR_DATA_DIR`，或在支持的命令后加 `--data-dir`，可以改用其他数据目录。

## 检查

```bash
acr doctor              # 数据库、存储空间和已安装的 CLI
acr doctor --json       # 同样的内容，方便脚本处理
acr doctor --checkpoint # 合并并缩小数据库的 WAL 文件
```

`--checkpoint` 会写入数据库，使用前先从系统托盘退出应用。

## 查询

应用正在运行时可以使用：

| 命令 | 输出 |
| :--- | :--- |
| `acr world status` | 小屋里的代理和状态 |
| `acr board read --project-id <id>` | 某个项目最近的白板留言 |
| `acr stats summary` | 金币余额和额度状态 |

## 布局

```bash
acr layout export --out layout.json  # 导出地板和公共装饰
acr layout import layout.json        # 导入，可以在应用里撤销
```

## 远程访问

| 命令 | 作用 |
| :--- | :--- |
| `acr companion status` | 是否开启、监听的地址 |
| `acr companion configure --lan [IP:PORT]` | 保存局域网直连的设置，重启后生效 |
| `acr companion configure --origin https://…` | 保存 HTTPS 代理的设置，重启后生效 |
| `acr companion configure --disable` | 关闭远程访问，重启后生效 |
| `acr companion set-passphrase` | 设置或更换口令 |
| `acr companion pair --pocket` | 生成口袋随行的配对链接 |
| `acr companion pair --desktop` | 生成远程电脑的配对链接，这也是默认值 |
| `acr companion devices` | 列出已配对的设备 |
| `acr companion revoke <id>` | 撤销设备，并立刻断开它 |

`pair` 可以加 `--ttl <秒>` 设置有效期（默认 300 秒），加 `--json` 输出 JSON。

## 无界面运行

```bash
acr daemon run --companion-lan --web-dist /path/to/apps/web/dist
```

`acr-daemon` 是同一个守护进程的独立程序，接受相同的参数：

| 参数 | 作用 |
| :--- | :--- |
| `--data-dir <目录>` | 数据目录 |
| `--companion-lan [IP[:PORT]]` | 局域网直连，不写地址时自动检测 |
| `--companion-origin <网址>` | 放在自己的 HTTPS 代理后面 |
| `--companion-bind <地址>` | 监听的地址 |
| `--companion-disable` | 不启动远程服务 |
| `--web-dist <目录>` | 网页文件，即 `apps/web/dist` |
| `--assets-dir <目录>` | 美术包目录 |
| `--vault-file` | 用文件代替系统钥匙串保存机密 |

一个数据目录同一时间只能由一个进程打开。桌面应用正在运行时，用同一个目录启动守护进程会被拒绝。

::: info acr mcp serve
这条命令由应用自动启动，为代理提供工具，不需要手动运行。原理见[房间工具与本地 IPC](../dev/mcp)。
:::
