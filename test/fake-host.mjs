// 不带 DSH 跑一遍 Host 半边：用假的 ctx 喂事件，检查 state.json 里的快照对不对。
// 用法：node test/fake-host.mjs（写到临时目录，不弹窗、不碰真实 profile）
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'task-hud-test-'));
process.env.DSH_TASK_HUD_DIR = dir;
process.env.DSH_TASK_HUD_NO_WINDOW = '1';

const handlers = new Map();
const effects = [];
const sessions = new Map();
const services = {};

const ctx = {
  on(name, fn) {
    if (!handlers.has(name)) handlers.set(name, []);
    handlers.get(name).push(fn);
    return () => {};
  },
  effect(fn) {
    const d = fn();
    effects.push(d);
    return d;
  },
  get(name) {
    return services[name];
  },
  sessions: {
    list: () => [...sessions.values()],
    get: (id) => sessions.get(id),
  },
};

services.jobs = {
  events: {
    subscribe(filter, listener) {
      jobListener = listener;
      jobFilter = filter;
      return () => { jobListener = null; };
    },
  },
};
services.tokenMeter = {
  contextPressure: () => ({ pressureTokens: 118_000, contextWindow: 200_000 }),
};
let jobListener = null;
let jobFilter = null;

function makeSession(id, header = {}) {
  const log = [];
  const s = {
    id,
    header: { id, ...header },
    snapshotEvents: () => log,
    push(ev) { log.push(ev); },
  };
  sessions.set(id, s);
  return s;
}

const emit = (name, ...args) => {
  for (const fn of handlers.get(name) ?? []) fn(...args);
};

const t0 = Date.now() - 60_000;
const openTurns = new Set();
const main = makeSession('session-aaaa1111');
main.push({ type: 'user/message', time: t0, data: { content: [{ type: 'text', text: '把 dsh 的任务进度做到置顶小窗里' }] } });
main.push({ type: 'assistant/message', time: t0 + 1000, data: { usage: { outputTokens: 800 } } });
main.push({ type: 'turn/end', time: t0 + 2000, data: { reason: { kind: 'completed' } } });

// 一个早就跑完、日志尾巴停在 assistant/message 的历史会话：插件激活时不该把它当「运行中」。
const stale = makeSession('session-cccc3333');
stale.push({ type: 'user/message', time: t0 - 3_600_000, data: { content: [{ type: 'text', text: '很久以前的任务' }] } });
stale.push({ type: 'assistant/message', time: t0 - 3_500_000, data: { usage: { outputTokens: 474_218 } } });

const sub = makeSession('session-bbbb2222', { origin: 'subagent', parentSession: 'session-aaaa1111' });

ctx.agents = {
  turnBoundaryOf: (session) => ({ openTurnStartSeq: openTurns.has(session.id) ? 10 : null, lastTurn: 4 }),
};

const mod = await import('../index.js');
if (typeof mod.apply !== 'function') throw new Error('没有导出 apply()');
mod.apply(ctx, {});

// 一轮进行中的对话：turn/start → step → tool/call → tool/result → assistant/message
emit('session/event', main, { type: 'turn/start', time: Date.now() - 20_000, data: { turn: 4 } });
emit('session/event', main, { type: 'step/start', time: Date.now() - 19_000, data: { turn: 4, step: 2 } });
emit('session/event', main, { type: 'tool/call', time: Date.now() - 18_000, data: { turn: 4, step: 2, callId: 'c1', name: 'write' } });
emit('agent/status', { agent: { id: 'session-aaaa1111' }, status: 'running' });

emit('session/event', sub, { type: 'turn/start', time: Date.now() - 5_000, data: { turn: 1 } });
emit('session/event', sub, { type: 'assistant/message', time: Date.now() - 4_000, data: { usage: { outputTokens: 1536 } } });

if (!jobListener) throw new Error('没有订阅 jobs 事件');
jobFilterCheck();

function jobFilterCheck() {
  if (jobFilter?.owners !== 'all') throw new Error('jobs 订阅没用 owners: all');
}

jobListener({
  type: 'registered',
  job: {
    id: 'job-1', kind: 'shell', label: 'pnpm run build', status: 'running',
    progress: '构建中 3/7', startedAt: Date.now() - 30_000, output: { total: 4096 },
  },
});

await new Promise((r) => setTimeout(r, 1200));

const statePath = join(dir, 'state.json');
if (!existsSync(statePath)) throw new Error('没有写出 state.json');
const snap = JSON.parse(readFileSync(statePath, 'utf8'));

const problems = [];
if (snap.rows.length !== 3) problems.push('行数应为 3，实际 ' + snap.rows.length);
const byId = Object.fromEntries(snap.rows.map((r) => [r.id, r]));
if (!byId['s:session-aaaa1111']) problems.push('缺主会话行');
if (!byId['s:session-bbbb2222']) problems.push('缺子代理行');
if (!byId['j:job-1']) problems.push('缺后台任务行');
if (byId['s:session-cccc3333']) problems.push('早就跑完的历史会话被重播成运行中');

const s1 = byId['s:session-aaaa1111'];
if (s1?.stage !== '工具 · write') problems.push('阶段应为「工具 · write」，实际 ' + s1?.stage);
if (s1?.bar?.mode !== 'determinate' || Math.abs(s1.bar.pct - 59) > 0.2) {
  problems.push('主会话进度条应为上下文 59%，实际 ' + JSON.stringify(s1?.bar));
}
if (!s1?.ctx || s1.ctx.window !== 200_000) problems.push('上下文数据缺失');
if (s1?.title !== '把 dsh 的任务进度做到置顶小窗里') problems.push('标题取错了：' + s1?.title);
if (s1?.turn !== 4 || s1?.step !== 2) problems.push('轮次/步数不对');
if (byId['s:session-bbbb2222']?.kind !== 'sub') problems.push('子代理没被标成 sub');
if (byId['j:job-1']?.bar?.mode !== 'determinate' || Math.round(byId['j:job-1'].bar.pct) !== 43) {
  problems.push('任务进度 3/7 应解析为 43%，实际 ' + JSON.stringify(byId['j:job-1']?.bar));
}
if (snap.counts.running !== 3) problems.push('running 计数应为 3，实际 ' + snap.counts.running);

// 收尾：turn/end 之后不该再算「运行中」
emit('session/event', sub, { type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error' } } });
await new Promise((r) => setTimeout(r, 700));
const snap2 = JSON.parse(readFileSync(statePath, 'utf8'));
const subRow = snap2.rows.find((r) => r.id === 's:session-bbbb2222');
if (subRow?.status !== 'error') problems.push('出错的子代理状态应为 error，实际 ' + subRow?.status);

// 停用插件：窗口清理和计时器都得收掉
for (const d of effects) if (typeof d === 'function') d();

console.log('state 目录：', dir);
console.log(JSON.stringify(snap, null, 2).slice(0, 1400));
if (problems.length) {
  console.error('\n有问题：\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log('\n全部检查通过');
