/**
 * CAI 高级偏好可编辑键的唯一白名单。
 *
 * 前端投影（`companionDrafts.ts`）与后端校验（`resources/dsh-pet-cai.cjs`）只引用本文件，
 * 禁止任一侧再维护副本；`trayEnabled`、`aiReactions` 不属于 CAI 可编辑面（契约 §7 B1）。
 */

/**
 * 为什么不包含 `trayEnabled`（有意为之，不是漏项）：
 * - `resources/dsh-pet-cai.cjs` 只在 `options.createTray !== false` 时调用上游 `createTray`；
 * - `src/main/core/desktopPet/dshPetRuntime.ts` 固定传入 `createTray: false`，dsh 托盘从不创建；
 * - 上游 `runtime/electron-helper/main/tray.js` 只在上述路径内读取 `main.trayEnabled`。
 * 即该开关在 CAI 运行时没有消费方，放进可编辑面只会写入一个永不生效的值。
 * 若未来允许 dsh 自有托盘，需同时恢复本键、放开 `createTray` 并补设置页入口。
 */

/** `main` 层允许经高级偏好保存的顶层键；`pets` 由实例键单独校验。 */
export const DESKTOP_COMPANION_EDITABLE_LAYER_KEYS: readonly string[] = [
  'pets',
  'notificationsEnabled',
  'clickSoundEnabled',
  'whisperImageEnabled',
  'chatImageEnabled',
  'chatAnimationEnabled',
  'confineToScreen',
  'voiceEnabled',
  'voiceName',
  'voiceVolume',
  'voiceWhisperEnabled',
  'voiceTodoEnabled',
  'physics',
  'font',
  'whisperModel',
  'chatModel',
  'chatMemoryRounds',
  'chatImageLimit'
]

/** 每个伙伴实例允许经高级偏好保存的键；未知实例字段由保存侧原样保留。 */
export const DESKTOP_COMPANION_EDITABLE_PET_KEYS: readonly string[] = [
  'id',
  'name',
  'size',
  'sizePercent',
  'balanceEnabled',
  'whisperEnabled',
  'workStatusEnabled',
  'fixedEnabled',
  'display',
  'position',
  'whisperPrompt'
]
