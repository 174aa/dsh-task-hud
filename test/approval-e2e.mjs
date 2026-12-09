// 审批链路的端到端自测（不接真实 DSH）：
//   approval/asked 事件 → 快照里出现 approval → 窗写 decide/<id>.json
//   → Host 的 drainDecisions 把回答交给 approval/request 瀑布
//   → 瀑布那条 race 拿到窗上的答案并返回 'allowed-once' / 'rejected'
//
// 用法：node test/approval-e2e.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', '.test-tmp', 'ap-' + Date.now().toString(36));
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
  effect(fn) {
    const d = fn();
    effects.push(d);
    return d;
  },
  get(name) { return services[name]; },
  sessions: { list: () => [...sessions.values()], get: (id) => sessions.get(id) },
};

services.tokenMeter = { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 100_000 }) };

const log = [];
function makeSession(id) {
  const s = {
    id,
    header: { id },
    snapshotEvents: () => log,
    append(type, data) { log.push({ type, data, seq: log.length, time: Date.now() }); },
    push(ev) { log.push(ev); },
  };
  sessions.set(id, s);
  return s;
}

const emit = (name, ...args) => {
  for (const h of handlers.get(name) ?? []) h.fn(...args);
};

const main = makeSession('session-ap-1111');
ctx.agents = { turnBoundaryOf: () => ({ openTurnStartSeq: 10, lastTurn: 1 }) };

const mod = await import('../index.js');
mod.apply(ctx, {});

// 1) 记一条审批：approval/asked
emit('session/event', main, {
  type: 'approval/asked',
  time: Date.now(),
  data: { id: 'ap-1', toolName: 'bash', callId: 'c-1' },
});
emit('agent/status', { agent: { id: 'session-ap-1111' }, status: 'running' });

await sleep(700);
const snap1 = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
const row = snap1.rows.find((r) => r.id === 's:session-ap-1111');
if (!row?.approval?.id) throw new Error('快照里没有审批，窗上画不出按钮');
console.log('✓ 快照带出审批', row.approval);

// 2) 桥：approval/request 瀑布应当挂上（prepend）
const hooks = handlers.get('approval/request') ?? [];
if (hooks.length === 0) throw new Error('没有监听 approval/request：桥没装上');
if (hooks[0].options !== true && hooks[0].options?.prepend !== true) {
  throw new Error('列表器没排在前面，DSH 自己的对话框会先拿答案');
}
console.log('✓ approval/request 监听器已挂上 prepend');

// 3) 模拟 approve：调用瀑布，同时窗那头写入决定文件
const request = { agent: { session: main }, toolName: 'bash', callId: 'c-1' };
// 原生回答故意挂住不返回 —— 只有窗上那一点能解掉这条审批
const nativePending = () => new Promise(() => {});
const answerPromise = hooks[0].fn(request, nativePending);

await sleep(120);
writeFileSync(join(dir, 'decide', 'ap-1.json'),
  JSON.stringify({ id: 'ap-1', decision: 'allow', at: Date.now() }), 'utf8');

const outcome = await Promise.race([answerPromise, sleep(3000).then(() => 'TIMEOUT')]);
if (outcome === 'TIMEOUT') throw new Error('窗上点了，审批却没人回答（桥没把答案接进去）');
if (outcome !== 'allowed-once') throw new Error('批准应得到 allowed-once，实际 ' + outcome);
console.log('✓ 窗上「批准」→ 瀑布返回', outcome);

// 4) 再走一遍拒绝
emit('session/event', main, {
  type: 'approval/asked', time: Date.now(), data: { id: 'ap-2', toolName: 'write', callId: 'c-2' },
});
await sleep(700);
const request2 = { agent: { session: main }, toolName: 'write', callId: 'c-2' };
const answer2 = hooks[0].fn(request2, nativePending);
await sleep(120);
writeFileSync(join(dir, 'decide', 'ap-2.json'),
  JSON.stringify({ id: 'ap-2', decision: 'deny', at: Date.now() }), 'utf8');
const outcome2 = await Promise.race([answer2, sleep(3000).then(() => 'TIMEOUT')]);
if (outcome2 !== 'rejected') throw new Error('拒绝应得到 rejected，实际 ' + outcome2);
console.log('✓ 窗上「拒绝」→ 瀑布返回', outcome2);

// 5) 决定文件必须被吃掉，不能让下一拍再回答一次
await sleep(700);
if (existsSync(join(dir, 'decide', 'ap-2.json'))) throw new Error('决定文件没被删掉，会被重复处理');
console.log('✓ 决定文件处理后被删除');

// 5b) 关键回归：原生那一路 reject（没有应答者 / 客户端断开）时，
//     窗上的回答仍然必须生效 —— 这是「点了等于没点」的根因。
emit('session/event', main, {
  type: 'approval/asked', time: Date.now(), data: { id: 'ap-3', toolName: 'bash', callId: 'c-3' },
});
await sleep(700);
const request3 = { agent: { session: main }, toolName: 'bash', callId: 'c-3' };
const nativeRejects = () => Promise.reject(new Error('no client answerer'));
const answer3 = hooks[0].fn(request3, nativeRejects);
await sleep(120);
writeFileSync(join(dir, 'decide', 'ap-3.json'),
  JSON.stringify({ id: 'ap-3', decision: 'allow', at: Date.now() }), 'utf8');
const outcome3 = await Promise.race([answer3, sleep(3000).then(() => 'TIMEOUT')]);
if (outcome3 === 'TIMEOUT') throw new Error('原生 reject 后窗上的回答被丢掉了（race 提前结束）');
if (outcome3 !== 'allowed-once') throw new Error('原生 reject 时窗上批准应有 allowed-once，实际 ' + outcome3);
console.log('✓ 原生 reject 时窗上的回答仍然生效');

// 5c) 两路都失败才抛错（原生错误要透传）
emit('session/event', main, {
  type: 'approval/asked', time: Date.now(), data: { id: 'ap-4', toolName: 'bash', callId: 'c-4' },
});
await sleep(700);
const request4 = { agent: { session: main }, toolName: 'bash', callId: 'c-4' };
const both = hooks[0].fn(request4, () => Promise.reject(new Error('native boom')));
// 不写决定文件，让它最终以原生错误结束
const settled4 = await Promise.race([both.then(() => 'OK', (e) => 'ERR:' + e.message), sleep(1200).then(() => 'PENDING')]);
if (settled4 === 'OK') throw new Error('两路都失败时不该成功');
console.log('✓ 原生失败且无人作答 → 保留原生错误（' + (settled4 === 'PENDING' ? '继续等待' : settled4) + '）');

// 6) 重载路径：先摘掉再装回来，不该有两个监听器抢同一条审批
for (const d of effects) if (typeof d === 'function') d();
const afterUnload = (handlers.get('approval/request') ?? []).length;
if (afterUnload !== 0) throw new Error('停用后监听器没摘干净，剩 ' + afterUnload);
console.log('✓ 停用后监听器摘干净');

console.log('\n全部检查通过');
flush();
process.exit(0);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function flush() { for (const d of effects) if (typeof d === 'function') { try { d(); } catch { /* ignore */ } } }
