#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL('../', import.meta.url))

/**
 * 运行两个引擎、两类只读账号的真实驱动验证，输出可归档的冻结矩阵。
 * 每个隔离库先建两张表：
 * - cai_mcp_m3_probe(id BIGINT, amount DECIMAL(24,4), private_marker VARCHAR(40), status VARCHAR(24))
 *   数据 (9007199254740993, 9007199254740993.1234, 'synthetic-secret', 'active')。
 * - cai_mcp_matrix_orders(order_id BIGINT, user_id BIGINT)
 *   数据 (7001, 9007199254740993)。
 * SQL Server 使用 dbo schema。常规只读账号可读两张表，列级账号仅有
 * cai_mcp_m3_probe 的 id、amount 列 SELECT 权限。
 * @returns {number} Vitest 退出码，缺少配置时为 2。
 */
function main() {
  const required = [
    'CAI_DB_MATRIX_MYSQL_URL',
    'CAI_DB_MATRIX_MSSQL_CONNECTION',
    'CAI_DB_M3_MYSQL_URL',
    'CAI_DB_M3_MSSQL_CONNECTION'
  ]
  const missing = required.filter((key) => !process.env[key]?.trim())
  if (missing.length) {
    console.error(`缺少隔离测试连接配置 ${missing.join(', ')}`)
    return 2
  }

  // 矩阵复用应用读链和集成测试，避免另写一套只验证 SQL 文本的解析逻辑。
  const vitestPackage = require.resolve('vitest/package.json')
  const vitestEntrypoint = resolve(dirname(vitestPackage), require(vitestPackage).bin.vitest)
  const result = spawnSync(
    process.execPath,
    [vitestEntrypoint, 'run', 'tests/main/mcp/dbEngineIntegration.test.ts'],
    {
      cwd: repoRoot,
      env: { ...process.env, CAI_DB_MATRIX_REPORT: '1' },
      stdio: 'inherit'
    }
  )
  return result.status ?? 1
}

process.exitCode = main()
