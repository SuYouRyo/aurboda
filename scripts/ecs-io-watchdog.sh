#!/usr/bin/env bash
# ECS 卡死现场采样器 v2：每 INTERVAL 秒把 iowait / D 状态进程(含脱敏命令行) / 磁盘累计扇区
# 打到 stdout，由 systemd journald 收集（自带轮转与大小上限）。
#
# v2 变更（2026-11-29 Round 31）：dprocs 之外增加 dcmd 字段——记录 D 状态进程的脱敏命令行。
#   背景：Round 30 抓到卡死现场，D 进程里有 git(pid 2433) 持续 36 秒，但 v1 只有 pid:comm，
#   只知道"有 git"，不知道它在 gc/fetch/clone——而这正是判断零成本根治点(关/repack git gc、
#   错峰 cm-* 定时任务) 还是必须升配的关键。v2 把这一缺口补上。
#   脱敏红线：URL、token/secret/password/api-key/authorization 一律替换，凭据绝不进 journald。
#
# 只读 /proc 与 ps（内存伪文件，零磁盘读 I/O），不写业务数据、不改服务配置。
# 用法：直接运行=持续采样；bash 本脚本 --selftest=本地自检(脱敏+输出格式，不进入死循环)。
set -uo pipefail

INTERVAL="${INTERVAL:-30}"
MAX_CMDS="${MAX_CMDS:-8}"   # 每轮最多记录的 D 进程命令行数，防单行过长

# 命令行脱敏（红线：凭据绝不进 journald）。
# 最保守策略：一旦命令行含凭据关键词，只保留可执行文件名，其余参数全部丢弃——
# 因为 token 常是关键词后的独立 argv（如 `-c extraheader=Authorization:token abc123`），
# 逐 token 替换会漏掉独立值（Round 31 selftest 实测漏过一次，故改整体丢弃）。
sanitize() {
  local s="$1" exe
  if printf '%s' "$s" | grep -qiE '(token|secret|password|passwd|api[_-]?key|authorization|extraheader|credential)'; then
    exe="$(printf '%s' "$s" | awk '{print $1}')"
    printf '[SENSITIVE] %s [ARGS_REDACTED]' "${exe:-cmd}"
    return
  fi
  s="$(printf '%s' "$s" | sed -E 's#[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]]*#[URL]#g')"
  s="$(printf '%s' "$s" | tr '\n' ' ')"
  printf '%s' "${s:0:160}"
}

sample() {
  local ts load iowait dprocs dcmd dev rs ws pid cl n
  ts="$(date '+%Y-%m-%d %H:%M:%S%z')"
  load="$(cut -d' ' -f1-3 /proc/loadavg)"
  # /proc/stat 的 cpu 行第 5 字段 = iowait 累计 jiffies（看增长趋势）
  iowait="$(awk '/^cpu /{print $5}' /proc/stat)"
  # D 状态（不可中断睡眠，卡在 I/O）进程：pid:comm 列表 —— v1 原有字段，保留兼容
  dprocs="$(ps -eo stat=,pid=,comm= 2>/dev/null | awk '$1 ~ /^D/ {print $2":"$3}' | tr '\n' ',')"
  # v2：D 状态进程的脱敏命令行 pid:cmdline; —— 锁定"具体在 gc/fetch/clone/重建索引"
  dcmd=""
  n=0
  for pid in $(ps -eo stat=,pid= 2>/dev/null | awk '$1 ~ /^D/ {print $2}'); do
    n=$((n + 1))
    [ "$n" -gt "$MAX_CMDS" ] && break
    cl="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" || continue
    [ -z "$cl" ] && continue
    dcmd="${dcmd}${pid}:$(sanitize "$cl");"
  done
  # 第一个块设备的读/写累计扇区（字段 6=read_sectors, 10=write_sectors）
  read -r dev rs ws < <(awk '$3 ~ /^(vd|sd|nvme|xvd)/ {print $3, $6, $10; exit}' /proc/diskstats)
  printf 'ts=%s load=[%s] iowait_j=%s dprocs=[%s] dcmd=[%s] dev=%s rsec=%s wsec=%s\n' \
    "$ts" "$load" "$iowait" "$dprocs" "$dcmd" "${dev:-none}" "${rs:-0}" "${ws:-0}"
}

if [ "${1:-}" = "--selftest" ]; then
  echo "selftest sanitize (凭据必须被替换):"
  sanitize "/usr/bin/git -c http.extraheader=Authorization:token abc123 fetch https://user:secret@github.com/a/b.git"
  echo
  sanitize "node /root/aurboda/src/api.ts --password=hunter2"
  echo
  echo "selftest sample (本机 /proc 可能只读受限，dev=none 属正常):"
  sample
  exit 0
fi

while true; do
  sample
  sleep "$INTERVAL"
done
