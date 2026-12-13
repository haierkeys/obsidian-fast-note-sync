interface ClearableCollection {
  clear(): void
}

interface VaultNameSettingsOwner {
  settings: { vault: string }
  wsSettingChange: boolean
  localStorageManager: {
    clearSyncTime(): void
    clearPending?(field: "pendingNoteModifies" | "pendingUploadHashes" | "pendingConfigModifies"): void
  }
  fileHashManager?: { clearAll(): void }
  configHashManager?: { clearAll(): void }
  folderSnapshotManager?: { clearAll(): void }
  pendingFileRenames?: { length: number } | ClearableCollection
  pendingNoteRenames?: ClearableCollection
  pendingUploadHashes?: ClearableCollection
  pendingNoteModifies?: ClearableCollection
  pendingConfigModifies?: ClearableCollection
  pendingNoteDeleteAcks?: ClearableCollection
  pendingFileDeleteAcks?: ClearableCollection
  pendingConfigDeleteAcks?: ClearableCollection
  pendingDeleteNotePaths?: ClearableCollection
  pendingDeleteFilePaths?: ClearableCollection
  pendingDeleteFolderPaths?: ClearableCollection
  pendingDeleteConfigPaths?: ClearableCollection
  scannedNoteHashes?: ClearableCollection
  scannedFileHashes?: ClearableCollection
  scannedConfigHashes?: ClearableCollection
  saveAndReloadServices(): Promise<void>
}

export async function updateVaultName(plugin: VaultNameSettingsOwner, value: string): Promise<void> {
  if (value === plugin.settings.vault) return

  plugin.wsSettingChange = true
  plugin.settings.vault = value

  // 切换远端仓库名后清空本地同步基准、快照和待确认队列，防止旧仓库状态污染新仓库
  plugin.fileHashManager?.clearAll()
  plugin.configHashManager?.clearAll()
  plugin.folderSnapshotManager?.clearAll()

  plugin.localStorageManager.clearSyncTime()
  plugin.localStorageManager.clearPending?.("pendingNoteModifies")
  plugin.localStorageManager.clearPending?.("pendingUploadHashes")
  plugin.localStorageManager.clearPending?.("pendingConfigModifies")

  if (plugin.pendingFileRenames) {
    if ("clear" in plugin.pendingFileRenames && typeof plugin.pendingFileRenames.clear === "function") {
      plugin.pendingFileRenames.clear()
    } else if ("length" in plugin.pendingFileRenames) {
      plugin.pendingFileRenames.length = 0
    }
  }
  plugin.pendingNoteRenames?.clear()
  plugin.pendingUploadHashes?.clear()
  plugin.pendingNoteModifies?.clear()
  plugin.pendingConfigModifies?.clear()
  plugin.pendingNoteDeleteAcks?.clear()
  plugin.pendingFileDeleteAcks?.clear()
  plugin.pendingConfigDeleteAcks?.clear()
  plugin.pendingDeleteNotePaths?.clear()
  plugin.pendingDeleteFilePaths?.clear()
  plugin.pendingDeleteFolderPaths?.clear()
  plugin.pendingDeleteConfigPaths?.clear()
  plugin.scannedNoteHashes?.clear()
  plugin.scannedFileHashes?.clear()
  plugin.scannedConfigHashes?.clear()

  await plugin.saveAndReloadServices()
}
