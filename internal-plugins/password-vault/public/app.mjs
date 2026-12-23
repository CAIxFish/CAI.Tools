import { setupFileEncryption } from './fileEncryption.mjs'

const CATEGORY_LABELS = {
  database: '数据库',
  middleware: '中间件',
  login: '网站登录',
  'api-key': '密钥 / Token',
  card: '银行卡',
  note: '安全笔记',
  other: '其他'
}

const ENGINE_META = {
  postgresql: {
    label: 'PostgreSQL',
    shortCode: 'PG',
    kind: 'database',
    port: '5432',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：orders'
  },
  mysql: {
    label: 'MySQL',
    shortCode: 'MY',
    kind: 'database',
    port: '3306',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：app_db'
  },
  mariadb: {
    label: 'MariaDB',
    shortCode: 'MA',
    kind: 'database',
    port: '3306',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：app_db'
  },
  sqlserver: {
    label: 'SQL Server',
    shortCode: 'MS',
    kind: 'database',
    port: '1433',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：OrdersDb'
  },
  oracle: {
    label: 'Oracle',
    shortCode: 'OR',
    kind: 'database',
    port: '1521',
    dbLabel: '服务名 / SID',
    dbPlaceholder: '例如：ORCLPDB1'
  },
  mongodb: {
    label: 'MongoDB',
    shortCode: 'MG',
    kind: 'database',
    port: '27017',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：admin'
  },
  clickhouse: {
    label: 'ClickHouse',
    shortCode: 'CH',
    kind: 'database',
    port: '8123',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：analytics'
  },
  dm: {
    label: '达梦 DM',
    shortCode: 'DM',
    kind: 'database',
    port: '5236',
    dbLabel: '模式 / 库名',
    dbPlaceholder: '例如：SYSDBA'
  },
  kingbase: {
    label: '人大金仓',
    shortCode: 'KB',
    kind: 'database',
    port: '54321',
    dbLabel: '数据库名',
    dbPlaceholder: '例如：kingbase'
  },
  redis: {
    label: 'Redis',
    shortCode: 'RD',
    kind: 'middleware',
    port: '6379',
    dbLabel: 'DB 编号',
    dbPlaceholder: '例如：0'
  },
  rabbitmq: {
    label: 'RabbitMQ',
    shortCode: 'MQ',
    kind: 'middleware',
    port: '5672',
    dbLabel: 'Virtual Host',
    dbPlaceholder: '例如：/'
  },
  kafka: {
    label: 'Kafka',
    shortCode: 'KF',
    kind: 'middleware',
    port: '9092',
    dbLabel: 'Topic / 集群名',
    dbPlaceholder: '例如：orders-events'
  },
  elasticsearch: {
    label: 'Elasticsearch',
    shortCode: 'ES',
    kind: 'middleware',
    port: '9200',
    dbLabel: '索引 / 集群名',
    dbPlaceholder: '例如：logs-prod'
  },
  nacos: {
    label: 'Nacos',
    shortCode: 'NC',
    kind: 'middleware',
    port: '8848',
    dbLabel: 'Namespace ID',
    dbPlaceholder: '例如：public'
  },
  minio: {
    label: 'MinIO',
    shortCode: 'S3',
    kind: 'middleware',
    port: '9000',
    dbLabel: 'Bucket 桶名',
    dbPlaceholder: '例如：attachments'
  },
  oss: {
    label: '阿里云 OSS',
    shortCode: 'OS',
    kind: 'middleware',
    port: '',
    dbLabel: 'Bucket 桶名',
    dbPlaceholder: '例如：backups'
  },
  rocketmq: {
    label: 'RocketMQ',
    shortCode: 'RQ',
    kind: 'middleware',
    port: '9876',
    dbLabel: 'Namespace / Group',
    dbPlaceholder: '例如：DEFAULT_GROUP'
  },
  zookeeper: {
    label: 'ZooKeeper',
    shortCode: 'ZK',
    kind: 'middleware',
    port: '2181',
    dbLabel: '根路径',
    dbPlaceholder: '例如：/services'
  },
  harbor: {
    label: 'Harbor',
    shortCode: 'HB',
    kind: 'middleware',
    port: '',
    dbLabel: '项目空间',
    dbPlaceholder: '例如：library'
  },
  ssh: {
    label: 'SSH',
    shortCode: 'SH',
    kind: 'middleware',
    port: '22',
    dbLabel: '备注目标',
    dbPlaceholder: '可选'
  },
  other: {
    label: '通用连接',
    shortCode: 'DB',
    kind: 'other',
    port: '',
    dbLabel: '数据库 / 目标',
    dbPlaceholder: '例如：app_db'
  }
}

const ENVIRONMENT_LABELS = {
  '': '',
  prod: '生产',
  staging: '预发',
  test: '测试',
  dev: '开发',
  local: '本地'
}

const IMPORT_KIND_TO_ENGINE = {
  PostgreSQL: 'postgresql',
  MySQL: 'mysql',
  MariaDB: 'mariadb',
  'SQL Server': 'sqlserver',
  MongoDB: 'mongodb',
  Oracle: 'oracle'
}

const AUDIT_ACTION_LABELS = {
  vault_initialized: '初始化',
  vault_unlocked: '解锁',
  item_created: '新建条目',
  item_updated: '更新条目',
  item_deleted: '删除条目',
  items_imported: '批量导入',
  secret_revealed: '查看明文',
  field_copied: '安全复制',
  password_changed: '更换主密码',
  settings_updated: '更新策略'
}

const REVEAL_TIMEOUT_MS = 30_000
const MAX_IMPORT_FILE_BYTES = 64 * 1024
const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
})

/**
 * 查询固定页面元素。
 * @param {string} selector CSS 选择器。
 * @returns {HTMLElement} 匹配的 DOM 元素。
 */
function $(selector) {
  return document.querySelector(selector)
}

const setupScreen = $('#setup-screen')
const lockScreen = $('#lock-screen')
const vaultScreen = $('#vault-screen')

const setupForm = $('#setup-form')
const setupPassword = $('#setup-password')
const setupConfirm = $('#setup-confirm')
const setupStrengthBar = $('#setup-strength-bar')
const setupStrengthText = $('#setup-strength-text')
const setupError = $('#setup-error')
const setupSubmit = $('#setup-submit')

const unlockForm = $('#unlock-form')
const unlockPassword = $('#unlock-password')
const unlockError = $('#unlock-error')
const unlockSubmit = $('#unlock-submit')
const forgotResetBtn = $('#forgot-reset-btn')

const vaultCountBadge = $('#vault-count-badge')
const vaultSearch = $('#vault-search')
const clearSearchBtn = $('#clear-search-btn')
const envFilter = $('#env-filter')
const newItemBtn = $('#new-item-btn')
const pasteFillBtn = $('#paste-fill-btn')
const importBtn = $('#import-btn')
const emptyNewBtn = $('#empty-new-btn')
const emptyImportBtn = $('#empty-import-btn')
const pasteFillFeedback = $('#paste-fill-feedback')
const masterPasswordReminder = $('#master-password-reminder')
const masterPasswordReminderMessage = $('#master-password-reminder-message')
const masterPasswordUpdateBtn = $('#master-password-update-btn')
const openSettingsBtn = $('#open-settings-btn')
const lockNowBtn = $('#lock-now-btn')
const itemList = $('#item-list')
const listEmpty = $('#list-empty')
const detailEmpty = $('#detail-empty')
const detailContent = $('#detail-content')
const detailEngineBadge = $('#detail-engine-badge')
const detailCategoryBadge = $('#detail-category-badge')
const detailEnginePill = $('#detail-engine-pill')
const detailEnvPill = $('#detail-env-pill')
const detailTlsPill = $('#detail-tls-pill')
const detailTitle = $('#detail-title')
const detailFavoriteBtn = $('#detail-favorite-btn')
const detailPinBtn = $('#detail-pin-btn')
const detailEditBtn = $('#detail-edit-btn')
const detailDeleteBtn = $('#detail-delete-btn')
const detailEndpointStrip = $('#detail-endpoint-strip')
const detailHostCell = $('#detail-host-cell')
const detailHost = $('#detail-host')
const detailPortCell = $('#detail-port-cell')
const detailPort = $('#detail-port')
const detailDbCell = $('#detail-db-cell')
const detailDbLabel = $('#detail-db-label')
const detailDatabase = $('#detail-database')
const detailUsernameRow = $('#detail-username-row')
const detailUsername = $('#detail-username')
const detailPasswordRow = $('#detail-password-row')
const detailPassword = $('#detail-password')
const detailRevealBtn = $('#detail-reveal-btn')
const detailRevealHint = $('#detail-reveal-hint')
const detailConnectCard = $('#detail-connect-card')
const detailConnectMaskHint = $('#detail-connect-mask-hint')
const detailCopyConnBtn = $('#detail-copy-conn-btn')
const detailConnectPreview = $('#detail-connect-preview')
const detailTotpRow = $('#detail-totp-row')
const detailTotpCode = $('#detail-totp-code')
const detailTotpTimer = $('#detail-totp-timer')
const detailUrlRow = $('#detail-url-row')
const detailUrl = $('#detail-url')
const detailTagsRow = $('#detail-tags-row')
const detailTags = $('#detail-tags')
const detailNotesRow = $('#detail-notes-row')
const detailNotes = $('#detail-notes')
const detailTimestamps = $('#detail-timestamps')
const toastStatus = $('#toast-status')

const pasteFillDialog = $('#paste-fill-dialog')
const pasteFillCandidateList = $('#paste-fill-candidate-list')
const pasteFillCandidateError = $('#paste-fill-candidate-error')
const pasteFillImportAllBtn = $('#paste-fill-import-all-btn')
const pasteUpdateDialog = $('#paste-update-dialog')
const pasteUpdateForm = $('#paste-update-form')
const pasteUpdateTargets = $('#paste-update-targets')
const pasteUpdateError = $('#paste-update-error')
const pasteUpdateConfirmBtn = $('#paste-update-confirm-btn')
const pasteUpdateCreateBtn = $('#paste-update-create-btn')

const importDialog = $('#import-dialog')
const importReadClipboardBtn = $('#import-read-clipboard-btn')
const importFileInput = $('#import-file-input')
const importTextInput = $('#import-text-input')
const importParseStatus = $('#import-parse-status')
const importParseBtn = $('#import-parse-btn')
const importResultsWrap = $('#import-results-wrap')
const importSelectAll = $('#import-select-all')
const importSelectedCount = $('#import-selected-count')
const importCandidateList = $('#import-candidate-list')
const importDialogError = $('#import-dialog-error')
const importCommitBtn = $('#import-commit-btn')

const itemDialog = $('#item-dialog')
const itemDialogTitle = $('#item-dialog-title')
const itemForm = $('#item-form')
const itemQuickPasteBar = $('#item-quick-paste-bar')
const itemQuickPasteBtn = $('#item-quick-paste-btn')
const itemTitle = $('#item-title')
const itemTitleRequired = $('#item-title-required')
const itemCategory = $('#item-category')
const itemMoreCategoryOption = $('#item-more-category-option')
const itemEditCategories = $('#item-edit-categories')
const itemMoreCategoryField = $('#item-more-category-field')
const itemMoreCategory = $('#item-more-category')
const itemConnectionFieldset = $('#item-connection-fieldset')
const itemConnectionTest = $('#item-connection-test')
const itemTestConnectionBtn = $('#item-test-connection-btn')
const itemConnectionStatus = $('#item-connection-status')
const itemEngine = $('#item-engine')
const itemEnv = $('#item-env')
const itemHost = $('#item-host')
const itemPort = $('#item-port')
const itemDatabaseLabel = $('#item-database-label')
const itemDatabase = $('#item-database')
const itemExtraParams = $('#item-extra-params')
const itemTls = $('#item-tls')
const itemUsername = $('#item-username')
const itemPassword = $('#item-password')
const itemPasswordToggle = $('[data-toggle-password="item-password"]')
const itemUrl = $('#item-url')
const itemTotp = $('#item-totp')
const itemTags = $('#item-tags')
const itemNotes = $('#item-notes')
const itemFavorite = $('#item-favorite')
const itemFormError = $('#item-form-error')
const itemImportNotice = $('#item-import-notice')
const itemImportKindField = $('#item-import-kind-field')
const itemImportKind = $('#item-import-kind')
const itemSubmitBtn = $('#item-submit-btn')
const toggleGeneratorBtn = $('#toggle-generator-btn')
const generatorPanel = $('#generator-panel')
const genLength = $('#gen-length')
const genLengthVal = $('#gen-length-val')
const genUpper = $('#gen-upper')
const genLower = $('#gen-lower')
const genNum = $('#gen-num')
const genSym = $('#gen-sym')
const genAmbig = $('#gen-ambig')
const genApplyBtn = $('#gen-apply-btn')

const settingsDialog = $('#settings-dialog')
const settingsForm = $('#settings-form')
const settingLockOnHide = $('#setting-lock-on-hide')
const settingAutolock = $('#setting-autolock')
const settingClipboardClear = $('#setting-clipboard-clear')
const settingsError = $('#settings-error')
const changePasswordForm = $('#change-password-form')
const cpCurrent = $('#cp-current')
const cpNew = $('#cp-new')
const cpConfirm = $('#cp-confirm')
const cpError = $('#cp-error')
const cpSuccess = $('#cp-success')
const auditLogList = $('#audit-log-list')
const settingsResetBtn = $('#settings-reset-btn')

const confirmDialog = $('#confirm-dialog')
const confirmDialogTitle = $('#confirm-dialog-title')
const confirmForm = $('#confirm-form')
const confirmMessage = $('#confirm-message')
const confirmInputWrap = $('#confirm-input-wrap')
const confirmTextInput = $('#confirm-text-input')
const confirmError = $('#confirm-error')
const confirmOkBtn = $('#confirm-ok-btn')

let currentStatus = null
let items = []
let activeId = null
let activeSecret = null
let activeConnectionPreviews = []
let activeCopyFormat = 'dotnet'
let passwordRevealed = false
let activeCategory = 'all'
let activeEnvironment = 'all'
let searchQuery = ''
let editingItemId = null
let confirmMode = null
let toastTimer = null
let totpTimer = null
let revealTimer = null
let revealDeadline = 0
let searchTimer = null
let listRequest = 0
let loadedListViewRevision = -1
let quickCopyInFlight = false
let statusRequest = 0
let viewRevision = 0
let viewNeedsRefresh = false
let itemDialogRevision = 0
let pasteFillRevision = 0
let pasteFillRequestId = null
let importRevision = 0
let importRequestId = null
let importTitle = null
let urlAutoSynced = true
let previousItemCategory = ''
let categoryChangeRevision = 0
let databaseConversionPending = false
let connectionTestRevision = 0
let connectionTestPending = false
const TESTABLE_ENGINES = new Set(['redis', 'mysql', 'sqlserver'])

/**
 * 调用主进程密码箱安全通道。
 * @param {string} operation 操作名称。
 * @param {object} payload 操作参数。
 * @returns {Promise<object>} 主进程响应对象。
 */
async function invokeVault(operation, payload = {}) {
  return window.passwordVault.invoke(operation, payload)
}

/**
 * 转义动态文本，防止注入 HTML 结构。
 * @param {unknown} value 原始字符串。
 * @returns {string} 转义后的安全文本。
 */
function escapeHtml(value) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(value ?? '').replace(/[&<>"']/g, (ch) => map[ch])
}

/**
 * 获取引擎元信息与简称徽标。
 * @param {string} engine 服务引擎标识。
 * @returns {{label:string,shortCode:string,kind:string,port:string,dbLabel:string,dbPlaceholder:string}} 引擎展示配置。
 */
function getEngineMeta(engine) {
  return ENGINE_META[engine] || ENGINE_META.other
}

/**
 * 根据分类返回列表与详情的默认徽标文字和样式分组。
 * @param {object} summary 条目摘要。
 * @returns {{shortCode:string,avatarKind:string}} 徽标配置。
 */
function resolveItemBadge(summary) {
  if (summary.connection?.engine) {
    const meta = getEngineMeta(summary.connection.engine)
    return { shortCode: meta.shortCode, avatarKind: meta.kind }
  }
  if (summary.category === 'database') return { shortCode: 'DB', avatarKind: 'database' }
  if (summary.category === 'middleware') return { shortCode: 'MW', avatarKind: 'middleware' }
  if (summary.category === 'api-key') return { shortCode: 'AK', avatarKind: 'other' }
  if (summary.category === 'card') return { shortCode: 'CD', avatarKind: 'other' }
  if (summary.category === 'note') return { shortCode: 'NT', avatarKind: 'other' }
  if (summary.category === 'login') return { shortCode: 'LG', avatarKind: 'other' }
  return { shortCode: 'PW', avatarKind: 'other' }
}

/**
 * 计算输入密码的本地视觉强度提示（仅用于创建主密码表单展示）。
 * @param {string} password 密码文本。
 * @returns {{score: number, label: string}} 强度等级与文本。
 */
function measurePasswordStrength(password) {
  if (!password) return { score: 0, label: '极弱' }
  let variety = 0
  if (/[a-z]/.test(password)) variety++
  if (/[A-Z]/.test(password)) variety++
  if (/\d/.test(password)) variety++
  if (/[^a-zA-Z0-9]/.test(password)) variety++
  let points = 0
  if (password.length >= 6) points++
  if (password.length >= 10) points++
  if (password.length >= 14) points++
  if (variety >= 2) points++
  if (variety >= 3) points++
  if (variety >= 4 && password.length >= 12) points++
  if (password.length < 6 || points <= 1) return { score: 0, label: '极弱' }
  if (points === 2) return { score: 1, label: '较弱' }
  if (points === 3) return { score: 2, label: '一般' }
  if (points <= 5) return { score: 3, label: '较强' }
  return { score: 4, label: '强' }
}

/**
 * 在底部状态栏显示短暂反馈消息。
 * @param {string} message 提示文字。
 * @returns {void} 无返回值。
 */
function showToast(message) {
  if (!toastStatus) return
  toastStatus.textContent = message
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastStatus.textContent = ''
  }, 3200)
}

/**
 * 统一隐藏或展示表单错误提示。
 * @param {HTMLElement} element 错误文本元素。
 * @param {string} message 错误内容；传空字符串时隐藏。
 * @returns {void} 无返回值。
 */
function setFormError(element, message) {
  if (!element) return
  if (!message) {
    element.textContent = ''
    element.hidden = true
    return
  }
  element.textContent = message
  element.hidden = false
}

/**
 * 同步密码输入类型、显隐按钮文本与无障碍名称。
 * @param {HTMLInputElement} input 密码输入框。
 * @param {HTMLButtonElement} button 显隐按钮。
 * @param {boolean} shown 是否显示明文。
 * @returns {void} 无返回值。
 */
function setPasswordVisibility(input, button, shown) {
  const action = shown ? '隐藏' : '显示'
  input.type = shown ? 'text' : 'password'
  button.setAttribute('aria-pressed', String(shown))
  const label = button.getAttribute('aria-label')
  if (label) button.setAttribute('aria-label', label.replace(/^(显示|隐藏)/, action))
  button.textContent = action
}

/**
 * 根据当前选择的服务引擎更新端口占位提示与目标字段标签。
 * @param {boolean} updatePortIfDefault 切换引擎时是否同步替换原默认端口。
 * @param {string} previousEngine 切换前的引擎标识。
 * @returns {void} 无返回值。
 */
function syncEngineHints(updatePortIfDefault = false, previousEngine = '') {
  const meta = getEngineMeta(itemEngine.value)
  itemDatabaseLabel.textContent = meta.dbLabel
  itemDatabase.placeholder = meta.dbPlaceholder
  itemPort.placeholder = meta.port || '可选'
  itemConnectionTest.hidden = !TESTABLE_ENGINES.has(itemEngine.value)
  if (updatePortIfDefault && previousEngine) {
    const prevMeta = getEngineMeta(previousEngine)
    if (itemPort.value && itemPort.value === prevMeta.port) {
      itemPort.value = meta.port
    }
  }
}

/**
 * 按当前分类显示具体分类选择或结构化连接参数。
 * @returns {void} 无返回值。
 */
function syncItemCategoryFields() {
  const category = itemCategory.value
  itemMoreCategoryField.hidden = category !== itemMoreCategoryOption.value
  itemConnectionFieldset.hidden = category !== 'database' && category !== 'middleware'
}

/**
 * 设置条目的分类，在新建表单中把较少使用的分类放入二级下拉。
 * @param {string} category 条目或当前筛选栏使用的分类。
 * @returns {void} 无返回值。
 */
function setItemCategory(category) {
  // 编辑时可直接选择已有分类，新建时通过「更多分类」进入同一组选项。
  const isEditing = Boolean(editingItemId)
  itemMoreCategoryOption.hidden = itemMoreCategoryOption.disabled = isEditing
  itemEditCategories.hidden = itemEditCategories.disabled = !isEditing
  itemMoreCategory.value = isEditing ? '' : category
  if (itemMoreCategory.selectedIndex === -1) itemMoreCategory.value = ''
  itemCategory.value = itemMoreCategory.value ? itemMoreCategoryOption.value : category
  previousItemCategory = category
  syncItemCategoryFields()
}

/**
 * 切换到数据库时解析当前密钥编辑草稿并回填。
 * @returns {Promise<void>} 解析和回填完成后的 Promise。
 */
async function changeItemCategory() {
  const previous = previousItemCategory
  const category = itemCategory.value
  const revision = ++categoryChangeRevision
  previousItemCategory = category
  databaseConversionPending = false
  resetConnectionTest()
  syncItemCategoryFields()
  if (previous !== 'api-key' || category !== 'database') return

  const fields = {
    secret: itemPassword,
    url: itemUrl,
    username: itemUsername,
    notes: itemNotes,
    title: itemTitle
  }
  const values = Object.fromEntries(
    Object.entries(fields).map(([key, input]) => [key, input.value])
  )
  databaseConversionPending = true
  setFormError(itemImportNotice, '')
  try {
    const res = await invokeVault('convertDatabaseDraft', values)
    if (revision !== categoryChangeRevision || !itemDialog.open) return
    if (!res.success) {
      setFormError(itemImportNotice, res.reason || '无法解析原密钥，请核对后手动填写。')
      return
    }
    // 用户继续输入时保留手动编辑的内容。
    if (Object.entries(fields).some(([key, input]) => input.value !== values[key])) return
    const { connection, url, username, password, notes, movedToNotes } = res.draft
    itemEngine.value = connection?.engine || 'other'
    itemHost.value = connection?.host || ''
    itemPort.value = connection?.port || ''
    itemDatabase.value = connection?.database || ''
    itemTls.checked = Boolean(connection?.tls)
    itemExtraParams.value = ''
    itemUrl.value = url
    itemUsername.value = username
    itemPassword.value = password
    itemNotes.value = notes
    urlAutoSynced = Boolean(connection) || !url
    syncEngineHints()
    setFormError(itemImportNotice, movedToNotes ? '原密钥已移入备注，请核对连接参数后保存。' : '')
  } catch {
    if (revision === categoryChangeRevision)
      setFormError(itemImportNotice, '无法解析原密钥，请手动核对。')
  } finally {
    if (revision === categoryChangeRevision) databaseConversionPending = false
  }
}

/**
 * 在编辑字段变化或表单关闭时作废当前测试与结果。
 * @returns {void} 无返回值。
 */
function resetConnectionTest() {
  connectionTestRevision++
  if (connectionTestPending) void invokeVault('cancelConnectionTest').catch(() => {})
  connectionTestPending = false
  itemTestConnectionBtn.disabled = false
  itemConnectionStatus.textContent = ''
  delete itemConnectionStatus.dataset.result
}

/**
 * 使用表单当前字段发起一次数据库登录测试，结果与本次草稿绑定。
 * @returns {Promise<void>} 测试结束后的 Promise。
 */
async function runConnectionTest() {
  if (
    !itemDialog.open ||
    connectionTestPending ||
    databaseConversionPending ||
    itemConnectionFieldset.hidden ||
    !TESTABLE_ENGINES.has(itemEngine.value)
  )
    return
  const revision = ++connectionTestRevision
  connectionTestPending = true
  itemTestConnectionBtn.disabled = true
  delete itemConnectionStatus.dataset.result
  itemConnectionStatus.textContent = '正在验证登录…'
  try {
    const result = await invokeVault('testConnection', {
      engine: itemEngine.value,
      host: itemHost.value,
      port: itemPort.value,
      database: itemDatabase.value,
      username: itemUsername.value,
      password: itemPassword.value,
      tls: itemTls.checked
    })
    if (revision !== connectionTestRevision || !itemDialog.open) return
    itemConnectionStatus.dataset.result = result.success ? 'success' : 'error'
    itemConnectionStatus.textContent = result.success
      ? result.databaseChecked
        ? '登录成功，指定库可访问。'
        : '登录成功。'
      : result.reason || '无法完成连通测试。'
  } catch {
    if (revision === connectionTestRevision && itemDialog.open) {
      itemConnectionStatus.dataset.result = 'error'
      itemConnectionStatus.textContent = '无法完成连通测试，请重试。'
    }
  } finally {
    if (revision === connectionTestRevision) {
      connectionTestPending = false
      itemTestConnectionBtn.disabled = false
    }
  }
}

/**
 * 由结构化主机、端口和数据库名拼出展示地址并同步到地址输入框。
 * @returns {void} 无返回值。
 */
function syncDisplayUrlFromConnection() {
  if (!urlAutoSynced) return
  const host = itemHost.value.trim()
  const port = itemPort.value.trim()
  const db = itemDatabase.value.trim()
  if (!host) {
    itemUrl.value = db
    return
  }
  const webMatch = /^(https?:\/\/)([^/]+?)(\/.*)?$/i.exec(host)
  if (webMatch) {
    const authority = webMatch[2]
    const hasPort = /:\d+$/.test(authority) || /\]:\d+$/.test(authority)
    const nextAuthority = !hasPort && port ? `${authority}:${port}` : authority
    const suffix = db ? `/${db.replace(/^\/+/, '')}` : webMatch[3] || ''
    itemUrl.value = `${webMatch[1]}${nextAuthority}${suffix}`
    return
  }
  const multiNode = host.includes(',')
  const hasInlinePort =
    /(?:\]:\d+|[^:]:\d+)$/.test(host) || /^DSN\s+|^TNS\s+/i.test(host) || host.startsWith('/')
  const endpoint = !multiNode && !hasInlinePort && port ? `${host}:${port}` : host
  if (!db) {
    itemUrl.value = endpoint
  } else if (itemEngine.value === 'rabbitmq' && db === '/') {
    itemUrl.value = `${endpoint}/`
  } else {
    itemUrl.value = `${endpoint}/${db.replace(/^\/+/, '')}`
  }
}

/**
 * 清空关闭或锁定后的编辑草稿，并作废尚未完成的表单请求。
 * @returns {void} 无返回值。
 */
function clearItemDraft() {
  itemDialogRevision++
  categoryChangeRevision++
  databaseConversionPending = false
  resetConnectionTest()
  editingItemId = null
  for (const input of [
    itemTitle,
    itemHost,
    itemPort,
    itemDatabase,
    itemExtraParams,
    itemUsername,
    itemPassword,
    itemUrl,
    itemTotp,
    itemTags,
    itemNotes
  ]) {
    input.value = ''
  }
  setItemCategory('database')
  itemEngine.value = 'postgresql'
  itemEnv.value = ''
  itemTls.checked = false
  itemFavorite.checked = false
  urlAutoSynced = true
  syncEngineHints(false)
  setPasswordVisibility(itemPassword, itemPasswordToggle, false)
  setFormError(itemFormError, '')
  setFormError(itemImportNotice, '')
  itemImportKindField.hidden = true
  itemImportKind.value = ''
  itemQuickPasteBar.hidden = true
  importTitle = null
  itemSubmitBtn.disabled = false
}

/**
 * 作废当前粘贴请求并释放尚未选中的候选。
 * @returns {void} 无返回值。
 */
function resetPasteFill() {
  pasteFillRevision++
  const requestId = pasteFillRequestId
  pasteFillRequestId = null
  pasteFillBtn.disabled = false
  pasteFillCandidateList.inert = false
  pasteFillCandidateList.replaceChildren()
  setFormError(pasteFillFeedback, '')
  setFormError(pasteFillCandidateError, '')
  if (pasteFillDialog.open) pasteFillDialog.close()
  pasteUpdateTargets.replaceChildren()
  setFormError(pasteUpdateError, '')
  if (pasteUpdateDialog.open) pasteUpdateDialog.close()

  // 只取消当前请求，避免异步清理误撤销新一轮候选。
  if (requestId) void invokeVault('cancelClipboardCandidates', { requestId }).catch(() => {})
}

/**
 * 清空批量导入弹窗的文本、识别结果与主进程候选状态。
 * @returns {void} 无返回值。
 */
function resetImportModal() {
  importRevision++
  const requestId = importRequestId
  importRequestId = null
  importTextInput.value = ''
  importFileInput.value = ''
  importParseStatus.textContent = ''
  importResultsWrap.hidden = true
  importCandidateList.replaceChildren()
  importSelectAll.checked = true
  importSelectedCount.textContent = '0'
  importCommitBtn.disabled = true
  setFormError(importDialogError, '')
  if (importDialog.open) importDialog.close()

  if (requestId) void invokeVault('cancelClipboardCandidates', { requestId }).catch(() => {})
}

/**
 * 停止 TOTP 定时刷新。
 * @returns {void} 无返回值。
 */
function stopTotpTimer() {
  if (totpTimer) {
    clearInterval(totpTimer)
    totpTimer = null
  }
}

/**
 * 停止明文自动遮罩计时器并隐藏倒计时提示。
 * @returns {void} 无返回值。
 */
function stopRevealTimer() {
  if (revealTimer) {
    clearInterval(revealTimer)
    revealTimer = null
  }
  revealDeadline = 0
  detailRevealHint.hidden = true
  detailRevealHint.textContent = ''
}

/**
 * 立即清除内存与页面中已展示的敏感明文并恢复默认遮罩。
 * @param {boolean} rerender 是否重新按摘要刷新右侧详情区。
 * @returns {void} 无返回值。
 */
function hideRevealedSecrets(rerender = true) {
  stopRevealTimer()
  activeSecret = null
  passwordRevealed = false
  if (!rerender) return
  const summary = items.find((item) => item.id === activeId)
  if (summary) {
    renderDetail(summary, null)
    void refreshConnectionPreviews(summary.id)
  } else {
    updatePasswordMaskDisplay()
  }
}

/**
 * 清理页面持有的条目内容、敏感输入和待更新的详情。
 * @returns {void} 无返回值。
 */
function wipeClientSecrets() {
  // 作废已经发出的列表和详情请求，避免锁定后回填明文。
  viewRevision++
  resetPasteFill()
  resetImportModal()
  clearItemDraft()
  clearFileEncryption()
  stopTotpTimer()
  stopRevealTimer()
  items = []
  activeId = null
  activeSecret = null
  activeConnectionPreviews = []
  passwordRevealed = false
  auditLogList.replaceChildren()

  setupPassword.value = ''
  setupConfirm.value = ''
  unlockPassword.value = ''
  cpCurrent.value = ''
  cpNew.value = ''
  cpConfirm.value = ''
  searchQuery = ''
  vaultSearch.value = ''
  clearSearchBtn.hidden = true

  // 锁定时恢复输入遮罩，避免下次输入主密码时沿用上次显示状态。
  for (const button of document.querySelectorAll('[data-toggle-password]')) {
    const input = document.getElementById(button.dataset.togglePassword)
    if (input) setPasswordVisibility(input, button, false)
  }

  itemList.innerHTML = ''
  detailTitle.textContent = ''
  detailUsername.textContent = ''
  detailPassword.textContent = '••••••••••••'
  detailConnectPreview.textContent = ''
  detailConnectCard.hidden = true
  detailTotpCode.textContent = '------'
  detailNotes.textContent = ''
  detailUrl.textContent = ''
  detailTags.textContent = ''
  detailContent.hidden = true
  detailEmpty.hidden = false

  if (itemDialog.open) itemDialog.close()
  if (settingsDialog.open) settingsDialog.close()
  if (confirmDialog.open && confirmMode !== 'reset-vault') confirmDialog.close()
}

/**
 * 根据密码箱当前状态切换到初始化、解锁门禁或工作台视图。
 * @param {object} status 从主进程读取的状态快照。
 * @returns {Promise<void>} 视图切换及数据加载完成后的 Promise。
 */
async function renderByStatus(status) {
  statusRequest++
  const previous = currentStatus
  currentStatus = status

  if (!status.initialized) {
    if (previous?.initialized !== false) {
      wipeClientSecrets()
      setFormError(setupError, '')
    }
    setupScreen.hidden = false
    lockScreen.hidden = true
    vaultScreen.hidden = true
    if (previous?.initialized !== false) setupPassword.focus()
    return
  }

  if (!status.unlocked) {
    if (!previous?.initialized || previous.unlocked) wipeClientSecrets()
    setupScreen.hidden = true
    lockScreen.hidden = false
    vaultScreen.hidden = true
    configureLockScreen(status)
    return
  }

  setupScreen.hidden = true
  lockScreen.hidden = true
  vaultScreen.hidden = false
  renderMasterPasswordReminder(status.masterPasswordReminder)
  await loadItems()
}

/**
 * 在工作台显示与已验证状态一致的主密码升级提醒。
 * @param {boolean|undefined} reminder 主密码是否需要更新。
 * @returns {void} 无返回值。
 */
function renderMasterPasswordReminder(reminder) {
  // 锁定后工作台隐藏，只有已验证的旧密码才会显示提醒。
  masterPasswordReminderMessage.textContent = reminder ? '当前主密码不足 15 个字符，建议更新。' : ''
  masterPasswordReminder.hidden = !reminder
}

/**
 * 显示主密码解锁界面及仍然有效的尝试次数限制。
 * @param {object} status 当前状态快照。
 * @returns {void} 无返回值。
 */
function configureLockScreen(status) {
  const waitSeconds = status.lockout?.remainingSeconds
  // 保留锁定退避提示，并把焦点交给主密码输入框。
  setFormError(unlockError, waitSeconds ? `密码尝试次数过多，请 ${waitSeconds} 秒后再试` : '')
  unlockPassword.focus()
}

/**
 * 检查已显示的结果是否属于当前可见的解锁会话。
 * @returns {boolean} 结果可以用于键盘操作时为 true。
 */
function isItemListReady() {
  return (
    currentStatus?.unlocked === true &&
    !vaultScreen.hidden &&
    !document.hidden &&
    loadedListViewRevision === viewRevision
  )
}

/**
 * 从已选条目及当前格式取得安全复制动作。
 * @returns {{operation: string, payload: object, label: string}|null} 当前可执行的动作。
 */
function getQuickCopyAction() {
  if (!isItemListReady()) return null
  const item = items.find((entry) => entry.id === activeId)
  if (!item) return null

  // 有连接地址的数据库或中间件须等预览就绪，才能确认所用格式可复制。
  if (
    (item.category === 'database' || item.category === 'middleware') &&
    (item.connection?.host || item.url)
  ) {
    const snippet = activeConnectionPreviews.find(
      (preview) => preview.format === activeCopyFormat && preview.code
    )
    return snippet
      ? {
          operation: 'copyConnection',
          payload: { id: item.id, format: snippet.format },
          label: `复制 ${snippet.label}`
        }
      : null
  }

  return item.hasPassword
    ? {
        operation: 'copyField',
        payload: { id: item.id, field: 'password' },
        label: '复制密码'
      }
    : null
}

/**
 * 在当前高亮的条目上更新回车键执行的操作。
 * @returns {void} 无返回值。
 */
function renderQuickCopyHint() {
  // 切换选择或发起新查询后，立即撤销旧条目的动作提示。
  const previous = itemList.querySelector('.vault-row-action:not([hidden])')
  if (previous) previous.hidden = true
  const action = getQuickCopyAction()
  if (!action) return
  const hint = itemList.querySelector('.vault-row[aria-selected="true"] .vault-row-action')
  if (!hint) return
  hint.textContent = `回车 · ${action.label}`
  hint.hidden = false
}

/**
 * 作废先前的查询响应和键盘复制目标。
 * @returns {number} 新的列表请求序号。
 */
function invalidateItemList() {
  // 输入变化时即刻禁用旧结果，覆盖防抖期间尚未发出下一次请求的间隙。
  loadedListViewRevision = -1
  renderQuickCopyHint()
  return ++listRequest
}

/**
 * 拉取当前筛选条件的条目摘要，并以最新响应刷新选中详情。
 * @returns {Promise<void>} 列表渲染完成后结束的 Promise。
 */
async function loadItems() {
  // 其他入口立即查询时，取消尚未触发的防抖查询。
  clearTimeout(searchTimer)
  const revision = viewRevision
  const request = invalidateItemList()
  const res = await invokeVault('list', {
    query: searchQuery,
    category: activeCategory,
    environment: activeEnvironment
  })
  if (revision !== viewRevision || request !== listRequest) return
  if (!res.success) {
    if (res.code === 'VAULT_LOCKED') {
      await refreshStatus()
      return
    }
    showToast(res.reason || '读取条目失败')
    return
  }

  loadedListViewRevision = revision
  items = res.items || []
  vaultCountBadge.textContent = String(res.total ?? items.length)
  for (const [key, count] of Object.entries(res.counts || {})) {
    const badge = document.querySelector(`[data-count="${key}"]`)
    if (badge) badge.textContent = String(count)
  }

  renderItemList()

  if (items.length === 0) {
    activeId = null
    activeSecret = null
    activeConnectionPreviews = []
    stopTotpTimer()
    detailContent.hidden = true
    detailEmpty.hidden = false
    return
  }

  const stillExists = items.some((item) => item.id === activeId)
  const targetId = stillExists ? activeId : items[0].id
  await selectItem(targetId)
}

/**
 * 渲染条目列表及用于区分结果的环境、主机和回车操作。
 * @returns {void} 无返回值。
 */
function renderItemList() {
  if (items.length === 0) {
    itemList.innerHTML = ''
    listEmpty.hidden = false
    listEmpty.textContent =
      searchQuery || activeEnvironment !== 'all'
        ? '没有匹配当前筛选条件的记录'
        : '当前分类下暂无记录，点击“+ 新建”或“批量导入”添加'
    return
  }

  listEmpty.hidden = true
  itemList.innerHTML = items
    .map((item) => {
      const selected = item.id === activeId ? 'true' : 'false'
      const { shortCode, avatarKind } = resolveItemBadge(item)
      const env = item.connection?.environment || ''
      const envLabel = ENVIRONMENT_LABELS[env] || ''
      const subtitle =
        item.connection?.host ||
        item.url ||
        item.username ||
        CATEGORY_LABELS[item.category] ||
        '密码条目'
      return `
        <button
          type="button"
          class="vault-row"
          role="option"
          data-item-id="${escapeHtml(item.id)}"
          aria-selected="${selected}"
        >
          <span class="row-avatar" data-kind="${escapeHtml(avatarKind)}" aria-hidden="true">${escapeHtml(shortCode)}</span>
          <span class="row-main">
            <span class="vault-row-top">
              <span class="vault-row-title">${escapeHtml(item.title)}</span>
              <span class="vault-row-badges">
                ${envLabel ? `<span class="env-pill" data-env="${escapeHtml(env)}">${escapeHtml(envLabel)}</span>` : ''}
                ${item.pinned ? '<span class="env-pill" aria-label="已置顶">置顶</span>' : ''}
                ${item.favorite ? '<span class="star-mark" aria-label="已收藏">★</span>' : ''}
              </span>
            </span>
            <span class="vault-row-sub">${escapeHtml(subtitle)}</span>
            <span class="vault-row-action" hidden></span>
          </span>
        </button>
      `
    })
    .join('')
}

/**
 * 向主进程请求条目的脱敏连接配置预览（不解密敏感字段）。
 * @param {string} id 条目 ID。
 * @returns {Promise<void>} 预览渲染完成后的 Promise。
 */
async function refreshConnectionPreviews(id) {
  // 切换查询后，旧预览不能重新启用当前行的安全复制。
  const request = listRequest
  const res = await invokeVault('getConnectionPreviews', { id })
  if (!isItemListReady() || request !== listRequest || activeId !== id) return
  if (res.success && Array.isArray(res.previews) && res.previews.length > 0) {
    const summary = items.find((item) => item.id === id)
    if (summary && !summary.connection?.host && !summary.url) {
      activeConnectionPreviews = []
      renderConnectionPreviewCard(summary)
      return
    }
    activeConnectionPreviews = res.previews
  } else {
    activeConnectionPreviews = []
  }
  const summary = items.find((item) => item.id === id)
  if (summary) renderConnectionPreviewCard(summary)
}

/**
 * 渲染连接配置快速复制卡片中的格式页签与预览代码。
 * @param {object} summary 当前条目摘要。
 * @returns {void} 无返回值。
 */
function renderConnectionPreviewCard(summary) {
  const snippets =
    passwordRevealed && activeSecret?.id === summary.id && activeSecret.connectionSnippets?.length
      ? activeSecret.connectionSnippets
      : activeConnectionPreviews

  const hasEndpoint = Boolean(summary.connection?.host || summary.url)
  if (!snippets.length || !hasEndpoint) {
    detailConnectCard.hidden = true
    detailConnectPreview.textContent = ''
    renderQuickCopyHint()
    return
  }

  detailConnectCard.hidden = false
  detailConnectMaskHint.hidden = passwordRevealed || !summary.hasPassword
  const current = snippets.find((item) => item.format === activeCopyFormat) || snippets[0]
  activeCopyFormat = current.format

  for (const tab of document.querySelectorAll('.connect-tab')) {
    const isActive = tab.dataset.connFormat === activeCopyFormat
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false')
  }
  detailConnectPreview.textContent = current.code
  renderQuickCopyHint()
}

/**
 * 选中条目后仅用摘要信息渲染详情（零明文预取），仅在用户显式点击“显示”或“编辑”时解密敏感字段。
 * @param {string} id 条目 ID。
 * @returns {Promise<void>} 详情渲染完成后结束的 Promise。
 */
async function selectItem(id) {
  const summary = items.find((item) => item.id === id)
  if (!summary) return

  // 先撤销上一个条目的预览和明文，再按当前选中项展示动作。
  activeId = id
  activeConnectionPreviews = []
  stopTotpTimer()
  hideRevealedSecrets(false)

  for (const row of itemList.querySelectorAll('.vault-row')) {
    row.setAttribute('aria-selected', row.dataset.itemId === id ? 'true' : 'false')
  }

  renderDetail(summary, null)
  void refreshConnectionPreviews(id)

  if (!summary.hasTotp) {
    detailTotpRow.hidden = true
    return
  }

  const revision = viewRevision
  const totpRes = await invokeVault('getTotp', { id })
  if (revision !== viewRevision || activeId !== id) return
  if (totpRes.success && totpRes.totp) {
    detailTotpRow.hidden = false
    detailTotpCode.textContent = `${totpRes.totp.code.slice(0, 3)} ${totpRes.totp.code.slice(3)}`
    detailTotpTimer.textContent = `${totpRes.totp.remainingSeconds}s`
    startTotpRefresh(summary.id)
  } else {
    detailTotpRow.hidden = true
  }
}

/**
 * 将条目摘要（以及按需展开时的敏感信息）渲染到右侧详情区。
 * @param {object} summary 条目摘要。
 * @param {object|null} secret 按需解密得到的条目敏感字段（未展开时为 null）。
 * @returns {void} 无返回值。
 */
function renderDetail(summary, secret = null) {
  detailEmpty.hidden = true
  detailContent.hidden = false

  const conn = summary.connection
  const { shortCode, avatarKind } = resolveItemBadge(summary)
  if (conn || summary.category === 'database' || summary.category === 'middleware') {
    detailEngineBadge.hidden = false
    detailEngineBadge.textContent = shortCode
    detailEngineBadge.dataset.kind = avatarKind
  } else {
    detailEngineBadge.hidden = true
  }

  detailCategoryBadge.textContent = CATEGORY_LABELS[summary.category] || '其他'
  if (conn?.engine && conn.engine !== 'other') {
    detailEnginePill.hidden = false
    detailEnginePill.textContent = getEngineMeta(conn.engine).label
  } else {
    detailEnginePill.hidden = true
  }

  const envLabel = conn?.environment ? ENVIRONMENT_LABELS[conn.environment] : ''
  if (envLabel) {
    detailEnvPill.hidden = false
    detailEnvPill.textContent = envLabel
    detailEnvPill.dataset.env = conn.environment
  } else {
    detailEnvPill.hidden = true
  }

  detailTlsPill.hidden = !conn?.tls
  detailTitle.textContent = summary.title
  detailFavoriteBtn.setAttribute('aria-pressed', summary.favorite ? 'true' : 'false')
  detailFavoriteBtn.textContent = summary.favorite ? '已收藏 ★' : '收藏'
  detailPinBtn.hidden = summary.category !== 'database'
  detailPinBtn.setAttribute('aria-pressed', summary.pinned ? 'true' : 'false')
  detailPinBtn.textContent = summary.pinned ? '取消置顶' : '置顶'

  if (conn && (conn.host || conn.port || conn.database)) {
    detailEndpointStrip.hidden = false
    detailHostCell.hidden = !conn.host
    detailHost.textContent = conn.host || ''
    detailPortCell.hidden = !conn.port
    detailPort.textContent = conn.port || ''
    detailDbCell.hidden = !conn.database
    detailDbLabel.textContent = getEngineMeta(conn.engine).dbLabel
    detailDatabase.textContent = conn.database || ''
  } else {
    detailEndpointStrip.hidden = true
  }

  if (summary.username) {
    detailUsernameRow.hidden = false
    detailUsername.textContent = summary.username
  } else {
    detailUsernameRow.hidden = true
  }

  if (summary.hasPassword) {
    detailPasswordRow.hidden = false
    updatePasswordMaskDisplay()
  } else {
    detailPasswordRow.hidden = true
  }

  renderConnectionPreviewCard(summary)

  if (secret?.totp) {
    detailTotpRow.hidden = false
    detailTotpCode.textContent = `${secret.totp.code.slice(0, 3)} ${secret.totp.code.slice(3)}`
    detailTotpTimer.textContent = `${secret.totp.remainingSeconds}s`
    startTotpRefresh(summary.id)
  } else if (!summary.hasTotp) {
    detailTotpRow.hidden = true
  }

  if (summary.url) {
    detailUrlRow.hidden = false
    detailUrl.textContent = summary.url
  } else {
    detailUrlRow.hidden = true
  }

  if (Array.isArray(summary.tags) && summary.tags.length > 0) {
    detailTagsRow.hidden = false
    detailTags.innerHTML = summary.tags
      .map((tag) => `<span class="tag-chip">${escapeHtml(tag)}</span>`)
      .join('')
  } else {
    detailTagsRow.hidden = true
    detailTags.innerHTML = ''
  }

  if (secret?.notes) {
    detailNotesRow.hidden = false
    detailNotes.classList.remove('secret-mask')
    detailNotes.textContent = secret.notes
  } else if (summary.hasNotes) {
    detailNotesRow.hidden = false
    detailNotes.classList.add('secret-mask')
    detailNotes.textContent = '备注已加密隐藏，点击上方「显示」查看'
  } else {
    detailNotesRow.hidden = true
    detailNotes.classList.remove('secret-mask')
    detailNotes.textContent = ''
  }

  detailTimestamps.textContent = `创建于 ${dateFormatter.format(summary.createdAt)} · 更新于 ${dateFormatter.format(summary.updatedAt)}`
}

/**
 * 根据显隐切换状态刷新详情区的密码文本显示。
 * @returns {void} 无返回值。
 */
function updatePasswordMaskDisplay() {
  if (passwordRevealed && activeSecret) {
    detailPassword.textContent = activeSecret.password
    detailPassword.classList.remove('secret-mask')
    detailRevealBtn.textContent = '隐藏'
    detailRevealBtn.setAttribute('aria-pressed', 'true')
    return
  }
  detailPassword.textContent = '••••••••••••'
  detailPassword.classList.add('secret-mask')
  detailRevealBtn.textContent = '显示'
  detailRevealBtn.setAttribute('aria-pressed', 'false')
}

/**
 * 启动 30 秒明文自动重遮罩倒计时，到期后立即清理内存与界面明文。
 * @returns {void} 无返回值。
 */
function startRevealAutoHide() {
  stopRevealTimer()
  revealDeadline = Date.now() + REVEAL_TIMEOUT_MS
  const renderCountdown = () => {
    const remaining = Math.max(0, Math.ceil((revealDeadline - Date.now()) / 1000))
    if (remaining <= 0 || !passwordRevealed) {
      hideRevealedSecrets(true)
      return
    }
    detailRevealHint.hidden = false
    detailRevealHint.textContent = `${remaining}s 后自动隐藏`
  }
  renderCountdown()
  revealTimer = setInterval(renderCountdown, 1000)
}

/**
 * 启动每秒刷新的 TOTP 倒计时与周期刷新。
 * @param {string} id 当前选中的条目 ID。
 * @returns {void} 无返回值。
 */
function startTotpRefresh(id) {
  stopTotpTimer()
  const revision = viewRevision
  let lastBucket = Math.floor(Date.now() / 30000)

  totpTimer = setInterval(async () => {
    if (activeId !== id || detailTotpRow.hidden) {
      stopTotpTimer()
      return
    }
    const nowMs = Date.now()
    const bucket = Math.floor(nowMs / 30000)
    const remaining = 30 - (Math.floor(nowMs / 1000) % 30)
    detailTotpTimer.textContent = `${remaining}s`

    if (bucket !== lastBucket) {
      lastBucket = bucket
      const res = await invokeVault('getTotp', { id })
      if (revision === viewRevision && res.success && res.totp && activeId === id) {
        detailTotpCode.textContent = `${res.totp.code.slice(0, 3)} ${res.totp.code.slice(3)}`
      }
    }
  }, 1000)
}

/**
 * 重新向主进程查询密码箱状态并刷新界面。
 * @returns {Promise<void>} 状态同步完成后结束的 Promise。
 */
async function refreshStatus() {
  const request = ++statusRequest
  const res = await invokeVault('status')
  if (request === statusRequest && res.success && res.status) {
    await renderByStatus(res.status)
  }
}

/**
 * 打开新建或编辑条目的原生模态对话框，并按需回填粘贴草稿。
 * @param {object|null} item 编辑模式下传入现有摘要，新建模式下传入 null。
 * @param {object|null} draft 用户选中的粘贴草稿。
 * @returns {void} 无返回值。
 */
function openItemModal(item = null, draft = null) {
  if (
    !currentStatus?.unlocked ||
    itemDialog.open ||
    settingsDialog.open ||
    confirmDialog.open ||
    importDialog.open
  ) {
    return
  }

  resetPasteFill()
  clearItemDraft()
  editingItemId = item ? item.id : null
  itemDialogTitle.textContent = item ? '编辑密码条目' : '新建密码条目'
  itemSubmitBtn.textContent = item ? '保存修改' : '保存条目'
  itemQuickPasteBar.hidden = Boolean(item || draft)

  const defaultNewCategory =
    activeCategory === 'all' || activeCategory === 'favorites' ? 'database' : activeCategory
  // 新建时可在保存时自动补齐名称，编辑仍要求用户明确填写名称。
  itemTitle.required = Boolean(item)
  itemTitleRequired.hidden = !item
  itemTitle.placeholder = item ? '例如：生产订单库 MySQL、测试 Redis' : '留空时可自动起名'
  itemTitle.value = item?.title ?? draft?.name ?? ''
  setItemCategory(item?.category ?? draft?.suggestedCategory ?? defaultNewCategory)
  itemUsername.value = item?.username ?? draft?.username ?? ''
  itemUrl.value = item?.url ?? draft?.url ?? ''
  itemTags.value = item?.tags?.join(', ') ?? ''
  itemFavorite.checked = !!item?.favorite

  const conn = item?.connection ?? draft?.connectionHint
  if (conn) {
    itemEngine.value = ENGINE_META[conn.engine] ? conn.engine : 'other'
    itemEnv.value = conn.environment || ''
    itemHost.value = conn.host || ''
    itemPort.value = conn.port || ''
    itemDatabase.value = conn.database || ''
    itemTls.checked = Boolean(conn.tls)
    itemExtraParams.value = conn.extraParams || ''
  }
  urlAutoSynced = !itemUrl.value || Boolean(conn)
  syncEngineHints(false)

  if (item && activeSecret && activeSecret.id === item.id) {
    itemPassword.value = activeSecret.password || ''
    itemTotp.value = activeSecret.totpSecret || ''
    itemNotes.value = activeSecret.notes || ''
  } else if (draft) {
    // 导入草稿以明文供用户核对，直到用户隐藏或关闭表单。
    itemPassword.value = draft.password
    setPasswordVisibility(itemPassword, itemPasswordToggle, true)
    const notice = [draft.kind, ...draft.warnings].filter(Boolean).join(' · ')
    setFormError(itemImportNotice, notice)
    if (draft.kind === '数据库' || draft.kind === '数据库连接') {
      itemImportKindField.hidden = false
      importTitle = { original: draft.name, kind: draft.kind, suggested: draft.name }
    }
  }

  generatorPanel.hidden = true
  toggleGeneratorBtn.setAttribute('aria-expanded', 'false')

  itemDialog.showModal()
}

/**
 * 将手动选择的数据库类型带入建议名称与引擎选择，保留用户已经编辑的名称。
 * @returns {void} 无返回值。
 */
function applyImportKind() {
  if (!importTitle) return
  const { original, kind, suggested } = importTitle
  const chosen = itemImportKind.value
  if (chosen && IMPORT_KIND_TO_ENGINE[chosen]) {
    const prevEngine = itemEngine.value
    itemEngine.value = IMPORT_KIND_TO_ENGINE[chosen]
    syncEngineHints(true, prevEngine)
  }
  const proposed = chosen
    ? original
        .split(' · ')
        .map((part) => (part === kind ? chosen : part))
        .join(' · ')
    : original
  const nextTitle = proposed.length <= itemTitle.maxLength ? proposed : chosen
  if (itemTitle.value === suggested) itemTitle.value = nextTitle
  importTitle.suggested = nextTitle
}

/**
 * 显示候选摘要，待用户明确选择后再向主进程索取该草稿，或直接批量导入。
 * @param {object[]} candidates 主进程批准显示的候选摘要。
 * @param {string} requestId 候选所属的请求标识。
 * @returns {void} 无返回值。
 */
function openPasteFillCandidates(candidates, requestId) {
  pasteFillRequestId = requestId
  pasteFillImportAllBtn.textContent = `全部批量导入 (${candidates.length} 条)`
  const list = document.createDocumentFragment()
  for (const [index, candidate] of candidates.entries()) {
    const option = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'subtle-btn paste-fill-candidate'
    button.dataset.pasteFillIndex = String(index)

    const info = document.createElement('div')
    info.className = 'candidate-info'
    const title = document.createElement('strong')
    title.textContent = candidate.name || candidate.kind || '待填写名称的条目'
    info.append(title)
    const summary = [candidate.kind !== title.textContent ? candidate.kind : '', candidate.url]
      .filter(Boolean)
      .join(' · ')
    if (summary) {
      const detail = document.createElement('span')
      detail.className = 'hint'
      detail.textContent = summary
      info.append(detail)
    }

    const meta = document.createElement('div')
    meta.className = 'candidate-meta'
    if (candidate.environment && ENVIRONMENT_LABELS[candidate.environment]) {
      const envBadge = document.createElement('span')
      envBadge.className = 'env-pill'
      envBadge.dataset.env = candidate.environment
      envBadge.textContent = ENVIRONMENT_LABELS[candidate.environment]
      meta.append(envBadge)
    }
    if (candidate.hasUsername) {
      const userBadge = document.createElement('span')
      userBadge.className = 'pill subtle-pill'
      userBadge.textContent = '含账号'
      meta.append(userBadge)
    }
    if (candidate.hasPassword) {
      const passBadge = document.createElement('span')
      passBadge.className = 'pill'
      passBadge.textContent = '含密码'
      meta.append(passBadge)
    }

    button.append(info, meta)
    option.append(button)
    list.append(option)
  }
  pasteFillCandidateList.replaceChildren(list)
  pasteFillDialog.showModal()
}

/**
 * 显示匹配到的旧条目和脱敏的密码变化状态。
 * @param {object} result 宿主分发的换密确认请求。
 * @returns {void} 无返回值。
 */
function openPasteUpdate(result) {
  pasteFillRequestId = result.requestId
  const { targets, suggestedId } = result.rotation
  const list = document.createDocumentFragment()

  // 已知环境且匹配唯一时才能预选，其他情况由用户明确选择。
  for (const target of targets) {
    const row = document.createElement('li')
    row.className = 'import-candidate-row'
    const label = document.createElement('label')
    label.className = 'import-candidate-check'

    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'paste-update-target'
    radio.value = target.id
    radio.disabled = !target.passwordChanged
    radio.checked = target.passwordChanged && target.id === suggestedId

    const name = document.createElement('strong')
    name.className = 'import-candidate-title'
    name.textContent = target.title
    label.append(radio, name)

    const meta = document.createElement('div')
    meta.className = 'candidate-meta'
    const environment = document.createElement('span')
    environment.className = 'env-pill'
    environment.dataset.env = target.environment
    environment.textContent = ENVIRONMENT_LABELS[target.environment] || '未指定'
    const change = document.createElement('span')
    change.className = 'pill subtle-pill'
    change.textContent = target.passwordChanged ? '密码有变化' : '密码未变化'
    radio.setAttribute(
      'aria-label',
      [target.title, environment.textContent, change.textContent].join(' · ')
    )
    meta.append(environment, change)
    row.append(label, meta)
    list.append(row)
  }
  pasteUpdateTargets.replaceChildren(list)
  pasteUpdateTargets.inert = false
  setFormError(pasteUpdateError, '')
  pasteUpdateConfirmBtn.disabled = !pasteUpdateTargets.querySelector('input:checked')
  pasteUpdateCreateBtn.disabled = false
  pasteUpdateDialog.showModal()
}

/**
 * 完成当前换密确认，或打开由同一识别结果生成的新建草稿。
 * @param {boolean} asNew 用户选择打开新建草稿时为 true。
 * @returns {Promise<void>} 请求结果处理完成后结束。
 */
async function finishPasteUpdate(asNew) {
  const requestId = pasteFillRequestId
  const id = pasteUpdateTargets.querySelector('input:checked')?.value
  if (!requestId || !pasteUpdateDialog.open || pasteUpdateCreateBtn.disabled || (!asNew && !id)) {
    return
  }

  // 宿主只接受一次确认；请求期间禁止切换密码目标。
  const revision = pasteFillRevision
  pasteUpdateTargets.inert = true
  pasteUpdateConfirmBtn.disabled = true
  pasteUpdateCreateBtn.disabled = true
  try {
    const result = asNew
      ? await invokeVault('openClipboardUpdateAsNew', { requestId })
      : await invokeVault('updateClipboardPassword', { requestId, id })
    if (revision !== pasteFillRevision || !pasteUpdateDialog.open) return
    if (!result.success) {
      setFormError(pasteUpdateError, result.reason || '操作未完成，请重新粘贴')
      return
    }

    pasteFillRequestId = null
    pasteUpdateDialog.close()
    if (asNew) {
      openItemModal(null, result.draft)
    } else {
      activeId = result.item.id
      await loadItems()
      if (revision === pasteFillRevision) showToast('已更新条目密码')
    }
  } catch {
    if (revision === pasteFillRevision && pasteUpdateDialog.open) {
      setFormError(pasteUpdateError, '操作未完成，请重新粘贴')
    }
  }
}

/**
 * 请求读取剪贴板，按识别结果打开草稿或选择对话框。
 * @returns {Promise<void>} 完成本次请求处理后结束的 Promise。
 */
async function readClipboardForFill() {
  if (
    !currentStatus?.unlocked ||
    pasteFillBtn.disabled ||
    pasteFillDialog.open ||
    pasteUpdateDialog.open ||
    itemDialog.open ||
    importDialog.open ||
    settingsDialog.open ||
    confirmDialog.open
  ) {
    return
  }

  // 旧对话框的关闭事件可能尚未送达，发起新请求前先清理旧候选。
  if (pasteFillRequestId) resetPasteFill()
  const revision = ++pasteFillRevision
  pasteFillBtn.disabled = true
  setFormError(pasteFillFeedback, '')
  try {
    const result = await invokeVault('parseClipboard')
    if (revision !== pasteFillRevision) {
      if (result.requestId) {
        void invokeVault('cancelClipboardCandidates', { requestId: result.requestId }).catch(
          () => {}
        )
      }
      return
    }
    if (!result.success) {
      setFormError(pasteFillFeedback, result.reason || '无法识别剪贴板中的凭据')
    } else if (result.draft) {
      openItemModal(null, result.draft)
    } else if (result.rotation && result.requestId) {
      openPasteUpdate(result)
    } else if (result.candidates?.length && result.requestId) {
      openPasteFillCandidates(result.candidates, result.requestId)
    }
  } catch {
    if (revision === pasteFillRevision) setFormError(pasteFillFeedback, '无法读取剪贴板，请重试')
  } finally {
    if (revision === pasteFillRevision) pasteFillBtn.disabled = false
  }
}

/**
 * 读取用户选中的候选，确认选择仍有效后打开条目草稿。
 * @param {MouseEvent} event 候选列表内的点击事件。
 * @returns {Promise<void>} 完成选择处理后结束的 Promise。
 */
async function selectPasteFillCandidate(event) {
  const button = event.target.closest('[data-paste-fill-index]')
  const requestId = pasteFillRequestId
  if (!requestId || !button || !pasteFillDialog.open || pasteFillCandidateList.inert) return

  const revision = pasteFillRevision
  pasteFillCandidateList.inert = true
  setFormError(pasteFillCandidateError, '')
  try {
    const result = await invokeVault('selectClipboardCandidate', {
      requestId,
      index: Number(button.dataset.pasteFillIndex)
    })
    if (revision !== pasteFillRevision || !pasteFillDialog.open) {
      if (result.requestId) {
        void invokeVault('cancelClipboardCandidates', { requestId: result.requestId }).catch(
          () => {}
        )
      }
      return
    }
    if (!result.success) {
      setFormError(pasteFillCandidateError, result.reason || '无法打开条目，请重新粘贴')
      return
    }

    pasteFillRequestId = null
    if (result.rotation && result.requestId) {
      pasteFillDialog.close()
      openPasteUpdate(result)
    } else {
      openItemModal(null, result.draft)
    }
  } catch {
    if (revision === pasteFillRevision && pasteFillDialog.open) {
      setFormError(pasteFillCandidateError, '无法打开条目，请重新粘贴')
    }
  } finally {
    if (revision === pasteFillRevision) pasteFillCandidateList.inert = false
  }
}

/**
 * 将多候选剪贴板识别结果全部一次性加密导入密码箱。
 * @returns {Promise<void>} 导入完成后结束的 Promise。
 */
async function importAllPasteCandidates() {
  const requestId = pasteFillRequestId
  if (!requestId || !pasteFillDialog.open || pasteFillImportAllBtn.disabled) return
  const revision = pasteFillRevision
  pasteFillImportAllBtn.disabled = true
  setFormError(pasteFillCandidateError, '')
  try {
    const res = await invokeVault('importClipboardCandidates', { requestId })
    if (revision !== pasteFillRevision || !pasteFillDialog.open) return
    if (!res.success) {
      setFormError(pasteFillCandidateError, res.reason || '批量导入失败，请重试')
      return
    }
    pasteFillRequestId = null
    pasteFillDialog.close('imported')
    if (res.items?.[0]?.id) activeId = res.items[0].id
    await loadItems()
    showToast(`已加密导入 ${res.count} 条连接`)
  } catch {
    if (revision === pasteFillRevision && pasteFillDialog.open) {
      setFormError(pasteFillCandidateError, '批量导入失败，请重试')
    }
  } finally {
    if (revision === pasteFillRevision) pasteFillImportAllBtn.disabled = false
  }
}

/**
 * 打开批量导入与智能识别弹窗。
 * @returns {void} 无返回值。
 */
function openImportModal() {
  if (
    !currentStatus?.unlocked ||
    importDialog.open ||
    itemDialog.open ||
    settingsDialog.open ||
    confirmDialog.open
  ) {
    return
  }
  resetPasteFill()
  resetImportModal()
  importDialog.showModal()
  importTextInput.focus()
}

/**
 * 更新批量导入清单的已勾选计数与按钮可用状态。
 * @returns {void} 无返回值。
 */
function updateImportSelectionCount() {
  const checkboxes = Array.from(importCandidateList.querySelectorAll('input[type="checkbox"]'))
  const checked = checkboxes.filter((cb) => cb.checked).length
  importSelectedCount.textContent = String(checked)
  importSelectAll.checked = checkboxes.length > 0 && checked === checkboxes.length
  importCommitBtn.disabled = checked === 0 || !importRequestId
  importCommitBtn.textContent = checked > 0 ? `批量加密导入 (${checked} 条)` : '批量加密导入'
}

/**
 * 渲染批量导入候选复选清单。
 * @param {object[]} candidates 主进程识别后的脱敏候选摘要列表。
 * @returns {void} 无返回值。
 */
function renderImportCandidates(candidates) {
  const fragment = document.createDocumentFragment()
  for (const [index, candidate] of candidates.entries()) {
    const li = document.createElement('li')
    li.className = 'import-candidate-row'

    const label = document.createElement('label')
    label.className = 'import-candidate-check'

    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = true
    checkbox.dataset.importIndex = String(index)

    const textWrap = document.createElement('span')
    textWrap.className = 'import-candidate-text'

    const title = document.createElement('span')
    title.className = 'import-candidate-title'
    title.textContent = candidate.name || candidate.kind || '未命名连接'
    textWrap.append(title)

    const detailParts = [
      candidate.kind,
      candidate.url,
      candidate.hasUsername ? '含账号' : '',
      candidate.hasPassword ? '含密码' : '',
      ...(candidate.warnings || [])
    ].filter(Boolean)
    const sub = document.createElement('span')
    sub.className = 'hint'
    sub.textContent = detailParts.join(' · ')
    textWrap.append(sub)

    label.append(checkbox, textWrap)

    const actions = document.createElement('div')
    actions.className = 'candidate-meta'
    if (candidate.environment && ENVIRONMENT_LABELS[candidate.environment]) {
      const envBadge = document.createElement('span')
      envBadge.className = 'env-pill'
      envBadge.dataset.env = candidate.environment
      envBadge.textContent = ENVIRONMENT_LABELS[candidate.environment]
      actions.append(envBadge)
    }
    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'subtle-btn compact'
    editBtn.dataset.importEditIndex = String(index)
    editBtn.textContent = '核对编辑'
    actions.append(editBtn)

    li.append(label, actions)
    fragment.append(li)
  }

  importCandidateList.replaceChildren(fragment)
  importResultsWrap.hidden = candidates.length === 0
  updateImportSelectionCount()
}

/**
 * 解析批量导入弹窗中的配置文本并展示可勾选候选列表。
 * @returns {Promise<void>} 识别完成后结束的 Promise。
 */
async function parseImportText() {
  if (!importDialog.open || importParseBtn.disabled) return
  setFormError(importDialogError, '')
  const text = importTextInput.value
  if (!text.trim()) {
    setFormError(importDialogError, '请先粘贴或选择包含连接信息的配置文件')
    importTextInput.focus()
    return
  }

  const prevId = importRequestId
  importRequestId = null
  if (prevId) void invokeVault('cancelClipboardCandidates', { requestId: prevId }).catch(() => {})

  const revision = ++importRevision
  importParseBtn.disabled = true
  importParseStatus.textContent = '正在本地解析配置…'
  try {
    const res = await invokeVault('parseText', { text })
    if (revision !== importRevision || !importDialog.open) {
      if (res.requestId) {
        void invokeVault('cancelClipboardCandidates', { requestId: res.requestId }).catch(() => {})
      }
      return
    }
    if (!res.success || !res.candidates?.length || !res.requestId) {
      importResultsWrap.hidden = true
      importParseStatus.textContent = ''
      updateImportSelectionCount()
      setFormError(importDialogError, res.reason || '未识别到可导入的连接配置')
      return
    }

    importRequestId = res.requestId
    importParseStatus.textContent = `已识别 ${res.candidates.length} 条连接（明文仅保留在主进程等待导入）`
    renderImportCandidates(res.candidates)
  } catch {
    if (revision === importRevision && importDialog.open) {
      importParseStatus.textContent = ''
      setFormError(importDialogError, '解析配置失败，请检查内容后重试')
    }
  } finally {
    if (revision === importRevision) importParseBtn.disabled = false
  }
}

/**
 * 提交批量导入弹窗中勾选的连接并原子写入密码箱。
 * @returns {Promise<void>} 批量导入完成后结束的 Promise。
 */
async function commitBatchImport() {
  if (!importDialog.open || !importRequestId || importCommitBtn.disabled) return
  const indices = Array.from(importCandidateList.querySelectorAll('input[type="checkbox"]:checked'))
    .map((cb) => Number(cb.dataset.importIndex))
    .filter((idx) => Number.isInteger(idx))
  if (indices.length === 0) {
    setFormError(importDialogError, '请至少勾选一条连接')
    return
  }

  const requestId = importRequestId
  const revision = importRevision
  importCommitBtn.disabled = true
  setFormError(importDialogError, '')
  try {
    const res = await invokeVault('importClipboardCandidates', { requestId, indices })
    if (revision !== importRevision || !importDialog.open) return
    if (!res.success) {
      setFormError(importDialogError, res.reason || '批量导入失败，请重新识别后再试')
      return
    }
    importRequestId = null
    resetImportModal()
    if (res.items?.[0]?.id) activeId = res.items[0].id
    await loadItems()
    showToast(`已加密导入 ${res.count} 条连接`)
  } catch {
    if (revision === importRevision && importDialog.open) {
      setFormError(importDialogError, '批量导入失败，请重试')
    }
  } finally {
    if (revision === importRevision) updateImportSelectionCount()
  }
}

/**
 * 打开安全设置对话框并回填最新策略。
 * @returns {void} 无返回值。
 */
function openSettingsModal() {
  if (!currentStatus) return
  resetPasteFill()
  resetImportModal()
  setFormError(settingsError, '')
  setFormError(cpError, '')
  cpSuccess.hidden = true
  cpCurrent.value = ''
  cpNew.value = ''
  cpConfirm.value = ''

  settingLockOnHide.checked = currentStatus.settings.lockOnHide
  settingAutolock.value = String(currentStatus.settings.autoLockMinutes)
  settingClipboardClear.value = String(currentStatus.settings.clipboardClearSeconds)

  void loadAndRenderAuditLog()
  settingsDialog.showModal()
}

/**
 * 拉取并渲染当前密码箱的安全审计日志（纯 textContent 渲染，不含明文凭据）。
 * @returns {Promise<void>} 审计日志渲染完成后结束的 Promise。
 */
async function loadAndRenderAuditLog() {
  auditLogList.replaceChildren()
  const res = await invokeVault('getAuditLog')
  if (!res.success || !Array.isArray(res.entries) || res.entries.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'hint'
    empty.textContent = res.success ? '暂无审计记录' : res.reason || '无法读取审计日志'
    auditLogList.append(empty)
    return
  }

  for (const entry of res.entries) {
    const row = document.createElement('div')
    row.className = 'audit-log-item'

    const left = document.createElement('div')
    left.className = 'audit-log-left'

    const actionBadge = document.createElement('span')
    actionBadge.className = 'audit-log-action'
    actionBadge.textContent = AUDIT_ACTION_LABELS[entry.action] || entry.action

    const summaryEl = document.createElement('span')
    summaryEl.className = 'audit-log-summary'
    summaryEl.textContent = entry.summary
    summaryEl.title = entry.summary

    left.append(actionBadge, summaryEl)

    const timeEl = document.createElement('span')
    timeEl.className = 'audit-log-time'
    timeEl.textContent = dateFormatter.format(entry.at)

    row.append(left, timeEl)
    auditLogList.append(row)
  }
}

/**
 * 打开危险操作确认对话框（支持普通删除确认及“重置密码箱”文本二次确认）。
 * @param {'delete-item'|'reset-vault'} mode 确认类型。
 * @returns {void} 无返回值。
 */
function openConfirmModal(mode) {
  confirmMode = mode
  setFormError(confirmError, '')
  confirmTextInput.value = ''

  if (mode === 'delete-item') {
    const current = items.find((item) => item.id === activeId)
    if (!current) return
    confirmDialogTitle.textContent = '删除密码条目'
    confirmMessage.textContent = `确定删除“${current.title}”吗？删除后无法撤销。`
    confirmInputWrap.hidden = true
    confirmTextInput.required = false
    confirmOkBtn.textContent = '确认删除'
  } else {
    confirmDialogTitle.textContent = '重置密码箱'
    confirmMessage.textContent = '此操作将永久删除本机所有密码箱条目和主密码。'
    confirmInputWrap.hidden = false
    confirmTextInput.required = true
    confirmOkBtn.textContent = '确认清空重置'
  }

  resetPasteFill()
  resetImportModal()
  confirmDialog.showModal()
}

// 注册所有密码显隐切换按钮。
for (const toggleBtn of document.querySelectorAll('[data-toggle-password]')) {
  toggleBtn.addEventListener('click', () => {
    const input = document.getElementById(toggleBtn.dataset.togglePassword)
    if (input) setPasswordVisibility(input, toggleBtn, input.type === 'password')
  })
}

// 注册原生对话框的关闭按钮与 returnValue 清理。
for (const closeBtn of document.querySelectorAll('[data-close-dialog]')) {
  closeBtn.addEventListener('click', () => {
    const dialog = document.getElementById(closeBtn.dataset.closeDialog)
    if (dialog?.open) dialog.close('cancel')
  })
}

const clearFileEncryption = setupFileEncryption(
  invokeVault,
  () => currentStatus?.unlocked === true,
  /**
   * 文件加密自动新增密码项后同步刷新工作台列表并提示用户。
   * @param {object} item 主进程返回的新建条目摘要。
   * @returns {Promise<void>} 列表刷新完成后的 Promise。
   */
  async (item) => {
    const currentView = viewRevision
    if (item?.id) activeId = item.id
    await loadItems()
    if (currentView === viewRevision && item?.title) {
      showToast(`已自动添加密码项：${item.title}`)
    }
  },
  showToast
)

for (const dialog of [itemDialog, settingsDialog, confirmDialog, importDialog]) {
  dialog.addEventListener('close', () => {
    dialog.returnValue = ''
  })
}

itemDialog.addEventListener('close', () => {
  if (!itemDialog.open) {
    clearItemDraft()
    if (!passwordRevealed) {
      activeSecret = null
    }
  }
})

/**
 * 关闭最后一个粘贴对话框时撤销尚未消费的请求。
 * @returns {void} 无返回值。
 */
function cancelClosedPasteRequest() {
  // 从多候选选择跳转换密时，前一对话框的关闭事件不能撤销新确认。
  if (!pasteFillDialog.open && !pasteUpdateDialog.open && pasteFillRequestId) resetPasteFill()
}

pasteFillDialog.addEventListener('close', cancelClosedPasteRequest)
pasteUpdateDialog.addEventListener('close', cancelClosedPasteRequest)

importDialog.addEventListener('close', () => {
  if (!importDialog.open) resetImportModal()
})

setupPassword.addEventListener('input', () => {
  setFormError(setupError, '')
  const { score, label } = measurePasswordStrength(setupPassword.value)
  setupStrengthBar.dataset.score = String(score)
  setupStrengthText.textContent = `强度：${label}`
})

setupConfirm.addEventListener('input', () => setFormError(setupError, ''))

setupForm.addEventListener(
  'submit',
  /**
   * 提交初次设置的主密码，并展示主进程统一的密码规则校验结果。
   * @param {SubmitEvent} event 初始化表单提交事件。
   * @returns {Promise<void>} 初始化操作完成后的 Promise。
   */ async (event) => {
    event.preventDefault()
    setFormError(setupError, '')

    const masterPassword = setupPassword.value
    const confirmPassword = setupConfirm.value
    if (masterPassword !== confirmPassword) {
      setFormError(setupError, '两次输入的主密码不一致')
      setupConfirm.focus()
      return
    }

    // 按主进程规则校验，避免表单与改密入口采用不同的字符计数。
    setupSubmit.disabled = true
    const revision = viewRevision
    try {
      const res = await invokeVault('initialize', {
        masterPassword,
        confirmPassword
      })
      if (revision !== viewRevision) return
      if (!res.success) {
        setFormError(setupError, res.reason || '初始化密码箱失败')
        return
      }
      await renderByStatus(res.status)
      showToast('密码箱已初始化并加密保存')
    } finally {
      setupSubmit.disabled = false
    }
  }
)

unlockPassword.addEventListener('input', () => setFormError(unlockError, ''))

unlockForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(unlockError, '')
  const masterPassword = unlockPassword.value
  if (!masterPassword) {
    setFormError(unlockError, '请输入主密码')
    unlockPassword.focus()
    return
  }

  unlockSubmit.disabled = true
  const revision = viewRevision
  try {
    const res = await invokeVault('unlockPassword', { masterPassword })
    if (revision !== viewRevision) return
    if (!res.success) {
      setFormError(unlockError, res.reason || '主密码错误')
      unlockPassword.select()
      unlockPassword.focus()
      return
    }
    unlockPassword.value = ''
    await renderByStatus(res.status)
  } finally {
    unlockSubmit.disabled = false
  }
})

forgotResetBtn.addEventListener('click', () => openConfirmModal('reset-vault'))
settingsResetBtn.addEventListener('click', () => {
  if (settingsDialog.open) settingsDialog.close()
  openConfirmModal('reset-vault')
})

lockNowBtn.addEventListener('click', async () => {
  const res = await invokeVault('lock')
  if (res.success && res.status) {
    await renderByStatus(res.status)
  }
})

newItemBtn.addEventListener('click', () => openItemModal(null))
emptyNewBtn.addEventListener('click', () => openItemModal(null))
pasteFillBtn.addEventListener('click', readClipboardForFill)
importBtn.addEventListener('click', openImportModal)
emptyImportBtn.addEventListener('click', openImportModal)
pasteFillCandidateList.addEventListener('click', selectPasteFillCandidate)
pasteFillImportAllBtn.addEventListener('click', importAllPasteCandidates)
pasteUpdateTargets.addEventListener('change', () => {
  pasteUpdateConfirmBtn.disabled = !pasteUpdateTargets.querySelector('input:checked')
})
pasteUpdateForm.addEventListener('submit', (event) => {
  event.preventDefault()
  void finishPasteUpdate(false)
})
pasteUpdateCreateBtn.addEventListener('click', () => void finishPasteUpdate(true))
itemImportKind.addEventListener('change', applyImportKind)
openSettingsBtn.addEventListener('click', () => openSettingsModal())
masterPasswordUpdateBtn.addEventListener(
  'click',
  /**
   * 从升级提醒直接定位到修改主密码表单。
   * @returns {void} 无返回值。
   */
  () => {
    openSettingsModal()
    cpCurrent.focus()
  }
)

itemQuickPasteBtn.addEventListener('click', async () => {
  if (itemDialog.open) itemDialog.close('switch-to-paste')
  await readClipboardForFill()
})

// 表单连接字段联动控制。
let previousEngineVal = itemEngine.value
// 二级下拉复用编辑表单的分类选项，避免两个入口保存不同的分类值。
for (const option of itemEditCategories.children) {
  itemMoreCategory.append(option.cloneNode(true))
}
itemCategory.addEventListener('change', changeItemCategory)
itemEngine.addEventListener('focus', () => {
  previousEngineVal = itemEngine.value
})
itemEngine.addEventListener('change', () => {
  resetConnectionTest()
  syncEngineHints(true, previousEngineVal)
  previousEngineVal = itemEngine.value
})
for (const input of [itemHost, itemPort, itemDatabase]) {
  input.addEventListener('input', syncDisplayUrlFromConnection)
}
itemUrl.addEventListener('input', () => {
  urlAutoSynced = !itemUrl.value.trim()
})
for (const input of [itemHost, itemPort, itemDatabase, itemUsername, itemPassword, itemTls]) {
  input.addEventListener('input', resetConnectionTest)
}
itemTestConnectionBtn.addEventListener('click', runConnectionTest)

// 批量导入事件监听。
importReadClipboardBtn.addEventListener('click', async () => {
  setFormError(importDialogError, '')
  try {
    if (navigator.clipboard?.readText) {
      const clipText = await navigator.clipboard.readText()
      if (clipText) {
        importTextInput.value = clipText
        await parseImportText()
        return
      }
    }
  } catch {
    // 浏览器剪贴板读取受限时引导直接 Ctrl+V 或一键识别剪贴板。
  }
  importDialog.close('use-paste-fill')
  await readClipboardForFill()
})

importFileInput.addEventListener('change', async () => {
  setFormError(importDialogError, '')
  const file = importFileInput.files?.[0]
  if (!file) return
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    setFormError(importDialogError, '配置文件超过 64 KiB，请拆分后导入')
    importFileInput.value = ''
    return
  }
  try {
    importTextInput.value = await file.text()
    await parseImportText()
  } catch {
    setFormError(importDialogError, '读取配置文件失败，请检查文件编码')
  }
})

importParseBtn.addEventListener('click', parseImportText)
importCommitBtn.addEventListener('click', commitBatchImport)

importSelectAll.addEventListener('change', () => {
  for (const cb of importCandidateList.querySelectorAll('input[type="checkbox"]')) {
    cb.checked = importSelectAll.checked
  }
  updateImportSelectionCount()
})

importCandidateList.addEventListener('change', (event) => {
  if (event.target instanceof HTMLInputElement && event.target.type === 'checkbox') {
    updateImportSelectionCount()
  }
})

importCandidateList.addEventListener('click', async (event) => {
  const editBtn = event.target.closest('[data-import-edit-index]')
  if (!editBtn || !importRequestId || !importDialog.open) return
  const index = Number(editBtn.dataset.importEditIndex)
  const requestId = importRequestId
  const revision = importRevision
  setFormError(importDialogError, '')
  try {
    const res = await invokeVault('selectClipboardCandidate', { requestId, index })
    if (revision !== importRevision || !importDialog.open) return
    if (!res.success || !res.draft) {
      setFormError(importDialogError, res.reason || '识别结果已过期，请重新点击智能识别')
      return
    }
    importRequestId = null
    resetImportModal()
    openItemModal(null, res.draft)
  } catch {
    if (revision === importRevision && importDialog.open) {
      setFormError(importDialogError, '打开草稿失败，请重试')
    }
  }
})

vaultSearch.addEventListener(
  'input',
  /**
   * 输入变化时立即撤销上一批结果的复制动作，防抖后查询。
   * @returns {void} 无返回值。
   */
  () => {
    searchQuery = vaultSearch.value
    clearSearchBtn.hidden = !searchQuery
    invalidateItemList()
    const revision = viewRevision
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      if (revision === viewRevision && !document.hidden) void loadItems()
    }, 120)
  }
)

clearSearchBtn.addEventListener('click', () => {
  searchQuery = ''
  vaultSearch.value = ''
  clearSearchBtn.hidden = true
  vaultSearch.focus()
  void loadItems()
})

envFilter.addEventListener('change', () => {
  activeEnvironment = envFilter.value || 'all'
  void loadItems()
})

for (const catBtn of document.querySelectorAll('.cat-btn')) {
  catBtn.addEventListener('click', () => {
    activeCategory = catBtn.dataset.category || 'all'
    for (const btn of document.querySelectorAll('.cat-btn')) {
      btn.setAttribute('aria-pressed', btn === catBtn ? 'true' : 'false')
    }
    void loadItems()
  })
}

itemList.addEventListener(
  'click',
  /**
   * 选中已完成查询的结果行，避免选择上一组筛选结果。
   * @param {MouseEvent} event 列表的点击事件。
   * @returns {void} 无返回值。
   */
  (event) => {
    if (!isItemListReady()) return
    const row = event.target.closest('.vault-row')
    if (row) void selectItem(row.dataset.itemId)
  }
)

/**
 * 从搜索框或条目列表移动选择，回车执行高亮结果标示的安全复制操作。
 * @param {KeyboardEvent} event 搜索框或列表的键盘事件。
 * @returns {Promise<void>} 导航或复制动作处理完成后的 Promise。
 */
async function handleItemListKeydown(event) {
  // 输入法确认、修饰组合键和弹窗中的按键保留本来的含义。
  if (
    !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    document.querySelector('dialog[open]')
  ) {
    return
  }

  const focusedRow = event.target.closest('.vault-row')
  if (
    event.key === 'Enter' &&
    !event.repeat &&
    focusedRow &&
    focusedRow.dataset.itemId !== activeId &&
    isItemListReady()
  ) {
    // 焦点移动到未高亮的按钮时，先交给原生点击来选中该条目。
    return
  }

  event.preventDefault()
  if (!isItemListReady() || !items.length) return

  if (event.key !== 'Enter') {
    const id = focusedRow?.dataset.itemId || activeId
    const index = items.findIndex((item) => item.id === id)
    const offset = event.key === 'ArrowDown' ? 1 : -1
    const next = items[Math.max(0, Math.min(items.length - 1, index + offset))]
    if (next.id !== activeId) void selectItem(next.id)
    const row = itemList.querySelector('.vault-row[aria-selected="true"]')
    row?.scrollIntoView({ block: 'nearest' })
    if (event.currentTarget === itemList) row?.focus({ preventScroll: true })
    return
  }

  // 复制使用已经渲染的选择与明确的动作，按键长按或在途复制不会重复写入。
  if (event.repeat || quickCopyInFlight) return
  const action = getQuickCopyAction()
  if (!action) return
  const revision = viewRevision
  quickCopyInFlight = true
  try {
    const res = await invokeVault(action.operation, action.payload)
    if (revision === viewRevision) await reportCopyResult(res)
  } catch {
    if (revision === viewRevision) showToast('复制失败，请重试')
  } finally {
    quickCopyInFlight = false
  }
}

vaultSearch.addEventListener('keydown', handleItemListKeydown)
itemList.addEventListener('keydown', handleItemListKeydown)

detailRevealBtn.addEventListener('click', async () => {
  if (!activeId) return
  if (passwordRevealed) {
    hideRevealedSecrets(true)
    return
  }

  const targetId = activeId
  const revision = viewRevision
  const secretRes = await invokeVault('getSecret', { id: targetId })
  if (revision !== viewRevision || activeId !== targetId) return
  if (!secretRes.success) {
    if (secretRes.code === 'VAULT_LOCKED') {
      await refreshStatus()
      return
    }
    showToast(secretRes.reason || '读取条目详情失败')
    return
  }

  const summary = items.find((item) => item.id === targetId)
  if (!summary) return
  activeSecret = secretRes.secret
  passwordRevealed = true
  renderDetail(summary, activeSecret)
  startRevealAutoHide()
})

for (const tab of document.querySelectorAll('.connect-tab')) {
  tab.addEventListener('click', () => {
    activeCopyFormat = tab.dataset.connFormat || 'dotnet'
    const summary = items.find((item) => item.id === activeId)
    if (summary) renderConnectionPreviewCard(summary)
  })
}

detailCopyConnBtn.addEventListener('click', async () => {
  if (!activeId) return
  const res = await invokeVault('copyConnection', { id: activeId, format: activeCopyFormat })
  await reportCopyResult(res)
})

detailFavoriteBtn.addEventListener('click', async () => {
  if (!activeId) return
  const res = await invokeVault('toggleFavorite', { id: activeId })
  if (!res.success) {
    showToast(res.reason || '操作失败')
    return
  }
  await loadItems()
})

detailPinBtn.addEventListener(
  'click',
  /**
   * 切换所选数据库条目的置顶状态并刷新排序。
   * @returns {Promise<void>} 置顶操作完成后的 Promise。
   */
  async () => {
    const current = items.find((item) => item.id === activeId)
    if (current?.category !== 'database' || detailPinBtn.disabled) return
    detailPinBtn.disabled = true
    try {
      const res = await invokeVault('setDatabasePinned', {
        id: current.id,
        pinned: !current.pinned
      })
      if (res.success) await loadItems()
      else showToast(res.reason || '保存置顶失败')
    } finally {
      detailPinBtn.disabled = false
    }
  }
)

detailEditBtn.addEventListener('click', async () => {
  const current = items.find((item) => item.id === activeId)
  if (!current) return
  if (!activeSecret || activeSecret.id !== current.id) {
    const revision = viewRevision
    const secretRes = await invokeVault('getSecret', { id: current.id })
    if (revision !== viewRevision || activeId !== current.id) return
    if (!secretRes.success) {
      showToast(secretRes.reason || '读取条目详情失败')
      return
    }
    activeSecret = secretRes.secret
  }
  openItemModal(current)
})

detailDeleteBtn.addEventListener('click', () => openConfirmModal('delete-item'))

/**
 * 展示保护复制的结果，必要时刷新锁定界面。
 * @param {object} res 主进程返回的复制结果。
 * @returns {Promise<void>} 提示完成后结束的 Promise。
 */
async function reportCopyResult(res) {
  if (!res.success) {
    if (res.code === 'VAULT_LOCKED') {
      await refreshStatus()
      return
    }
    showToast(res.reason || '复制失败')
    return
  }
  const prefix = res.formatLabel ? `已复制 ${res.formatLabel}` : '已安全复制'
  if (res.autoClearSeconds > 0) {
    showToast(`${prefix}，${res.autoClearSeconds} 秒后自动清空剪贴板`)
  } else {
    showToast(prefix)
  }
}

for (const copyBtn of document.querySelectorAll('[data-copy-field]')) {
  copyBtn.addEventListener('click', async () => {
    if (!activeId) return
    const res = await invokeVault('copyField', { id: activeId, field: copyBtn.dataset.copyField })
    await reportCopyResult(res)
  })
}

/**
 * 拦截浏览器对敏感字段的原生复制，并将工作台选中的文本交给保护适配器。
 * @param {ClipboardEvent} event 浏览器发出的复制或剪切事件。
 * @returns {Promise<void>} 复制或剪切处理完成后的 Promise。
 */
async function protectClipboardSelection(event) {
  const target = event.target
  if ([setupPassword, setupConfirm, unlockPassword, cpCurrent, cpNew, cpConfirm].includes(target)) {
    event.preventDefault()
    showToast('主密码输入框禁用复制和剪切')
    return
  }

  const selection = window.getSelection()
  const fromDetail = selection?.rangeCount && selection.getRangeAt(0).intersectsNode(detailContent)
  const fromEditor = target instanceof HTMLElement && itemForm.contains(target)
  if (!fromDetail && !fromEditor) return

  event.preventDefault()
  const editor =
    fromEditor && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
  const cutting = event.type === 'cut'
  if (cutting && (!editor || target.readOnly || target.disabled)) return
  if (!cutting && target instanceof HTMLInputElement && target.type === 'password') return

  const snapshot = editor ? target.value : ''
  const start = editor ? (target.selectionStart ?? 0) : 0
  const end = editor ? (target.selectionEnd ?? 0) : 0
  const text = editor ? snapshot.slice(start, end) : selection?.toString()
  if (!text) return
  const revision = itemDialogRevision
  try {
    const res = await invokeVault('copySelection', { text })
    // 仅在受保护的剪贴板写入成功且选择未变化时，删除当前编辑框中的原文。
    if (
      res.success &&
      cutting &&
      editor &&
      revision === itemDialogRevision &&
      itemDialog.open &&
      document.activeElement === target &&
      target.value === snapshot &&
      target.selectionStart === start &&
      target.selectionEnd === end
    ) {
      target.setRangeText('', start, end, 'start')
      target.dispatchEvent(new Event('input', { bubbles: true }))
    }
    if (!editor || revision === itemDialogRevision) await reportCopyResult(res)
  } catch {
    if (!editor || revision === itemDialogRevision) showToast('剪贴板写入失败')
  }
}

document.addEventListener('copy', protectClipboardSelection)
document.addEventListener('cut', protectClipboardSelection)

toggleGeneratorBtn.addEventListener('click', () => {
  const nextOpen = generatorPanel.hidden
  generatorPanel.hidden = !nextOpen
  toggleGeneratorBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false')
})

genLength.addEventListener('input', () => {
  genLengthVal.textContent = genLength.value
})

/**
 * 为当前编辑会话生成密码。
 * @returns {Promise<void>} 处理生成结果后结束的 Promise。
 */
async function generateItemPassword() {
  const revision = itemDialogRevision
  setFormError(itemFormError, '')
  const res = await invokeVault('generatePassword', {
    length: Number(genLength.value),
    uppercase: genUpper.checked,
    lowercase: genLower.checked,
    numbers: genNum.checked,
    symbols: genSym.checked,
    excludeAmbiguous: genAmbig.checked
  })
  if (revision !== itemDialogRevision || !itemDialog.open) return
  if (!res.success) {
    setFormError(itemFormError, res.reason || '生成密码失败')
    return
  }
  itemPassword.value = res.password
  setPasswordVisibility(itemPassword, itemPasswordToggle, true)
}

/**
 * 从网址或连接地址中读取主机名，作为名称的一部分。
 * @param {string} address 已去掉首尾空白的地址。
 * @returns {string} 主机名，地址无效时为空。
 */
function getTitleHostname(address) {
  if (!address) return ''
  // 统一解析带协议和不带协议的地址，只取主机名，排除账号、路径和查询参数。
  try {
    const url = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`
    const { hostname } = new URL(url)
    return /^(?:[\p{L}\p{N}_.-]+|\[[\da-f:.]+\])$/iu.test(hostname) ? hostname : ''
  } catch {
    return ''
  }
}

/**
 * 根据新建表单的库名、主机或网址生成条目名称。
 * @param {boolean} isConnection 是否属于数据库或中间件分类。
 * @returns {string} 可以写入条目的名称，信息不足时为空。
 */
function suggestNewItemTitle(isConnection) {
  // 地址可能是结构化字段同步出来的展示值，只有手填网址才作为独立来源。
  const urlHost = urlAutoSynced ? '' : getTitleHostname(itemUrl.value.trim())
  if (!isConnection) return urlHost.slice(0, itemTitle.maxLength)

  // 库名只采用简单标识，避免误将粘贴到字段里的原始连接串作为标题。
  const database = itemDatabase.value.trim()
  const databaseName = /^[\p{L}\p{N} _.$-]+$/u.test(database) ? database : ''
  const host = itemHost.value.trim()
  const endpoint = databaseName || getTitleHostname(host) || urlHost
  if (!endpoint) return ''

  const environment = ENVIRONMENT_LABELS[itemEnv.value]
  const engine = getEngineMeta(itemEngine.value).label
  const prefix = environment ? `${environment} ${engine}` : engine
  return `${prefix} · ${endpoint}`.slice(0, itemTitle.maxLength).trimEnd()
}

/**
 * 保存已核对的表单数据，必要时为新条目补齐名称，成功后销毁草稿。
 * @param {SubmitEvent} event 条目表单提交事件。
 * @returns {Promise<void>} 保存结果已处理时结束的 Promise。
 */
async function submitItem(event) {
  event.preventDefault()
  if (databaseConversionPending) return
  if (!itemDialog.open || !currentStatus?.unlocked || itemSubmitBtn.disabled) return
  setFormError(itemFormError, '')

  // 保存时使用具体分类，「更多分类」只是展开入口。
  const category =
    itemCategory.value === itemMoreCategoryOption.value
      ? itemMoreCategory.value
      : itemCategory.value
  if (!category) {
    setFormError(itemFormError, '请选择具体分类')
    itemMoreCategory.focus()
    return
  }

  // 只在新建且名称为空时起名，手填名称和现有条目的名称由用户决定。
  const isConnCategory = category === 'database' || category === 'middleware'
  const title = itemTitle.value.trim() || (editingItemId ? '' : suggestNewItemTitle(isConnCategory))
  if (!title) {
    setFormError(itemFormError, '请输入条目名称')
    itemTitle.focus()
    return
  }

  const tags = itemTags.value
    .split(/[,，]/)
    .map((tag) => tag.trim())
    .filter(Boolean)

  const url = itemUrl.value.trim()
  const host = itemHost.value.trim()
  const port = itemPort.value.trim()
  const database = itemDatabase.value.trim()
  const environment = itemEnv.value
  const extraParams = itemExtraParams.value.trim()
  const tls = itemTls.checked

  const hasConnFields = Boolean(
    host || port || database || environment || extraParams || tls || url
  )
  const payload = {
    title,
    category,
    username: itemUsername.value.trim(),
    password: itemPassword.value,
    url,
    totpSecret: itemTotp.value.trim(),
    tags,
    notes: itemNotes.value,
    favorite: itemFavorite.checked,
    ...(isConnCategory && hasConnFields
      ? {
          connection: {
            engine: itemEngine.value,
            host,
            port,
            database,
            environment,
            tls,
            extraParams
          }
        }
      : {})
  }

  const revision = itemDialogRevision
  const currentView = viewRevision
  const itemId = editingItemId
  itemSubmitBtn.disabled = true
  try {
    const res = itemId
      ? await invokeVault('update', { id: itemId, ...payload })
      : await invokeVault('create', payload)
    if (revision !== itemDialogRevision || !itemDialog.open) {
      if (res.success && currentView === viewRevision) await loadItems()
      return
    }
    if (!res.success) {
      setFormError(itemFormError, res.reason || '保存条目失败')
      return
    }
    const savedId = res.item?.id
    clearItemDraft()
    itemDialog.close('saved')
    if (savedId) activeId = savedId
    await loadItems()
    if (currentView === viewRevision) showToast(itemId ? '条目已更新' : '条目已加密保存')
  } catch {
    if (revision === itemDialogRevision && itemDialog.open) {
      setFormError(itemFormError, '保存条目失败，请重试')
    }
  } finally {
    if (revision === itemDialogRevision) itemSubmitBtn.disabled = false
  }
}

genApplyBtn.addEventListener('click', generateItemPassword)
itemForm.addEventListener('submit', submitItem)

settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(settingsError, '')
  const res = await invokeVault('updateSettings', {
    lockOnHide: settingLockOnHide.checked,
    autoLockMinutes: Number(settingAutolock.value),
    clipboardClearSeconds: Number(settingClipboardClear.value)
  })
  if (!res.success) {
    setFormError(settingsError, res.reason || '保存设置失败')
    return
  }
  currentStatus = res.status
  settingsDialog.close('saved')
  showToast('安全策略已更新')
})

changePasswordForm.addEventListener(
  'submit',
  /**
   * 提交主密码更新并在当前会话刷新升级提醒。
   * @param {SubmitEvent} event 改密表单提交事件。
   * @returns {Promise<void>} 主密码更新完成后的 Promise。
   */ async (event) => {
    event.preventDefault()
    setFormError(cpError, '')
    cpSuccess.hidden = true

    const revision = viewRevision
    const res = await invokeVault('changeMasterPassword', {
      currentPassword: cpCurrent.value,
      newPassword: cpNew.value,
      confirmPassword: cpConfirm.value
    })
    // 锁定时已清空表单，迟到的改密结果不得回填界面状态。
    if (revision !== viewRevision) return
    if (!res.success) {
      setFormError(cpError, res.reason || '修改主密码失败')
      return
    }
    currentStatus = res.status
    renderMasterPasswordReminder(res.status.masterPasswordReminder)
    cpCurrent.value = ''
    cpNew.value = ''
    cpConfirm.value = ''
    cpSuccess.textContent = '主密码已更新'
    cpSuccess.hidden = false
  }
)

confirmForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(confirmError, '')

  if (confirmMode === 'delete-item') {
    if (!activeId) return
    const res = await invokeVault('delete', { id: activeId })
    if (!res.success) {
      setFormError(confirmError, res.reason || '删除失败')
      return
    }
    confirmDialog.close('confirmed')
    activeId = null
    activeSecret = null
    activeConnectionPreviews = []
    await loadItems()
    showToast('条目已删除')
    return
  }

  if (confirmMode === 'reset-vault') {
    const res = await invokeVault('resetVault', { confirmText: confirmTextInput.value.trim() })
    if (!res.success) {
      setFormError(confirmError, res.reason || '重置密码箱失败')
      return
    }
    confirmDialog.close('confirmed')
    wipeClientSecrets()
    await renderByStatus(res.status)
    showToast('密码箱已清空并重置')
  }
})

// 快捷键：Ctrl/Cmd + K 搜索，Ctrl/Cmd + N 新建，Ctrl/Cmd + I 导入，Ctrl/Cmd + L 锁定。
document.addEventListener('keydown', (event) => {
  if (!currentStatus?.unlocked) return
  const mod = event.ctrlKey || event.metaKey
  if (!mod || event.altKey) return

  const key = event.key.toLowerCase()
  if (key === 'k') {
    event.preventDefault()
    vaultSearch.focus()
    vaultSearch.select()
  } else if (key === 'n') {
    event.preventDefault()
    openItemModal(null)
  } else if (key === 'i') {
    event.preventDefault()
    openImportModal()
  } else if (key === 'l') {
    event.preventDefault()
    void invokeVault('lock').then((res) => {
      if (res.success && res.status) void renderByStatus(res.status)
    })
  }
})

// 监听宿主广播锁定事件，立即清空所有页面明文。
window.passwordVault.onLocked(() => {
  wipeClientSecrets()
  void refreshStatus()
})

// 离开前台时清理当前视图的明文与草稿，设备会话由主进程按安全策略管理。
window.passwordVault.onPasteHidden(() => {
  viewNeedsRefresh = true
  statusRequest++
  wipeClientSecrets()
})

/**
 * 宿主窗口恢复后，重新核对密码箱状态并加载最新条目。
 * @returns {void} 无返回值。
 */
function resumeVisibleVault() {
  // 同一缓存视图恢复显示时只恢复一次，由宿主验证窗口与视图确实可见。
  if (!viewNeedsRefresh) return
  viewNeedsRefresh = false
  void refreshStatus()
}

window.passwordVault.onViewShown(resumeVisibleVault)

// 若宿主环境暴露了 ztools 插件进入事件，则在进入插件时同步状态。
if (window.ztools && typeof window.ztools.onPluginEnter === 'function') {
  window.ztools.onPluginEnter(() => {
    viewNeedsRefresh = false
    void refreshStatus()
  })
}

void refreshStatus()
