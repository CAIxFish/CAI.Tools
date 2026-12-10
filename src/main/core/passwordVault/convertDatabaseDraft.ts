import { isIP } from 'node:net'
import {
  formatConnectionDisplayUrl,
  isDatabaseEngine,
  resolveEffectiveConnection
} from './connectionFormat'
import { parseCredentialText, type CredentialDraft } from './parseCredentialText'
import { PasswordVaultError, type VaultConnectionInfo } from './types'

interface DatabaseDraft {
  connection: VaultConnectionInfo | null
  url: string
  username: string
  password: string
  notes: string
  movedToNotes: boolean
}

/**
 * 从单个字段中识别唯一的数据库连接，避免将多条配置混装。
 * @param value 当前草稿的密钥或连接地址。
 * @returns 可确认的单个数据库候选。
 */
function findDatabase(value: string): CredentialDraft | null {
  if (!value.trim()) return null
  const { drafts } = parseCredentialText(value)
  const [draft] = drafts
  if (drafts.length !== 1 || !draft) return null
  const generic = draft.kind === '数据库' || draft.kind === '数据库连接'
  if (generic && !draft.connectionHint) {
    const connection = resolveEffectiveConnection({
      title: '',
      url: draft.url,
      category: 'database'
    })
    return connection?.host ? { ...draft, connectionHint: connection } : null
  }
  return draft.connectionHint?.host &&
    (generic ||
      draft.suggestedCategory === 'database' ||
      isDatabaseEngine(draft.connectionHint.engine))
    ? draft
    : null
}

/**
 * 将切换分类时的旧字段映射到数据库表单，未知密钥追加到加密备注。
 * @param input 来自当前密码箱编辑表单的字段。
 * @returns 供用户核对的草稿，调用本身不写入设备存储。
 * @throws 备注容量不足时原样保留草稿并提示。
 */
export function convertDatabaseDraft(input: Record<string, unknown>): DatabaseDraft {
  const secret = typeof input.secret === 'string' ? input.secret : ''
  const address = typeof input.url === 'string' ? input.url : ''
  const username = typeof input.username === 'string' ? input.username : ''
  const notes = typeof input.notes === 'string' ? input.notes : ''
  const title = typeof input.title === 'string' ? input.title : ''

  // 保留明确来源的主机、库名和账号；识别成功时不保存连接原文和额外参数。
  const fromSecret = findDatabase(secret)
  const fromAddress = fromSecret ? null : findDatabase(address)
  const parsed = fromSecret ?? fromAddress
  const fallback = parsed
    ? null
    : resolveEffectiveConnection({ title, url: address, category: 'database' })
  const host = fallback?.host ?? ''
  const simpleHost = host.replace(/^\[|\]$/g, '')
  const plainEndpoint = isIP(simpleHost) || /^[\p{L}\d_.-]+(?:\\[\w$-]+)?$/u.test(simpleHost)
  const connection =
    parsed?.connectionHint ??
    (plainEndpoint && fallback
      ? {
          ...fallback,
          database: isDatabaseEngine(fallback.engine) ? fallback.database : ''
        }
      : null)
  const movedToNotes = Boolean(secret && !fromSecret)
  const fallbackNotes = [
    ...(movedToNotes ? [`原密钥值\n${secret}`] : []),
    ...(!connection && address ? [`原连接地址\n${address}`] : [])
  ].filter((text) => !notes.includes(text))
  const nextNotes = [notes, ...fallbackNotes].filter(Boolean).join('\n\n')
  if (nextNotes.length > 8192) {
    throw new PasswordVaultError('备注空间不足，原密钥仍保留在密码框，请先整理备注。')
  }

  return {
    connection: connection ? { ...connection, extraParams: '' } : null,
    url: connection ? formatConnectionDisplayUrl(connection) : '',
    username: parsed?.username || username,
    password: parsed?.password || '',
    notes: nextNotes,
    movedToNotes
  }
}
