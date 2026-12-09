#!/usr/bin/env bash
# Replica 子集下载器 —— 8 场景 × ~420MB ≈ 3.3GB。
#
# ## 为什么不用 huggingface-cli / hf_hub_download
#   · 官方 huggingface.co 在这台机器上**握手都过不去**（curl 35: SSL/TLS 失败）；
#   · hf-mirror.com 单连接只有 ~900 KB/s（3.3GB 要一小时）；
#   · 但同一个文件**多连接分块**能到 ~3.8 MB/s（实测 4×8MB 并发达 3831 KB/s）。
#   ⇒ 自己写分块并发 + 断点续传，比官方工具快 4 倍。
#
# ## 用法
#   bash fetch-replica.sh              # 全部 8 个场景
#   bash fetch-replica.sh office0 room0  # 只下指定的
#
# 断点续传：每个文件下成 <name>.tar.part，完整后改名 <name>.tar。
# 重跑会跳过已完成的、继承未完成的。
set -u

BASE="https://hf-mirror.com/datasets/helioom/3dvlm-replica_subset/resolve/main/replica"
DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="$DIR/scenes"
PARTS=6          # 并发连接数（实测 4 就够，6 更快一点）
mkdir -p "$OUT"

SCENES=("$@")
if [ ${#SCENES[@]} -eq 0 ]; then
  SCENES=(office0 office1 office2 office3 office4 room0 room1 room2)
fi

# 取重定向后的真实地址（xet-bridge 的签名 URL，带 Expires）
resolve() {
  curl -sS -o /dev/null -w "%{url_effective}" -L --max-time 30 -r 0-1 "$BASE/$1.tar"
}

for name in "${SCENES[@]}"; do
  final="$OUT/$name.tar"
  [ -f "$final" ] && { echo "[skip] $name 已存在"; continue; }

  echo "=== $name ==="
  real=$(resolve "$name")
  case "$real" in
    http*) ;;
    *) echo "  [FAIL] 解析地址失败"; continue ;;
  esac

  # 拿总大小。
  # 🔴 不能只用 HEAD：xet-bridge 的 HEAD 只给 `Content-Length`，
  #    而 GET 带 range 才给 `Content-Range: bytes 0-1/<total>`。
  #    两种都试，以 GET 的为准（HEAD 在代理隧道下可能被改写）。
  #    还要注意这台机器走 HTTP 代理，首行是 `HTTP/1.1 200 Connection Established`，
  #    所以只认带 `bytes 0-<n>/<total>` 形状的那一行。
  size_of() {
    curl -sS -o /dev/null -D - --max-time 30 -r 0-1 "$1" 2>/dev/null \
      | tr -d '\r' | awk -F'bytes [0-9]+-[0-9]+/' 'tolower($0) ~ /content-range:/ && NF>1 {print $2; exit}'
  }
  total=$(size_of "$real")
  if [ -z "$total" ]; then
    echo "  · range 探测失败，改用 HEAD 的 Content-Length 并重取签名"
    real=$(resolve "$name")
    total=$(curl -sSI --max-time 30 "$real" 2>/dev/null | tr -d '\r' \
      | awk 'tolower($1)=="content-length:"{print $2; exit}')
  fi
  if [ -z "$total" ]; then
    echo "  [FAIL] 拿不到文件大小，跳过"
    continue
  fi
  echo "  大小 $((total/1048576)) MB，分 $PARTS 段并发"

  chunk=$(( (total + PARTS - 1) / PARTS ))
  #
  # 🔴 断点续传：**不能** rm -f 已有分片。
  #   第一版就是这么写的，结果每一轮重跑都从零开始，慢网络下永远跑不完
  #   （实测下到 4/6 段被打断，重跑就全删了）。
  #   现在：分片大小和目标一致的直接跳过；不一致或缺失的才重下。
  #
  for i in $(seq 0 $((PARTS-1))); do
    s=$(( i * chunk ))
    e=$(( s + chunk - 1 ))
    [ $e -ge $total ] && e=$(( total - 1 ))
    want=$(( e - s + 1 ))
    have=$(stat -c %s "$OUT/$name.p$i" 2>/dev/null || echo 0)
    if [ "$have" = "$want" ]; then
      echo "  · 段 $i 已完成（$((want/1048576)) MB），跳过"
      continue
    fi
    (
      for try in 1 2 3; do
        u="$real"
        if [ $try -gt 1 ]; then u=$(resolve "$name"); fi
        curl -sS -L --max-time 1800 -r "$s-$e" -o "$OUT/$name.p$i" "$u" && exit 0
        echo "  [retry $try] $name 段 $i"
      done
      exit 1
    ) &
  done
  wait

  # 校验分段齐全再合并
  ok=1
  for i in $(seq 0 $((PARTS-1))); do
    s=$(( i * chunk )); e=$(( s + chunk - 1 ))
    [ $e -ge $total ] && e=$(( total - 1 ))
    want=$(( e - s + 1 ))
    have=$(stat -c %s "$OUT/$name.p$i" 2>/dev/null || echo 0)
    [ "$have" != "$want" ] && { echo "  [FAIL] 段 $i 大小 $have ≠ $want"; ok=0; }
  done
  if [ $ok -eq 1 ]; then
    cat "$OUT/$name".p* > "$final.tmp" && mv "$final.tmp" "$final"
    rm -f "$OUT/$name".p*
    echo "  [ok] $name.tar $(( $(stat -c %s "$final") / 1048576 )) MB"
  else
    echo "  [FAIL] $name 分段不全，保留 .p* 以便重跑续传"
  fi
done

echo "=== 完成。校验：==="
for f in "$OUT"/*.tar; do
  [ -e "$f" ] || continue
  printf '  %-14s %6d MB  %s\n' "$(basename "$f")" $(( $(stat -c %s "$f") / 1048576 )) \
    "$(tar -tf "$f" >/dev/null 2>&1 && echo OK || echo '损坏')"
done
