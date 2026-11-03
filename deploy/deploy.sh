#!/usr/bin/env bash
# =============================================================================
#  P1 - 部署 new-api 中转站
#
#  做的事：
#    1. 检查 Docker，没有就装
#    2. 交互式收集域名与后台密码，生成 .env
#    3. 预检：域名解析、端口占用（80 / 8443）
#    4. 拉镜像并启动 new-api + Caddy
#    5. 自检：容器状态、本机健康、HTTPS
#
#  用法：
#    sudo bash deploy.sh
#
#  ⚠️⚠️ 端口规划（这台机器上已有 Xray VPN 占用 443）⚠️⚠️
#    - 443  -> 留给 Xray VPN，本脚本与编排都不碰
#    - 80   -> Caddy，ACME 证书校验 + HTTP 跳转
#    - 8443 -> Caddy，中转站正式入口
#
#    如果这台机器上还有别的服务占了 80 或 8443，脚本会提示。
#
#  前置条件：
#    - 已跑过 harden.sh（或至少已放行 80 / 8443）
#    - 域名已解析到本机公网 IP（A 记录）
#    - 80 / 8443 可从公网访问（否则 Let's Encrypt 签发会失败）
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

REL_PORT="${REL_PORT:-8443}"

log()  { printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "请用 root 运行（sudo bash deploy.sh）"

# ---------------------------------------------------------------------------
# 0. 读取 .env（安全解析，不用 source）
#    ⚠️ 不能用 source：ADMIN_PASS_HASH 里的 $2a$14$ 会被当作变量展开而损坏
# ---------------------------------------------------------------------------
read_env() {
  local key="$1"
  [[ -f .env ]] || return 1
  local line
  line="$(grep -E "^${key}=" .env | tail -n1 || true)"
  [[ -n "$line" ]] || return 1
  local val="${line#*=}"
  val="${val%\"}"; val="${val#\"}"
  val="${val%\'}"; val="${val#\'}"
  printf '%s' "$val"
}

# ---------------------------------------------------------------------------
# 1. Docker
# ---------------------------------------------------------------------------
if command -v docker >/dev/null 2>&1; then
  log "Docker 已安装：$(docker --version)"
else
  warn "未检测到 Docker —— 这台机器上是否已有其他服务？"
  read -rp "继续安装 Docker？[y/N] " _ans
  [[ "${_ans:-N}" =~ ^[Yy]$ ]] || die "已取消"
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

if docker compose version >/dev/null 2>&1; then
  DC="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  DC="docker-compose"
else
  die "未找到 docker compose 插件"
fi
log "使用命令：$DC"

# ---------------------------------------------------------------------------
# 2. 收集配置
#
#    两种方式，优先级从高到低：
#      ① 环境变量（非交互，供 agent / 自动化使用）
#           RELAY_DOMAIN_OVERRIDE   中转站域名
#           ADMIN_USER_OVERRIDE     后台用户名（默认 admin）
#           RELAY_ADMIN_PASSWORD    后台密码
#      ② 交互式输入（人类手动跑脚本时）
#
#    ⚠️ 密码绝不落盘为明文：只用环境变量传入，随即算出哈希写入 .env，
#       然后立刻 unset。
# ---------------------------------------------------------------------------
RELAY_DOMAIN="$(read_env RELAY_DOMAIN || true)"
ADMIN_USER="$(read_env ADMIN_USER || true)"
ADMIN_PASS_HASH="$(read_env ADMIN_PASS_HASH || true)"

# 环境变量覆盖（仅当 .env 里还没有时）
[[ -z "$RELAY_DOMAIN" && -n "${RELAY_DOMAIN_OVERRIDE:-}" ]] && RELAY_DOMAIN="$RELAY_DOMAIN_OVERRIDE"
[[ -z "$ADMIN_USER"    && -n "${ADMIN_USER_OVERRIDE:-}"    ]] && ADMIN_USER="$ADMIN_USER_OVERRIDE"

if [[ -n "$RELAY_DOMAIN" && -n "$ADMIN_PASS_HASH" ]]; then
  log ".env 已存在且完整，沿用现有配置（域名：$RELAY_DOMAIN）"
else
  # ---- 域名 ----
  if [[ -z "$RELAY_DOMAIN" ]]; then
    if [[ -t 0 ]]; then
      echo
      read -rp "请输入中转站域名（已解析到本机）: " RELAY_DOMAIN
    else
      die "缺少域名，且当前不是交互终端。请用环境变量传入：
     RELAY_DOMAIN_OVERRIDE=relay.example.com RELAY_ADMIN_PASSWORD='密码' bash deploy.sh"
    fi
  fi
  [[ -n "$RELAY_DOMAIN" ]] || die "域名不能为空"
  log "域名：$RELAY_DOMAIN"

  # ---- 用户名 ----
  if [[ -z "$ADMIN_USER" ]]; then
    if [[ -t 0 ]]; then
      read -rp "请输入后台 Basic Auth 用户名 [admin]: " ADMIN_USER
    fi
    ADMIN_USER="${ADMIN_USER:-admin}"
  fi
  log "Basic Auth 用户名：$ADMIN_USER"

  # ---- 密码 ----
  ADMIN_PASS="${RELAY_ADMIN_PASSWORD:-}"
  if [[ -z "$ADMIN_PASS" ]]; then
    if [[ ! -t 0 ]]; then
      die "缺少密码，且当前不是交互终端。请用环境变量传入：
     RELAY_ADMIN_PASSWORD='你的密码' bash deploy.sh"
    fi
    while true; do
      read -rsp "请输入后台 Basic Auth 密码: " ADMIN_PASS; echo
      read -rsp "再输入一次确认: " ADMIN_PASS2; echo
      [[ "$ADMIN_PASS" == "$ADMIN_PASS2" ]] && break
      warn "两次输入不一致，重试"
    done
  else
    log "已从环境变量 RELAY_ADMIN_PASSWORD 读取密码"
  fi
  [[ ${#ADMIN_PASS} -ge 8 ]] || die "密码至少 8 位"

  log "生成密码哈希"
  ADMIN_PASS_HASH="$(docker run --rm caddy:2-alpine caddy hash-password --plaintext "$ADMIN_PASS")"
  [[ -n "$ADMIN_PASS_HASH" ]] || die "密码哈希生成失败"

  # 加引号写入，避免后续任何解析歧义
  cat > .env <<EOF
RELAY_DOMAIN="$RELAY_DOMAIN"
ADMIN_USER="$ADMIN_USER"
ADMIN_PASS_HASH='$ADMIN_PASS_HASH'
EOF
  chmod 600 .env
  log "已写入 .env（权限 600，只含哈希不含明文）"

  # 立刻清掉明文
  unset ADMIN_PASS ADMIN_PASS2 RELAY_ADMIN_PASSWORD
fi

# ---------------------------------------------------------------------------
# 3. 数据目录
# ---------------------------------------------------------------------------
log "创建数据目录"
mkdir -p data logs
chmod 755 data logs

# ---------------------------------------------------------------------------
# 4. 预检
# ---------------------------------------------------------------------------
log "===== 预检 ====="

# 4.1 确认 443 是 Xray 在用（仅提示，不做任何改动）
if ss -lntp 2>/dev/null | grep -q ':443 '; then
  log "443 已被占用（预期是 Xray VPN），本编排不会触碰它 —— 正确"
else
  warn "443 当前没有监听。如果你以为 Xray 在跑，请检查 VPN 状态。"
fi

# 4.2 域名解析
#
# ⚠️ 注意：这台机器若已配置代理，api.ipify.org 可能返回代理 IP 而非本机 IP。
#    因此这里只用 DNS 解析结果做提示，不强制拦截。
PUBLIC_IP="$(curl -fsS --max-time 10 https://api.ipify.org 2>/dev/null || echo '')"
RESOLVED_IP="$(getent hosts "$RELAY_DOMAIN" 2>/dev/null | awk '{print $1}' | head -n1 || echo '')"

echo "  检测到的公网出口 : ${PUBLIC_IP:-获取失败}"
echo "  ${RELAY_DOMAIN} 解析到 : ${RESOLVED_IP:-解析失败}"
echo "  （若本机有代理，上面的出口 IP 可能不准，请以域名解析结果为准）"

if [[ -z "$RESOLVED_IP" ]]; then
  warn "无法解析域名 $RELAY_DOMAIN —— 证书签发一定会失败"
  read -rp "  仍要继续？[y/N] " _ans
  [[ "${_ans:-N}" =~ ^[Yy]$ ]] || die "已取消"
else
  log "域名可解析"
fi

# 4.3 端口占用（80 / 8443）
for p in 80 "$REL_PORT"; do
  if ss -lntp 2>/dev/null | grep -q ":${p} "; then
    warn "端口 ${p} 已被占用："
    ss -lntp 2>/dev/null | grep ":${p} " | sed 's/^/    /'
    read -rp "  继续（Caddy 会启动失败）？[y/N] " _ans
    [[ "${_ans:-N}" =~ ^[Yy]$ ]] || die "已取消"
  fi
done

# ---------------------------------------------------------------------------
# 5. 启动
# ---------------------------------------------------------------------------
log "拉取镜像并启动"
$DC pull
$DC up -d

log "等待服务就绪"
sleep 12

# ---------------------------------------------------------------------------
# 6. 自检
# ---------------------------------------------------------------------------
echo
log "===== 自检 ====="
$DC ps

echo
if curl -fsS --max-time 10 "http://127.0.0.1:3000/api/status" >/dev/null 2>&1; then
  log "[OK] new-api 本机健康检查通过"
else
  warn "[!] new-api 本机健康检查失败，查看日志：$DC logs --tail=50 new-api"
fi

echo
RELAY_BASE="https://${RELAY_DOMAIN}:${REL_PORT}"
if curl -fsS --max-time 25 "${RELAY_BASE}/api/status" >/dev/null 2>&1; then
  log "[OK] HTTPS 访问正常，证书已签发"
else
  warn "[!] HTTPS 尚未就绪。常见原因："
  echo "     - 域名未解析到本机公网 IP"
  echo "     - 80 或 ${REL_PORT} 未放行（云厂商安全组 + 本机 nftables）"
  echo "     - 证书签发需要 30-60 秒，可稍后重试"
  echo "     - 若 443 被 Xray 占用且 80 也不通，证书可能签不下来"
  echo "   查看日志：$DC logs --tail=50 caddy"
fi

cat <<EOF

=============================================================================
 部署流程结束

 后台地址： ${RELAY_BASE}
   （先弹 Basic Auth，用 ${ADMIN_USER} / 你设的密码）
   进入后是 new-api 登录页，首次默认： root / 123456
   [!] 登录后立刻修改 root 密码！

 中继地址（给 Codex CLI 用）：
   ${RELAY_BASE}/v1

 端口说明：
   443  -> Xray VPN（本编排未触碰）
   80   -> Caddy，仅 ACME 校验与跳转
   ${REL_PORT} -> Caddy，中转站入口

 下一步：
   1. 登录后台 -> 添加渠道（类型选 Codex，密钥填 OAuth JSON）
   2. 创建团队令牌（每人一个）
   3. 参考 ../docs/03-渠道配置指南.md

 常用命令：
   状态： $DC ps
   日志： $DC logs -f new-api
   重启： $DC restart
   升级： $DC pull && $DC up -d
   停止： $DC down
=============================================================================
EOF
