export const TRAE_QUOTA_PAGE = 'https://www.trae.cn/dashboard#usage'
export const TRAE_QUOTA_PARTITION = 'persist:cai-trae-cn-usage'

export type TraeQuotaAction = 'inspect' | 'connect' | 'refresh' | 'disconnect' | 'open-official'

export type TraeQuotaStatus =
  | 'idle'
  | 'connecting'
  | 'checking'
  | 'ready'
  | 'sign-in-required'
  | 'unavailable'

export interface TraeCreditPack {
  name: string
  remaining: number
  expiresAt: number | null
}

export interface TraeQuota {
  remaining: number
  packs: TraeCreditPack[]
  checkedAt: number
}

export interface TraeQuotaState {
  status: TraeQuotaStatus
  quota: TraeQuota | null
}
