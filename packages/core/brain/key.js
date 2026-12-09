/**
 * key.js — 从哪拿 API key。
 *
 * ## 为什么单独一个文件
 *
 * key **不许进仓库**（`.gitignore` 和 `.git/hooks/pre-commit` 两道闸都盯着它），
 * 但也不能每次都让人先 `export DEEPSEEK_API_KEY=…` 再跑命令 —— 那等于让用户背一条命令，
 * 违反"别让他点"。所以约定一条固定的落盘位置：**仓库外的 `.secrets/deepseek.key`**
 * （和 `bili-cookies.txt`、`fish.key` 放一起）。
 *
 * ## 顺序（前面的赢）
 *
 * 1. 调用方显式传的 `apiKey`
 * 2. `DSH_BRAIN_KEY`
 * 3. `DEEPSEEK_API_KEY`
 * 4. `DSH_BRAIN_KEY_FILE` 指的文件
 * 5. `<仓库>/../.secrets/deepseek.key`（这台机器的实际情况）
 * 6. `<cwd>/.secrets/deepseek.key`
 *
 * 读不到就是空字符串 —— 调用方自己决定是报错还是退回 `scripted`。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（`packages/core/brain/key.js` 往上两层）。 */
// 仓库根。`.secrets/deepseek.key` 是本地密钥，不进包、不进 git。
// 本文件从 `src/brain/`（2 层深）搬到 `packages/core/brain/`（3 层深）。
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

let cached = null;

function readKey(file) {
  try {
    const t = readFileSync(file, 'utf8').trim();
    // 允许文件里只放 key，也允许 `DEEPSEEK_API_KEY=sk-…` 这种写法
    const m = /^(?:[A-Z0-9_]+=)?\s*(sk-[A-Za-z0-9_\-]+)$/.exec(t.split(/\r?\n/)[0] ?? '');
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/**
 * @param {object} [o]
 * @param {string} [o.apiKey] 显式给的（优先级最高，测试用）
 * @returns {string} 没有就是 ''
 */
export function resolveApiKey(o = {}) {
  if (o.apiKey) return o.apiKey;
  const env = process.env.DSH_BRAIN_KEY || process.env.DEEPSEEK_API_KEY;
  if (env) return env.trim();
  if (cached !== null) return cached;

  const files = [
    process.env.DSH_BRAIN_KEY_FILE,
    join(REPO_ROOT, '..', '.secrets', 'deepseek.key'),
    join(process.cwd(), '.secrets', 'deepseek.key'),
  ].filter(Boolean);

  cached = '';
  for (const f of files) {
    if (!existsSync(f)) continue;
    const k = readKey(f);
    if (k) { cached = k; break; }
  }
  return cached;
}

/** 测试用：把缓存丢掉（换了 key 文件之后要重新读）。 */
export function resetKeyCache() {
  cached = null;
}
