export const HOST_STORAGE_KEYS = {
  settingsGeneral: 'settings-general',
  desktopPetRunner: 'desktop-pet-runner',
  desktopPetRunnerPosition: 'desktop-pet-runner-position',
  desktopPetCompanion: 'desktop-pet-companion',
  /** 旧“小屁豚”AI 反应偏好；只供迁移归档，运行时不读取。 */
  desktopPetReactions: 'desktop-pet-reactions',
  plugins: 'plugins',
  disabledPlugins: 'disabled-plugins',
  pluginOrder: 'plugin-order',
  aiModels: 'ai-models',
  localAiProviderCredentials: 'local-ai-provider-credentials',
  pinnedCommands: 'pinned-commands',
  superPanelPinned: 'super-panel-pinned',
  localShortcuts: 'local-shortcuts',
  globalShortcuts: 'global-shortcuts',
  appShortcuts: 'app-shortcuts',
  commandAliases: 'command-aliases',
  disabledCommands: 'disable-commands',
  pluginCenterPinned: 'plugin-center-pinned',
  commandHistory: 'command-history',
  commandUsageStats: 'command-usage-stats',
  searchPreference: 'search-preference',
  lastMatchState: 'last-match-state',
  autoStartPlugin: 'auto-start-plugin',
  autoDetachPlugin: 'auto-detach-plugin',
  outKillPlugin: 'out-kill-plugin',
  enabledMainPushPlugin: 'enabled-main-push-plugin',
  detachedWindowSizes: 'detached-window-sizes',
  devPluginRegistry: 'dev-plugin-registry',
  mcpDisabledPlugins: 'settings-mcp-disabled-plugins',
  mcpServerSettings: 'settings-mcp-server',
  mcpClients: 'mcp-clients',
  mcpDataGuard: 'mcp-data-guard',
  mcpAuditLog: 'mcp-audit-log',
  mcpDbSources: 'mcp-db-sources',
  mcpDbCredentials: 'mcp-db-credentials',
  mcpDbRecentBlocks: 'mcp-db-recent-blocks',
  hybridFlows: 'hybrid-flows',
  passwordVaultConfig: 'password-vault-config',
  passwordVaultItems: 'password-vault-items'
} as const

export const LEGACY_CAMEL_CASE_STORAGE_KEYS = {
  autoStartPlugin: 'autoStartPlugin',
  autoDetachPlugin: 'autoDetachPlugin',
  outKillPlugin: 'outKillPlugin',
  disabledMainPushPlugin: 'disabledMainPushPlugin',
  detachedWindowSizes: 'detachedWindowSizes'
} as const

export function toHostDocId(key: string): string {
  return `ZTOOLS/${key}`
}
