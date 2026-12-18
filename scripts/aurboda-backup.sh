#!/usr/bin/env bash
# Aurboda 冷备份：把 ECS 上所有 aurboda* 库导出为 pg_dump 自定义格式归档。
# 幂等：每次生成带时间戳的独立目录，不覆盖历史；只保留最近 KEEP 份。
# 凭据从 EnvironmentFile 读，不硬编码、不进日志。
# 用法（ECS 上）：bash /root/aurboda-deploy/scripts/aurboda-backup.sh [备份根目录]
set -euo pipefail

ENV_FILE="${ENV_FILE:-/root/aurboda-deploy/.env.systemd}"
BACKUP_ROOT="${1:-/root/aurboda-backups}"
KEEP="${KEEP:-7}"
STAMP="$(date +%Y%m%d-%H%M%S%z)"
DEST="$BACKUP_ROOT/$STAMP"

if [[ ! -r "$ENV_FILE" ]]; then
  echo "FATAL: 读不到环境文件 $ENV_FILE" >&2
  exit 1
fi
# 只提取需要的键，避免 source 执行任意内容
PGHOST="$(sed -n 's/^PGHOST=//p'  "$ENV_FILE" | tail -1)"
PGPORT="$(sed -n 's/^PGPORT=//p'  "$ENV_FILE" | tail -1)"
PGUSER="$(sed -n 's/^PGUSER=//p'  "$ENV_FILE" | tail -1)"
export PGPASSWORD="$(sed -n 's/^PGPASSWORD=//p' "$ENV_FILE" | tail -1)"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
export PGHOST PGPORT PGUSER PGDATABASE=postgres

command -v pg_dump >/dev/null || { echo "FATAL: pg_dump 不在 PATH" >&2; exit 1; }
mkdir -p "$DEST"

# 显式锁定 aurboda 前缀；6 个测试库(memtest/realtest/...)不匹配，绝不触碰。
mapfile -t DBS < <(psql -At -c \
  "SELECT datname FROM pg_database WHERE datname LIKE 'aurboda%' ORDER BY datname;")

if ((${#DBS[@]} == 0)); then
  echo "FATAL: 未找到任何 aurboda* 库" >&2
  exit 1
fi

: > "$DEST/MANIFEST.sha256"
for db in "${DBS[@]}"; do
  out="$DEST/$db.dump"
  pg_dump -Fc "$db" -f "$out"
  # 归档自检：TOC 可读即结构完整
  toc="$(pg_restore --list "$out" 2>/dev/null | grep 'TOC Entries' | head -1 || true)"
  printf '%s\t%s\t%s\n' "$db" "$(stat -c%s "$out")" "${toc:-TOC_UNKNOWN}"
  sha256sum "$out" >> "$DEST/MANIFEST.sha256"
done | tee "$DEST/MANIFEST.txt"

printf 'BACKUP_OK dir=%s dbs=%d\n' "$DEST" "${#DBS[@]}"

# 只清理本工具生成的时间戳目录，按名字排序保留最近 KEEP 份
mapfile -t OLDS < <(find "$BACKUP_ROOT" -maxdepth 1 -mindepth 1 -type d \
  -name '20??????-??????*' | sort)
if ((${#OLDS[@]} > KEEP)); then
  for ((i=0; i<${#OLDS[@]}-KEEP; i++)); do
    echo "PRUNE ${OLDS[$i]}"
    rm -rf -- "${OLDS[$i]}"
  done
fi
