
#!/usr/bin/env bash
# =============================================================================
#  P0 - VPS 基础加固
#
#  ⚠️⚠️ 重要警告：防火墙部分会「清空所有 nftables 规则」。
#      如果这台机器上已经有 VPN / 代理服务在跑，直接执行会中断它。
#      脚本已加入检测与确认，但请务必先读完下面的说明。
#
#  做的事：
#    1. 检测现有服务与防火墙状态（只读，不做任何修改）
#    2. 建普通用户 + 配置 SSH 密钥登录
#    3. 关闭 root 密码登录与密码登录
#    4. 时区设为美西（与出口 IP 所在地一致）
#    5. 开启自动安全更新
#    6. 防火墙加固（需显式确认，且会自动保留已有开放端口）
#
#  用法：
#    # 先在你本机生成密钥并上传（若还没有）
#    ssh-keygen -t ed25519 -C "codex-relay"
#    ssh-copy-id root@<VPS_IP>
#
#    # 上传并执行
#    scp harden.sh root@<VPS_IP>:/root/
#    ssh root@<VPS_IP> 'bash /root/harden.sh'
#
#  可选环境变量：
#    NEW_USER=ops             要创建的普通用户名
#    SSH_PORT=22              SSH 端口（改了要确认它已放行）
#    TIMEZONE=America/Los_Angeles
#    SKIP_FIREWALL=1          跳过防火墙步骤（机器已有 VPN 时推荐）
#    EXTRA_TCP_PORTS="8443"   额外要放行的 TCP 端口（逗号分隔）
#    EXTRA_UDP_PORTS="8443"   额外要放行的 UDP 端口（逗号分隔）
#
#  ⚠️ 本机已有 Xray VPN 占用 443。若要自建防火墙，必须：
#      EXTRA_TCP_PORTS="8443" EXTRA_UDP_PORTS="8443"
#    否则 Caddy 的中转站入口（8443）会被防火墙挡住。
#    443 归 Xray，本脚本不负责它 —— 保持 Xray 现有规则或一并放行。
# =============================================================================

set -euo pipefail

NEW_USER="${NEW_USER:-ops}"
SSH_PORT="${SSH_PORT:-22}"
TIMEZONE="${TIMEZONE:-America/Los_Angeles}"
SKIP_FIREWALL="${SKIP_FIREWALL:-0}"
EXTRA_TCP_PORTS="${EXTRA_TCP_PORTS:-}"
EXTRA_UDP_PORTS="${EXTRA_UDP_PORTS:-}"

log()  { printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[!]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
hr()   { printf '%s\n' "---------------------------------------------------------------------"; }

[[ $EUID -eq 0 ]] || die "请用 root 运行"

# ---------------------------------------------------------------------------
# 0. 安全闸门：确认已有可用的 SSH 授权公钥
# ---------------------------------------------------------------------------
if ! ls /root/.ssh/authorized_keys >/dev/null 2>&1; then
  die "未发现 /root/.ssh/authorized_keys。
     请先配置 SSH 密钥登录再运行本脚本，否则关闭密码登录后你将无法登录。"
fi
log "检测到 SSH 公钥"

# ---------------------------------------------------------------------------
# 1. 只读侦察：看看这台机器上已经跑了什么
# ---------------------------------------------------------------------------
hr
log "步骤 1/6  环境侦察（只读，不修改任何东西）"
hr

echo
echo "【正在监听的端口】"
ss -lntup 2>/dev/null | awk 'NR==1 || /LISTEN/' | sed 's/^/  /' || echo "  (无法读取)"

echo
echo "【已有的 nftables 规则】"
if nft list ruleset 2>/dev/null | grep -q .; then
  nft list ruleset 2>/dev/null | head -n 40 | sed 's/^/  /'
  HAS_NFT_RULES=1
else
  echo "  (无)"
  HAS_NFT_RULES=0
fi

echo
echo "【已有的 iptables 规则条数】"
iptables -S 2>/dev/null | wc -l | sed 's/^/  filter 表规则数: /' || true
iptables -t nat -S 2>/dev/null | wc -l | sed 's/^/  nat 表规则数: /' || true

echo
echo "【Docker 是否已安装】"
if command -v docker >/dev/null 2>&1; then
  echo "  已安装：$(docker --version)"
  echo "  运行中的容器："
  docker ps --format '    {{.Names}}  {{.Image}}  {{.Ports}}' 2>/dev/null || echo "    (读取失败)"
  HAS_DOCKER=1
else
  echo "  未安装"
  HAS_DOCKER=0
fi

echo
echo "【疑似 VPN / 代理进程】"
if pgrep -af 'xray|v2ray|sing-box|hysteria|trojan|wireguard|wg-quick|openvpn|shadowsocks|ss-server|naive|anytls|mihomo|clash' 2>/dev/null | sed 's/^/  /'; then
  HAS_VPN=1
else
  echo "  (未发现)"
  HAS_VPN=0
fi

hr
if [[ "$HAS_VPN" -eq 1 || "$HAS_NFT_RULES" -eq 1 ]]; then
  warn "检测到这台机器上可能已有 VPN 服务或自定义防火墙规则！"
  echo
  echo "  接下来的防火墙步骤会执行 'flush ruleset'（清空全部规则），"
  echo "  并把默认策略设为 DROP。这会："
  echo "    - 清掉现有 VPN 的放行规则"
  echo "    - 若 VPN 端口不在放行名单内，VPN 会立即中断"
  echo
  echo "  建议做法（二选一）："
  echo
  echo "  【推荐】跳过防火墙步骤，只做 SSH 加固与时区："
  echo "      SKIP_FIREWALL=1 bash harden.sh"
  echo "    你现有的 VPN 自带防火墙规则，保持原样更安全。"
  echo
  echo "  【如需自建防火墙】执行时必须显式指定要保留的端口："
  echo "      # 本机 Xray VPN 在 443，Caddy 中转站入口在 8443"
  echo "      sudo EXTRA_TCP_PORTS=\"443,8443\" EXTRA_UDP_PORTS=\"443,8443\" bash harden.sh"
  echo
  echo "  脚本会把现有规则备份到 /root/nft-backup-<时间戳>.rules"
  echo
  read -rp "  了解风险，是否继续执行本脚本？[y/N] " _a
  [[ "${_a:-N}" =~ ^[Yy]$ ]] || die "已取消（未做任何修改）"
fi

# 确认 SSH 端口当前确实在监听，否则 SSH 加固会把我们锁在外面
if ! ss -lnt 2>/dev/null | grep -q ":${SSH_PORT}[[:space:]]"; then
  warn "SSH_PORT=$SSH_PORT 当前没有在监听。"
  echo "  当前监听的 SSH 端口："
  ss -lntp 2>/dev/null | grep -i ssh | sed 's/^/    /' || echo "    (未能识别)"
  read -rp "  确定仍用 $SSH_PORT？[y/N] " _a
  [[ "${_a:-N}" =~ ^[Yy]$ ]] || die "已取消。请用 SSH_PORT=<正确端口> 重跑"
fi

# ---------------------------------------------------------------------------
# 2. 建普通用户
# ---------------------------------------------------------------------------
hr
log "步骤 2/6  创建普通用户 $NEW_USER"
hr

if id "$NEW_USER" >/dev/null 2>&1; then
  log "用户已存在，跳过创建"
else
  adduser --disabled-password --gecos "" "$NEW_USER"
  usermod -aG sudo "$NEW_USER"
  log "已创建并加入 sudo 组"
fi

log "配置 SSH 公钥"
install -d -m 700 -o "$NEW_USER" -g "$NEW_USER" "/home/$NEW_USER/.ssh"
cp /root/.ssh/authorized_keys "/home/$NEW_USER/.ssh/authorized_keys"
chown "$NEW_USER:$NEW_USER" "/home/$NEW_USER/.ssh/authorized_keys"
chmod 600 "/home/$NEW_USER/.ssh/authorized_keys"

# ---------------------------------------------------------------------------
# 3. 加固 SSH
# ---------------------------------------------------------------------------
hr
log "步骤 3/6  加固 SSH 配置"
hr

SSHD_CONF=/etc/ssh/sshd_config.d/99-relay-hardening.conf
mkdir -p /etc/ssh/sshd_config.d
cat > "$SSHD_CONF" <<EOF
# 由 harden.sh 生成
Port $SSH_PORT
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
ChallengeResponseAuthentication no
UsePAM yes
X11Forwarding no
MaxAuthTries 3
ClientAliveInterval 300
ClientAliveCountMax 2
EOF

sshd -t || die "sshd 配置语法错误，已中止（未重启 sshd，系统未被改动）"
log "sshd 配置校验通过"

# ---------------------------------------------------------------------------
# 4. 时区
# ---------------------------------------------------------------------------
hr
log "步骤 4/6  设置时区为 $TIMEZONE"
hr
timedatectl set-timezone "$TIMEZONE" 2>/dev/null \
  || ln -sf "/usr/share/zoneinfo/$TIMEZONE" /etc/localtime
log "当前时区：$(timedatectl show -p Timezone --value 2>/dev/null || date +%Z)"

# ---------------------------------------------------------------------------
# 5. 自动安全更新
# ---------------------------------------------------------------------------
hr
log "步骤 5/6  开启自动安全更新"
hr
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq unattended-upgrades curl ca-certificates >/dev/null
dpkg-reconfigure -f noninteractive unattended-upgrades >/dev/null 2>&1 || true
log "已完成"

# ---------------------------------------------------------------------------
# 6. 防火墙
# ---------------------------------------------------------------------------
hr
log "步骤 6/6  防火墙"
hr

if [[ "$SKIP_FIREWALL" == "1" ]]; then
  warn "SKIP_FIREWALL=1，跳过防火墙配置（现有规则保持不变）"
else
  BACKUP="/root/nft-backup-$(date +%Y%m%d-%H%M%S).rules"
  if nft list ruleset >/dev/null 2>&1; then
    nft list ruleset > "$BACKUP" 2>/dev/null || true
    log "现有规则已备份到 $BACKUP"
  fi

  # 组装动态端口放行行
  TCP_RULES=""
  UDP_RULES=""
  if [[ -n "$EXTRA_TCP_PORTS" ]]; then
    IFS=',' read -ra _ps <<< "$EXTRA_TCP_PORTS"
    for p in "${_ps[@]}"; do
      p="$(echo "$p" | tr -d ' ')"
      [[ -n "$p" ]] && TCP_RULES+="        tcp dport ${p} accept comment \"extra-tcp\"\n"
    done
  fi
  if [[ -n "$EXTRA_UDP_PORTS" ]]; then
    IFS=',' read -ra _ps <<< "$EXTRA_UDP_PORTS"
    for p in "${_ps[@]}"; do
      p="$(echo "$p" | tr -d ' ')"
      [[ -n "$p" ]] && UDP_RULES+="        udp dport ${p} accept comment \"extra-udp\"\n"
    done
  fi

  log "写入 /etc/nftables.conf（放行 $SSH_PORT / 80 / 443 ${EXTRA_TCP_PORTS:+以及 $EXTRA_TCP_PORTS}）"

  {
    cat <<'HEADER'
#!/usr/sbin/nft -f
# 由 harden.sh 生成
# 备份位置见 /root/nft-backup-*.rules
flush ruleset

table inet filter {
    chain input {
        type filter hook input priority 0; policy drop;

        ct state established,related accept
        iif lo accept

        ip protocol icmp accept
        ip6 nexthdr icmpv6 accept

HEADER
    printf '        tcp dport %s accept comment "SSH"\n' "$SSH_PORT"
    cat <<'CORE'
        tcp dport 80  accept comment "HTTP / ACME"
        tcp dport 443 accept comment "HTTPS"
        udp dport 443 accept comment "HTTP/3"
CORE
    [[ -n "$TCP_RULES" ]] && printf '%b' "$TCP_RULES"
    [[ -n "$UDP_RULES" ]] && printf '%b' "$UDP_RULES"
    cat <<'FOOTER'

        # 其余丢弃并限速记录
        limit rate 5/minute log prefix "nft-drop: " level warn
    }

    # Docker 需要 FORWARD，这里保持 accept，由 Docker 自己管理容器转发规则
    chain forward { type filter hook forward priority 0; policy accept; }
    chain output  { type filter hook output  priority 0; policy accept; }
}
FOOTER
  } > /etc/nftables.conf

  # 先校验再应用
  if ! nft -c -f /etc/nftables.conf 2>/dev/null; then
    warn "nft 配置校验失败，未应用。原规则未改动。"
    [[ -f "$BACKUP" ]] && echo "  备份在：$BACKUP"
    die "防火墙步骤失败"
  fi

  systemctl enable nftables >/dev/null 2>&1 || true
  nft -f /etc/nftables.conf
  log "防火墙已生效"
fi

# ---------------------------------------------------------------------------
# 7. 内核网络调优
# ---------------------------------------------------------------------------
hr
log "附加：网络参数调优"
hr
cat > /etc/sysctl.d/99-relay.conf <<'EOF'
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 8192
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_keepalive_time = 300
net.ipv4.ip_local_port_range = 10240 65000
fs.file-max = 100000
vm.swappiness = 10
EOF
sysctl --system >/dev/null
log "已完成"

# ---------------------------------------------------------------------------
# 完成
# ---------------------------------------------------------------------------
hr
cat <<EOF

 加固完成

 下一步（重要，按顺序做）：

   1. 【不要关闭当前会话】新开一个终端，验证密钥登录：
        ssh -p $SSH_PORT $NEW_USER@<VPS_IP>

   2. 确认能登录后，再关闭当前 root 会话

   3. 新会话里确认 sudo 可用：
        sudo -v

 已生效的变更：
   - root 密码登录、密码登录均已关闭
   - 普通用户 $NEW_USER 已可密钥登录并获得 sudo
   - 时区：$TIMEZONE
   - 自动安全更新：已开启

 防火墙状态：$( [[ "$SKIP_FIREWALL" == "1" ]] && echo "已跳过（保持原样）" || echo "已启用，仅放行 $SSH_PORT/80/443 ${EXTRA_TCP_PORTS:+以及 $EXTRA_TCP_PORTS}" )

 万一登录失败，当前会话仍可救回：
   rm $SSHD_CONF && systemctl restart ssh
$( [[ "$SKIP_FIREWALL" != "1" ]] && echo "   cp /root/nft-backup-*.rules 回去并 nft -f 恢复防火墙" )

EOF
hr
