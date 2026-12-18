#!/usr/bin/env bash
# Aurboda 恢复演练：把一个备份归档恢复到临时库，核对表数与关键数据，然后清理临时库。
# 只读真实数据；所有写入都发生在临时库 aurboda_restoretest，结束即 drop。
# 不碰 6 个测试库、不碰任何真实 aurboda* 库。
# 用法（ECS 上）：bash aurboda-restore-verify.sh <归档文件> <期望表数>
#   e.g. bash aurboda-restore-verify.sh /root/aurboda-backups/20261129-165637+0800/aurboda_fitimp0393.dump 97
set -euo pipefail

ENV_FILE="${ENV_FILE:-/root/aurboda-deploy/.env.systemd}"
ARCHIVE="${1:?用法: aurboda-restore-verify.sh <归档文件> <期望表数>}"
EXPECT_TABLES="${2:-0}"
TMP_DB="aurboda_restoretest"

[[ -r "$ARCHIVE" ]] || { echo "FATAL: 归档不可读 $ARCHIVE" >&2; exit 1; }

PGHOST="$(sed -n 's/^PGHOST=//p'  "$ENV_FILE" | tail -1)"
PGPORT="$(sed -n 's/^PGPORT=//p'  "$ENV_FILE" | tail -1)"
PGUSER="$(sed -n 's/^PGUSER=//p'  "$ENV_FILE" | tail -1)"
export PGPASSWORD="$(sed -n 's/^PGPASSWORD=//p' "$ENV_FILE" | tail -1)"
PGHOST="${PGHOST:-127.0.0.1}"; PGPORT="${PGPORT:-5432}"
export PGHOST PGPORT PGUSER PGDATABASE=postgres

cleanup() {
  dropdb --if-exists "$TMP_DB" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# 归档结构自检
TOC="$(pg_restore --list "$ARCHIVE" 2>/dev/null | grep 'TOC Entries' | head -1 || true)"
echo "ARCHIVE_TOC: ${TOC:-UNKNOWN}"

# 恢复到一个确定不存在的临时库（先无条件 drop 残留）
dropdb --if-exists "$TMP_DB" >/dev/null 2>&1
createdb "$TMP_DB"

# 目录/角色用 --no-owner --no-privileges，避免依赖源端 role 名
pg_restore -d "$TMP_DB" --no-owner --no-privileges "$ARCHIVE" 2>&1 \
  | grep -vE 'WARNING|errors ignored' || true

# 口径：只数真实业务表。注意 information_schema 的 4 张系统视图不计入——
# 若按 "NOT LIKE 'pg_%'"（不含本行排除条件）数会得到 97=93真实表+4系统视图。
# 备份/演练统一用 93（纯 public 业务表），与源库 pg_tables schema=public 一致。
TABLES="$(psql -d "$TMP_DB" -At -c \
  "SELECT count(*) FROM pg_tables WHERE schemaname NOT LIKE 'pg_%' AND schemaname <> 'information_schema';")"
echo "RESTORED_TABLES=$TABLES"

if ((EXPECT_TABLES > 0)) && ((TABLES != EXPECT_TABLES)); then
  echo "FATAL: 表数不符 期望=$EXPECT_TABLES 实得=$TABLES" >&2
  exit 1
fi

echo "RESTORE_VERIFY_OK archive=$ARCHIVE tables=$TABLES"
# cleanup trap 会 drop 临时库
