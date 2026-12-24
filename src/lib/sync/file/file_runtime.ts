/**
 * 文件同步模块共享的插件卸载生命周期标志。
 * 独立存放以打破 operator_file.ts 与其子模块之间的循环引用。
 *
 * Shared plugin-unloading lifecycle flag for file sync modules.
 * Isolated here to prevent circular imports between operator_file.ts and its sub-modules.
 */
export let isPluginUnloading = false;

/**
 * 读取当前插件是否正在卸载
 * Return whether the plugin is currently unloading.
 */
export function getPluginUnloading(): boolean {
  return isPluginUnloading;
}

/**
 * 设置插件卸载标志
 * Update the plugin unloading flag.
 */
export function setPluginUnloading(value: boolean): void {
  isPluginUnloading = value;
}
