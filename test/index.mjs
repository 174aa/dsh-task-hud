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
      }
    }
    if (!rec.title && rec.kind === 'sub') rec.title = '子代理 ' + shortId(rec.id);
  }

  const sessionIdOf = (session) => String(session?.id ?? session?.header?.id ?? '');

  function newRec(id, session) {
    const header = safe(() => session?.header, null) || {};
    const rec = {
      id,
      kind: header.origin === 'subagent' ? 'sub' : 'session',
      parentId: header.parentSession ? String(header.parentSession) : null,
      title: '',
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
          break;
        case 'user/message': {
          const text = messageText(data);
          if (!rec.title && text && !NOISE_TITLE.test(text)) rec.title = oneLine(text, 80);
          rec.status = 'running';
          if (!rec.startedAt) rec.startedAt = at;
          rec.stage = rec.stage || '准备中';
          break;
        }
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
    if (live) refreshContext(rec, now);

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

    return {
      id: 's:' + rec.id,
      kind: rec.kind,
      title: rec.title || (rec.kind === 'sub' ? '子代理 ' + shortId(rec.id) : '会话 ' + shortId(rec.id)),
      stage: rec.stage || (live ? '运行中' : '完成'),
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

    return {
      v: 1,
      ts: now,
      guiUrl: guiUrl(),
      counts: { running, done },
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

    if (!NO_WINDOW && !spawning && now - lastSpawnAt > SPAWN_COOLDOWN_MS) {
      if (!windowAlive() && !existsSync(DISMISSED)) {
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
        if (!stillLive) recs.delete(id);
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
        purge(Date.now());
        flush();
      } catch (e) {
        fail(e);
      }
    }, 500);
    return () => {
      clearInterval(timer);
      disposed = true;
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
