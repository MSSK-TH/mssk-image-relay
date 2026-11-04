#!/bin/bash
# memguard.sh —— 逐容器内存守护（2026-11-04 重写）
#
# 为什么要重写：
#   旧版只看「整机 free -m 百分比 ≥85%」才动手，而 11-04 那次 image-web 是被
#   **自己的 cgroup 上限（300M）** 撑爆的 —— 整机当时才用 40%，旧版永远看不见。
#   而且旧版重启的是 openclaw-gateway（10-21 起就 disabled 的空服务），等于空转。
#
# 现在的做法：
#   逐个容器读 cgroup 的 memory.current / memory.max，
#   达到上限的 WARN_PCT% 就**只重启那一个容器**，并写 journal。
#   同容器有 COOLDOWN 冷却，避免重启风暴。
#
# 由 memguard.timer 每 2 分钟触发（oneshot，跑完就结束，不做常驻进程）。

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

WARN_PCT=${WARN_PCT:-85}        # 达到上限的这个百分比就重启该容器
COOLDOWN=${COOLDOWN:-600}       # 同一容器冷却秒数（10 分钟）
MIN_LIMIT=$((64 * 1024 * 1024)) # 上限小于 64M 的容器跳过（正常不会触发）
STATE=/run/memguard.state
TAG=memguard

now=$(date +%s)
touch "$STATE" 2>/dev/null

containers=$(docker ps --format '{{.Names}}' 2>/dev/null)
if [ -z "$containers" ]; then
  echo "$TAG: 没有运行中的容器，跳过"
  exit 0
fi

for c in $containers; do
  cid=$(docker inspect -f '{{.Id}}' "$c" 2>/dev/null) || continue
  f="/sys/fs/cgroup/system.slice/docker-$cid.scope"
  [ -f "$f/memory.current" ] || continue
  [ -f "$f/memory.max" ] || continue

  cur=$(cat "$f/memory.current" 2>/dev/null) || continue
  max=$(cat "$f/memory.max" 2>/dev/null) || continue
  [ "$max" = "max" ] && continue           # 没设上限的容器不管
  [ "$max" -lt "$MIN_LIMIT" ] && continue

  pct=$(( cur * 100 / max ))
  [ "$pct" -lt "$WARN_PCT" ] && continue

  last=$(awk -v k="$c" '$1==k {print $2}' "$STATE" 2>/dev/null | tail -1)
  if [ -n "$last" ] && [ $(( now - last )) -lt "$COOLDOWN" ]; then
    left=$(( (COOLDOWN - (now - last)) / 60 + 1 ))
    echo "$TAG: $c 已 ${pct}%，但冷却中（约 ${left} 分钟后再评估），不重复重启"
    continue
  fi

  echo "$TAG: $c 内存 ${pct}%（$(( cur / 1048576 ))M / $(( max / 1048576 ))M）→ 重启该容器"
  if docker restart "$c" >/dev/null 2>&1; then
    echo "$TAG: $c 重启完成"
  else
    echo "$TAG: $c 重启失败"
  fi
  awk -v k="$c" '$1!=k' "$STATE" > "$STATE.tmp" 2>/dev/null && mv "$STATE.tmp" "$STATE"
  echo "$c $now" >> "$STATE"
done

# 整机层面只告警、不动手：逐容器已经兜住了，整机还紧张说明是配置问题
read -r _ total used _ < <(free -m | awk '/^Mem:/{print $0}')
host_pct=$(( used * 100 / total ))
if [ "$host_pct" -ge 92 ]; then
  echo "$TAG: ⚠️ 整机内存 ${host_pct}%（${used}M / ${total}M），逐容器都没超限，检查是否有进程泄漏"
fi

exit 0
