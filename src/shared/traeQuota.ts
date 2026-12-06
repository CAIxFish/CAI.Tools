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
