#!/usr/bin/env bash
# =============================================================================
# News Monitor — 开发环境一键初始化（沙盒 / 无 Docker 环境友好，幂等、非交互）
#
# 用法:
#   bash scripts/init-dev.sh [options]
#   npm run init-dev -- [options]
#
# 做什么:
#   1. 确保 Node 版本满足 .nvmrc（沙盒自带 v22.2.0 低于依赖要求的 >=22.12，自动装 v22.23.2）
#   2. npm ci 安装依赖（并检查原生绑定是否完整，避免 optional dep 被静默跳过）
#   3. 安装并启动本地 PostgreSQL 16（apt，无 Docker 也能跑）；创建角色 + 数据库
#   4. 生成 .env.local（本地 DATABASE_URL、随机 ADMIN_TOKEN、本地开发跳过外部凭据源）
#   5. 执行数据库迁移（drizzle/*.sql，幂等）+ 写入开发种子数据
#   6. 自检：typecheck / lint / 单元测试 / 集成测试
#
# 选项:
#   --skip-install    跳过依赖安装
#   --reinstall       强制重装依赖（npm ci）
#   --no-seed         不写开发种子数据
#   --reset-db        清空并重建开发数据库（然后重跑迁移 + 种子）
#   --with-e2e        安装 Playwright Chromium + 建独立 E2E 空库 + 生产构建（E2E 就绪）
#   --no-verify       跳过自检（typecheck / lint / 测试）
#   --status          打印环境状态后退出
#   --stop            停止本地 PostgreSQL 后退出
#   -h, --help        显示帮助
#
# 环境变量:
#   PG_PORT           本地 PostgreSQL 端口（默认采用 cluster 实际端口，通常 5432；
#                     已有 .env.local 时以其中 DATABASE_URL 为准）
#   PG_USER / PG_PASSWORD / PG_DB
#                     本地库角色 / 密码 / 库名（默认 news / news_dev_password / news_monitor）
#   NODE_MIRROR       Node 下载镜像（默认 https://nodejs.org/dist）
#
# 说明:
#   - 脚本可重复执行；已有 .env.local 会被保留（只补齐缺失的 DATABASE_URL / ADMIN_TOKEN）。
#   - 一键就绪后启动开发服务器：npm run dev -- -H 0.0.0.0
#     （沙盒里必须监听 0.0.0.0，预览网关才能从 Pod 外访问）
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="$ROOT/.env.local"
ENV_EXAMPLE="$ROOT/.env.example"

# ---------- 输出辅助 ----------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'
  C_GREEN=$'\033[1;32m'
  C_YELLOW=$'\033[1;33m'
  C_RED=$'\033[1;31m'
  C_CYAN=$'\033[1;36m'
else
  C_RESET='' C_GREEN='' C_YELLOW='' C_RED='' C_CYAN=''
fi

step() { printf '\n%s▶ %s%s\n' "$C_CYAN" "$*" "$C_RESET"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  %s✓ %s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn() { printf '  %s⚠ %s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
die()  { printf '  %s✗ %s%s\n' "$C_RED" "$*" "$C_RESET" >&2; exit 1; }

on_exit() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    printf '\n%s✗ init-dev 失败（退出码 %s）%s\n' "$C_RED" "$code" "$C_RESET" >&2
    printf '  最后执行的命令: %s\n' "${BASH_COMMAND:-?}" >&2
  fi
}
trap on_exit EXIT

usage() {
  sed -n '2,/^# =====/p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//' -e '/^=====/d'
}

# ---------- 参数 ----------
SKIP_INSTALL=0
REINSTALL=0
SEED=1
VERIFY=1
WITH_E2E=0
RESET_DB=0
ACTION=init

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-install) SKIP_INSTALL=1 ;;
    --reinstall)    REINSTALL=1 ;;
    --no-seed)      SEED=0 ;;
    --reset-db)     RESET_DB=1 ;;
    --with-e2e)     WITH_E2E=1 ;;
    --no-verify)    VERIFY=0 ;;
    --status)       ACTION=status ;;
    --stop)         ACTION=stop ;;
    -h|--help)      usage; exit 0 ;;
    *)              printf '未知参数: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# ---------- 常量 / 全局状态 ----------
NODE_REQUIRED="$(tr -d ' \t\r\nv' < "$ROOT/.nvmrc" 2>/dev/null || true)"
[ -n "$NODE_REQUIRED" ] || NODE_REQUIRED="22.23.2"

EXISTING_DATABASE_URL=""
EFFECTIVE_DATABASE_URL=""
REMOTE_DB=0
PG_USER="${PG_USER:-news}"
PG_PASSWORD="${PG_PASSWORD:-news_dev_password}"
PG_DB="${PG_DB:-news_monitor}"
PG_PORT_ENV="${PG_PORT:-}"   # 外部显式指定的端口（可选）
PG_PORT=""                   # 解析后的实际端口；空 = 采用本地 cluster 实际端口（通常 5432）
PG_VER="" PG_CLUSTER="" PG_CLUSTER_PORT="" PG_STATUS="" PG_OWNER="" PG_DATA="" PG_LOG=""
E2E_DB=""
E2E_DATABASE_URL=""

# ---------- 小工具 ----------
# version_ge A B → A >= B（按版本号排序比较）
version_ge() {
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" = "$2" ]
}

# 与 .nvmrc 同 major 且不低于 .nvmrc（对应 package.json engines 的 ^x.y.z）
node_version_ok() {
  local cur="$1" req="$2"
  [ "${cur%%.*}" = "${req%%.*}" ] && version_ge "$cur" "$req"
}

mask_url() {
  printf '%s' "$1" | sed -E 's#(://[^:/@]+):[^@]*@#\1:***@#'
}

read_env_local() {
  local key="$1"
  [ -f "$ENV_FILE" ] || return 0
  local line
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  local val="${line#*=}"
  val="${val#\"}"; val="${val%\"}"
  val="${val#\'}"; val="${val%\'}"
  printf '%s' "$val"
}

# 在 .env.local 里设置 KEY=VALUE（存在则替换该行，不存在则追加；值原样写入，不做 shell 展开）
set_env_local() {
  ENV_KEY="$1" ENV_VAL="$2" node - "$ENV_FILE" <<'NODE'
const fs = require('fs')
const file = process.argv[2]
const key = process.env.ENV_KEY
const val = process.env.ENV_VAL
const lines = fs.readFileSync(file, 'utf8').split('\n')
let found = false
for (let i = 0; i < lines.length; i++) {
  if (lines[i].startsWith(key + '=')) {
    lines[i] = key + '=' + val
    found = true
  }
}
if (!found) lines.push(key + '=' + val)
let text = lines.join('\n')
if (!text.endsWith('\n')) text += '\n'
fs.writeFileSync(file, text)
NODE
}

generate_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))"
  fi
}

# ---------- 读取已有 .env.local 并推导本地库参数 ----------
load_env_settings() {
  EXISTING_DATABASE_URL=""
  if [ -f "$ENV_FILE" ]; then
    EXISTING_DATABASE_URL="$(read_env_local DATABASE_URL)"
  fi

  REMOTE_DB=0
  PG_USER="${PG_USER:-news}"
  PG_PASSWORD="${PG_PASSWORD:-news_dev_password}"
  PG_DB="${PG_DB:-news_monitor}"
  PG_PORT="$PG_PORT_ENV"

  if [ -n "$EXISTING_DATABASE_URL" ]; then
    # postgresql://user:pass@host:port/db
    local re='^postgres(ql)?://([^:@/]+)(:([^@/]*))?@([^:/]+)(:([0-9]+))?/([^?]+)'
    if [[ "$EXISTING_DATABASE_URL" =~ $re ]]; then
      local host="${BASH_REMATCH[5]}"
      case "$host" in
        localhost|127.0.0.1|::1|0.0.0.0)
          PG_USER="${BASH_REMATCH[2]}"
          PG_PASSWORD="${BASH_REMATCH[4]:-}"
          if [ -z "$PG_PORT" ]; then
            PG_PORT="${BASH_REMATCH[7]:-5432}"
          fi
          PG_DB="${BASH_REMATCH[8]}"
          ;;
        *)
          REMOTE_DB=1
          ;;
      esac
    else
      REMOTE_DB=1
    fi
  fi
  EFFECTIVE_DATABASE_URL=""
}

# 端口确定后生成最终连接串（本地 cluster 端口可能在 ensure_postgres 里才确定）
finalize_database_url() {
  if [ "$REMOTE_DB" = 1 ]; then
    EFFECTIVE_DATABASE_URL="$EXISTING_DATABASE_URL"
  else
    EFFECTIVE_DATABASE_URL="postgresql://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${PG_DB}"
  fi
}

# ---------- 1. Node ----------
ensure_node() {
  step "Node.js（.nvmrc → v$NODE_REQUIRED）"
  local current=""
  if command -v node >/dev/null 2>&1; then
    current="$(node -v 2>/dev/null | sed 's/^v//')" || current=""
  fi

  if [ -n "$current" ] && node_version_ok "$current" "$NODE_REQUIRED"; then
    ok "Node v$current 已满足要求（>= v$NODE_REQUIRED）"
    return 0
  fi

  if [ -n "$current" ]; then
    info "当前 Node v$current 不满足要求（需要 v$NODE_REQUIRED；vitest/vite 需要 >=22.12），自动安装…"
  else
    info "未找到 node，自动安装 v$NODE_REQUIRED …"
  fi

  local arch
  case "$(uname -m)" in
    x86_64|amd64)  arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) die "不支持的 CPU 架构: $(uname -m)" ;;
  esac

  local install_root
  if [ -d /opt/node ] && [ -w /opt/node ]; then
    install_root="/opt/node"                     # 沙盒：与 code-interpreter-env.sh 的版本切换集成
  else
    install_root="${HOME:-/root}/.local/share/node"
    mkdir -p "$install_root"
  fi
  local target_dir="$install_root/v$NODE_REQUIRED"
  local tarball="node-v${NODE_REQUIRED}-linux-${arch}.tar.xz"
  local extracted="node-v${NODE_REQUIRED}-linux-${arch}"

  if [ ! -x "$target_dir/bin/node" ]; then
    local tmp
    tmp="$(mktemp -d)"
    local fetched=0
    local base url
    for base in "${NODE_MIRROR:-https://nodejs.org/dist}" "https://nodejs.org/dist" "https://npmmirror.com/mirrors/node"; do
      url="$base/v${NODE_REQUIRED}/${tarball}"
      info "下载 $url"
      if curl -fsSL --connect-timeout 20 --retry 2 -o "$tmp/$tarball" "$url" && tar -xJf "$tmp/$tarball" -C "$tmp"; then
        fetched=1
        break
      fi
      warn "该镜像不可用，尝试下一个…"
    done
    if [ "$fetched" != 1 ]; then
      rm -rf "$tmp"
      die "无法下载 Node v$NODE_REQUIRED（可用 NODE_MIRROR 指定可用镜像）"
    fi
    rm -rf "$target_dir"
    mv "$tmp/$extracted" "$target_dir"
    chmod -R a+rX "$target_dir"
    rm -rf "$tmp"
    ok "已安装 Node v$NODE_REQUIRED → $target_dir"
  else
    ok "复用已安装的 Node v$NODE_REQUIRED → $target_dir"
  fi

  export PATH="$target_dir/bin:$PATH"
  hash -r

  # 沙盒：把 PATH 写进 /opt/opensandbox/.env（EXECD_ENVS），后续独立 shell 直接拿到新 Node。
  # 放到子 shell 里 source：该脚本内部有 `LANG=$1` 的副作用，不能污染当前环境。
  if [ -n "${EXECD_ENVS:-}" ] && [ -f /opt/code-interpreter/code-interpreter-env.sh ] && [ -d /opt/node ]; then
    # shellcheck disable=SC1091
    ( source /opt/code-interpreter/code-interpreter-env.sh node "${NODE_REQUIRED%%.*}" >/dev/null 2>&1 || true )
  fi
  # 交互式 shell 兜底（幂等，带标记）
  local marker="news-monitor init-dev: node v$NODE_REQUIRED"
  if [ -w "${HOME:-/root}/.bashrc" ] && ! grep -qF "$marker" "${HOME:-/root}/.bashrc" 2>/dev/null; then
    printf '\n# %s\nexport PATH="%s/bin:$PATH"\n' "$marker" "$target_dir" >> "${HOME:-/root}/.bashrc"
  fi

  local after
  after="$(node -v | sed 's/^v//')"
  if ! node_version_ok "$after" "$NODE_REQUIRED"; then
    die "Node 版本仍不满足要求（当前 v$after，需要 v$NODE_REQUIRED）；请新开一个 shell 后重跑本脚本"
  fi
  ok "Node v$after 就绪"
}

# ---------- 2. 依赖 ----------
deps_ready() {
  [ -d "$ROOT/node_modules" ] || return 1
  [ -f "$ROOT/node_modules/.package-lock.json" ] || return 1
  # lockfile 更新过（git pull 等）→ 需要重装
  [ "$ROOT/node_modules/.package-lock.json" -nt "$ROOT/package-lock.json" ] || return 1
  # 原生绑定完整性检查：Node 版本不对时 npm 会静默跳过 optional binding（rolldown 等），
  # 表现为 `vitest` 启动即报 Cannot find native binding —— 这里提前拦住
  "$ROOT/node_modules/.bin/vitest" --version >/dev/null 2>&1 || return 1
  return 0
}

ensure_deps() {
  step "Node 依赖（npm ci）"
  if [ "$SKIP_INSTALL" = 1 ]; then
    info "--skip-install，跳过依赖安装"
    return 0
  fi

  local need=0
  if [ "$REINSTALL" = 1 ]; then
    need=1
  elif [ ! -d "$ROOT/node_modules" ]; then
    need=1
  elif ! deps_ready; then
    need=1
    info "node_modules 缺失 / 过期 / 原生绑定不完整 → 重新安装"
  fi

  if [ "$need" = 1 ]; then
    npm ci --no-audit --no-fund
  else
    ok "node_modules 已是最新"
  fi

  if ! "$ROOT/node_modules/.bin/vitest" --version >/dev/null 2>&1; then
    die "依赖安装后 vitest 仍不可用（原生绑定缺失？试试 --reinstall）"
  fi
  ok "next $(node -p "require('next/package.json').version") / vitest $(node -p "require('vitest/package.json').version")"
}

# ---------- 3. PostgreSQL ----------
# 返回：优先匹配端口 == PG_PORT 的 cluster；否则取第一个 cluster
pg_cluster_line() {
  command -v pg_lsclusters >/dev/null 2>&1 || return 0
  pg_lsclusters --no-header 2>/dev/null | awk -v p="$PG_PORT" '
    $3 == p { print; found = 1; exit }
    NR == 1 { first = $0 }
    END { if (!found && first != "") print first }
  '
}

pg_load_cluster_vars() {
  local line="$1"
  read -r PG_VER PG_CLUSTER PG_CLUSTER_PORT PG_STATUS PG_OWNER PG_DATA PG_LOG <<< "$line" || true
}

# 以 postgres 系统用户执行 psql（stdin 读 SQL：psql 变量的 :'x' / :"x" 在 stdin 模式下生效）
psql_super() {
  runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 "$@"
}

# 本地 TCP 端口是否已被占用（优先 ss，其次 node 探活；沙盒镜像里通常没有 ss/netstat）
port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltnH 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${port}$"
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const net = require("net")
      const port = Number(process.argv[1])
      let pending = 2
      let found = false
      const finish = () => { if (--pending <= 0) process.exit(found ? 0 : 1) }
      const probe = (host) => {
        const sock = net.connect({ host, port })
        sock.setTimeout(800, () => { sock.destroy(); finish() })
        sock.on("connect", () => { found = true; sock.destroy(); finish() })
        sock.on("error", () => { sock.destroy(); finish() })
      }
      probe("127.0.0.1")
      probe("::1")
    ' "$port"
  else
    pg_isready -h 127.0.0.1 -p "$port" -q 2>/dev/null
  fi
}

ensure_postgres() {
  if [ "$REMOTE_DB" = 1 ]; then
    step "PostgreSQL（使用已有 .env.local 的远程 DATABASE_URL，跳过本地库）"
    finalize_database_url
    ok "DATABASE_URL=$(mask_url "$EFFECTIVE_DATABASE_URL")"
    return 0
  fi

  step "PostgreSQL 16（本地）"

  if ! command -v psql >/dev/null 2>&1 || ! command -v pg_lsclusters >/dev/null 2>&1 || ! command -v pg_ctlcluster >/dev/null 2>&1; then
    info "未检测到 PostgreSQL，使用 apt 安装（首次约 30–60 秒）…"
    [ "$(id -u)" -eq 0 ] || die "安装 PostgreSQL 需要 root 权限，请手动安装 postgresql-16 后重试"
    command -v apt-get >/dev/null 2>&1 || die "找不到 apt-get，请手动安装 PostgreSQL 16 后重试"
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql postgresql-client
    ok "PostgreSQL 已安装"
  fi

  local line
  line="$(pg_cluster_line)"
  if [ -z "$line" ]; then
    info "没有现成 cluster，创建 16/main（port=${PG_PORT:-5432}）"
    pg_createcluster 16 main --port "${PG_PORT:-5432}" >/dev/null
    line="$(pg_cluster_line)"
  fi
  [ -n "$line" ] || die "无法定位 PostgreSQL cluster"
  pg_load_cluster_vars "$line"

  # 端口决策：
  #  - 没有指定端口（全新生成 .env.local）：直接采用 cluster 实际端口（默认 5432；
  #    若 5432 被其他进程占用，postgresql-common 会自动选下一个空闲端口 —— 不强抢）
  #  - 指定了端口（已有 .env.local 或 PG_PORT 环境变量）但 cluster 配置不同：
  #    目标端口空闲才调整 cluster；被占用则明确报错，不硬撞
  if [ -z "$PG_PORT" ]; then
    PG_PORT="$PG_CLUSTER_PORT"
  elif [ "$PG_CLUSTER_PORT" != "$PG_PORT" ]; then
    if port_in_use "$PG_PORT"; then
      die "目标端口 $PG_PORT 已被占用，而 cluster $PG_VER/$PG_CLUSTER 配置在 $PG_CLUSTER_PORT。请释放 $PG_PORT，或修改 .env.local 的 DATABASE_URL 端口后重跑。"
    fi
    local conf="/etc/postgresql/${PG_VER}/${PG_CLUSTER}/postgresql.conf"
    [ -f "$conf" ] || die "找不到 $conf，无法把 cluster 端口改为 $PG_PORT"
    info "调整 cluster $PG_VER/$PG_CLUSTER 端口 $PG_CLUSTER_PORT → $PG_PORT"
    if grep -qE '^[#[:space:]]*port[[:space:]]*=' "$conf"; then
      sed -i -E "s|^[#[:space:]]*port[[:space:]]*=.*|port = ${PG_PORT}|" "$conf"
    else
      printf '\nport = %s\n' "$PG_PORT" >> "$conf"
    fi
    if [ "$PG_STATUS" = "online" ]; then
      LC_ALL=C.UTF-8 pg_ctlcluster "$PG_VER" "$PG_CLUSTER" restart
    fi
    pg_load_cluster_vars "$(pg_cluster_line)"
  fi

  if [ "$PG_STATUS" != "online" ]; then
    info "启动 PostgreSQL cluster $PG_VER/$PG_CLUSTER …"
    # LC_ALL=C.UTF-8：避免 pg_ctlcluster 的 perl locale 警告刷屏
    LC_ALL=C.UTF-8 pg_ctlcluster "$PG_VER" "$PG_CLUSTER" start
    pg_load_cluster_vars "$(pg_cluster_line)"
  fi

  local ready=0 i
  for i in $(seq 1 30); do
    if pg_isready -h 127.0.0.1 -p "$PG_PORT" -q; then ready=1; break; fi
    sleep 0.5
  done
  [ "$ready" = 1 ] || die "PostgreSQL 在 127.0.0.1:${PG_PORT} 未就绪（日志: ${PG_LOG:-/var/log/postgresql/}）"
  ok "PostgreSQL $PG_VER/$PG_CLUSTER 运行中（127.0.0.1:$PG_PORT）"

  if [ "$RESET_DB" = 1 ]; then
    info "--reset-db：重建数据库 $PG_DB"
    psql_super -v db="$PG_DB" <<'SQL'
SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', :'db') \gexec
SQL
  fi

  # 幂等：创建或同步角色（保留 SUPERUSER：集成测试要建/删 schema）
  psql_super -v user="$PG_USER" -v pw="$PG_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN SUPERUSER PASSWORD %L', :'user', :'pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'user') \gexec
ALTER ROLE :"user" WITH LOGIN SUPERUSER PASSWORD :'pw';
SQL

  # 幂等：创建数据库
  psql_super -v db="$PG_DB" -v owner="$PG_USER" <<'SQL'
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'owner')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
SQL

  # 真实 TCP + 密码认证链路检查
  if ! PGPASSWORD="$PG_PASSWORD" psql -X -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -tAc 'SELECT 1' >/dev/null 2>&1; then
    die "无法以 ${PG_USER}@127.0.0.1:${PG_PORT}/${PG_DB} 登录（检查 pg_hba.conf 的 host 认证配置）"
  fi
  ok "数据库 $PG_DB（角色 $PG_USER）就绪"

  finalize_database_url
}

# ---------- 4. .env.local ----------
write_env_local() {
  step ".env.local"

  if [ ! -f "$ENV_FILE" ]; then
    [ -f "$ENV_EXAMPLE" ] || die "缺少 .env.example"
    {
      printf '# 由 scripts/init-dev.sh 生成（本地开发默认值）。可按需修改；本文件已被 .gitignore 忽略，不要提交。\n'
      printf '# 需要真实抓取 / AI 处理时，请填 AI_API_KEY、PRODUCTHUNT_TOKEN 等（见下方 .env.example 注释）。\n'
      cat "$ENV_EXAMPLE"
    } > "$ENV_FILE"

    set_env_local DATABASE_URL "$EFFECTIVE_DATABASE_URL"
    set_env_local ADMIN_TOKEN "$(generate_token)"
    set_env_local SENTRY_DSN ""
    set_env_local NEXT_PUBLIC_SENTRY_DSN ""
    set_env_local SENTRY_ORG ""
    set_env_local PRODUCTHUNT_TOKEN ""
    set_env_local TWITTER_AUTH_TOKEN ""
    set_env_local TWITTER_CT0 ""
    set_env_local SKIP_SOURCE_PRODUCTHUNT 1
    set_env_local SKIP_SOURCE_TWITTER 1
    set_env_local NEXT_PUBLIC_SITE_URL "http://localhost:3000"
    set_env_local NEXT_TELEMETRY_DISABLED 1
    ok "已生成 .env.local（本地 DATABASE_URL + 随机 ADMIN_TOKEN）"
  else
    # 已有文件：保留用户配置，只补齐缺失的关键项
    if [ -z "$(read_env_local DATABASE_URL)" ]; then
      set_env_local DATABASE_URL "$EFFECTIVE_DATABASE_URL"
      info "补写缺失的 DATABASE_URL"
    fi
    local token
    token="$(read_env_local ADMIN_TOKEN)"
    if [ -z "$token" ] || [ "$token" = "xxx" ]; then
      set_env_local ADMIN_TOKEN "$(generate_token)"
      info "补写随机 ADMIN_TOKEN"
    fi
    ok "保留已有 .env.local（不覆盖你的配置）"
  fi

  # 本脚本后续子进程统一用 .env.local 的 DATABASE_URL（避免宿主环境变量的干扰）
  export DATABASE_URL="$EFFECTIVE_DATABASE_URL"
  ok "DATABASE_URL=$(mask_url "$EFFECTIVE_DATABASE_URL")"
}

# ---------- 5. 迁移 / 种子 ----------
run_migrations() {
  step "数据库迁移（drizzle/*.sql，幂等）"
  npm run db:migrate:ci
  ok "迁移完成"
}

seed_dev() {
  step "开发种子数据（scripts/seed-dev.ts，可重复执行）"
  if [ "$SEED" != 1 ]; then
    info "--no-seed，跳过种子数据"
    return 0
  fi
  npx --no-install tsx scripts/seed-dev.ts
  ok "种子数据就绪"
}

# ---------- 6. 自检 ----------
verify_env() {
  if [ "$VERIFY" != 1 ]; then
    step "自检"
    info "--no-verify，跳过"
    return 0
  fi
  step "自检：typecheck / lint / 单元测试 / 集成测试"
  npm run typecheck
  ok "typecheck 通过"
  npm run lint
  ok "lint 通过"
  npm test
  ok "单元测试通过"
  npm run test:integration
  ok "集成测试通过"
}

setup_e2e() {
  if [ "$WITH_E2E" != 1 ]; then
    return 0
  fi
  step "E2E 准备：Playwright Chromium + 独立空库 + 生产构建（--with-e2e）"
  npx playwright install --with-deps chromium

  if [ "$REMOTE_DB" = 1 ]; then
    info "DATABASE_URL 指向远程库：E2E 需要空的已迁移库，请自行准备（见 README）"
  else
    # E2E 断言「空库空态」（与 CI 一致），不能跑在有种子数据的开发库上。
    # 这里单独建一个空的已迁移库 <db>_e2e（每次重建，保证干净）。
    E2E_DB="${PG_DB}_e2e"
    E2E_DATABASE_URL="postgresql://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${E2E_DB}"
    psql_super -v db="$E2E_DB" <<'SQL'
SELECT format('DROP DATABASE IF EXISTS %I WITH (FORCE)', :'db') \gexec
SQL
    psql_super -v db="$E2E_DB" -v owner="$PG_USER" <<'SQL'
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'owner') \gexec
SQL
    DATABASE_URL="$E2E_DATABASE_URL" npm run db:migrate:ci
    ok "E2E 独立空库 $E2E_DB 已重建并迁移"
  fi

  npm run build
  ok "E2E 就绪"
  if [ -n "$E2E_DATABASE_URL" ]; then
    info "运行 E2E：DATABASE_URL=\"$E2E_DATABASE_URL\" npm run test:e2e"
  fi
}

# ---------- 输出：摘要 / 状态 / 停止 ----------
print_summary() {
  step "完成"
  printf '  ✅ 开发环境已就绪\n\n'
  printf '  Node            v%s\n' "$(node -v | sed 's/^v//')"
  if [ "$REMOTE_DB" = 1 ]; then
    printf '  数据库          远程 DATABASE_URL（%s）\n' "$(mask_url "$EFFECTIVE_DATABASE_URL")"
  else
    printf '  数据库          PostgreSQL %s @ 127.0.0.1:%s/%s（用户 %s）\n' "$PG_VER" "$PG_PORT" "$PG_DB" "$PG_USER"
  fi
  printf '  环境配置        .env.local（管理员 token：grep "^ADMIN_TOKEN=" .env.local）\n'
  printf '  种子数据        %s\n' "$([ "$SEED" = 1 ] && echo '已写入（300 条 + 12 主题组）' || echo '跳过')"
  cat <<'EOF'

  常用命令：
    npm run dev -- -H 0.0.0.0           # 启动开发服务器（沙盒里必须监听 0.0.0.0 才能被预览网关访问）
    npm test                            # 单元测试（不依赖数据库）
    npm run test:integration            # 集成测试（自动读 .env.local 的 DATABASE_URL）
    npm run lint && npm run typecheck
    # E2E：先 --with-e2e（Chromium + 独立空库 <db>_e2e + 生产构建），会打印运行命令
    npm run scrape -- --source=github   # 抓取 GitHub Trending（无需凭据；其余源见 .env.local 的 SKIP_SOURCE_*）

  运维（本脚本）：
    bash scripts/init-dev.sh --status     # 查看环境状态
    bash scripts/init-dev.sh --stop       # 停止本地 PostgreSQL
    bash scripts/init-dev.sh --reset-db   # 清空并重建开发数据库（重跑迁移 + 种子）
EOF
}

show_status() {
  step "环境状态"
  local cur="未安装"
  if command -v node >/dev/null 2>&1; then cur="$(node -v)"; fi
  info "Node:            $cur（.nvmrc 需要 v$NODE_REQUIRED）"
  info "npm:             $(npm -v 2>/dev/null || echo '不可用')"
  if [ -d "$ROOT/node_modules" ]; then
    if deps_ready 2>/dev/null; then info "node_modules:    已安装（就绪）"; else info "node_modules:    已安装（需重装：过期或原生绑定缺失）"; fi
  else
    info "node_modules:    未安装"
  fi
  if [ -f "$ENV_FILE" ]; then
    info ".env.local:      存在（DATABASE_URL=$(mask_url "$(read_env_local DATABASE_URL)")）"
  else
    info ".env.local:      不存在（运行 bash scripts/init-dev.sh 生成）"
  fi
  if [ "$REMOTE_DB" = 1 ]; then
    info "PostgreSQL:      使用远程数据库（跳过本地 cluster）"
  elif command -v pg_lsclusters >/dev/null 2>&1; then
    local line
    line="$(pg_cluster_line)"
    if [ -n "$line" ]; then
      pg_load_cluster_vars "$line"
      info "PostgreSQL:      cluster $PG_VER/$PG_CLUSTER 端口 $PG_CLUSTER_PORT 状态 $PG_STATUS"
    else
      info "PostgreSQL:      已安装但没有 cluster"
    fi
  else
    info "PostgreSQL:      未安装"
  fi
  if [ -f "$ENV_FILE" ] && command -v psql >/dev/null 2>&1; then
    local url counts
    url="$(read_env_local DATABASE_URL)"
    if [ -n "$url" ]; then
      counts="$(PGCONNECT_TIMEOUT=3 psql "$url" -X -tAc "SELECT (SELECT count(*) FROM raw_items) || ' raw_items / ' || (SELECT count(*) FROM topic_groups) || ' topic_groups'" 2>/dev/null </dev/null || true)"
      if [ -n "$counts" ]; then info "数据:            $counts"; else info "数据:            未能查询（数据库未启动 / 未迁移）"; fi
    fi
  fi
}

stop_postgres() {
  step "停止本地 PostgreSQL"
  if [ "$REMOTE_DB" = 1 ]; then
    info "当前 .env.local 使用远程数据库，无需停止本地 PostgreSQL"
    return 0
  fi
  if ! command -v pg_lsclusters >/dev/null 2>&1; then
    info "未安装 PostgreSQL，无需停止"
    return 0
  fi
  local line
  line="$(pg_cluster_line)"
  if [ -z "$line" ]; then
    info "没有找到 cluster"
    return 0
  fi
  pg_load_cluster_vars "$line"
  if [ "$PG_STATUS" = "online" ]; then
    pg_ctlcluster "$PG_VER" "$PG_CLUSTER" stop
    ok "已停止 cluster $PG_VER/$PG_CLUSTER"
  else
    info "cluster $PG_VER/$PG_CLUSTER 本来就是 $PG_STATUS"
  fi
}

# ---------- 主流程 ----------
main() {
  load_env_settings

  if [ "$ACTION" = "status" ]; then
    show_status
    return 0
  fi
  if [ "$ACTION" = "stop" ]; then
    stop_postgres
    return 0
  fi

  ensure_node
  ensure_deps
  ensure_postgres
  write_env_local
  run_migrations
  seed_dev
  verify_env
  setup_e2e
  print_summary
}

main "$@"
