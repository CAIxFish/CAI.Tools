import type { AgentAppId } from '../../../shared/agentUpdates'

export type AgentArchitecture = 'x64' | 'arm64'

export interface AgentInstallation {
  id: AgentAppId
  channel: string
  version: string | null
  architecture: AgentArchitecture | null
  scope: 'user' | 'system' | 'package'
  publisher?: string
  feed?: string
}

interface AgentDefinition {
  name: string
  channel: string
  url: string
  registryName?: RegExp
  executable?: string
}

export const AGENT_CATALOG: Record<AgentAppId, AgentDefinition> = {
  dsh: {
    name: 'DeepSeek Harness',
    channel: '桌面端',
    url: 'https://deepseek.com/download/',
    registryName: /^DeepSeek Harness(?: \S+)?$/i,
    executable: 'DeepSeek Harness.exe'
  },
  qoder: {
    name: 'Qoder',
    channel: '国际版',
    url: 'https://qoder.com/en/download',
    registryName: /^Qoder(?: (?:v?\d[\w.+-]*|\((?:User|System)\)))?$/i,
    executable: 'Qoder.exe'
  },
  'qoder-cn': {
    name: 'Qoder CN',
    channel: '国内版',
    url: 'https://qoder.cn/download',
    registryName: /^Qoder CN(?: (?:v?\d[\w.+-]*|\((?:User|System)\)))?$/i,
    executable: 'Qoder CN.exe'
  },
  'qoder-ide': {
    name: 'Qoder IDE',
    channel: '国际版 IDE',
    url: 'https://qoder.com/en/download',
    registryName: /^Qoder IDE(?: .+)?$/i,
    executable: 'Qoder IDE.exe'
  },
  'qoder-cn-ide': {
    name: 'Qoder CN IDE',
    channel: '国内版 IDE',
    url: 'https://qoder.cn/download',
    registryName: /^Qoder CN IDE(?: .+)?$/i,
    executable: 'Qoder CN IDE.exe'
  },
  'trae-cn': {
    name: 'TRAE CN',
    channel: '国内版',
    url: 'https://www.trae.cn/download',
    registryName: /^TRAE CN(?: \((?:User|System)\))?$/i,
    executable: 'Trae CN.exe'
  },
  trae: {
    name: 'TRAE',
    channel: '国际版',
    url: 'https://www.trae.ai/download',
    registryName: /^TRAE(?: \((?:User|System)\))?$/i,
    executable: 'Trae.exe'
  },
  chatgpt: {
    name: 'ChatGPT',
    channel: 'OpenAI 官方 Windows 版',
    url: 'ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS'
  },
  'chatgpt-classic': {
    name: 'ChatGPT Classic',
    channel: 'Microsoft Store',
    url: 'ms-windows-store://pdp/?ProductId=9NT1R1C2HH7J'
  },
  antigravity: {
    name: 'Antigravity',
    channel: '桌面端',
    url: 'https://antigravity.google/releases',
    registryName: /^Antigravity(?: \d[\w.+-]*)?$/i,
    executable: 'Antigravity.exe'
  },
  'antigravity-ide': {
    name: 'Antigravity IDE',
    channel: 'IDE',
    url: 'https://antigravity.google/releases',
    registryName: /^Antigravity IDE(?: .+)?$/i,
    executable: 'Antigravity IDE.exe'
  }
}

export const CHATGPT_PACKAGE = 'OpenAI.Codex'
export const CHATGPT_FAMILY = 'OpenAI.Codex_2p2nqsd0c76g0'
export const CHATGPT_CLASSIC_FAMILY = 'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0'
export const DSH_FEED = 'https://download.deepseek.com/dsh-desk/feeds/win-'
export const QODER_FEED = 'https://download.qoder.com.cn/qoder-app/releases'
export const ANTIGRAVITY_APP =
  'https://antigravity-hub-auto-updater-974169037036.us-central1.run.app'

const VERSION = /^v?(\d+(?:\.\d+){2,3})(?:-([A-Za-z\d-]+(?:\.[A-Za-z\d-]+)*))?$/

/**
 * 接受厂商的三段或四段数字版本以及预览后缀。
 * @param value 软件登记或官方元数据里的版本。
 * @returns 可比较的规范版本，格式无效时为 null。
 */
export function normalizeAgentVersion(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 80) return null
  const version = value.trim()
  const parts = VERSION.exec(version)
  if (!parts || !parts[1].split('.').map(Number).every(Number.isSafeInteger)) return null
  return version.replace(/^v/, '')
}

/**
 * 比较版本数字段和预览标识符，兼容 Windows 的第四个版本段。
 * @param left 候选版本。
 * @param right 参考版本。
 * @returns 正数表示候选更新，负数表示更旧，零表示相同。
 * @throws 输入无法比较时抛出错误。
 */
export function compareAgentVersions(left: string, right: string): number {
  const a = VERSION.exec(normalizeAgentVersion(left) ?? '')
  const b = VERSION.exec(normalizeAgentVersion(right) ?? '')
  if (!a || !b) throw new Error('无法比较版本格式')

  const aNumbers = a[1].split('.').map(Number)
  const bNumbers = b[1].split('.').map(Number)
  for (let index = 0; index < 4; index++) {
    const difference = (aNumbers[index] ?? 0) - (bNumbers[index] ?? 0)
    if (difference) return difference
  }
  if (!a[2] || !b[2]) return Number(!a[2]) - Number(!b[2])

  // 同核心版本按预发行优先级比较，例如 rc.10 晚于 rc.9。
  const aSuffix = a[2].split('.')
  const bSuffix = b[2].split('.')
  for (let index = 0; index < Math.min(aSuffix.length, bSuffix.length); index++) {
    const x = aSuffix[index]
    const y = bSuffix[index]
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      const difference = BigInt(x) - BigInt(y)
      if (difference) return difference < 0n ? -1 : 1
      continue
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x < y ? -1 : 1
  }
  return aSuffix.length - bSuffix.length
}

/**
 * 将外部输入缩小到受信的软件目录。
 * @param id IPC 输入或安装登记映射后的软件标识。
 * @returns 是否可以通过内置表读取该软件的信息。
 */
export function isAgentAppId(id: unknown): id is AgentAppId {
  return typeof id === 'string' && Object.hasOwn(AGENT_CATALOG, id)
}
