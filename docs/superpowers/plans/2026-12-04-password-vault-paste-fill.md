# 密码箱「粘贴并填充」技术方案

## 使用流程

点击「粘贴并填充」后，优先识别数据库、Redis、OSS、SSH 和 Harbor 的连接信息及开发配置片段。密码箱显示服务类型、地址、账号和密码，数据库条目可显示识别出的库名或实例。导入草稿里的密码默认明文显示，用户可以直接核对和修正。普通账号文本继续使用同一入口。

如果剪贴板里只有一个连接，直接打开草稿。若识别出开发、测试等多条独立连接，先显示候选名称、类型和地址，由用户选一条。一个连接中的多个主机作为同一条连接展示，保留节点顺序。用户点击「保存条目」后才加密入库。

例如 `postgresql://app:p%40ss%3Aword@db-a.example:5432,db-b.example:5432/orders?sslmode=require` 会建议名称 `PostgreSQL · orders`，地址填 `db-a.example:5432,db-b.example:5432/orders`，账号填 `app`，密码明文显示为 `p@ss:word`。`sslmode` 只用于识别提示。 [PostgreSQL libpq](https://www.postgresql.org/docs/current/libpq-connect.html#LIBPQ-CONNSTRING)

## 首版数据库与 Redis 格式

| 开发场景        | 拟覆盖格式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | `postgres://`、`postgresql://`、`jdbc:postgresql:`、libpq 的空格键值对，以及有明确 PostgreSQL 特征的 Npgsql 分号键值对。覆盖 IPv6、多主机、Unix socket、引号和反斜杠转义。 [libpq](https://www.postgresql.org/docs/current/libpq-connect.html#LIBPQ-CONNSTRING) · [pgJDBC](https://jdbc.postgresql.org/documentation/use/) · [Npgsql](https://www.npgsql.org/doc/connection-string-parameters.html)                                                                                                                                             |
| MySQL / MariaDB | `mysql://`、`mariadb://`、对应 JDBC URL，以及 Go MySQL 驱动的 `user:password@tcp(host:port)/db` 和 `@unix(...)`。覆盖普通 JDBC 多主机、查询参数凭据及 MySQL JDBC 常见的负载均衡/主从前缀。复杂逐节点属性若无法可靠拆解，只回填能确定的字段。 [MySQL Connector/J](https://dev.mysql.com/doc/connector-j/en/connector-j-reference-jdbc-url-format.html) · [MariaDB Connector/J](https://mariadb.com/docs/connectors/mariadb-connector-j/about-mariadb-connector-j) · [Go MySQL 驱动](https://github.com/go-sql-driver/mysql#dsn-data-source-name) |
| SQL Server      | JDBC、ADO.NET 和 SQL Server ODBC。识别显式端口、命名实例、库名和集成认证，按各自的引号或花括号规则处理字段。只有 ODBC DSN 名称时保留名称，不推测本机 DSN 指向。 [JDBC](https://learn.microsoft.com/en-us/sql/connect/jdbc/building-the-connection-url) · [ADO.NET](https://learn.microsoft.com/en-us/sql/connect/ado-net/connection-string-syntax) · [SQL Server ODBC](https://learn.microsoft.com/sql/odbc/reference/odbc-programmer-s-reference)                                                                                              |
| MongoDB         | `mongodb://` 和 `mongodb+srv://`。识别种子节点列表、库名、`authSource` 和 `replicaSet`，SRV 名称原样保留。 [MongoDB 连接串格式](https://www.mongodb.com/docs/manual/reference/connection-string-formats/)                                                                                                                                                                                                                                                                                                                                       |
| Redis           | `redis://` 和 `rediss://`。识别主机、端口、DB 编号、ACL 用户和仅密码的形式，在识别结果中标明 TLS。 [Redis CLI](https://redis.io/docs/latest/develop/tools/cli/)                                                                                                                                                                                                                                                                                                                                                                                 |
| Oracle          | JDBC thin 的 Easy Connect、服务名和 SID，识别 TNS 别名。复杂 `DESCRIPTION` 只回填能可靠提取的字段。 [Oracle JDBC](https://docs.oracle.com/en/database/oracle/oracle-database/26/jajdb/oracle/jdbc/OracleDriver.html)                                                                                                                                                                                                                                                                                                                            |
| Python / PHP    | SQLAlchemy 的常见 `dialect+driver://` URL、PHP PDO MySQL 的 `mysql:host=...;dbname=...`。包含嵌套 ODBC 值等复杂参数时，只回填可确定的字段。 [SQLAlchemy Engine URL](https://docs.sqlalchemy.org/en/21/core/engines.html) · [PHP PDO MySQL](https://www.php.net/manual/en/ref.pdo-mysql.connection.php)                                                                                                                                                                                                                                          |
| 开发配置        | `.env` 中的 `DATABASE_URL`、`REDIS_URL`、同一组 `DB_*` 字段，Spring `application.properties` / YAML 中的 `spring.datasource.*`，以及 .NET `appsettings.json` 的 `ConnectionStrings`。 [Node.js dotenv](https://nodejs.org/api/environment_variables.html#dotenv) · [Spring Boot](https://docs.spring.io/spring-boot/reference/data/sql.html#data.sql.datasource.configuration) · [EF Core](https://learn.microsoft.com/en-us/ef/core/miscellaneous/connection-strings)                                                                          |

## 首版服务凭据

| 场景       | 拟支持的输入与字段                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 阿里云 OSS | 从 `ossutil` 配置或明确标注的文本识别 Endpoint、Bucket、AccessKey ID 和 AccessKey Secret。AK 填账号，SK 填密码。若检测到 STS Token，提示这组临时凭据还依赖 Token 和有效期，暂停自动填充这组凭据。 [ossutil 配置](https://www.alibabacloud.com/help/en/oss/developer-reference/configure-ossutil) · [OSS STS](https://www.alibabacloud.com/help/en/oss/developer-reference/use-temporary-access-credentials-provided-by-sts-to-access-oss) |
| SSH        | 支持 `ssh -p 2222 dev@host`、`ssh://dev@host:2222` 和明确标注的 SSH 账号文本。命令和 URI 提取主机、端口和账号，同组明确标注的登录密码单独填入。私钥路径和跳板配置仅作为识别提示，命令文本只用于提取字段。 [OpenSSH 手册](https://man.openbsd.org/ssh.1)                                                                                                                                                                                   |
| Harbor     | 支持 Harbor 机器人账号导出的 JSON、带机器人账号的登录文本或明确标注的地址和凭据。Registry 地址填地址，保留完整机器人账号名，Secret 填密码。导出内容缺少 Registry 地址时留空，由用户补填。仅有通用 JSON 的名称和 Secret 时，提示核对服务类型。 [Harbor 机器人账号](https://goharbor.io/docs/main/administration/robot-accounts/)                                                                                                           |

## 解析与回填

1. **提取候选。** 主进程在校验密码箱来源、窗口可见且已解锁后读取一次剪贴板。识别裸连接串、带标签的一行、配置键值、SSH 登录命令和受支持的配置片段。外层配置使用对应语法读取文本值，再交给连接串解析器。JSON、YAML 和属性配置按同一个连接名、同一节点或同一组键绑定；多条候选不交叉补字段。遇到变量占位符时将对应字段留空，并提示由用户填写。
2. **按格式解析。** 使用 URI、带引号或花括号的键值对、JDBC/驱动 DSN、SSH 命令及 OSS / Harbor 的配置解析规则，根据明确的协议前缀、驱动标识或服务特征选择。先切分结构，再对相应的 URI 字段做一次百分号解码，避免把密码里的 `@`、分号或空格误当分隔符。显式端口按 `1–65535` 校验；省略端口时保留省略。共享语法的片段缺少数据库类型依据时，字段照常回填，用户可选择数据库类型来调整建议名称。
3. **处理部分识别。** 连接串中有未知选项、冲突值或复杂语法时，只回填能可靠识别的字段，并指出其余待核对项。普通账号文本继续使用中英文标签和明确的 `IP:端口 账号 密码` 格式。剪贴板原文仅在主进程本次解析时使用，候选与草稿只传输提取结果。
4. **生成表单草稿。** 用所选服务的定位字段生成「网址 / 地址」，例如主机、端口、库名或实例。多节点保留原顺序；TNS 别名、ODBC DSN 名称和 Unix socket 使用相应地址表示。数据库类型用于建议名称，例如 `PostgreSQL · orders`。用户直接修改表单，保存采用核对后的字段值。

拟设单次剪贴板输入上限 64 KiB、单条连接串上限 16 KiB，超限提示用户缩小粘贴范围。已有表单字段上限继续校验，保存前明确提示超长的字段。

## 存储与明文清理

- 保存沿用现有的新建条目与加密入库流程。自动填充的持久化内容限于名称、网址 / 地址、账号和密码。原始连接串、查询参数和额外凭据只作为解析输入，不进入条目或备注。
- 地址会进入列表和搜索，也可以单独复制。因此回填地址由已校验的定位字段拼成，排除用户信息、查询参数和原始片段。密码沿用密码箱已有的敏感复制通道。
- 导入草稿中的密码默认明文。保存成功、关闭草稿或锁定时清理明文，并丢弃迟到的 IPC 响应。保存失败时保留可编辑的草稿供用户重试。

## 代码落点

| 路径                                                                    | 职责                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main/core/passwordVault/parseCredentialText.ts`                    | 新增纯解析入口，提取候选、选择格式规则，返回候选摘要、可回填字段和问题代码。复用项目已有的 `yaml` 依赖读取受支持的 YAML 配置。                                                                  |
| `src/main/core/passwordVault/parseDatabaseCredential.ts`                | 按数据库驱动和连接串语法提取结构化地址与凭据。                                                                                                                                                  |
| `src/main/core/passwordVault/ipc.ts`                                    | 在密码箱专用 IPC 中接入「读剪贴板并识别」「选择候选后读取草稿」，两步都复用调用方校验。多个候选时先返回摘要，主进程保留同窗口的一次性候选结果，在选择、取消、重新读取、隐藏、锁定或超时后清理。 |
| `internal-plugins/password-vault/public/{index.html,app.mjs,style.css}` | 加入粘贴入口、候选选择与识别提示，复用新建表单、密码显隐和现有保存逻辑。                                                                                                                        |

## 验收

| 验证层            | 通过标准                                                                                                                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 解析单测          | 每类拟支持格式都有真实语法的合成样例，覆盖编码密码、带分号的密码、IPv6、多节点、SRV、命名实例、OSS 临时凭据、SSH 带端口命令、Harbor 缺少 Registry 地址、变量占位符、重复冲突、多个环境和未知参数。验证地址只含连接定位信息，密码值与解码规则一致。 |
| 主进程专项        | 锁定或隐藏窗口时拒绝读取剪贴板；候选摘要及非敏感回填字段不含原始连接串和凭据。针对带账号密码和额外参数的样例，检查解密后的已保存条目只含旧字段，没有原串和额外参数。                                                                               |
| 源码 Electron E2E | 在隔离数据目录中使用合成剪贴板输入，从工具栏选择连接并核对明文密码。修改后保存，重新解锁并核对地址、账号和修改后的密码。验证取消、锁定与空输入。操作系统剪贴板另做本机验证。                                                                       |

```powershell
pnpm exec vitest run tests/main/passwordVaultCredentialText.test.ts tests/main/passwordVaultDatabaseCredential.test.ts tests/main/passwordVaultIPC.test.ts tests/main/passwordVaultService.test.ts tests/main/passwordVaultCrypto.test.ts
pnpm typecheck
pnpm test:e2e tests/e2e/password-vault.spec.ts
```
