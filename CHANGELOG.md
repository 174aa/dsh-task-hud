# Changelog

## 1.0.0 — 2026-12-09

这一版把悬浮窗从「只能看」变成「能直接操作」，并修掉了三个长期存在的问题。
下面每一条都写清**症状 → 根因 → 改法**，方便以后遇到同类问题时对照。

### 新功能

#### 1. 在悬浮窗上直接回答 DSH 的提问（`ask_user_question`）

**之前**：DSH 用 `ask_user_question` 问用户问题时，悬浮窗完全不显示，必须切回 DSH 窗口才能回答。

**现在**：问题原文和选项直接画在窗上，点一下就回答，DSH 会收到答案。

- 选项**竖排**，每行一个，按钮统一占满整栏宽度；
- 标签文字过长时**自动折行**（中文按字符折、英文不劈词），按钮高度跟着行数长高；
- 问句本身也支持折行，不再截断；
- 多选、多问题批次都处理了：窗只答有选项的那条，其余补空 `selected`
  （DSH 要求批次里每条问题各出现一次）；没有选项、只能打字的提问不画按钮，交还 DSH 自己的界面。

实现走 DSH 公开的 `user-questions/request` 瀑布，回答经 `answer/<questionId>.json`
文件边界传回 Host，再由 Host 交给 DSH。

#### 2. 提问/审批会关掉 DSH 界面上的弹窗

**之前**：在悬浮窗上点了，功能确实生效（工具真的执行了），但 **DSH 界面里的那个弹窗不消失**，
一直挂在那儿等。

**根因**：DSH 的弹窗有两套等待机制——Host 进程内的瀑布、以及网关转发给浏览器的远端事件。
原来的代码只 resolve 了前者，桌面端那个弹窗没人通知它结束。

**改法**：在 resolve 之后，再把网关 `typertGateway.pendingRemoteEvents` 里对应的
远端事件也结算掉。网关的 `settleRemoteEvent` 内部会给每个已投递的客户端推一个
`{type:'cancel'}` 帧，客户端收到后中止本地等待，弹窗随之关闭。

关键点：**要把所有匹配的 pending 全部结算**，不能只结第一条。网关里可能同时挂着多条
（界面那条连着浏览器客户端、别的可能已断开），只结一条会留下界面那张永远不消失的弹窗。

### 修复

#### 3. 批准/拒绝按钮点了没反应

**症状**：按钮画出来了、能变色、能响应悬停，但点下去毫无反应；「批准」和「拒绝」都是。

**根因**：Tkinter 里 `<Button-1>` 和 `<ButtonPress-1>` 是**同一个事件**。原来的绑定是：

```python
cv.bind("<Button-1>", on_click)                                  # 真正的点击处理
cv.bind("<ButtonPress-1>", lambda e: self._btn_press(cv, True))  # 视觉下沉反馈，没有 add="+"
```

第二条覆盖了第一条，点击处理从不执行。

**改法**：`<ButtonPress-1>` / `<ButtonRelease-1>` 都加 `add="+"`。

> 这个 bug 之前一直没被发现，是因为测试直接调用 `_answer_question()` / `_answer_approval()`，
> 绕过了按钮事件本身。现在补了用 `event_generate` 走真实事件链的回归用例。

#### 4. 审批桥根本装不上

**症状**：诊断文件 `approval-bridge.json` 一直写着 `{"installed": false, "reason": "no-approval-service"}`。

**根因**：旧实现给 `@deepseek-ai/dsh-user-approval` 的**私有方法** `decide()` 打 monkey-patch，
但那个服务的 `init` 要等 `systemPrompt` 才就绪，插件 apply 那一刻它的 fiber 还没 ACTIVE，
`ctx.get('approval')` 严格模式直接返回 `undefined`。

**改法**：改用 DSH 公开的瀑布扩展点 `approval/request`，它由审批服务在派发时调用，
参数就是整条 `ApprovalRequest`，跟服务实例在没在、装没装好都无关。

#### 5. `Promise.race` 让窗上的回答被丢弃

**症状**：即使用上面两条修好了，窗上点了仍然可能没反应。

**根因**：`Promise.race([native(), record.promise])` —— 原生那一路在「没有应答者」
「客户端断开」时会 **reject**，race 立刻以失败结束，窗上那次回答永远没机会被用上。

**改法**：换成 `raceAnswer()`，原生失败**不算定局**，只记录错误并继续等窗上的回答；
两路都失败才抛原生错误。

#### 6. 副屏上字体发虚、卡片被缩小

**症状**：拖到副屏（96dpi）后，404px 的卡片被压成 323px，字发虚。

**根因**：原来用 `SetProcessDpiAwareness(1)`（系统级），进程只知道主屏的 DPI，
窗口移到另一块屏时 DWM 把整块窗当位图按比例缩放。

**改法**：
- 改成 **per-monitor v2** DPI 感知（`SetProcessDpiAwarenessContext(-4)`），在每块屏上都按真实像素渲染；
- 字号从「点」改成「**像素**」（Tk 里负值字号即像素），换到哪块屏都不再经过位图缩放。

像素字号是**精确等价**的，不是估算：按行高、ascent、字串宽度三项一起比对，
每个字形都找到与原点值完全相等的像素值（`pt7→-12px`、`pt8→-13px`、`pt10→-17px`、`pt13→-22px`）。

#### 7. 任务标题改用 DSH 会话名

**之前**：标题取首条用户消息截 80 字，并行开几个会话时窗上全是「查看插件…」「帮我改…」，
一眼分不清谁是谁。

**现在**：直接用 DSH 给会话起的名字（就是你左栏看到的那行标题）。先直接折会话日志里的
`session/title` 事件（last-wins，和 DSH 自己的 `foldSessionTitle` 同一套），
拿不到再退到 `sessionTitle` 服务的快照，都没有才用首句——首句会退到副标题位置。

### 诊断

新增 `~/.dsh/task-hud/act.log`，记录提问/审批的每一步（收到请求 → 挂到会话行 →
写文件 → resolve → 网关结算）。以后再出现「点了没反应」，这个文件能直接指出断在哪一环。

窗口侧 `window.log` 也加了 `window-start pid=... ver=1.0` 和每次点击的记录。

### 测试

| 测试 | 覆盖 |
|---|---|
| `python _test_approval.py` | 窗侧审批与多屏逻辑，19 项 |
| `python _test_question.py` | 窗侧提问绘制、折行、真点击，31 项 |
| `python test_font_px.py` | 点数字号与像素字号等价（行高/ascent/字宽三项） |
| `node test/fake-host.mjs` | Host 快照生成 |
| `node test/approval-e2e.mjs` | 审批端到端，含「原生 reject 时窗上回答仍生效」回归 |
| `node test/question-e2e.mjs` | 提问端到端，含多问题批次、无选项提问 |
| `node test/title-e2e.mjs` | 会话名优先、首句兜底 |

> Windows 上 `node test/fake-host.mjs` 若因临时目录不可写失败，用 `node test/run-here.mjs` 代替。
