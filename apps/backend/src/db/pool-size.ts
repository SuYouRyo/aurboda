/**
 * 每用户连接池上限的解析（AURBODA_USER_POOL_MAX）。
 *
 * 为什么要有这个开关：集群 `max_connections` 只有 30，而架构是「每用户一个库、每库一个池」。
 * 池上限写死 5 时，6 个用户库就可能把整个集群占满，连生产都拿不到连接
 * （2026-12-15 实测，见 docs/运维风险-数据库连接池-20261215.md）。
 * 把它变成环境变量，就能在不改代码的前提下按部署调整：
 * 隔离环境设小、生产按实际并发设大。
 */
export const DEFAULT_USER_POOL_MAX = 5
export const MIN_USER_POOL_MAX = 1
export const MAX_USER_POOL_MAX = 20

/**
 * 未设置或非法时回落到默认值；超范围的夹到边界而不是报错，
 * 免得一个手滑的环境变量把服务起崩。空字符串视同未设置。
 */
export const resolveUserPoolMax = (raw: string | undefined): number => {
  if (raw === undefined || raw.trim() === '') return DEFAULT_USER_POOL_MAX
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_USER_POOL_MAX
  const value = Math.trunc(parsed)
  if (value < MIN_USER_POOL_MAX) return MIN_USER_POOL_MAX
  if (value > MAX_USER_POOL_MAX) return MAX_USER_POOL_MAX
  return value
}
