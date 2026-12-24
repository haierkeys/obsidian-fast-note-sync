interface VaultNameSettingsOwner {
  settings: { vault: string }
  wsSettingChange: boolean
  localStorageManager: { clearSyncTime(): void }
  saveAndReloadServices(): Promise<void>
}

/**
 * Updates the remote vault name, clears the local sync timestamp cache, and reloads services.
 * 更新远端笔记库名称，清空本地同步时间缓存并重载服务。
 * @param plugin Settings owner providing vault state and reload helpers / 提供库状态与重载方法的设置宿主对象
 * @param value New remote vault name / 新的远端笔记库名称
 * @param onVaultChanged Optional callback invoked after the vault name changes / 可选回调，在库名变更后触发
 */
export async function updateVaultName(plugin: VaultNameSettingsOwner, value: string, onVaultChanged?: () => void): Promise<void> {
  if (value === plugin.settings.vault) return

  plugin.wsSettingChange = true
  plugin.settings.vault = value
  plugin.localStorageManager.clearSyncTime()
  onVaultChanged?.()
  await plugin.saveAndReloadServices()
}
