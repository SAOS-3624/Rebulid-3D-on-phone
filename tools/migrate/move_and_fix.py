#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
move_and_fix.py — 挪文件/目录，并把**所有**相对 import 重算到正确位置。

## 为什么不是 `git mv` + sed

一个 import 指向哪儿，取决于**写它的那个文件当时在哪**。文件本身也移动时，
这两件事会抵消一部分 —— 手算必错。这里做的是：

1. 先算"旧世界 → 新世界"的映射（目录用前缀匹配）；
2. 对每个源文件：**按它旧的位置**解析 import → 得到目标旧路径 → 查映射 → 新目标 →
   从新自身位置算相对路径；
3. 只动说明符（`'./x'` 那一段），不碰代码。

跑完必须 `sql`：`node --test test/imports-resolve.test.mjs test/boundaries.test.mjs`。

用法：
    python tools/migrate/move_and_fix.py <from> <to> [<from> <to> ...]
"""

import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SKIP = {'node_modules', '.git', 'runs', 'out', 'attic', '__pycache__', 'models', 'vendor', '.tmp', '.workbuddy', 'data'}


def walk_sources():
    for dp, dn, fn in os.walk(ROOT):
        dn[:] = [d for d in dn if d not in SKIP]
        for n in fn:
            if n.endswith(('.mjs', '.js')):
                yield os.path.relpath(os.path.join(dp, n), ROOT).replace('\\', '/')


def main(pairs):
    moves = [(pairs[i], pairs[i + 1]) for i in range(0, len(pairs), 2)]
    if not moves:
        print(__doc__)
        return 1

    def remap(path):
        best = None
        for old, new in moves:
            if path == old or path.startswith(old + '/'):
                if best is None or len(old) > len(best[0]):
                    best = (old, new)
        if best is None:
            return path
        old, new = best
        return new + path[len(old):]

    # 1) 物理搬迁（工作树 + git 索引一起动；node_modules 这类未跟踪文件跟着走）
    for old, new in moves:
        src, dst = os.path.join(ROOT, old), os.path.join(ROOT, new)
        if not os.path.exists(src):
            print(f'  ! 不存在，跳过：{old}')
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.exists(dst):
            raise SystemExit(f'目标已存在：{new}')
        os.rename(src, dst)
        print(f'  moved {old} → {new}')

    def unmap(path):
        """新路径 → 旧路径（self_old 要用它来解析"我当时写的相对路径"）"""
        for old, new in moves:
            if path == new or path.startswith(new + '/'):
                return old + path[len(new):]
        return path

    # 2) 重算 import
    RE = re.compile(r"""(from\s*['"])(\.[^'"]+)(['"])|(import\s*\(\s*['"])(\.[^'"]+)(['"]\s*\))|(^\s*import\s*['"])(\.[^'"]+)(['"])""", re.M)
    total = files = 0
    for rel in walk_sources():
        if not os.path.exists(os.path.join(ROOT, rel)):
            continue
        src = open(os.path.join(ROOT, rel), encoding='utf-8').read()
        cnt = [0]

        def repl(mo):
            for i in (1, 4, 7):
                spec = mo.group(i + 1)
                if spec is None:
                    continue
                # 🔴 必须按"**旧的自己**"解析：文件内容里写的是它当时所在位置的相对路径。
                self_old = unmap(rel)
                target_old = os.path.normpath(os.path.join(os.path.dirname(self_old), spec)).replace('\\', '/')
                target_new = remap(target_old)
                self_new = rel
                new_spec = os.path.relpath(os.path.join(ROOT, target_new),
                                           os.path.dirname(os.path.join(ROOT, self_new))).replace('\\', '/')
                if not new_spec.startswith('.'):
                    new_spec = './' + new_spec
                if new_spec != spec:
                    cnt[0] += 1
                    return mo.group(i) + new_spec + mo.group(i + 2)
                return mo.group(0)
            return mo.group(0)

        out = RE.sub(repl, src)
        if out != src:
            open(os.path.join(ROOT, rel), 'w', encoding='utf-8', newline='').write(out)
            total += cnt[0]
            files += 1
    print(f'  import 重写：{total} 处 / {files} 个文件')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
