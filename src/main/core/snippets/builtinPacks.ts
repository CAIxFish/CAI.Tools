import type { SnippetCategory, SnippetItem } from '../../../shared/snippets'
import aihotPromptsSeed from './seeds/aihotPromptsSeed.json'
import { convertAihotPromptToSnippet, type AihotRawPrompt } from './aihotPromptsImporter'

interface BuiltinSnippetSpec {
  id: string
  title: string
  description: string
  keyword: string
  category: SnippetCategory
  tags: string[]
  content: string
}

/**
 * Docker 常见高频命令短语包（支持交互填空与全局触发词展开）。
 */
const DOCKER_SNIPPETS: BuiltinSnippetSpec[] = [
  {
    id: 'builtin:docker:ps-all',
    title: 'Docker 查看所有容器（含状态与端口）',
    description: '表格化展示全部容器名称、镜像、运行状态与端口映射',
    keyword: ';dk-ps',
    category: 'docker',
    tags: ['docker', 'ps', '容器', '状态', '端口'],
    content: 'docker ps -a --format "table {{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}"'
  },
  {
    id: 'builtin:docker:logs',
    title: 'Docker 实时查看容器日志',
    description: '按指定行数实时跟踪容器输出并附带时间戳',
    keyword: ';dk-logs',
    category: 'docker',
    tags: ['docker', 'logs', '日志', '排查', 'tail'],
    content: 'docker logs -f --tail {{行数:200}} -t {{容器名}}'
  },
  {
    id: 'builtin:docker:exec-sh',
    title: 'Docker 进入运行中容器终端',
    description: '交互式进入容器，bash 不存在时自动回退 sh',
    keyword: ';dk-exec',
    category: 'docker',
    tags: ['docker', 'exec', 'bash', 'sh', '终端'],
    content: 'docker exec -it {{容器名}} sh -c "command -v bash >/dev/null && exec bash || exec sh"'
  },
  {
    id: 'builtin:docker:stats',
    title: 'Docker 查看容器 CPU / 内存占用',
    description: '一次性输出各容器资源占用，排查高负载容器',
    keyword: ';dk-stats',
    category: 'docker',
    tags: ['docker', 'stats', 'cpu', '内存', '监控'],
    content:
      'docker stats --no-stream --format "table {{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}"'
  },
  {
    id: 'builtin:docker:compose-up',
    title: 'Docker Compose 后台构建并启动',
    description: '重新构建镜像并在后台启动服务，自动清理孤立容器',
    keyword: ';dk-up',
    category: 'docker',
    tags: ['docker', 'compose', 'up', '启动', '部署'],
    content: 'docker compose up -d --build --remove-orphans'
  },
  {
    id: 'builtin:docker:compose-restart-service',
    title: 'Docker Compose 仅重建并重启单个服务',
    description: '不影响其他依赖服务，快速更新指定容器',
    keyword: ';dk-reup',
    category: 'docker',
    tags: ['docker', 'compose', '重启', '单服务'],
    content: 'docker compose up -d --no-deps --build {{服务名}}'
  },
  {
    id: 'builtin:docker:compose-logs',
    title: 'Docker Compose 查看服务日志',
    description: '持续追踪指定 Compose 服务的最近日志',
    keyword: ';dk-clogs',
    category: 'docker',
    tags: ['docker', 'compose', 'logs', '日志'],
    content: 'docker compose logs -f --tail={{行数:200}} {{服务名}}'
  },
  {
    id: 'builtin:docker:inspect-ip',
    title: 'Docker 查看容器内网 IP',
    description: '快速获取容器在各个网络下的 IP 地址',
    keyword: ';dk-ip',
    category: 'docker',
    tags: ['docker', 'inspect', 'ip', '网络'],
    content:
      'docker inspect -f "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}" {{容器名}}'
  },
  {
    id: 'builtin:docker:cp-out',
    title: 'Docker 从容器拷贝文件到宿主机',
    description: '把容器内日志、配置或 dump 文件拉取到本地目录',
    keyword: ';dk-cp',
    category: 'docker',
    tags: ['docker', 'cp', '拷贝', '文件'],
    content: 'docker cp {{容器名}}:{{容器内路径}} {{宿主机目标路径:.}}'
  },
  {
    id: 'builtin:docker:build',
    title: 'Docker 构建镜像并打标签',
    description: '使用当前目录 Dockerfile 构建指定名称与版本标签镜像',
    keyword: ';dk-build',
    category: 'docker',
    tags: ['docker', 'build', '镜像', '构建'],
    content: 'docker build -t {{镜像名}}:{{标签:latest}} -f {{Dockerfile路径:Dockerfile}} .'
  },
  {
    id: 'builtin:docker:save-load',
    title: 'Docker 导出镜像为离线 tar 包',
    description: '将镜像导出为 gzip 压缩包便于内网/离线机器迁移',
    keyword: ';dk-save',
    category: 'docker',
    tags: ['docker', 'save', '离线', '导出', '迁移'],
    content: 'docker save {{镜像名:tag}} | gzip > {{输出文件名:image.tar.gz}}'
  },
  {
    id: 'builtin:docker:disk-usage',
    title: 'Docker 查看磁盘空间占用详情',
    description: '查看镜像、容器、数据卷与构建缓存各自的体积占用',
    keyword: ';dk-df',
    category: 'docker',
    tags: ['docker', 'df', '磁盘', '空间'],
    content: 'docker system df -v'
  },
  {
    id: 'builtin:docker:prune-safe',
    title: 'Docker 清理悬空镜像与已停止容器',
    description: '安全回收无用构建缓存与停止容器（不删运行中数据卷）',
    keyword: ';dk-prune',
    category: 'docker',
    tags: ['docker', 'prune', '清理', '空间'],
    content: 'docker container prune -f && docker image prune -f && docker builder prune -f'
  },
  {
    id: 'builtin:docker:port',
    title: 'Docker 查看容器端口映射',
    description: '快速核对宿主机端口与容器内部端口绑定关系',
    keyword: ';dk-port',
    category: 'docker',
    tags: ['docker', 'port', '端口', '映射'],
    content: 'docker port {{容器名}}'
  }
]

/**
 * SQL Server 常见 DBA 与后端排障查询短语包。
 */
const SQLSERVER_SNIPPETS: BuiltinSnippetSpec[] = [
  {
    id: 'builtin:sqlserver:running-queries',
    title: 'SQL Server 查看当前正在执行的 SQL',
    description: '查看活跃会话、耗时、等待类型、阻塞会话 ID 及正在执行的语句',
    keyword: ';sql-run',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '会话', '正在执行', '排查'],
    content: `SELECT
    r.session_id,
    r.blocking_session_id,
    r.status,
    r.wait_type,
    r.wait_time / 1000.0 AS wait_sec,
    r.total_elapsed_time / 1000.0 AS elapsed_sec,
    r.cpu_time,
    r.logical_reads,
    DB_NAME(r.database_id) AS db_name,
    s.login_name,
    s.host_name,
    SUBSTRING(t.text, (r.statement_start_offset / 2) + 1,
      ((CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2) + 1) AS current_sql
FROM sys.dm_exec_requests r
JOIN sys.dm_exec_sessions s ON r.session_id = s.session_id
CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t
WHERE r.session_id <> @@SPID
ORDER BY r.total_elapsed_time DESC;`
  },
  {
    id: 'builtin:sqlserver:blocking',
    title: 'SQL Server 排查阻塞与锁等待链',
    description: '快速定位被阻塞会话与源头阻塞会话（Head Blocker）及对应 SQL',
    keyword: ';sql-lock',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '阻塞', '锁', 'blocking'],
    content: `SELECT
    w.session_id AS waiting_spid,
    w.blocking_session_id AS blocker_spid,
    w.wait_duration_ms / 1000.0 AS wait_sec,
    w.wait_type,
    w.resource_description,
    DB_NAME(r.database_id) AS db_name,
    t.text AS waiting_sql,
    bt.text AS blocker_sql
FROM sys.dm_os_waiting_tasks w
LEFT JOIN sys.dm_exec_requests r ON w.session_id = r.session_id
LEFT JOIN sys.dm_exec_connections bc ON w.blocking_session_id = bc.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
OUTER APPLY sys.dm_exec_sql_text(bc.most_recent_sql_handle) bt
WHERE w.blocking_session_id IS NOT NULL
ORDER BY w.wait_duration_ms DESC;`
  },
  {
    id: 'builtin:sqlserver:top-slow',
    title: 'SQL Server 查询最耗时的 Top 慢查询',
    description: '基于执行计划缓存统计平均耗时最高的前 N 条 SQL',
    keyword: ';sql-slow',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '慢查询', '性能', 'top'],
    content: `SELECT TOP ({{条数:20}})
    qs.execution_count,
    CAST(qs.total_elapsed_time / 1000.0 / qs.execution_count AS DECIMAL(18, 2)) AS avg_ms,
    CAST(qs.total_worker_time / 1000.0 / qs.execution_count AS DECIMAL(18, 2)) AS avg_cpu_ms,
    qs.total_logical_reads / qs.execution_count AS avg_logical_reads,
    qs.last_execution_time,
    SUBSTRING(qt.text, (qs.statement_start_offset / 2) + 1,
      ((CASE qs.statement_end_offset WHEN -1 THEN DATALENGTH(qt.text) ELSE qs.statement_end_offset END - qs.statement_start_offset) / 2) + 1) AS query_text
FROM sys.dm_exec_query_stats qs
CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) qt
ORDER BY avg_ms DESC;`
  },
  {
    id: 'builtin:sqlserver:table-sizes',
    title: 'SQL Server 统计各表行数与磁盘占用空间',
    description: '按占用空间降序列出当前库中最大的表及行数',
    keyword: ';sql-size',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '表大小', '空间', '行数'],
    content: `SELECT TOP ({{条数:30}})
    SCHEMA_NAME(t.schema_id) AS schema_name,
    t.name AS table_name,
    p.rows AS row_count,
    CAST(SUM(a.total_pages) * 8.0 / 1024 AS DECIMAL(18, 2)) AS total_mb,
    CAST(SUM(a.used_pages) * 8.0 / 1024 AS DECIMAL(18, 2)) AS used_mb,
    CAST((SUM(a.total_pages) - SUM(a.used_pages)) * 8.0 / 1024 AS DECIMAL(18, 2)) AS unused_mb
FROM sys.tables t
JOIN sys.indexes i ON t.object_id = i.object_id
JOIN sys.partitions p ON i.object_id = p.object_id AND i.index_id = p.index_id
JOIN sys.allocation_units a ON p.partition_id = a.container_id
WHERE i.index_id <= 1
GROUP BY t.schema_id, t.name, p.rows
ORDER BY total_mb DESC;`
  },
  {
    id: 'builtin:sqlserver:find-column',
    title: 'SQL Server 按字段名全局搜索所在表',
    description: '模糊匹配当前数据库内包含指定列名的全部表与数据类型',
    keyword: ';sql-col',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '找字段', '列名', '元数据'],
    content: `SELECT
    TABLE_SCHEMA,
    TABLE_NAME,
    COLUMN_NAME,
    DATA_TYPE,
    CHARACTER_MAXIMUM_LENGTH,
    IS_NULLABLE
FROM INFORMATION_SCHEMA.COLUMNS
WHERE COLUMN_NAME LIKE '%{{字段关键词}}%'
ORDER BY TABLE_NAME, ORDINAL_POSITION;`
  },
  {
    id: 'builtin:sqlserver:find-in-procs',
    title: 'SQL Server 搜索存储过程/视图/函数定义文本',
    description: '在存储过程、视图、触发器与函数源码中检索表名或关键字',
    keyword: ';sql-grep',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '存储过程', '视图', '搜索源码'],
    content: `SELECT
    SCHEMA_NAME(o.schema_id) AS schema_name,
    o.name AS object_name,
    o.type_desc
FROM sys.sql_modules m
JOIN sys.objects o ON m.object_id = o.object_id
WHERE m.definition LIKE '%{{搜索关键词}}%'
ORDER BY o.type_desc, o.name;`
  },
  {
    id: 'builtin:sqlserver:index-fragmentation',
    title: 'SQL Server 检查索引碎片率并生成维护语句',
    description: '找出碎片率超过 30% 的索引并自动拼出 REBUILD / REORGANIZE 语句',
    keyword: ';sql-frag',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '索引', '碎片', '优化'],
    content: `SELECT
    OBJECT_SCHEMA_NAME(ips.object_id) + '.' + OBJECT_NAME(ips.object_id) AS table_name,
    i.name AS index_name,
    ips.avg_fragmentation_in_percent AS frag_pct,
    ips.page_count,
    CASE
      WHEN ips.avg_fragmentation_in_percent >= 30
        THEN 'ALTER INDEX [' + i.name + '] ON [' + OBJECT_SCHEMA_NAME(ips.object_id) + '].[' + OBJECT_NAME(ips.object_id) + '] REBUILD;'
      ELSE 'ALTER INDEX [' + i.name + '] ON [' + OBJECT_SCHEMA_NAME(ips.object_id) + '].[' + OBJECT_NAME(ips.object_id) + '] REORGANIZE;'
    END AS suggested_sql
FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, 'LIMITED') ips
JOIN sys.indexes i ON ips.object_id = i.object_id AND ips.index_id = i.index_id
WHERE ips.avg_fragmentation_in_percent >= {{阈值百分比:15}}
  AND ips.page_count >= 1000
  AND i.name IS NOT NULL
ORDER BY ips.avg_fragmentation_in_percent DESC;`
  },
  {
    id: 'builtin:sqlserver:connections',
    title: 'SQL Server 按数据库与来源主机统计连接数',
    description: '排查连接池泄露或单机连接数飙升问题',
    keyword: ';sql-conn',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '连接数', '连接池'],
    content: `SELECT
    DB_NAME(database_id) AS db_name,
    host_name,
    program_name,
    login_name,
    COUNT(*) AS connection_count
FROM sys.dm_exec_sessions
WHERE is_user_process = 1
GROUP BY database_id, host_name, program_name, login_name
ORDER BY connection_count DESC;`
  },
  {
    id: 'builtin:sqlserver:db-files',
    title: 'SQL Server 查看数据库数据/日志文件大小与使用率',
    description: '核查 mdf/ldf 体积、已用空间与剩余可用空间',
    keyword: ';sql-space',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '日志', '空间', 'ldf'],
    content: `SELECT
    name AS logical_name,
    type_desc,
    physical_name,
    CAST(size * 8.0 / 1024 AS DECIMAL(18, 2)) AS size_mb,
    CAST(FILEPROPERTY(name, 'SpaceUsed') * 8.0 / 1024 AS DECIMAL(18, 2)) AS used_mb,
    CAST((size - FILEPROPERTY(name, 'SpaceUsed')) * 8.0 / 1024 AS DECIMAL(18, 2)) AS free_mb
FROM sys.database_files;`
  },
  {
    id: 'builtin:sqlserver:missing-indexes',
    title: 'SQL Server 查询系统建议缺失索引',
    description: '查看优化器记录的高收益缺失索引建议（Top 20）',
    keyword: ';sql-midx',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '缺失索引', '优化'],
    content: `SELECT TOP 20
    CAST(migs.avg_total_user_cost * migs.avg_user_impact * (migs.user_seeks + migs.user_scans) AS DECIMAL(18, 0)) AS improvement_measure,
    mid.statement AS table_name,
    mid.equality_columns,
    mid.inequality_columns,
    mid.included_columns
FROM sys.dm_db_missing_index_group_stats migs
JOIN sys.dm_db_missing_index_groups mig ON migs.group_handle = mig.index_group_handle
JOIN sys.dm_db_missing_index_details mid ON mig.index_handle = mid.index_handle
WHERE mid.database_id = DB_ID()
ORDER BY improvement_measure DESC;`
  },
  {
    id: 'builtin:sqlserver:table-columns',
    title: 'SQL Server 查看指定表结构与字段注释',
    description: '输出列名、数据类型、长度、可空性、默认值与扩展属性说明',
    keyword: ';sql-desc',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '表结构', '字段', '注释'],
    content: `SELECT
    c.column_id,
    c.name AS column_name,
    ty.name AS data_type,
    c.max_length,
    c.is_nullable,
    ISNULL(dc.definition, '') AS default_value,
    ISNULL(CAST(ep.value AS NVARCHAR(500)), '') AS column_comment
FROM sys.columns c
JOIN sys.types ty ON c.user_type_id = ty.user_type_id
LEFT JOIN sys.default_constraints dc ON c.default_object_id = dc.object_id
LEFT JOIN sys.extended_properties ep
  ON ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
WHERE c.object_id = OBJECT_ID('{{表名}}')
ORDER BY c.column_id;`
  },
  {
    id: 'builtin:sqlserver:pagination',
    title: 'SQL Server 标准 OFFSET/FETCH 分页查询模板',
    description: '带排序、页码和每页条数的安全分页 SQL 模板',
    keyword: ';sql-page',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '分页', 'offset'],
    content: `DECLARE @PageIndex INT = {{页码:1}};
DECLARE @PageSize  INT = {{每页条数:20}};

SELECT *
FROM {{表名}}
ORDER BY {{排序字段:Id}} DESC
OFFSET (@PageIndex - 1) * @PageSize ROWS
FETCH NEXT @PageSize ROWS ONLY;`
  },
  {
    id: 'builtin:sqlserver:backup-progress',
    title: 'SQL Server 查看备份/还原任务实时进度',
    description: '查看正在运行的 BACKUP / RESTORE 完成百分比与预计剩余时间',
    keyword: ';sql-bak',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '备份', '还原', '进度'],
    content: `SELECT
    session_id,
    command,
    DB_NAME(database_id) AS db_name,
    CAST(percent_complete AS DECIMAL(5, 2)) AS percent_complete,
    estimated_completion_time / 1000 / 60 AS eta_minutes,
    start_time
FROM sys.dm_exec_requests
WHERE command IN ('BACKUP DATABASE', 'RESTORE DATABASE', 'BACKUP LOG', 'RESTORE LOG');`
  },
  {
    id: 'builtin:sqlserver:safe-transaction',
    title: 'SQL Server 安全事务更新模板（TRY/CATCH）',
    description: '带 XACT_ABORT 与异常回滚的生产数据订正脚本骨架',
    keyword: ';sql-tx',
    category: 'sqlserver',
    tags: ['sqlserver', 'mssql', '事务', '订正', '安全'],
    content: `SET XACT_ABORT ON;
BEGIN TRY
    BEGIN TRAN;

    {{编写 UPDATE / DELETE 语句}}

    -- 确认影响行数无误后再改为 COMMIT TRAN
    SELECT @@ROWCOUNT AS affected_rows;
    ROLLBACK TRAN;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRAN;
    THROW;
END CATCH;`
  }
]

/**
 * 构建首批内置全部短语（aihot.news 离线 28 条 AI 提示词 + Docker + SQL Server 常见命令）。
 * @param nowIso 初始化时间（ISO 字符串）。
 * @returns 完整的首批默认短语数组。
 */
export function buildInitialBuiltinSnippets(
  nowIso: string = new Date().toISOString()
): SnippetItem[] {
  const aihotItems = (aihotPromptsSeed as AihotRawPrompt[]).map((raw) =>
    convertAihotPromptToSnippet(raw, nowIso)
  )

  const techItems: SnippetItem[] = [...DOCKER_SNIPPETS, ...SQLSERVER_SNIPPETS].map((spec) => ({
    id: spec.id,
    title: spec.title,
    description: spec.description,
    keyword: spec.keyword,
    category: spec.category,
    tags: [...spec.tags],
    content: spec.content,
    origin: 'builtin',
    autoExpand: true,
    useCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso
  }))

  return [...aihotItems, ...techItems]
}
