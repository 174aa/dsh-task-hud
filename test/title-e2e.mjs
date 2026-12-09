// 用 DSH 的会话名当任务标题：验「有 session/title 就用它，没有再退回首句」。
// 用法：node test/title-e2e.mjs
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', '.test-tmp', 'title-' + Date.now().toString(36));
mkdirSync(dir, { recursive: true });
process.env.DSH_TASK_HUD_DIR = dir;
process.env.DSH_TASK_HUD_NO_WINDOW = '1';

const handlers = new Map();
const effects = [];
const sessions = new Map();
const services = {};

const ctx = {
  on(name, fn, options) {
    if (!handlers.has(name)) handlers.set(name, []);
    handlers.get(name).push({ fn, options });
    return () => {};
  },
  effect(fn) { const d = fn(); effects.push(d); return d; },
  get(name) { return services[name]; },
  sessions: { list: () => [...sessions.values()], get: (id) => sessions.get(id) },
};
services.tokenMeter = { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 100_000 }) };

const logs = new Map();
function makeSession(id) {
  const log = [];
  logs.set(id, log);
  const s = {
    id, header: { id },
    snapshotEvents: () => log,
    append(type, data) { log.push({ type, data, seq: log.length, time: Date.now() }); },
    push(ev) { log.push(ev); },
  };
  sessions.set(id, s);
  return s;
}
const emit = (name, ...args) => { for (const h of handlers.get(name) ?? []) h.fn(...args); };

// 会话 A：DSH 已经起好名字（provider 生成的那条，排在 fallback 之后，last-wins）
const a = makeSession('session-ti-aaaa');
a.push({ type: 'user/message', time: 1, data: { content: [{ type: 'text', text: '查看插件https://github.com/174aa/dsh-task-hud，是全开源吗，有限制吗' }] } });
a.push({ type: 'session/title', time: 2, data: { title: '查看插件https://github.com/174aa/dsh', source: { kind: 'fallback' } } });
a.push({ type: 'session/title', time: 3, data: { title: '检查 dsh-task-hud 开源限制', source: { kind: 'provider' } } });

// 会话 B：还没有 session/title，只有首句
const b = makeSession('session-ti-bbbb');
b.push({ type: 'user/message', time: 1, data: { content: [{ type: 'text', text: '帮我改一下窗的位置' }] } });

ctx.agents = { turnBoundaryOf: () => ({ openTurnStartSeq: 10, lastTurn: 1 }) };

const mod = await import('../index.js');
mod.apply(ctx, {});

emit('session/event', a, { type: 'turn/start', time: Date.now(), data: { turn: 1 } });
emit('agent/status', { agent: { id: 'session-ti-aaaa' }, status: 'running' });
emit('session/event', b, { type: 'turn/start', time: Date.now(), data: { turn: 1 } });
emit('agent/status', { agent: { id: 'session-ti-bbbb' }, status: 'running' });

await new Promise((r) => setTimeout(r, 900));

const snap = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
const rows = Object.fromEntries(snap.rows.map((r) => [r.id, r]));
const problems = [];

const ra = rows['s:session-ti-aaaa'];
const rb = rows['s:session-ti-bbbb'];
if (!ra) problems.push('缺会话 A 的行');
if (!rb) problems.push('缺会话 B 的行');
// 关键：标题要用最后一条 session/title（provider 的），不是 fallback 那条，也不是首句
if (ra?.title !== '检查 dsh-task-hud 开源限制') problems.push('会话 A 标题应为 DSH 会话名，实际：' + ra?.title);
if (ra?.firstLine !== '查看插件https://github.com/174aa/dsh-task-hud，是全开源吗，有限制吗') {
  problems.push('会话 A 的首句应当留在 firstLine 里，实际：' + ra?.firstLine);
}
if (rb?.title !== '帮我改一下窗的位置') problems.push('会话 B 没起名时应退回首句，实际：' + rb?.title);

for (const d of effects) if (typeof d === 'function') d();

console.log('会话 A: title=%j firstLine=%j', ra?.title, ra?.firstLine);
console.log('会话 B: title=%j firstLine=%j', rb?.title, rb?.firstLine);
if (problems.length) {
  console.error('\n有问题：\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log('\n全部检查通过');
process.exit(0);
