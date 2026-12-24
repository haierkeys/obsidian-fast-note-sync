/**
 * Shared plugin-unloading lifecycle flag for file sync modules.
 * Isolated here to prevent circular imports between operator_file.ts and its sub-modules.
 * 文件同步模块共享的插件卸载生命周期标志。
 * 独立存放以打破 operator_file.ts 与其子模块之间的循环引用。
 */
export let isPluginUnloading = false;

/**
 * Return whether the plugin is currently unloading.
 * 读取当前插件是否正在卸载。
 * @returns True if the plugin is unloading / 如果插件正在卸载则返回 true
 */
export function getPluginUnloading(): boolean {
  return isPluginUnloading;
}

/**
 * Update the plugin unloading flag.
 * 设置插件卸载标志。
 * @param value Whether the plugin is unloading / 插件是否正在卸载
 */
export function setPluginUnloading(value: boolean): void {
  isPluginUnloading = value;
}
