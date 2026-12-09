#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
restructure-20261204.py — 一次性重排目录：vision 拆成 visual + plan，semantic/servo 归位。

## 为什么要有脚本

这次要动 80+ 个文件的相对 import。手改必错（少一个 `../` 就炸，而且报错位置在十万八千里）。
所以：**先 git mv 到新位置，再按"旧绝对路径 → 新绝对路径"整体重算相对路径**。
重算只看"目标文件现在在哪"，不看"它原来在哪" —— 这样跨包、同包、深层子目录一视同仁。

## 干了什么

1. `packages/vision` → `packages/visual`（整包改名）
2. 把"规划"那几件从 visual 挪到 `packages/plan`（走行图/规划器/小地图/导航/腿脚）
3. `packages/semantic` → `packages/visual/semantic`（认东西也是"看"）
4. `packages/servo` → `packages/plan/servo`（内环伺服，和规划是一层）
5. 三个 CLI（step1 / minimap / bench）挪到仓库根 `tools/` —— 它们是装配层，允许同时用 visual 和 plan
6. 全部 .mjs/.js 的相对 import 重算一遍

跑完只做"物理摆放"，语义上的注入点（pipeline 的 walkPlan）是手工改的。
"""

import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# ── 1. 迁移表（旧相对路径 → 新相对路径）。目录用前缀匹配
DIR_MOVES = [
    ('packages/vision', 'packages/visual'),          # 先整体改名
]
AFTER_RENAME = [
    # 规划那一套搬出去（注意：这是改名**之后**的旧路径）
    ('packages/visual/minimap.mjs', 'packages/plan/minimap.mjs'),
    ('packages/visual/navloop.mjs', 'packages/plan/navloop.mjs'),
    ('packages/visual/planner.mjs', 'packages/plan/planner.mjs'),
    ('packages/visual/walkmap.js', 'packages/plan/walkmap.js'),
    ('packages/visual/plan', 'packages/plan/plan'),
    # 装配层的 CLI 挪到仓库根 tools/
    ('packages/visual/tools/minimap.mjs', 'tools/minimap.mjs'),
    ('packages/visual/tools/step1.mjs', 'tools/step1.mjs'),
    ('packages/visual/tools/bench.mjs', 'tools/bench-vision.mjs'),
    # 语义 / 伺服归位
    ('packages/semantic', 'packages/visual/semantic'),
    ('packages/servo', 'packages/plan/servo'),
]

SKIP_DIRS = {'node_modules', '.git', 'runs', 'out', 'attic', 'datasets', 'models', 'vendor', '__pycache__'}


def sh(*args):
    return subprocess.run(args, cwd=ROOT, check=True, capture_output=True, text=True).stdout


def git_mv(src, dst):
    os.makedirs(os.path.dirname(os.path.join(ROOT, dst)), exist_ok=True)
    if os.path.isdir(os.path.join(ROOT, src)):
        # 目录：先建目标再逐项 mv（git mv 目录要求目标不存在）
        os.makedirs(os.path.join(ROOT, dst), exist_ok=True)
        for name in os.listdir(os.path.join(ROOT, src)):
            git_mv(os.path.join(src, name), os.path.join(dst, name))
        os.rmdir(os.path.join(ROOT, src))
    else:
        sh('git', 'mv', src, dst)


def build_map():
    """旧相对路径 → 新相对路径（文件级）"""
    m = {}
    for old, new in DIR_MOVES + AFTER_RENAME:
        m[old] = new
    return m


def remap(path, table):
    """最长前缀匹配；返回新路径（可能等于原路径）"""
    best = None
    for old, new in table.items():
        if path == old or path.startswith(old + '/'):
            if best is None or len(old) > len(best[0]):
                best = (old, new)
    if best is None:
        return path
    old, new = best
    return new + path[len(old):]


IMPORT_RE = re.compile(
    r"""(from\s*['"])(\.[^'"]+)(['"])"""          # import x from './x'
    r"""|(import\s*\(\s*['"])(\.[^'"]+)(['"]\s*\))"""  # import('./x')
    r"""|(^\s*import\s*['"])(\.[^'"]+)(['"])""",       # import './x'（副作用）
    re.M,
)


def rewrite_file(abs_path, table):
    rel = os.path.relpath(abs_path, ROOT).replace('\\', '/')
    with open(abs_path, encoding='utf-8') as f:
        src = f.read()
    changed = [0]

    def repl(mo):
        for spec_i in (2, 5, 8):
            spec = mo.group(spec_i)
            if spec is None:
                continue
            target_old = os.path.normpath(os.path.join(os.path.dirname(rel), spec)).replace('\\', '/')
            target_new = remap(target_old, table)
            self_new = remap(rel, table)
            if target_new == target_old and self_new == rel:
                return mo.group(0)
            new_spec = os.path.relpath(os.path.join(ROOT, target_new), os.path.dirname(os.path.join(ROOT, self_new))).replace('\\', '/')
            if not new_spec.startswith('.'):
                new_spec = './' + new_spec
            if new_spec != spec:
                changed[0] += 1
                prefix = mo.group(spec_i - 1)
                suffix = mo.group(spec_i + 1)
                return prefix + new_spec + suffix
            return mo.group(0)
        return mo.group(0)

    out = IMPORT_RE.sub(repl, src)
    if out != src:
        with open(abs_path, 'w', encoding='utf-8', newline='') as f:
            f.write(out)
    return changed[0]


def walk_sources():
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if name.endswith(('.mjs', '.js')):
                yield os.path.join(dirpath, name)


def main():
    table = build_map()
    # 1) 物理搬迁
    for old, new in DIR_MOVES + AFTER_RENAME:
        src, dst = os.path.join(ROOT, old), os.path.join(ROOT, new)
        if not os.path.exists(src):
            print(f'  ! 跳过（不存在）{old}')
            continue
        git_mv(old, new)
        print(f'  moved {old} → {new}')

    # 2) 重算 import
    total = files = 0
    for f in walk_sources():
        n = rewrite_file(f, table)
        if n:
            total += n
            files += 1
    print(f'\n  import 重写：{total} 处 / {files} 个文件')


if __name__ == '__main__':
    main()
