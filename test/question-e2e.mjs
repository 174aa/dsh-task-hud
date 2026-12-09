// 提问链路的端到端自测（不接真实 DSH）：
//   user-questions/request 瀑布被调用 → 快照里出现 question（带 options）
//   → 窗写 answer/<questionId>.json → Host 的 drainAnswers 把整批答案交给瀑布
//   → 瀑布返回 { answers: [...] }，且每条问题各出现一次。
//
// 用法：node test/question-e2e.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', '.test-tmp', 'q-' + Date.now().toString(36));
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
    return () => {
      const list = handlers.get(name) || [];
      const i = list.findIndex((h) => h.fn === fn);
      if (i >= 0) list.splice(i, 1);
    };
  },
  effect(fn) { const d = fn(); effects.push(d); return d; },
  get(name) { return services[name]; },
  sessions: { list: () => [...sessions.values()], get: (id) => sessions.get(id) },
};
services.tokenMeter = { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 100_000 }) };

const log = [];
function makeSession(id) {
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

const main = makeSession('session-q-1111');
ctx.agents = { turnBoundaryOf: () => ({ openTurnStartSeq: 10, lastTurn: 1 }) };

const mod = await import('../index.js');
mod.apply(ctx, {});

emit('session/event', main, { type: 'turn/start', time: Date.now(), data: { turn: 1 } });
emit('agent/status', { agent: { id: 'session-q-1111' }, status: 'running' });

// 1) 桥必须挂上 user-questions/request
const hooks = handlers.get('user-questions/request') ?? [];
if (hooks.length === 0) throw new Error('没有监听 user-questions/request：提问桥没装上');
if (hooks[0].options !== true && hooks[0].options?.prepend !== true) {
  throw new Error('提问监听器没排在前面');
}
console.log('✓ user-questions/request 监听器已挂上 prepend');

// 2) 模拟 DSH 提问：原生界面永远不答，只有窗上的点击能解掉
const agent = { id: 'session-q-1111', session: main };
const request = {
  agent,
  questions: [{
    id: 'q-mode',
    question: '要我用哪种方式改这个插件？',
    header: '选择方式',
    options: [
      { label: '直接改代码 (Recommended)' },
      { label: '先给方案' },
      { label: '只解释不动手' },
    ],
  }],
};
const nativePending = () => new Promise(() => {});
const answerPromise = hooks[0].fn(request, nativePending);

await sleep(700);
const snap1 = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
const row = snap1.rows.find((r) => r.id === 's:session-q-1111');
if (!row) throw new Error('快照里没有会话行');
if (!row.question?.id) throw new Error('快照里没有 question，窗上画不出选项');
if (!Array.isArray(row.question.options) || row.question.options.length !== 3) {
  throw new Error('选项没带出去：' + JSON.stringify(row.question.options));
}
if (row.question.header !== '选择方式') throw new Error('header 丢了：' + row.question.header);
console.log('✓ 快照带出提问', JSON.stringify(row.question));
console.log('✓ 计数 waiting =', snap1.counts.waiting);

// 3) 窗上点第二个选项
writeFileSync(join(dir, 'answer', 'q-mode.json'),
  JSON.stringify({ id: 'q-mode', selected: ['先给方案'], at: Date.now() }), 'utf8');

const answer = await Promise.race([answerPromise, sleep(3000).then(() => 'TIMEOUT')]);
if (answer === 'TIMEOUT') throw new Error('窗上点了，瀑布却没人回答');
if (!Array.isArray(answer?.answers) || answer.answers.length !== 1) {
  throw new Error('答案批次不对：' + JSON.stringify(answer));
}
if (answer.answers[0].id !== 'q-mode' || answer.answers[0].selected[0] !== '先给方案') {
  throw new Error('选中的标签不对：' + JSON.stringify(answer.answers[0]));
}
console.log('✓ 窗上点击 → 瀑布返回', JSON.stringify(answer));

// 4) 文件要被吃掉
await sleep(700);
if (existsSync(join(dir, 'answer', 'q-mode.json'))) throw new Error('答案文件没被删掉');
console.log('✓ 答案文件处理后被删除');

// 5) 多问题批次：窗只答有选项的那条，其余补空 selected，且每条各出现一次
const request2 = {
  agent,
  questions: [
    { id: 'q-a', question: '选一个', options: [{ label: 'A1' }, { label: 'A2' }] },
    { id: 'q-b', question: '这个必须打字，没选项' },
  ],
};
const p2 = hooks[0].fn(request2, nativePending);
await sleep(400);
writeFileSync(join(dir, 'answer', 'q-a.json'),
  JSON.stringify({ id: 'q-a', selected: ['A2'], at: Date.now() }), 'utf8');
const a2 = await Promise.race([p2, sleep(3000).then(() => 'TIMEOUT')]);
if (a2 === 'TIMEOUT') throw new Error('多问题批次没回答');
if (a2.answers.length !== 2) throw new Error('批次应含两条问题，实际 ' + JSON.stringify(a2));
const ids = a2.answers.map((x) => x.id).sort().join(',');
if (ids !== 'q-a,q-b') throw new Error('问题 id 不全：' + ids);
const qb = a2.answers.find((x) => x.id === 'q-b');
if (!Array.isArray(qb.selected) || qb.selected.length !== 0) {
  throw new Error('没答的那条应补空 selected：' + JSON.stringify(qb));
}
console.log('✓ 多问题批次补空 selected', JSON.stringify(a2));

// 6) 没有选项的提问不画到窗上（只能打字，交还 DSH 界面）
const request3 = { agent, questions: [{ id: 'q-c', question: '随便说点什么' }] };
const p3 = hooks[0].fn(request3, () => Promise.resolve({ answers: [{ id: 'q-c', selected: [] }] }));
const a3 = await Promise.race([p3, sleep(2000).then(() => 'TIMEOUT')]);
if (a3 === 'TIMEOUT') throw new Error('无选项提问应该直接走原生答案');
if (a3.answers[0].id !== 'q-c') throw new Error('原生答案没透传：' + JSON.stringify(a3));
console.log('✓ 无选项提问直接走原生答案');

// 7) 停用后监听器摘干净
for (const d of effects) if (typeof d === 'function') d();
if ((handlers.get('user-questions/request') ?? []).length !== 0) {
  throw new Error('停用后提问监听器没摘干净');
}
console.log('✓ 停用后提问监听器摘干净');

console.log('\n全部检查通过');
process.exit(0);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
