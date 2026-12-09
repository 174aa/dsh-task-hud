# Task HUD for DeepSeek Harness

一个给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的桌面悬浮窗插件：**常驻在桌面角上的一张小卡片**，
随时告诉你 DSH 此刻在跑什么、跑到哪一步、花了多久、下载有没有进度——不用切回主窗口盯着看。

![任务进行中](docs/screenshot.png)

**任务跑完时**：那一行向左划走、下面的行顶上来，角上弹出提示条（灰条是子任务，2.6 秒自己走；红条是会话，点一下跳到该会话）。

![完成动效](docs/demo-real5.gif)

<details>
<summary>其它状态</summary>

| 空闲 | 收起 | 贴边把手 | 完成提示 |
|---|---|---|---|
| ![空闲](docs/screenshot-idle.png) | ![收起](docs/screenshot-collapsed.png) | ![贴边](docs/screenshot-docked.png) | ![提示](docs/screenshot-toast.png) |

</details>

## 它显示什么

- **每个正在跑的任务一行**：状态方块、标题、已用时长，第二行是当前阶段（`工具 · write`）、轮次/步数、
  输出 token、上下文占用百分比。
- **真进度条**：会话按上下文窗口占用率画；下载任务从后台命令的真实输出里解析
  `45%` 或 `28.0 MB / 45.0 MB` 画；跑完/出错是整条绿/红；确实没有分母的才用滑动光带——不编造百分比。
- **完成提示**：有任务跑完时，面板角上弹出一条黑色提示条（红底白字计数），点一下直接跳到那个会话。
- **子任务开关**：计数行右边的「子」按钮，关掉后只留顶层会话，子代理和后台命令都收起来。
- 子代理、后台命令（`pwsh` 等）、工作流都会作为独立行出现。

## 在窗上直接操作

v1.0 起，悬浮窗不只能看，还能**直接回答 DSH**。

### 批准 / 拒绝

模型要动你没授权的工具时，那一行右侧会冒出「拒绝 / 批准」两个按钮。
点「批准」= 授权这一次（`allowed-once`），点「拒绝」= 拒绝（`rejected`）。

和 DSH 界面里自己那个弹窗是**谁先到用谁**：你在哪边点都行，点完两边都会收起。

### 回答提问

DSH 用 `ask_user_question` 问你问题时，问题原文和选项会直接画在窗上：

![窗上回答提问](docs/hud-question-vertical.png)

- 每个选项**独占一行**，整栏宽度，点一下就是选中；
- 选项文字太长会**自动折行**，按钮高度跟着长高，不会把字挤没；
- 多选、一次问好几个问题都支持；没有选项、只能打字的提问不画按钮（交回 DSH 界面自己处理）。

> 窗上点完，DSH 界面里那个弹窗也会一起消失——两条通道都结算了。

## 安装

需要 **Python 3（带 tkinter）**——悬浮窗是用 Python 的 tkinter 画的，Host 侧只负责喂数据。
Windows 上官方 python.org 安装包默认带 tkinter；Microsoft Store 版通常也带。

```bash
# 1. 把仓库放到本地任意位置，例如
git clone https://github.com/174aa/dsh-task-hud.git

# 2. 在 DSH 里安装这个目录（设置 → 插件 → 安装本地包，或让 agent 调 plugin_manager install_bundle）
```

安装是 `link:` 方式，改工作区里的文件后，在插件页把开关关一次再开就生效。

> 只想用、不想构建：本插件没有任何构建步骤，`index.js` + `window.py` + `client.js` 就是全部代码。
> 也可以直接下载 [dsh-task-hud-1.0.0.zip](dsh-task-hud-1.0.0.zip) 解压后安装。

## 怎么用

- **拖动**：按住面板任意位置拖，位置会被记住。
- **贴边**：拖到屏幕任一边缘 26px 内松手就吸上去，缩成一条小把手；鼠标碰一下自动展开，移开约 0.7 秒缩回；
  双击面板任意位置 = 吸到最近那条边；从边上拖走就恢复悬浮。
- **收起**：右上角折角按钮，只留抬头和计数行。
- **完成提示**：不点就一直挂着，点一下才收起，同时把 DSH 窗口拉到前台并打开那个会话。
- **子任务**：计数行右侧「子」按钮（墨色=显示，浅灰=隐藏），右键菜单里也是同一个开关。

## 工作原理

```
DSH 事件 ──► Host 插件(index.js) ──► ~/.dsh/task-hud/state.json ──► window.py(tkinter 悬浮窗)
                    │                        ▲
                    └── 完成时写 jump.json ───┘
                                             └─► client.js（页面里）──► openSession(id)
```

- Host 只旁听事件（`session/event`、`agent/status`、`jobs.events`），不注册工具、不改 DSH 行为；
  快照写 JSON，窗口每 0.4 秒读一次。
- 两边靠心跳互保：窗口每秒写 `window-heartbeat`，DSH 关掉后 Host 心跳停 9 秒，窗口自己退出；
  反过来窗口被关掉时 Host 会按 pid + 心跳重新拉起。
- 下载进度靠 `jobs.readAt()` 增量读输出尾部（不推进模型游标），从文本里解析百分比。

## 开发

```bash
node test/fake-host.mjs      # 用假 ctx 跑一遍 Host 半边，检查生成的 state.json
node --check index.js        # 语法
node --check client.js
python -m py_compile window.py
```

目录：

```
index.js          Host 半边：收集事件、写快照、拉起/守护窗口、跳转路由
window.py         悬浮窗本体：单块 Canvas 全手绘（纸面/横梁/进度条/提示条）
client.js         页面里的一小段脚本：轮询跳转信箱，调 openSession
test/fake-host.mjs  假 ctx 自测
docs/DETAIL.md    面向使用者的详细说明（中文）
```

## 已知限制

- 只在 **Windows** 上验证过（用了 DWM 圆角、`PrintWindow` 那套窗口 API）。
- 没有 tkinter 的 Python 不会弹窗；Host 会静默跳过，并在 `~/.dsh/task-hud/window.log` 留痕。
- 「点提示条跳转」依赖桌面应用里的页面；纯浏览器打开的 Web GUI 不会被它拉着跳。
- 提问只能回答**带选项**的问题；只能打字的自由输入仍需回 DSH 界面。
- 出问题先看 `~/.dsh/task-hud/act.log`——提问/审批的每一步都记在那里。

## English

A small always-on-top HUD for DeepSeek Harness. It watches DSH events on the host side, writes a JSON
snapshot, and a tiny Python/tkinter window renders it — so you can keep an eye on what the agent is doing
without switching back to the app.

Highlights: real progress bars (context pressure, download percentage parsed from command output),
completion toasts that jump to the finished session, dock-to-screen-edge with hover expand, and a
hide-subtasks switch. Windows + Python 3 with tkinter. No build step.

## License

MIT
