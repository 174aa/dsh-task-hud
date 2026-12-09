// 直接指定测试目录的 fake-host 跑法：绕开 os.tmpdir()（这个沙箱里的临时目录不可写）。
// 用法：node test/run-here.mjs
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', '.test-tmp', 'run-' + Date.now().toString(36));
mkdirSync(dir, { recursive: true });
process.env.DSH_TASK_HUD_DIR = dir;

const realTmp = process.env.TMPDIR;
// fake-host.mjs 自己会 mkdtemp，这里把它导向可写目录
process.env.TMPDIR = dir;
process.env.TMP = dir;
process.env.TEMP = dir;

await import('./fake-host.mjs');
