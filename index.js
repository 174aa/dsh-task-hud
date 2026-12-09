/**
 * dsh-task-hud — Host 半边。
 *
 * 只做四件事：
 *   1. 收集：会话事件（turn/step/tool/usage）、agent 状态、后台任务（ctx.jobs）、子代理会话。
 *   2. 落盘：把当前快照写进 ~/.dsh/task-hud/state.json（有变化才写，原子替换）。
 *   3. 拉窗：有任务在跑时拉起 Python + tkinter 悬浮窗（无边框/置顶），幂等，带 pid + 心跳。
 *   4. 活着：每 1.5 秒 touch 一次 host-heartbeat，窗那头据此判断 DSH 是否还开着。
 *
 * 为什么是「Host 写 JSON + Python 轮询」而不是让窗直接调 Host API：
 * 窗是另一个进程，Host 的 Cordis 服务到不了那边；一个 JSON 文件是最小、最稳的边界，
 * 也方便出问题时直接 `cat` 出来看（see-now 的窗用同一套做法，本机验证过）。
 *
 * 这个插件不注册任何工具、不碰会话内容、不改 DSH 行为，只旁听。
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'dsh-task-hud';

// 两个都是核心服务：sessions 用来拿会话对象（读日志、算上下文），agents 用来判断 agent 是否还活着。
export const inject = ['sessions', 'agents'];

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'window.py');

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const DIR = process.env.DSH_TASK_HUD_DIR || join(DSH_HOME, 'task-hud');
const STATE_FILE = join(DIR, 'state.json');
const HOST_HB = join(DIR, 'host-heartbeat');
const WINDOW_PID = join(DIR, 'window.pid');
const WINDOW_HB = join(DIR, 'window-heartbeat');
const DISMISSED = join(DIR, 'dismissed');
const WINDOW_LOG = join(DIR, 'window.log');
/** 悬浮窗点击完成提示条后写这里，客户端插件读它来切到对应会话。 */
const JUMP_FILE = join(DIR, 'jump.json');
/** 客户端插件每次轮询都会刷新它的时间戳，用来确认「客户端那一半真的活了」。 */
const JUMP_HIT = join(DIR, 'jump-hit');
/**
 * 悬浮窗点「批准 / 拒绝」时把决定写成一个小文件放在这里：
 *   decide/<approvalId>.json = { "id": "...", "decision": "allow" | "deny", "at": 1700000000000 }
 * Host 在主循环里把它们捡起来、替用户回答那次审批，然后删掉。
 * 仍然走「文件当边界」那一套：窗是独立进程，够不着 Host 的服务对象。
 */
const DECIDE_DIR = join(DIR, 'decide');
/**
 * 窗回答 `ask_user_question` 时写这里：
 *   answer/<questionId>.json = { "id": "...", "selected": ["选项 A"] }
 * 和 decide/ 一样是「文件当边界」，Host 主循环捡走、替用户回答，然后删掉。
 */
const ANSWER_DIR = join(DIR, 'answer');
/** 审批等了这么久还没有下文就当作过期（宿主重启/轮次已结束时常见）。 */
const APPROVAL_TTL_MS = 10 * 60_000;
/** 提问同理：超过这么久就撤掉窗上的按钮，交还给 DSH 自己的界面。 */
const QUESTION_TTL_MS = 10 * 60_000;

/** 任务结束后还留在窗上多久（给用户看到「完成」而不是一闪而过）。 */
const DONE_KEEP_MS = 8000;
/** 后台任务结束后留多久。 */
const JOB_KEEP_MS = 6000;
/** 多久没动静的会话记录可以清掉。 */
const REC_TTL_MS = 90_000;
/** 窗写心跳的间隔（秒）与判死阈值：窗 1s 一拍，6s 足够容忍一次 GC。 */
const WINDOW_HB_STALE_SEC = 6;
/** 拉窗失败后的重试冷却。 */
const SPAWN_COOLDOWN_MS = 15_000;
/** 调试用：置 1 时只写快照、不拉窗。 */
const NO_WINDOW = process.env.DSH_TASK_HUD_NO_WINDOW === '1';
/** 调试用：置 1 时把读输出尾巴的细节写进 tail-debug.log。 */
const DEBUG = process.env.DSH_TASK_HUD_DEBUG === '1';

export function apply(ctx, config = {}) {
  try { mkdirSync(DIR, { recursive: true }); } catch { /* 建不了目录，后面写盘会失败，但不该拖垮宿主 */ }

  // 每次插件激活都重新武装：用户在上一轮里点掉过窗，重启 DSH 后应该还能再看到。
  try { unlinkSync(DISMISSED); } catch { /* 本来就没有 */ }

  const recs = new Map();   // sessionId -> 会话记录
  const jobs = new Map();   // jobId -> 后台任务快照
  /** approvalId -> 待回答的审批。窗上画按钮，按钮的决定从 decide/ 目录传回来。 */
  const approvals = new Map();
  /**
   * questionId -> 待回答的 `ask_user_question`。和审批同一套路：
   * 窗上画出选项，选中的从 answer/ 目录传回来。
   */
  const questions = new Map();
  let approvalBridge = null;
  let questionBridge = null;
  try { mkdirSync(DECIDE_DIR, { recursive: true }); } catch { /* 建不了目录，审批按钮会失效，但别拖垮宿主 */ }
  try { mkdirSync(ANSWER_DIR, { recursive: true }); } catch { /* 同上：提问按钮会失效 */ }

  let lastText = '';
  let lastWriteAt = 0;
  let lastSpawnAt = 0;
  let lastRunning = 0;
  let spawning = false;
  let disposed = false;

  const log = (...args) => {
    try { console.log('[task-hud]', ...args); } catch { /* ignore */ }
  };
  const fail = (e) => {
    try { console.error('[task-hud]', e?.stack || e); } catch { /* ignore */ }
  };

  const safe = (fn, fallback = undefined) => {
    try { return fn(); } catch { return fallback; }
  };

  /**
   * 把「HUD 这边做了什么」写进 act.log。
   *
   * 窗是另一个进程、Host 的控制台用户看不到，出问题时唯一能查的就是落盘的文件。
   * 审批/提问这种「点了没反应」的问题，光看 state.json 分不清是没收到、没认出、
   * 还是认出了但答错地方，所以每一步都留一行。
   */
  function act(event, detail) {
    try {
      const line = JSON.stringify({ t: Date.now(), event, ...detail }) + '\n';
      appendFileSync(join(DIR, 'act.log'), line);
    } catch { /* 记不了就算了，别影响主流程 */ }
  }

  // ── 会话记录 ────────────────────────────────────────────────────────────────

  /** 一条消息里的可见文字（用户消息 / 助手消息）。 */
  function messageText(msg) {
    try {
      const content = msg?.content;
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      const parts = [];
      for (const block of content) {
        if (typeof block === 'string') parts.push(block);
        else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    } catch {
      return '';
    }
  }

  const shortId = (id) => String(id ?? '').replace(/^session-/, '').slice(0, 6);

  /**
   * 取 DSH 自己给这个会话起的名字（就是你左栏 / 会话列表里看到的那行标题）。
   *
   * 两条路，先走不依赖服务的：
   *   1. 直接从会话日志里折 `session/title` 事件（和 DSH 自己 foldSessionTitle 同一套），
   *      只看最后一条，last-wins。这条不需要 sessionTitle 服务已经 ACTIVE —— 插件 apply
   *      那一刻它可能还没上线（同类服务的 init 在等 systemPrompt）。
   *   2. 退一步读 sessionTitle 服务的快照（等它上线后拿到的是清洗过的版本）。
   * 两条都空就返回 ''，调用方保留首句兜底。
   */
  function sessionTitleName(session) {
    const fold = safe(() => {
      const events = session?.snapshotEvents?.();
      if (!Array.isArray(events)) return null;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type === 'session/title') {
          const text = events[i]?.data?.title;
          if (typeof text === 'string' && text.trim()) return oneLine(text, 120);
        }
      }
      return null;
    }, null);
    if (fold) return fold;
    const svc = safe(() => ctx.get('sessionTitle'), null);
    if (svc?.get) {
      const snap = safe(() => svc.get(session), null);
      const text = snap && typeof snap.title === 'string' ? snap.title : '';
      if (text.trim()) return oneLine(text, 120);
    }
    return '';
  }

  /** 用 DSH 的会话名覆盖掉「首句当标题」，并且每次事件都刷一遍（标题会被重新生成）。 */
  function syncTitle(rec, session) {
    if (!session) return;
    const name = sessionTitleName(session);
    if (name) rec.dshTitle = name;
  }

  /** 压成一行并按字符数截断（任务标签里常有换行/大段命令）。 */
  function oneLine(value, limit) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  }

  /** 有些 user/message 其实是注入的上下文通知（审批策略、时间、目录之类），拿来当标题只会是一屏噪声。 */
  const NOISE_TITLE = /^(the (user|system) changed|the approval policy|approval prompts|time sampled|browser time zone|current working directory|current dsh file policy|\[compressed conversation section\])/i;

  /** 后台任务的 label 就是那条命令，常以 `$x = "..."` 这类赋值起手，读起来全是噪声。 */
  // 赋值的尾巴必须落在分隔符或行尾上，否则非贪婪的 [^;|&]*? 会只吃掉一个字符，
  // 把 `Get-Content ...` 削成 `et-Content ...`。
  const ASSIGN_HEAD = /^\s*\$(?:[\w:]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^;|&]*?)(?:\s*[;|&]|\s*$)/;

  function jobTitle(label, kind) {
    let text = oneLine(label, 120);
    for (let i = 0; i < 3; i += 1) {
      const m = ASSIGN_HEAD.exec(text);
      if (!m) break;
      text = text.slice(m[0].length).trim();
    }
    text = text.replace(/^[;&|]+/, '').replace(/^["'`]+/, '').trim();
    if (!text) text = oneLine(label, 60);
    if (!text) return (kind ? kind + ' 命令' : '后台命令');
    return oneLine(text, 80);
  }

  function usageOut(usage) {
    const out = Number(usage?.outputTokens);
    return Number.isFinite(out) ? out : 0;
  }

  // ── 从输出里认进度 ──────────────────────────────────────────────────────────
  // 后台任务的 JobView.progress 通常是空的（shell 命令不会自己报进度），但输出里有：
  //   curl/wget 的 `  45 45% ...`、`12.3M/45.6M`、pip 的 `Downloading ... 45%|...`。
  // 所以每隔一会儿读一次输出环的尾部（readAt 不动模型游标），从最后几 KB 里抠百分比。

  const UNIT = { b: 1, kb: 1024, kib: 1024, mb: 1024 ** 2, mib: 1024 ** 2, gb: 1024 ** 3, gib: 1024 ** 3, tb: 1024 ** 4, tib: 1024 ** 4 };

  function bytesOf(numText, unitText) {
    const unit = UNIT[String(unitText || '').toLowerCase()];
    const num = Number(String(numText).replace(',', '.'));
    return Number.isFinite(num) && unit ? num * unit : NaN;
  }

  function fmtSize(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n.toFixed(0) + ' B';
    if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' MB';
    return (n / 1024 ** 3).toFixed(2) + ' GB';
  }

  /**
   * 从一段输出尾部猜进度。按「可信度」依次尝试，**都取最后一次出现**（尾巴里
   * 累积的是整段历史，只看第一条会一直停在开始时的百分比）：
   *   1. `a/b` 的字节比例（huggingface、pip 这类）——能同时拿到百分比和大小；
   *   2. curl 的进度表（` 10 60.00M  10  6.20M ...`，百分比是第二列且不带 % 号）；
   *   3. 任何形如 `42%` 的百分比（wget、pip、hf、自己写的脚本都覆盖）。
   */
  function tailProgress(text) {
    // 进度条常常只用 \r 回车不换行（curl/wget 都是），先统一成换行再按行找。
    const tail = String(text || '').replace(/\r/g, '\n').slice(-6000);
    if (!tail) return null;
    let pct = null;
    let size = '';

    const ratios = [...tail.matchAll(/(\d+(?:[.,]\d+)?)\s*([KMGT]i?B)\s*\/\s*(\d+(?:[.,]\d+)?)\s*([KMGT]i?B)/gi)];
    if (ratios.length) {
      const m = ratios[ratios.length - 1];
      const got = bytesOf(m[1], m[2]);
      const all = bytesOf(m[3], m[4]);
      if (Number.isFinite(got) && Number.isFinite(all) && all > 0) {
        pct = Math.min(100, (got / all) * 100);
        size = fmtSize(got) + ' / ' + fmtSize(all);
      }
    }

    if (pct == null) {
      // curl：`  6 60.00M   6  4.13M   0  ...`，第一列和第二列是同一个百分比
      const meters = [...tail.matchAll(/^\s*(\d{1,3})\s+(\d+(?:\.\d+)?)\s*([KMG])\s+\1\s+(\d+(?:\.\d+)?)\s*([KMG])\s/gm)];
      if (meters.length) {
        const m = meters[meters.length - 1];
        const p = Number(m[1]);
        const all = bytesOf(m[2], m[3] + 'b');
        const got = bytesOf(m[4], m[5] + 'b');
        if (Number.isFinite(p) && p <= 100) {
          pct = p;
          if (Number.isFinite(got) && Number.isFinite(all) && all > 0) {
            size = fmtSize(got) + ' / ' + fmtSize(all);
          }
        }
      }
    }

    if (pct == null) {
      const hits = [...tail.matchAll(/(\d{1,3}(?:[.,]\d+)?)\s*%/g)];
      if (hits.length) pct = Number(hits[hits.length - 1][1].replace(',', '.'));
    }
    if (pct == null || !Number.isFinite(pct)) return null;
    return { pct: Math.max(0, Math.min(100, pct)), size };
  }

  function reasonText(reason) {
    switch (reason?.kind) {
      case 'completed': return '完成';
      case 'aborted': return '已中止';
      case 'error': return '出错';
      case 'max-tokens': return '超长截断';
      case 'blocked': return '阻塞';
      case 'interrupted': return '已中断';
      case 'forked': return '已分叉';
      default: return '结束';
    }
  }

  /** 第一次见到某个会话时，从它已有的日志里补齐标题 / 轮次 / 输出量 / 当前阶段（不改运行状态）。 */
  function hydrate(rec, session) {
    const events = safe(() => session?.snapshotEvents?.() ?? [], []) || [];
    for (const ev of events) {
      const data = ev?.data ?? {};
      if (ev?.type === 'user/message' && !rec.title) {
        const text = messageText(data);
        if (text && !NOISE_TITLE.test(text)) rec.title = oneLine(text, 80);
      } else if (ev?.type === 'turn/start') {
        rec.turn = Number(data.turn) || rec.turn;
        rec.startedAt = Number(ev.time) || null;
      } else if (ev?.type === 'step/start') {
        rec.step = Number(data.step) || rec.step;
      } else if (ev?.type === 'tool/call') {
        rec.stage = '工具 · ' + String(data.name ?? '?');
      } else if (ev?.type === 'assistant/message') {
        rec.tokensOut += usageOut(data.usage);
      } else if (ev?.type === 'turn/end') {
        rec.lastEnd = ev.time ?? null;
        rec.stage = reasonText(data.reason);
      } else if (ev?.type === 'approval/asked') {
        // 插件是任务跑到一半时装上的：补看历史时只认「问了还没答」的那一条。
        if (data?.id && !rec.approval) rec.approval = approvalOf(data, ev.time);
      } else if (ev?.type === 'approval/decided') {
        if (!data?.id || rec.approval?.id === data.id) rec.approval = null;
      }
    }
    if (!rec.title && rec.kind === 'sub') rec.title = '子代理 ' + shortId(rec.id);
    syncTitle(rec, session);
  }

  const sessionIdOf = (session) => String(session?.id ?? session?.header?.id ?? '');

  function newRec(id, session) {
    const header = safe(() => session?.header, null) || {};
    const rec = {
      id,
      kind: header.origin === 'subagent' ? 'sub' : 'session',
      parentId: header.parentSession ? String(header.parentSession) : null,
      title: '',
      /** DSH 自己的会话名（session/title）。有它就不用 title 那句首句。 */
      dshTitle: '',
      /** 当前这一次待回答的审批：{ id, toolName, summary, at }；没有就是 null。 */
      approval: null,
      /** 当前这一次待回答的提问：{ id, question, header, options, multiSelect, at }。 */
      question: null,
      status: 'idle',
      turn: 0,
      step: 0,
      stage: '',
      tools: new Set(),
      startedAt: null,
      finishedAt: null,
      tokensOut: 0,
      lastEnd: null,
      ctxUsed: null,
      ctxWindow: null,
      ctxPct: null,
      lastCtxAt: 0,
      lastEventAt: Date.now(),
      doneKind: null,
    };
    if (session) hydrate(rec, session);
    return rec;
  }

  /** 读快照时判 TTL 用，顺便把过期的审批清掉。 */
  function approvalOf(data, at) {
    const id = String(data?.id ?? '');
    if (!id) return null;
    const toolName = String(data?.toolName ?? '');
    const reason = String(data?.reason ?? '');
    return {
      id,
      toolName,
      summary: oneLine(reason || toolName || '工具调用', 64),
      at: Number(at) || Date.now(),
    };
  }

  function ensure(session) {
    const id = sessionIdOf(session);
    if (!id) return null;
    let rec = recs.get(id);
    if (!rec) {
      rec = newRec(id, session);
      recs.set(id, rec);
    } else if (session && !rec.title) {
      try { hydrate(rec, session); } catch { /* 已有记录的补全失败无所谓 */ }
    }
    return rec;
  }

  function onSessionEvent(session, event) {
    try {
      const rec = ensure(session);
      if (!rec) return;
      const data = event?.data ?? {};
      const t = event?.type;
      const at = Number(event?.time) || Date.now();
      rec.lastEventAt = Date.now();
      syncTitle(rec, session);

      switch (t) {
        case 'turn/start':
          rec.turn = Number(data.turn) || rec.turn;
          rec.step = 0;
          rec.status = 'running';
          rec.doneKind = null;
          rec.finishedAt = null;
          rec.startedAt = at;
          rec.stage = '思考中';
          rec.tools.clear();
          break;
        case 'step/start':
          rec.step = Number(data.step) || rec.step;
          if (rec.tools.size === 0) rec.stage = '思考中';
          rec.status = 'running';
          if (!rec.startedAt) rec.startedAt = at;
          break;
        case 'tool/call': {
          const callId = String(data.callId ?? '');
          if (callId) rec.tools.add(callId);
          rec.stage = '工具 · ' + String(data.name ?? '?');
          rec.status = 'running';
          if (!rec.startedAt) rec.startedAt = at;
          break;
        }
        case 'tool/result': {
          const callId = String(data.message?.toolCallId ?? data.callId ?? '');
          if (callId) rec.tools.delete(callId);
          if (rec.tools.size === 0) rec.stage = '整理结果';
          break;
        }
        case 'assistant/message':
          rec.tokensOut += usageOut(data.usage);
          rec.stage = '输出';
          break;
        case 'turn/end':
          rec.status = 'idle';
          rec.finishedAt = at;
          rec.stage = reasonText(data.reason);
          rec.doneKind = data.reason?.kind === 'error' ? 'error'
            : data.reason?.kind === 'aborted' || data.reason?.kind === 'interrupted' ? 'aborted'
              : 'done';
          rec.tools.clear();
          // 轮次结束就没人能回答这批审批了，直接作废（DSH 那边会自己收尾）
          rec.approval = null;
          break;
        case 'user/message': {
          const text = messageText(data);
          if (!rec.title && text && !NOISE_TITLE.test(text)) rec.title = oneLine(text, 80);
          rec.status = 'running';
          if (!rec.startedAt) rec.startedAt = at;
          rec.stage = rec.stage || '准备中';
          break;
        }
        // 审批：一轮里模型要动你没授权的工具，DSH 会挂起问一次。
        // 窗那边画成两个按钮，回答从 DECIDE_DIR 传回来（见 drainDecisions）。
        case 'approval/asked':
          if (data?.id) {
            createApprovalRecord(rec.id, data, at);
            rec.approval = approvalOf(data, at);
            rec.stage = '等你批准 · ' + (rec.approval.toolName || '工具');
            rec.status = 'running';
            if (!rec.startedAt) rec.startedAt = at;
          }
          break;
        case 'approval/decided':
          if (!data?.id || rec.approval?.id === data.id) rec.approval = null;
          break;
        default:
          break;
      }
    } catch (e) {
      fail(e);
    }
  }

  function onAgentStatus(payload) {
    try {
      const id = String(payload?.agent?.id ?? '');
      if (!id) return;
      const session = safe(() => ctx.sessions.get(id), null);
      const rec = session ? ensure(session) : recs.get(id) || (() => {
        const fresh = newRec(id, null);
        recs.set(id, fresh);
        return fresh;
      })();
      if (payload.status === 'running') {
        rec.status = 'running';
        rec.doneKind = null;
        rec.finishedAt = null;
        if (!rec.startedAt) rec.startedAt = Date.now();
      } else {
        rec.status = 'idle';
        if (!rec.finishedAt) rec.finishedAt = Date.now();
        if (!rec.stage) rec.stage = '完成';
      }
    } catch (e) {
      fail(e);
    }
  }

  // ── 审批（批准 / 拒绝） ─────────────────────────────────────────────────────
  //
  // 以前这个窗是纯只读的：审批照旧弹在 DSH 自己的界面里，窗上什么都不显示。
  // 现在窗上直接给两粒按钮，回答靠三层：
  //   1. 补丁 `approval.decide()`：`request()` 先 append `approval/asked`（同步可见），
  //      再调 decide()。我们在 decide() 里把「原生答案」和「窗给的答案」赛跑，
  //      谁先到用谁 —— 所以哪怕 DSH 的审批对话框还开着、没人点，窗这边一点就生效。
  //   2. 网关兜底：如果本机有 Remote / Web 客户端在等这个审批，把它那条
  //      pendingRemoteEvent 一起结掉，省掉用户在两处各点一次。
  //   3. 兜底都没有也无所谓：第 1 条自己就够。

  function createApprovalRecord(sessionId, data, at) {
    const id = String(data?.id ?? '');
    if (!id) return null;
    const completion = Promise.withResolvers();
    const record = {
      id,
      sessionId,
      toolName: String(data?.toolName ?? ''),
      callId: String(data?.callId ?? ''),
      at,
      state: 'pending',
      outcome: null,
      promise: completion.promise,
      resolve: completion.resolve,
    };
    approvals.set(id, record);
    return record;
  }

  function finishApproval(record, outcome) {
    if (!record || record.state !== 'pending') return;
    record.state = 'decided';
    record.outcome = outcome;
    approvals.delete(record.id);
    const rec = recs.get(record.sessionId);
    if (rec?.approval?.id === record.id) rec.approval = null;
  }

  /** 在决定里找出这条请求对应的待回答记录（按 session + 工具名 + callId 认）。 */
  function findApprovalRecord(req, session) {
    const sessionId = String(
      req?.agent?.session?.id ?? req?.agent?.id ?? session?.id ?? '',
    );
    const toolName = String(req?.toolName ?? '');
    const callId = String(req?.callId ?? '');
    for (const record of approvals.values()) {
      if (record.state !== 'pending') continue;
      if (sessionId && record.sessionId && record.sessionId !== sessionId) continue;
      if (toolName && record.toolName && record.toolName !== toolName) continue;
      if (callId && record.callId && record.callId !== callId) continue;
      return record;
    }
    return null;
  }

  /** 顺手把网关那条 pendingRemoteEvent 也结掉（有的话）。 */
  function settleGatewayApproval(record, outcome) {
    const gateway = safe(() => ctx.get('typertGateway'), null);
    const pendingMap = gateway?.pendingRemoteEvents;
    if (!pendingMap || typeof pendingMap.values !== 'function') {
      act('gateway-settle', { id: record.id, found: false, why: 'no-pending-map' });
      return false;
    }
    const seen = [];
    const targets = [];
    try {
      for (const pending of pendingMap.values()) {
        const frame = pending?.frame;
        if (!frame) continue;
        seen.push({
          event: frame.event,
          agentId: String(frame.agentId ?? ''),
          tool: frame.request?.toolName ?? null,
          call: frame.request?.callId ?? null,
          deliveries: pending.deliveries?.size ?? 0,
        });
        if (frame.event !== 'approval/request') continue;
        // agentId 是 Agent 身份，sessionId 是会话身份：两者不一定相等，
        // 所以既要认 agentId 也要认工具名 + callId。
        const sameAgent = String(frame.agentId ?? '') === record.sessionId;
        const request = frame.request && typeof frame.request === 'object' ? frame.request : {};
        const sameTool = !record.toolName || request.toolName === undefined
          || request.toolName === record.toolName;
        const sameCall = !record.callId || request.callId === undefined
          || request.callId === record.callId;
        if (sameAgent || (sameTool && sameCall && request.callId !== undefined)) {
          targets.push(pending);
        }
      }
    } catch (e) {
      act('gateway-settle', { id: record.id, found: false, why: 'scan-error', error: String(e) });
      return false;
    }
    if (!targets.length) {
      act('gateway-settle', { id: record.id, found: false, seen, session: record.sessionId });
      return false;
    }
    // 全部结算：同一条审批可能挂着不止一条 pending，只结一条会让界面那张
    // 永远等着的弹窗留在原地（点了同意它也不消失）。
    const wire = { kind: 'result', value: outcome };
    const results = [];
    for (const target of targets) {
      const deliveries = target.deliveries?.size ?? 0;
      try {
        if (typeof gateway.settleRemoteEvent === 'function') gateway.settleRemoteEvent(target, wire);
        else if (typeof target.source?.resolve === 'function') target.source.resolve(wire);
        else { results.push({ deliveries, ok: false, why: 'no-settle-api' }); continue; }
        results.push({ deliveries, ok: true });
      } catch (e) {
        results.push({ deliveries, ok: false, error: String(e) });
      }
    }
    const anyOk = results.some(r => r.ok);
    act('gateway-settle', { id: record.id, found: true, count: targets.length, results });
    return anyOk;
  }

  /** 回答一条审批：outcome 是 DSH 的词表 allowed-once / rejected。 */
  function resolveApproval(id, decision) {
    const record = approvals.get(String(id));
    if (!record || record.state !== 'pending') return { ok: false, reason: 'unknown' };
    const outcome = decision === 'allow' ? 'allowed-once' : 'rejected';
    finishApproval(record, outcome);
    settleGatewayApproval(record, outcome);
    // 桥没装上时 record.promise 没人 await，从窗上点的决定就得直接走网关通道，
    // 否则点了等于没点（这就是「批准/拒绝失效」的那一半原因）。
    if (!approvalBridge) {
      const done = fallbackAnswer(record, outcome);
      log(`审批 ${id} -> ${outcome}（桥未装，${done ? '已走网关' : '无人应答'}）`);
      return { ok: true, id: record.id, outcome, bridged: false };
    }
    try { record.resolve(outcome); } catch { /* 原生答案已经先到，无所谓 */ }
    log(`审批 ${id} -> ${outcome}`);
    return { ok: true, id: record.id, outcome };
  }

  /** 把窗上的回答接进 DSH 的审批流程。
   *
   *  以前是给审批服务的私有 `decide()` 打 monkey-patch，结果装不上：那个服务的
   *  `init` 在等 systemPrompt，插件 apply 那一刻它的 fiber 还没 ACTIVE，`ctx.get`
   *  严格模式直接返回 undefined（诊断文件里的 `no-approval-service` 就是它）。
   *
   *  现在改用 DSH 公开的瀑布扩展点 `approval/request`：它由审批服务在派发时调用，
   *  参数就是整条 `ApprovalRequest`，跟服务实例本身在不在、装没装好都无关，
   *  所以不需要 `ctx.inject`、也不碰任何私有字段。`prepend: true` 让它排在
   *  DSH 自己的对话框前面，窗上一点就先拿到答案。
   */
  /**
   * 让「原生答案」与「窗上的回答」赛跑，但**只有真答案才算数**。
   *
   * 直接用 `Promise.race` 是错的：原生那一路可能是「没有应答者」「客户端断开」
   * 这类 reject，race 会立刻以失败结束，窗上好端端的回答就永远没机会用上 ——
   * 这正是「窗上点了等于没点」的根因。
   * 所以原生失败时把它记下来、让那一路永不「赢」，继续等窗；
   * 两边都失败才抛原生那个错误（它比我们自己编的更有信息量）。
   */
  function raceAnswer(nativeAnswer, hudPromise) {
    const native = Promise.resolve().then(nativeAnswer);
    let nativeError = null;
    const neverWin = new Promise(() => {});
    const nativeWins = native.then(
      (value) => value,
      (error) => {
        nativeError = error;
        return neverWin;      // 原生失败不算定局：交出「永不赢」的占位
      },
    );
    return Promise.race([nativeWins, hudPromise]).catch((error) => {
      throw nativeError !== null ? nativeError : error;
    });
  }

  function installApprovalBridge() {
    const noteBridge = (info) => {
      safe(() => writeFileSync(join(DIR, 'approval-bridge.json'),
        JSON.stringify({ ...info, at: Date.now() }, null, 2)));
    };
    // 重载时先摘掉上一份监听器，别让两个实例抢同一条审批
    uninstallApprovalBridge();
    let dispose = null;
    try {
      dispose = ctx.on('approval/request', (request, next) => {
        const native = typeof next === 'function' ? next : () => Promise.resolve('unavailable');
        let record = null;
        try { record = findApprovalRecord(request, request?.agent?.session); } catch { record = null; }
        if (!record) return native();
        // 原生答案（DSH 自己的对话框）与窗上的回答赛跑，谁先到用谁：
        // 用户在 DSH 界面里点了就照常走，点窗上的按钮也能立刻生效。
        // 原生那一路**失败不算定局**：没有应答者、客户端断开时会 reject，
        // 这时候必须继续等窗上的回答，否则窗上点了等于没点（这正是之前失效的原因）。
        return raceAnswer(native, record.promise).then(
          (outcome) => {
            if (record.state === 'pending') finishApproval(record, outcome);
            act('approval-resolved', { id: record.id, outcome });
            return outcome;
          },
          (error) => {
            if (record.state === 'pending') finishApproval(record, 'unavailable');
            act('approval-failed', { id: record.id, error: String(error && error.message || error) });
            throw error;
          },
        );
      }, { prepend: true, global: true });
      approvalBridge = { dispose };
      noteBridge({ installed: true, via: 'approval/request' });
    } catch (e) {
      noteBridge({ installed: false, reason: 'listen-failed', error: String(e && e.message || e) });
      fail(e);
    }
  }

  function uninstallApprovalBridge() {
    if (!approvalBridge) return;
    try {
      if (typeof approvalBridge.dispose === 'function') approvalBridge.dispose();
    } catch { /* ignore */ }
    approvalBridge = null;
  }

  /** 补丁装不上时的兜底：直接把答案交回给网关/审批服务，走它们自己的应答通道。 */
  function fallbackAnswer(record, outcome) {
    return settleGatewayApproval(record, outcome);
  }

  /**
   * 收窗那头写下的决定。窗不认识 Host 的服务，只能往 decide/ 里丢文件：
   *   decide/<approvalId>.json = { "id": "...", "decision": "allow" | "deny", "at": 时间 }
   * 处理完就把文件删掉；认不出来的半截文件（窗正写到一半）下一拍再读。
   */
  function drainDecisions() {
    let names = [];
    try { names = readdirSync(DECIDE_DIR); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = join(DECIDE_DIR, name);
      let body = null;
      try { body = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
      // 先删文件再回答：回答是异步的，文件留着会被下一拍再处理一遍。
      try { unlinkSync(file); } catch { /* ignore */ }
      if (!body || !body.id) continue;
      const res = resolveApproval(body.id, String(body.decision ?? ''));
      if (!res.ok) log(`丢弃一条过期审批决定：${body.id}`);
    }
  }

  // ── 提问（ask_user_question） ───────────────────────────────────────────────
  //
  // 和审批是同一套路，只是回答内容不是 allow/deny 而是「选中了哪些选项」：
  //   1. `user-questions/request` 是一条 Agent 作用域的瀑布。我们挂在它前面，
  //      把窗上的回答和 DSH 自己界面的回答赛跑，谁先到用谁。
  //   2. 窗不认识 Host 的服务，所以回答走 answer/<questionId>.json 这个文件边界。
  //   3. 一个问题可能带多个 question（DSH 允许 questions 数组），但窗一次只画
  //      第一条有选项的，回答时把其余问题原样带上（selected 空），DSH 的
  //      `answer()` 要求批次里每个问题各出现一次。

  /** 从 request 里挑出「值得放到窗上」的那几条问题：必须有选项，否则只能打字。 */
  function questionOf(request) {
    const items = Array.isArray(request?.questions) ? request.questions : [];
    return items.filter(item => item && typeof item.id === 'string'
      && Array.isArray(item.options) && item.options.length > 0);
  }

  function questionRowOf(request, at) {
    const items = questionOf(request);
    if (items.length === 0) return null;
    const first = items[0];
    const options = first.options
      .map(option => String(option?.label ?? ''))
      .filter(label => label)
      .slice(0, 6);
    if (options.length === 0) return null;
    return {
      id: String(first.id),
      question: oneLine(first.question, 120),
      header: first.header ? oneLine(first.header, 24) : '',
      options,
      multiSelect: first.multiSelect === true,
      askedCount: items.length,
      at,
    };
  }

  function createQuestionRecord(request, agent) {
    const items = questionOf(request);
    if (items.length === 0) return null;
    const id = String(items[0].id);
    const completion = Promise.withResolvers();
    const record = {
      id,
      agent: agent ?? request?.agent ?? null,
      sessionId: String(agent?.session?.id ?? request?.agent?.session?.id ?? ''),
      questions: Array.isArray(request?.questions) ? request.questions : items,
      itemCount: items.length,
      at: Date.now(),
      state: 'pending',
      answer: null,
      promise: completion.promise,
      resolve: completion.resolve,
      signal: request?.signal ?? null,
    };
    questions.set(id, record);
    // 挂到会话行上：快照里带出去，窗才知道该画哪些选项
    const row = questionRowOf(request, record.at);
    let rec = record.sessionId ? safe(() => recs.get(record.sessionId), null) : null;
    if (!rec && agent?.session) rec = safe(() => ensure(agent.session), null);
    if (rec && row) {
      rec.question = row;
      rec.status = 'running';
      if (!rec.startedAt) rec.startedAt = record.at;
      if (!rec.stage || rec.stage === '结束') rec.stage = '等你的回答';
      act('question-attached', { id, session: record.sessionId });
    } else {
      // 挂不上也要留痕：否则窗上什么都不画，根本查不出是哪一步断的
      act('question-unattached', { id, session: record.sessionId, hasRec: !!rec, hasRow: !!row });
    }
    return record;
  }

  /**
   * 把网关那侧挂着的提问也结掉。
   *
   * DSH 的界面走的是网关转发的「远端事件瀑布」：桌面上那个问题卡片在等
   * `user-questions/request` 那条远端事件的结局。我们只在 Host 进程内 resolve
   * 自己那条 promise 是不够的 —— 客户端那份还在原地等，卡片就一直不消失。
   * 所以这里再往网关递一次结果，把它一起收掉。
   */
  function settleGatewayQuestion(record, answer) {
    const gateway = safe(() => ctx.get('typertGateway'), null);
    const pendingMap = gateway?.pendingRemoteEvents;
    if (!pendingMap || typeof pendingMap.values !== 'function') {
      act('gateway-question', { id: record.id, found: false, why: 'no-pending-map' });
      return false;
    }
    const ids = new Set((record.questions || []).map(q => String(q?.id ?? '')));
    const seen = [];
    const targets = [];
    let loose = null;
    try {
      for (const pending of pendingMap.values()) {
        const frame = pending?.frame;
        if (!frame) continue;
        const request = frame.request && typeof frame.request === 'object' ? frame.request : {};
        const items = Array.isArray(request.questions) ? request.questions : [];
        const hit = items.some(item => ids.has(String(item?.id ?? '')));
        const sameSession = String(frame.agentId ?? '') === record.sessionId;
        seen.push({
          event: frame.event,
          agentId: String(frame.agentId ?? ''),
          ids: items.map(i => String(i?.id ?? '')),
          deliveries: pending.deliveries?.size ?? 0,
          hit,
          sameSession,
        });
        if (frame.event !== 'user-questions/request') continue;
        // 精确命中（问题 id 相同）的全收；认不出的先记一条候选。
        if (hit) targets.push(pending);
        else if (loose === null && sameSession && items.length > 0) loose = pending;
      }
    } catch (e) {
      act('gateway-question', { id: record.id, found: false, why: 'scan-error', error: String(e) });
      return false;
    }
    // 一条精确命中都没有，才退到「同会话」那条候选
    if (targets.length === 0 && loose !== null) targets.push(loose);
    if (!targets.length) {
      act('gateway-question', { id: record.id, found: false, ids: [...ids], seen });
      return false;
    }
    // 全部结算，而不是只结第一条：同一个问题可能挂着不止一条 pending
    // （界面那条连着浏览器客户端、别的可能已断开），只结一条会留下界面那张
    // 永远不会消失的弹窗。
    const wire = { kind: 'result', value: answer };
    const settled = [];
    for (const target of targets) {
      const deliveries = target.deliveries?.size ?? 0;
      try {
        if (typeof gateway.settleRemoteEvent === 'function') gateway.settleRemoteEvent(target, wire);
        else if (typeof target.source?.resolve === 'function') target.source.resolve(wire);
        else { settled.push({ deliveries, ok: false, why: 'no-settle-api' }); continue; }
        settled.push({ deliveries, ok: true });
      } catch (e) {
        settled.push({ deliveries, ok: false, error: String(e) });
      }
    }
    const anyOk = settled.some(s => s.ok);
    act('gateway-question', { id: record.id, found: true, count: targets.length, settled,
      pendingCount: seen.length, seen });
    return anyOk;
  }

  function finishQuestion(record, answer) {
    if (!record || record.state !== 'pending') return;
    record.state = 'decided';
    record.answer = answer ?? null;
    questions.delete(record.id);
    for (const rec of recs.values()) {
      if (rec.question && rec.question.id === record.id) rec.question = null;
    }
  }

  /**
   * 按窗上选中的标签拼出 DSH 要的整批答案。
   *
   * `ask()` 的回答批次要求「每条问题各出现一次」，而窗只答了一条，所以其余的
   * 补成空 selected —— 那是 DSH 认可的「没选」。多选时把标签数组原样带上。
   */
  function answerBatchFor(record, selected) {
    const picked = (Array.isArray(selected) ? selected : [selected]).filter(Boolean).map(String);
    const batch = [];
    let done = false;
    for (const item of record.questions) {
      if (!item || typeof item.id !== 'string') continue;
      if (!done && Array.isArray(item.options) && item.options.length > 0
          && String(item.id) === String(record.id)) {
        batch.push({ id: item.id, selected: picked.slice() });
        done = true;
      } else {
        batch.push({ id: item.id, selected: [] });
      }
    }
    if (!done) batch.push({ id: record.id, selected: picked.slice() });
    return { answers: batch };
  }

  /** 找出这条提问请求对应的待回答记录（按 session + 问题 id 认）。 */
  function findQuestionRecord(request) {
    const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '');
    const items = questionOf(request);
    const ids = new Set(items.map(item => String(item.id)));
    for (const record of questions.values()) {
      if (record.state !== 'pending') continue;
      if (sessionId && record.sessionId && record.sessionId !== sessionId) continue;
      if (record.id && ids.has(record.id)) return record;
      // 同一个会话同一时刻通常只有一次提问；id 对不上但会话对得上也算
      if (sessionId && record.sessionId === sessionId) return record;
    }
    return null;
  }

  /**
   * 挂 `user-questions/request` 瀑布：窗上的选择与 DSH 原生界面赛跑。
   *
   * `user-questions/request` 是 Agent 作用域的，但我们的监听器是全局的
   * （不带 scope filter 就会收到所有 agent 的请求），这对只旁听的 HUD 正合适。
   */
  function installQuestionBridge() {
    const note = (info) => {
      safe(() => writeFileSync(join(DIR, 'question-bridge.json'),
        JSON.stringify({ ...info, at: Date.now() }, null, 2)));
    };
    uninstallQuestionBridge();
    try {
      const dispose = ctx.on('user-questions/request', (request, next) => {
        const native = typeof next === 'function'
          ? next
          : () => Promise.reject(new Error('no user-questions answerer'));
        let record = null;
        try {
          const agent = request?.agent ?? null;
          const qs = Array.isArray(request?.questions) ? request.questions : [];
          act('question-request', {
            session: String(agent?.session?.id ?? ''),
            count: qs.length,
            ids: qs.map(q => String(q?.id ?? '')),
            withOptions: questionOf(request).length,
          });
          record = findQuestionRecord(request) ?? createQuestionRecord(request, agent);
        } catch (e) {
          act('question-request-error', { error: String(e && e.message || e) });
          record = null;
        }
        if (!record) return native();
        // 原生界面（DSH 的问题卡片）与窗上的点击赛跑
        // 原生界面（DSH 的问题卡片）与窗上的点击赛跑；原生失败（没有应答者）
        // 不算定局，照样等窗上的回答，理由同 raceAnswer。
        return raceAnswer(native, record.promise).then(
          (answer) => {
            if (record.state === 'pending') finishQuestion(record, answer);
            act('question-resolved', { id: record.id, answer });
            return answer;
          },
          (error) => {
            if (record.state === 'pending') finishQuestion(record, null);
            act('question-failed', { id: record.id, error: String(error && error.message || error) });
            throw error;
          },
        );
      }, { prepend: true, global: true });
      questionBridge = { dispose };
      note({ installed: true, via: 'user-questions/request' });
      act('question-bridge', { installed: true });
    } catch (e) {
      note({ installed: false, reason: 'listen-failed', error: String(e && e.message || e) });
      act('question-bridge', { installed: false, error: String(e && e.message || e) });
      fail(e);
    }
  }

  function uninstallQuestionBridge() {
    if (!questionBridge) return;
    try {
      if (typeof questionBridge.dispose === 'function') questionBridge.dispose();
    } catch { /* ignore */ }
    questionBridge = null;
  }

  /** 收窗那头写下的选择：answer/<questionId>.json = { "id", "selected": [标签...] } */
  function drainAnswers() {
    let names = [];
    try { names = readdirSync(ANSWER_DIR); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = join(ANSWER_DIR, name);
      let body = null;
      try { body = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
      try { unlinkSync(file); } catch { /* ignore */ }
      if (!body || !body.id) continue;
      const record = questions.get(String(body.id));
      if (!record || record.state !== 'pending') {
        log(`丢弃一条过期提问回答：${body.id}`);
        act('answer-stale', { id: String(body.id), known: !!record, state: record?.state ?? null });
        continue;
      }
      const selected = Array.isArray(body.selected) ? body.selected
        : (typeof body.selected === 'string' ? [body.selected] : []);
      const batch = answerBatchFor(record, selected);
      try {
        // 先递网关：DSH 界面上的问题卡片在等远端事件结算，
        // 只在 Host 内 resolve 自己的 promise，卡片是不会消失的。
        settleGatewayQuestion(record, batch);
        record.resolve(batch);
        log(`提问 ${record.id} -> 选中 ${JSON.stringify(selected)}`);
        act('answer-resolved', { id: record.id, selected, batch });
      } catch (e) {
        act('answer-resolve-error', { id: record.id, error: String(e && e.message || e) });
        fail(e);
      }
    }
  }

  /** 提问过期与审批同理：没人答得了就撤掉按钮，交还给 DSH 自己的界面。 */
  function purgeQuestions(now) {
    for (const [id, record] of questions) {
      if (now - (record.at || 0) <= QUESTION_TTL_MS) continue;
      finishQuestion(record, null);
      try { record.resolve(answerBatchFor(record, [])) } catch { /* ignore */ }
      log(`提问 ${id} 过期`);
    }
    for (const rec of recs.values()) {
      if (rec.question && !questions.has(rec.question.id)) rec.question = null;
    }
  }

  // 审批也要有过期：轮次结束、宿主重启之后那条记录就没人能答了。
  function purgeApprovals(now) {
    for (const [id, record] of approvals) {
      if (now - (record.at || 0) > APPROVAL_TTL_MS) {
        finishApproval(record, 'unavailable');
        try { record.resolve('unavailable'); } catch { /* ignore */ }
        log(`审批 ${id} 过期`);
      }
    }
    // 会话级 pending 跟着审批记录走：记录没了就不该再画按钮
    for (const rec of recs.values()) {
      if (rec.approval && !approvals.has(rec.approval.id)) rec.approval = null;
    }
  }

  // ── 后台任务 ────────────────────────────────────────────────────────────────

  function jobSnapshot(job) {
    const id = String(job.id);
    const prev = jobs.get(id);
    return {
      id,
      label: jobTitle(job.label, job.kind),
      kind: String(job.kind ?? 'job'),
      status: String(job.status ?? 'running'),
      progress: job.progress ? String(job.progress).slice(0, 80) : null,
      startedAt: Number(job.startedAt) || null,
      finishedAt: Number(job.finishedAt) || null,
      bytes: Number(job.output?.total) || 0,
      owner: job.owner ? String(job.owner) : null,
      // 从输出尾部抠出来的真进度（见 tailProgress）
      pct: prev?.pct ?? null,
      sizeText: prev?.sizeText ?? '',
      lastTailAt: prev?.lastTailAt ?? 0,
      tailFrom: prev?.tailFrom ?? 0,
      tailText: prev?.tailText ?? '',
    };
  }

  /** 读一次任务输出的增量，攒成一个小尾巴，从里面认百分比。 */
  function refreshTail(job, now) {
    if (job.status !== 'running' && job.status !== 'stopping') return;
    if (now - (job.lastTailAt || 0) < 1000) return;
    job.lastTailAt = now;
    const svc = safe(() => ctx.get('jobs'), null);
    if (!svc?.readAt) return;
    const from = Number.isFinite(job.tailFrom) ? job.tailFrom : 0;
    // readAt 按 owner 围栏：读别人的任务要把它的 owner 当 caller 传，否则抛 foreign job。
    let res = null;
    let err = null;
    try {
      res = svc.readAt(job.id, from, job.owner || undefined);
    } catch (e) {
      err = e;
    }
    if (DEBUG) {
      try {
        appendFileSync(join(DIR, 'tail-debug.log'),
          `${new Date().toISOString()} ${job.id} from=${from} owner=${job.owner} total=${job.bytes} ` +
          `res=${res ? JSON.stringify({ n: res.chunks?.length, next: res.next, lossy: res.lossy }) : 'null'} ` +
          `err=${err?.message ?? ''}\n`);
      } catch { /* ignore */ }
    }
    if (err || !res) return;
    const chunks = res.chunks;
    if (Array.isArray(chunks) && chunks.length) {
      const add = chunks.map((c) => String(c?.text ?? '')).join('');
      job.tailText = ((job.tailText || '') + add).slice(-8000);
    }
    if (res.lossy) job.tailText = (job.tailText || '').slice(-2000);
    if (Number.isFinite(res.next)) job.tailFrom = res.next;
    const got = tailProgress(job.tailText || '');
    if (!got) return;
    job.pct = got.pct;
    if (got.size) job.sizeText = got.size;
  }

  function onJobEvent(event) {
    try {
      if (event?.type === 'removed') {
        jobs.delete(String(event.id));
      } else if (event?.job) {
        const snap = jobSnapshot(event.job);
        jobs.set(snap.id, snap);
      }
    } catch (e) {
      fail(e);
    }
  }

  // ── 快照 ────────────────────────────────────────────────────────────────────

  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  /** 上下文占用：真数据，来自 tokenMeter 的「最近一次 provider 提示词大小」。 */
  function refreshContext(rec, now, force = false) {
    if (!force && now - rec.lastCtxAt < 1500) return;
    rec.lastCtxAt = now;
    const session = safe(() => ctx.sessions.get(rec.id), null);
    const meter = safe(() => ctx.get('tokenMeter'), null);
    if (!session || !meter?.contextPressure) return;
    const p = safe(() => meter.contextPressure(session), null);
    if (!p) return;
    if (Number.isFinite(p.pressureTokens) && p.pressureTokens > 0) rec.ctxUsed = p.pressureTokens;
    if (Number.isFinite(p.contextWindow) && p.contextWindow > 0) rec.ctxWindow = p.contextWindow;
    if (rec.ctxUsed != null && rec.ctxWindow) {
      rec.ctxPct = Math.max(0, Math.min(100, (rec.ctxUsed / rec.ctxWindow) * 100));
    }
  }

  function sessionRow(rec, now) {
    const live = rec.status === 'running';
    const finishedAt = live ? null : rec.finishedAt;
    if (!live) {
      const age = finishedAt ? now - finishedAt : Infinity;
      if (age > DONE_KEEP_MS) return null;
    }
    if (live) {
      refreshContext(rec, now);
      // 标题会被 DSH 重新生成（自动起名是异步的），所以每拍都重取一次，别再指望初始那条
      const session = safe(() => ctx.sessions.get(rec.id), null);
      if (session) syncTitle(rec, session);
    }
    // 审批太老（轮次其实早结束了，只是没收到 turn/end）就别再画按钮骗人去点
    if (rec.approval && now - (rec.approval.at || 0) > APPROVAL_TTL_MS) rec.approval = null;
    // 提问同理
    if (rec.question && now - (rec.question.at || 0) > QUESTION_TTL_MS) rec.question = null;

    const ctx = (rec.ctxUsed != null && rec.ctxWindow)
      ? { used: rec.ctxUsed, window: rec.ctxWindow, pct: Math.round(rec.ctxPct * 10) / 10 }
      : null;

    // 名下有下载/传输任务时，进度条说真话：报那个任务的百分比，而不是上下文占用。
    const dl = live ? sessionDownload(rec.id) : null;

    let bar;
    if (!live) bar = { mode: rec.doneKind === 'error' ? 'error' : rec.doneKind === 'aborted' ? 'aborted' : 'full' };
    else if (dl) bar = { mode: 'determinate', pct: Math.round(dl.pct * 10) / 10 };
    else if (ctx) bar = { mode: 'determinate', pct: ctx.pct };
    else bar = { mode: 'indeterminate' };

    // 标题优先级：DSH 的会话名 > 首句 > 兜底。窗上要的是「和左栏同一个名字」。
    const name = rec.dshTitle || rec.title
      || (rec.kind === 'sub' ? '子代理 ' + shortId(rec.id) : '会话 ' + shortId(rec.id));

    return {
      id: 's:' + rec.id,
      kind: rec.kind,
      title: name,
      // 首句仍留着：DSH 还没起名时它比空着强，窗上可以当副标题用。
      firstLine: rec.dshTitle ? (rec.title || '') : '',
      stage: rec.approval
        ? '等你批准 · ' + (rec.approval.toolName || '工具')
        : rec.question
          ? '等你的回答 · ' + (rec.question.header || '提问')
          : (rec.stage || (live ? '运行中' : '完成')),
      status: live ? 'running' : (rec.doneKind === 'error' ? 'error' : 'done'),
      startedAt: rec.startedAt,
      finishedAt,
      turn: rec.turn,
      step: rec.step,
      tokensOut: rec.tokensOut,
      ctx,
      bar,
      dl: dl ? '下载 ' + Math.round(dl.pct) + '%' : null,
      dlSize: dl && dl.sizeText ? dl.sizeText : null,
      sub: rec.kind === 'sub',
      // 审批：窗照着这两个字段画「批准 / 拒绝」并写回 decide/<id>.json
      approval: rec.approval && approvals.has(rec.approval.id)
        ? {
          id: rec.approval.id,
          tool: rec.approval.toolName || '工具',
          summary: rec.approval.summary || '',
        }
        : null,
      // 提问：窗照着 options 画一排可点的选项并写回 answer/<id>.json
      question: rec.question && questions.has(rec.question.id)
        ? {
          id: rec.question.id,
          header: rec.question.header || '',
          question: rec.question.question || '',
          options: Array.isArray(rec.question.options) ? rec.question.options.slice(0, 6) : [],
          multiSelect: rec.question.multiSelect === true,
          askedCount: rec.question.askedCount || 1,
        }
        : null,
    };
  }

  function parseJobProgress(job) {
    if (!job.progress) return null;
    const m = job.progress.match(/(\d+(?:\.\d+)?)\s*%/);
    if (m) return Math.max(0, Math.min(100, Number(m[1])));
    const frac = job.progress.match(/(\d+)\s*\/\s*(\d+)/);
    if (frac && Number(frac[2]) > 0) {
      return Math.max(0, Math.min(100, (Number(frac[1]) / Number(frac[2])) * 100));
    }
    return null;
  }

  function jobRow(job, now) {
    const live = job.status === 'running' || job.status === 'stopping';
    if (!live) {
      const age = job.finishedAt ? now - job.finishedAt : Infinity;
      if (age > JOB_KEEP_MS) return null;
    }
    const pct = job.pct ?? parseJobProgress(job);
    const stage = !live
      ? (job.status === 'completed' ? '完成' : job.status === 'killed' ? '已终止' : '失败')
      : pct != null ? Math.round(pct) + '%'
        : (job.progress || '运行中');
    return {
      id: 'j:' + job.id,
      kind: 'job',
      title: job.label || job.kind,
      stage,
      status: live ? 'running' : (job.status === 'completed' ? 'done' : 'error'),
      startedAt: job.startedAt,
      finishedAt: live ? null : job.finishedAt,
      turn: 0,
      step: 0,
      tokensOut: 0,
      ctx: null,
      bar: !live ? { mode: job.status === 'completed' ? 'full' : 'error' }
        : pct != null ? { mode: 'determinate', pct } : { mode: 'indeterminate' },
      sub: false,
      meta: job.sizeText || formatBytes(job.bytes),
      jobKind: job.kind,
    };
  }

  /** 会话/子代理名下有正在跑的下载任务时，用它最新的那个百分比。 */
  function sessionDownload(ownerId) {
    let best = null;
    for (const job of jobs.values()) {
      if (job.owner !== ownerId) continue;
      if (job.status !== 'running' && job.status !== 'stopping') continue;
      if (job.pct == null) continue;
      if (!best || (job.startedAt || 0) > (best.startedAt || 0)) best = job;
    }
    return best;
  }

  function buildSnapshot(now) {
    const rows = [];
    for (const job of jobs.values()) refreshTail(job, now);
    for (const rec of recs.values()) {
      const row = sessionRow(rec, now);
      if (row) rows.push(row);
    }
    for (const job of jobs.values()) {
      const row = jobRow(job, now);
      if (row) rows.push(row);
    }

    // 排序：先跑着的（早上线在前），再刚结束的（最近的在前）。
    rows.sort((a, b) => {
      const la = a.status === 'running' ? 0 : 1;
      const lb = b.status === 'running' ? 0 : 1;
      if (la !== lb) return la - lb;
      if (la === 0) return (a.startedAt ?? 0) - (b.startedAt ?? 0);
      return (b.finishedAt ?? 0) - (a.finishedAt ?? 0);
    });

    const running = rows.filter(r => r.status === 'running').length;
    const done = rows.length - running;
    // 有待批 / 待答的会话：窗得一直挂着（哪怕 running 计数为 0），否则按钮根本没地方点。
    const waiting = rows.filter(r => r.approval || r.question).length;

    return {
      v: 2,
      ts: now,
      guiUrl: guiUrl(),
      counts: { running, done, waiting },
      rows: rows.slice(0, 8),
      hidden: rows.length - Math.min(8, rows.length),
    };
  }

  // 已带令牌的 GUI 地址：浏览器打开会直接进入应用，而不是 401 或空壳页。
  function guiUrl() {
    const base = safe(() => ctx.get('webApp')?.getAdvertisedUrl?.(), null)
      || safe(() => ctx.get('webServer')?.getOrigin?.(), null);
    if (!base) return null;
    return safe(() => {
      const connection = ctx.get('connection');
      const url = connection?.authenticatedUrl?.(base);
      return typeof url === 'string' && url ? url : base;
    }, null) || base;
  }

  function atomicWrite(file, text) {
    const tmp = file + '.tmp';
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, file);
  }

  function touch(file) {
    const now = new Date();
    try { utimesSync(file, now, now); } catch {
      try { writeFileSync(file, String(Date.now()), 'utf8'); } catch { /* ignore */ }
    }
  }

  // ── 悬浮窗 ──────────────────────────────────────────────────────────────────

  const tkCache = new Map();
  function hasTk(python) {
    if (tkCache.has(python)) return tkCache.get(python);
    const r = spawnSync(python, ['-c', 'import tkinter'], { timeout: 8000, windowsHide: true, stdio: 'ignore' });
    const ok = r?.status === 0;
    tkCache.set(python, ok);
    return ok;
  }

  function pythonCandidates() {
    const out = [];
    if (process.env.DSH_TASK_HUD_PYTHON) out.push(process.env.DSH_TASK_HUD_PYTHON);
    if (process.platform === 'win32') {
      out.push('pythonw.exe', 'python.exe');
      const local = process.env.LOCALAPPDATA || '';
      // 商店版 python：`WindowsApps\PythonSoftwareFoundation.Python.3.13_*`，名字里带版本号，
      // 只能列目录找；`existsSync` 对这类 App Execution Alias 会返回 false，别拿它判断。
      safe(() => {
        const base = join(local, 'Microsoft', 'WindowsApps');
        for (const name of readdirSync(base)) {
          if (!/^PythonSoftwareFoundation\.Python\.\d/.test(name)) continue;
          out.push(join(base, name, 'pythonw.exe'), join(base, name, 'python.exe'));
        }
      });
      // 独立安装版 python：本机可用的那个就在这儿（PATH 上的 pythonw 是 managed 的，没有 tkinter）。
      safe(() => {
        const base = join(local, 'Programs', 'Python');
        for (const name of readdirSync(base)) {
          if (!/^Python\d/.test(name)) continue;
          out.push(join(base, name, 'pythonw.exe'), join(base, name, 'python.exe'));
        }
      });
    } else {
      out.push('python3', 'python');
    }
    return [...new Set(out.filter(Boolean))];
  }

  function windowAlive() {
    let pid = 0;
    try { pid = Number(readFileSync(WINDOW_PID, 'utf8').trim()); } catch { return false; }
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); } catch { return false; }
    try {
      const hb = statSync(WINDOW_HB);
      if ((Date.now() - hb.mtimeMs) / 1000 > WINDOW_HB_STALE_SEC) return false;
    } catch { /* 没有心跳：老窗口/刚起，先信 pid */ }
    return true;
  }

  function waitExit(child, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => finish(null), ms);
      child.once('exit', (code, signal) => finish({ code: code ?? signal }));
      child.once('error', (e) => finish({ code: 'error:' + (e?.message ?? e) }));
    });
  }

  function killOldWindow() {
    try {
      const old = Number(readFileSync(WINDOW_PID, 'utf8').trim());
      if (Number.isInteger(old) && old > 0 && old !== process.pid) {
        try { process.kill(old); } catch { /* 已经没了 */ }
      }
    } catch { /* 没有 pid 文件 */ }
  }

  async function spawnWindow() {
    if (spawning) return;
    spawning = true;
    let errFd = 'ignore';
    try {
      if (!existsSync(SCRIPT)) { log('找不到 window.py：', SCRIPT); return; }
      killOldWindow();
      try { errFd = openSync(WINDOW_LOG, 'a'); } catch { errFd = 'ignore'; }

      for (const python of pythonCandidates()) {
        if (!hasTk(python)) continue;
        let child;
        try {
          child = spawn(python, [SCRIPT, DIR], {
            stdio: ['ignore', errFd, errFd],
            detached: true,
            windowsHide: true,
            env: { ...process.env, DSH_TASK_HUD_DIR: DIR },
          });
        } catch {
          continue;
        }
        const dead = await waitExit(child, 800);
        if (dead) { log(python, '启动后立即退出', dead.code); continue; }
        child.unref?.();
        try { writeFileSync(WINDOW_PID, String(child.pid ?? ''), 'utf8'); } catch { /* ignore */ }
        // 新窗写第一拍心跳要等 Tk 起来；此刻先替它刷一次，否则 host 会误判「窗死了」再拉一个。
        touch(WINDOW_HB);
        log('悬浮窗已启动 pid=' + child.pid);
        return;
      }
      log('没有带 tkinter 的 Python，悬浮窗起不来');
    } finally {
      if (typeof errFd === 'number') { try { closeSync(errFd); } catch { /* ignore */ } }
      spawning = false;
    }
  }

  // ── 主循环 ──────────────────────────────────────────────────────────────────

  function flush(force = false) {
    if (disposed) return;
    const now = Date.now();
    let snap;
    try { snap = buildSnapshot(now); } catch (e) { fail(e); return; }
    const text = JSON.stringify(snap);
    if (force || text !== lastText || now - lastWriteAt > 5000) {
      try { atomicWrite(STATE_FILE, text); lastText = text; lastWriteAt = now; } catch (e) { fail(e); }
    }
    touch(HOST_HB);

    // 常驻显示：只要能起窗就一直挂着，空闲时窗口自己画「0 个任务在跑」。
    // 用户点过 × 就先按他说的收起，等下一轮任务真的开始时再请出来。
    const running = Number(snap.counts.running) || 0;
    if (running > 0 && lastRunning === 0 && existsSync(DISMISSED)) {
      try { unlinkSync(DISMISSED); } catch { /* ignore */ }
    }
    lastRunning = running;

    // 有人等批准时窗必须活着：这是唯一能点「批准」的地方。
    const waiting = Number(snap.counts.waiting) || 0;
    if (waiting > 0 && existsSync(DISMISSED)) {
      try { unlinkSync(DISMISSED); } catch { /* ignore */ }
    }

    if (!NO_WINDOW && !spawning && now - lastSpawnAt > SPAWN_COOLDOWN_MS) {
      if (waiting > 0) {
        if (!windowAlive()) {
          lastSpawnAt = now;
          spawnWindow().catch(fail);
        }
      } else if (!windowAlive() && !existsSync(DISMISSED)) {
        lastSpawnAt = now;
        spawnWindow().catch(fail);
      }
    }
  }

  function purge(now) {
    for (const [id, rec] of recs) {
      if (rec.status === 'running') continue;
      const finished = rec.finishedAt ?? rec.lastEventAt;
      if (now - finished > REC_TTL_MS) {
        const stillLive = safe(() => Boolean(ctx.sessions.get(id)), false);
        if (!stillLive) {
          recs.delete(id);
          // 记录没了，这两条还没回答的审批也就永远没人能答了：先答成 unavailable，
          // 否则补丁那边会一直等一个再也不会来的答案。
          for (const record of approvals.values()) {
            if (record.sessionId !== id) continue;
            finishApproval(record, 'unavailable');
            try { record.resolve('unavailable'); } catch { /* ignore */ }
          }
        }
      }
    }
    for (const [id, job] of jobs) {
      const finished = job.finishedAt ?? 0;
      if (!finished) continue;
      if (now - finished > REC_TTL_MS) jobs.delete(id);
    }
  }

  // 订阅。所有监听器都在 apply 里注册，随 fiber 一起销毁。
  safe(() => ctx.on('session/event', onSessionEvent));
  safe(() => ctx.on('agent/status', onAgentStatus));
  // 审批桥必须在会话事件之后装：它靠 `approval/asked` 已经记好的记录来对号。
  // 走 `approval/request` 瀑布，不依赖审批服务实例是否已 ACTIVE（详见 installApprovalBridge）。
  safe(() => {
    installApprovalBridge();
    ctx.effect(() => () => uninstallApprovalBridge());
  });
  // 提问桥同理：挂 `user-questions/request`，让窗上的选项能直接回答 DSH 的问题。
  safe(() => {
    installQuestionBridge();
    ctx.effect(() => () => uninstallQuestionBridge());
  });
  safe(() => {
    const jobService = ctx.get('jobs');
    if (jobService?.events?.subscribe) {
      ctx.effect(() => jobService.events.subscribe({ owners: 'all' }, onJobEvent));
    }
  });

  // 兜底：插件是在任务跑到一半时装上的。只认「日志里还有一个没收尾的轮次」的会话，
  // 历史会话一律不建行——否则早跑完的旧任务会被重播成「运行中」。
  safe(() => {
    let open = 0;
    for (const session of ctx.sessions.list()) {
      const b = safe(() => ctx.agents.turnBoundaryOf(session), null);
      if (!b || !b.openTurnStartSeq) continue;
      const rec = ensure(session);
      if (!rec) continue;
      rec.status = 'running';
      rec.doneKind = null;
      rec.finishedAt = null;
      if (!rec.stage || rec.stage === '结束') rec.stage = '运行中';
      open += 1;
    }
    if (open) log(`激活时发现 ${open} 个会话还在跑`);
  });

  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        const now = Date.now();
        // 先收窗写回来的批准/拒绝和提问答案，再出快照，这样按钮点完下一拍就从窗上消失
        drainDecisions();
        drainAnswers();
        purgeApprovals(now);
        purgeQuestions(now);
        purge(now);
        flush();
      } catch (e) {
        fail(e);
      }
    }, 500);
    return () => {
      clearInterval(timer);
      disposed = true;
      uninstallApprovalBridge();
      uninstallQuestionBridge();
      // 插件被停用/卸载时把窗也收掉，别留一个没人喂数据的孤窗
      killOldWindow();
      try { unlinkSync(WINDOW_PID); } catch { /* ignore */ }
    };
  });

  // 点提示条要跳到会话：窗口写 jump.json，这里把它转成一个同源小路由给客户端插件读。
  // 路由是 exact 命名路由，不经过 fallback 的 SPA 与鉴权链，所以页面里 fetch 它不需要令牌。
  safe(() => {
    const webServer = ctx.get('webServer');
    if (!webServer?.register) return;
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/task-hud/jump',
      handler: (req, res) => {
        try {
          const u = (req.url || '').split('u=')[1] || '-';
          writeFileSync(JUMP_HIT, Date.now() + ' ' + u.slice(0, 12));
        } catch { /* ignore */ }
        let body = '{}';
        try {
          body = readFileSync(JUMP_FILE, 'utf8').trim() || '{}';
        } catch { /* 没点过就是空 */ }
        try {
          JSON.parse(body);
        } catch {
          body = '{}';
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(body);
      },
    }));
    log('跳转路由已注册：/task-hud/jump');
  }, null);

  // 激活即写一版空快照，窗那头一启动就有东西可读。
  flush(true);
  log('已就绪，状态目录：' + DIR);
}
