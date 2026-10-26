export const CONTEXT_MENU_LOCATIONS = {
  '*': '所有文件',
  AllFilesystemObjects: '文件和文件夹',
  Folder: '文件夹（含库等虚拟文件夹）',
  Directory: '文件夹',
  'Directory\\Background': '文件夹空白处',
  Drive: '磁盘',
  DesktopBackground: '桌面空白处'
} as const

export type ContextMenuLocation = keyof typeof CONTEXT_MENU_LOCATIONS

/** verb 为 shell 子项；shellex 为 COM 扩展；packaged 为 Win11 新式菜单的打包应用项。 */
export type ContextMenuKind = 'verb' | 'shellex' | 'packaged'

/** shown 正常显示；extended 仅按住 Shift 显示；disabled 已禁用或已屏蔽。 */
export type ContextMenuState = 'shown' | 'extended' | 'disabled'

export const CONTEXT_MENU_KIND_LABELS: Record<ContextMenuKind, string> = {
  verb: '菜单命令',
  shellex: 'Shell 扩展',
  packaged: '新式菜单'
}

export const CONTEXT_MENU_STATE_LABELS: Record<ContextMenuState, string> = {
  shown: '显示',
  extended: '仅 Shift',
  disabled: '禁用'
}

export const CLASSIC_MENU_ENTRY_ID = 'CLASSIC_MENU'
export const CLASSIC_MENU_CLSID = '{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}'
export const BLOCKED_KEYS = {
  HKCU: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked',
  HKLM: 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked'
} as const
export const MAX_BATCH_SIZE = 200

const clsidPattern = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i

export interface WindowsContextMenuEntry {
  id: string
  kind: ContextMenuKind
  name: string
  /** 原始标识或注册表键名，用于保留技术追溯及全向搜索。 */
  rawName?: string
  /** 仅菜单命令有注册来源；扩展按 CLSID 屏蔽，不区分注册来源。 */
  hive?: 'HKCU' | 'HKLM'
  /** 注册位置，可能包含 `.png` 等文件类型。 */
  locations: string[]
  /** 菜单命令、扩展 DLL 或打包应用的包名。 */
  command: string
  clsid?: string
  state: ContextMenuState
  /** 屏蔽列表所在位置，用于判断启用时是否需要管理员权限。 */
  blockedBy?: Array<'HKCU' | 'HKLM'>
  system: boolean
  group: string
}

/**
 * 常见 Windows 系统或主流软件动词（Verb）的本地化名称映射表。
 * 解决注册表未配置 MUIVerb 导致直接回退展示英文键名（如 open, runas, powershell）的问题。
 */
export const KNOWN_SYSTEM_VERBS: Record<string, string> = {
  open: '打开',
  explore: '在资源管理器中浏览',
  edit: '编辑',
  print: '打印',
  printto: '打印到',
  runas: '以管理员身份运行',
  runasuser: '以其他用户身份运行',
  powershell: '在此处打开 PowerShell 窗口',
  cmd: '在此处打开命令提示符 (CMD)',
  bash: '在此处打开 Bash 终端',
  wsl: '在此处打开 WSL 终端',
  find: '搜索...',
  openas: '打开方式...',
  opennewwindow: '在新窗口中打开',
  opennewprocess: '在新进程中打开',
  pintohome: '固定到快速访问',
  pintostartscreen: '固定到“开始”屏幕',
  setdesktopwallpaper: '设置为桌面背景',
  cast: '播放到设备',
  playto: '播放到设备',
  transmittodevice: '发送到设备',
  'windows.ribbonshare': '共享',
  share: '共享',
  vscode: '通过 Code 打开',
  anycode: '通过 Code 打开',
  git_gui: 'Git GUI 界面',
  git_shell: 'Git Bash 命令行',
  tortoisegit: 'TortoiseGit 菜单',
  '7-zip': '7-Zip 菜单',
  ep_sub: '安全中心防护菜单',
  workspaces: '工作区与远程连接',
  preview: '预览',
  properties: '属性',
  cut: '剪切',
  copy: '复制',
  paste: '粘贴',
  delete: '删除',
  rename: '重命名',
  format: '格式化...',
  autoplay: '打开自动播放...'
}

/**
 * 常见 Windows 11 打包应用（MSIX / UWP）的中文名称映射表。
 * 解决 AppxManifest 中 ms-resource 未解析直接暴露包名 ID 的问题。
 */
export const KNOWN_PACKAGES: Record<string, string> = {
  'Microsoft.WindowsTerminal': 'Windows 终端',
  'Microsoft.WindowsTerminalPreview': 'Windows 终端预览版',
  'Microsoft.WindowsNotepad': '记事本',
  'Microsoft.Paint': '画图',
  'Microsoft.Windows.Photos': '照片',
  'Clipchamp.Clipchamp': 'Clipchamp 视频编辑器',
  'Microsoft.PowerAutomateDesktop': 'Power Automate',
  'Microsoft.ScreenSketch': '截图工具',
  'Microsoft.WindowsStore': 'Microsoft Store',
  'Microsoft.YourPhone': '手机连接',
  'Microsoft.BingWeather': '天气',
  'Microsoft.ZuneVideo': '电影和电视',
  'Microsoft.ZuneMusic': 'Media Player 播放器',
  'Microsoft.GetHelp': '获取帮助',
  'Microsoft.Todos': '微软待办',
  'Microsoft.MicrosoftStickyNotes': '便签',
  '360ZipExtInstaller': '360 压缩',
  '360Zip': '360 压缩',
  BaiduNetdisk: '百度网盘',
  AliyunDrive: '阿里云盘',
  DingTalk: '钉钉',
  'Tencent.QQ': '腾讯 QQ',
  'Kingsoft.WPS': 'WPS Office'
}

/**
 * 常见 Windows 11 打包应用 Verb 标识的中文动作映射表。
 * 解决直接暴露 openInTerminal、EditWithNotepad 等代码标识的问题。
 */
export const KNOWN_PACKAGE_VERBS: Record<string, string> = {
  openinterminal: '在终端中打开',
  openinwindowsterminal: '在终端中打开',
  editwithnotepad: '在记事本中编辑',
  openwithnotepad: '在记事本中打开',
  editwithpaint: '在画图中编辑',
  editwithphotos: '在照片中编辑',
  editwithphotoslegacy: '在旧版照片中编辑',
  editwithclipchamp: '使用 Clipchamp 编辑',
  clipchampedit: '使用 Clipchamp 编辑',
  share: '共享',
  createwithai: '使用 AI 创作',
  openfolderinwindowsterminal: '在此处打开 Windows 终端',
  kmorecommand: '360 压缩快捷菜单',
  checkmorecommand: '更多操作'
}

/**
 * 常见 COM Shell 扩展（ContextMenuHandlers）及其 CLSID 的友好中文名称与分组映射表。
 * 解决此类动态菜单在注册表中无静态文本、仅能获取类名或 EPP 等简写的问题。
 */
export const KNOWN_SHELL_EXTENSIONS: Record<string, { name: string; group?: string }> = {
  EPP: { name: 'Microsoft Defender 扫描与防护', group: 'Windows 安全中心' },
  '{09A47860-11B0-4DA5-AFA5-26D86198A780}': {
    name: 'Microsoft Defender 扫描与防护',
    group: 'Windows 安全中心'
  },
  SHARING: { name: 'Windows 共享与协作选项', group: 'Windows 系统' },
  MODERNSHARING: { name: 'Windows 现代共享选项', group: 'Windows 系统' },
  WORKSPACES: { name: 'Windows 远程桌面与工作区', group: 'Windows 系统' },
  COMPATIBILITY: { name: '程序兼容性疑难解答', group: 'Windows 系统' },
  OPENWITH: { name: '打开方式扩展菜单', group: 'Windows 系统' },
  '{B41DB560-D541-47BE-88E0-474DC4247138}': {
    name: '打开方式扩展菜单',
    group: 'Windows 系统'
  },
  '{F81E9010-6EA4-11CE-A7FF-00AA003CA9F6}': {
    name: '“发送到”菜单项 (SendTo)',
    group: 'Windows 系统'
  },
  '{A2A9545D-A0C2-42B4-9708-A0B2BADD77C8}': {
    name: '固定到“开始”屏幕扩展',
    group: 'Windows 系统'
  },
  '7-ZIP': { name: '7-Zip 压缩与解压菜单集', group: '7-Zip' },
  '{23170F69-40C1-278A-1000-000100020000}': {
    name: '7-Zip 压缩与解压菜单集',
    group: '7-Zip'
  },
  TORTOISEGIT: { name: 'TortoiseGit 版本管理菜单集', group: 'TortoiseGit' },
  GITEXTENSIONS: { name: 'GitExtensions 版本管理菜单', group: 'GitExtensions' },
  FILELOCKSMITHCONTEXTMENU: {
    name: '文件占用排查 (File Locksmith)',
    group: 'Microsoft PowerToys'
  },
  'NOTEPAD++64': { name: '使用 Notepad++ 编辑', group: 'Notepad++' },
  'NOTEPAD++': { name: '使用 Notepad++ 编辑', group: 'Notepad++' },
  DROPBOXEXT: { name: 'Dropbox 文件同步与共享', group: 'Dropbox' },
  ONEDRIVE: { name: 'OneDrive 文件同步与共享', group: 'Microsoft OneDrive' },
  WINRAR: { name: 'WinRAR 压缩与解压菜单集', group: 'WinRAR' },
  ANXSHELLEXT: { name: 'AnyTXT 搜索扩展', group: 'AnyTXT Searcher' }
}

/**
 * 解析并规格化右键菜单项的人类友好名称与归属软件。
 * 针对系统动词、Win11 打包应用及知名 COM 扩展应用知识库映射，
 * 对未知裸露 GUID 采用友好退避命名（选项 1），杜绝生硬代码展示。
 * @param entry 原始菜单项基础属性
 * @returns 包含友好名称、原始标识以及优化后分组的对象
 */
export function resolveFriendlyName(entry: {
  name?: string
  rawName?: string
  kind?: ContextMenuKind
  command?: string
  clsid?: string
  group?: string
  id?: string
}): { name: string; rawName: string; group: string } {
  // 准备原始输入信息
  const originalName = (entry.name || '').trim()
  const rawIdentifier = (entry.rawName || originalName).trim()
  let group = (entry.group || '其他').trim()
  let friendlyName = originalName

  if (!friendlyName) {
    friendlyName = rawIdentifier
  }

  // 处理 Win11 打包应用（MSIX / UWP）或包含 " · " 的组合包标识
  if (entry.kind === 'packaged' || friendlyName.includes(' · ')) {
    const parts = friendlyName.split(' · ')
    const pkgName = parts[0]?.trim() || ''
    const verbId = parts[1]?.trim() || ''

    // 匹配应用包名
    const matchedPkg =
      KNOWN_PACKAGES[pkgName] ||
      KNOWN_PACKAGES[group] ||
      Object.entries(KNOWN_PACKAGES).find(
        ([k]) => pkgName.startsWith(k) || group.startsWith(k)
      )?.[1]
    if (matchedPkg) {
      group = matchedPkg
    }

    // 匹配动作 Verb
    const verbLower = verbId.toLowerCase()
    if (verbId && KNOWN_PACKAGE_VERBS[verbLower]) {
      friendlyName = KNOWN_PACKAGE_VERBS[verbLower]
    } else if (verbId) {
      // 驼峰命名转换为自然英语词组
      const beautified = verbId.replace(/([a-z])([A-Z])/g, '$1 $2').trim()
      friendlyName = matchedPkg ? `${matchedPkg} (${beautified})` : beautified
    } else if (matchedPkg) {
      friendlyName = matchedPkg
    }
    return { name: friendlyName, rawName: rawIdentifier || originalName, group }
  }

  // 处理传统 Shell 注册表命令 (verb)
  if (entry.kind === 'verb') {
    // 优先从 id 尾部获取子项动词键名，若无则使用原始标识
    const subkey = entry.id ? entry.id.slice(entry.id.lastIndexOf('\\') + 1) : rawIdentifier
    const keyLower = subkey.toLowerCase()
    if (KNOWN_SYSTEM_VERBS[keyLower]) {
      friendlyName = KNOWN_SYSTEM_VERBS[keyLower]
      if (group === '其他' || !group) {
        group = 'Windows 系统'
      }
      return { name: friendlyName, rawName: rawIdentifier || subkey, group }
    }
    const nameLower = friendlyName.toLowerCase()
    if (KNOWN_SYSTEM_VERBS[nameLower]) {
      friendlyName = KNOWN_SYSTEM_VERBS[nameLower]
      if (group === '其他' || !group) {
        group = 'Windows 系统'
      }
      return { name: friendlyName, rawName: rawIdentifier || originalName, group }
    }
  }

  // 处理 COM Shell 扩展 (shellex)
  if (entry.kind === 'shellex') {
    const clsidKey = entry.clsid ? entry.clsid.toUpperCase() : ''
    const rawKey = rawIdentifier.toUpperCase()
    const nameKey = friendlyName.toUpperCase()
    const hasChinese = /[\u4e00-\u9fa5]/.test(friendlyName)

    // 若名称本身已包含中文字符，保留已有的本地化友好名称，仅补充所属软件
    if (hasChinese && friendlyName !== entry.clsid) {
      if (clsidKey && KNOWN_SHELL_EXTENSIONS[clsidKey]?.group && (group === '其他' || !group)) {
        group = KNOWN_SHELL_EXTENSIONS[clsidKey].group!
      }
      return { name: friendlyName, rawName: rawIdentifier || originalName, group }
    }

    // 尝试从已知扩展表中映射友好名称与归属软件
    const matchedExt =
      (clsidKey && KNOWN_SHELL_EXTENSIONS[clsidKey]) ||
      (rawKey && KNOWN_SHELL_EXTENSIONS[rawKey]) ||
      (nameKey && KNOWN_SHELL_EXTENSIONS[nameKey])

    if (matchedExt) {
      friendlyName = matchedExt.name
      if (matchedExt.group) {
        group = matchedExt.group
      }
      return { name: friendlyName, rawName: rawIdentifier || originalName, group }
    }

    // 选项 1 落地：对于未知或裸露 GUID 的扩展，主标题统一转为人类友好格式，绝不裸露原始 GUID
    const isGuid =
      /^[{\[]?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[}\]]?$/i.test(
        friendlyName
      )
    if (isGuid || !friendlyName || friendlyName === entry.clsid) {
      const cmd = entry.command || ''
      const fileNameMatch = cmd.match(/([^\\/]+\.(dll|exe|ocx))/i)
      const fileTarget = fileNameMatch ? fileNameMatch[1] : ''

      if (group && group !== '其他' && group !== 'Windows 系统') {
        friendlyName = `未命名扩展模块 (${group})`
      } else if (fileTarget) {
        friendlyName = `未知扩展模块 (来自 ${fileTarget})`
      } else {
        friendlyName = '未命名系统扩展模块'
      }
      return { name: friendlyName, rawName: rawIdentifier || originalName, group }
    }
  }

  // 清洗常见的技术类后缀（例如 " Shell Extension", " Context Menu Handler"）
  friendlyName = friendlyName
    .replace(/\s+(Shell Extension|Context Menu Handler|ContextMenu Class|Class)$/i, '')
    .trim()

  return { name: friendlyName, rawName: rawIdentifier || originalName, group }
}

export interface ContextMenuEnvironment {
  build: number
  win11: boolean
  classicMenu: boolean
  isAdmin: boolean
}

export interface ContextMenuChange {
  id: string
  state: ContextMenuState
  label?: string
  /** 本次草稿读取到的原状态；后端在备份及写入前重新核对。 */
  expectedState?: ContextMenuState
}

export interface ContextMenuItemResult {
  id: string
  success: boolean
  error?: string
  backupPath?: string
  changed?: boolean
}

export interface ContextMenuResult {
  success: boolean
  entries?: WindowsContextMenuEntry[]
  environment?: ContextMenuEnvironment
  backupPath?: string
  error?: string
  backups?: ContextMenuBackup[]
  warnings?: string[]
  results?: ContextMenuItemResult[]
  /** 是否存在尚未通过成功重启资源管理器刷新的扩展或经典菜单修改。 */
  needsRestart?: boolean
}

export type ContextMenuRecordOp = 'verb-state' | 'block' | 'classic-menu'

export interface ContextMenuBackup {
  backupId: string
  entryId: string
  createdAt: string
  backupPath: string
  op: ContextMenuRecordOp
  label: string
  fromState: string
  toState: string
  restoredAt?: string
  canRestore?: boolean
  /** 同一次应用产生的修改共享该标识；旧记录可能没有。 */
  batchId?: string
}

export interface ParsedContextMenuId {
  kind: ContextMenuKind
  /** verb 的完整注册表键；扩展项为空。 */
  key?: string
  hive?: 'HKCU' | 'HKLM'
  clsid?: string
}

/**
 * 解析受支持的菜单项标识，防止 IPC 参数访问任意注册表位置。
 * @param id 列表返回的菜单项标识
 * @returns 解析结果；不是受支持的标识时返回 null
 */
export function parseContextMenuId(id: unknown): ParsedContextMenuId | null {
  // 必须拒绝控制字符，避免日志与导出路径被注入换行等不可见内容。
  // eslint-disable-next-line no-control-regex
  if (typeof id !== 'string' || /[\x00-\x1f]/.test(id)) return null
  // 扩展按 CLSID 屏蔽，标识中只允许携带格式严格的 GUID。
  for (const kind of ['shellex', 'packaged'] as const) {
    const prefix = `${kind.toUpperCase()}\\`
    if (id.startsWith(prefix)) {
      const clsid = id.slice(prefix.length)
      return clsidPattern.test(clsid) ? { kind, clsid: clsid.toUpperCase() } : null
    }
  }
  // 精确比较父路径，避免子菜单、相对路径或其他注册表分支进入写入流程。
  for (const hive of ['HKCU', 'HKLM'] as const) {
    for (const location of Object.keys(CONTEXT_MENU_LOCATIONS)) {
      const prefix = `${hive}\\Software\\Classes\\${location}\\shell\\`
      if (!id.startsWith(prefix)) continue
      const name = id.slice(prefix.length)
      if (name.length > 0 && !name.includes('\\') && name !== '.' && name !== '..') {
        return { kind: 'verb', key: id, hive }
      }
    }
  }
  return null
}

/**
 * 仅允许受支持位置下的直接 shell 子项。
 * @param id 注册表项标识
 * @returns 参数是否为允许管理的菜单命令
 */
export function isContextMenuId(id: unknown): id is string {
  return parseContextMenuId(id)?.kind === 'verb'
}

/**
 * 判断菜单项是否支持目标状态；仅菜单命令支持「仅 Shift 显示」。
 * @param kind 菜单项类型
 * @param state 目标状态
 * @returns 是否支持
 */
export function supportsState(kind: ContextMenuKind, state: unknown): state is ContextMenuState {
  if (state === 'shown' || state === 'disabled') return true
  return state === 'extended' && kind === 'verb'
}

/**
 * 判断 CLSID 字符串格式，大小写不敏感。
 * @param value 待校验的值
 * @returns 是否为带花括号的 GUID
 */
export function isClsid(value: unknown): value is string {
  return typeof value === 'string' && clsidPattern.test(value)
}
