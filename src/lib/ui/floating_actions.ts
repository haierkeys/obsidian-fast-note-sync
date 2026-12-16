import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { startupFullSync, startupInventorySync, startupSync } from "../sync/operator";
import { showSyncNotice } from "../utils/helpers";
import type { AppWithInternal } from "../utils/types";
import { formatConnectionTestMessage } from "./connection_test";
import { ConflictListModal } from "../../views/conflict-list-modal";
import { WSClientsModal } from "../../views/ws-clients-modal";
import { ShareManageModal } from "../../views/share-manage-modal";
import { RecycleBinModal } from "../../views/recycle-bin-modal";

type LabelKey = Parameters<typeof $>[0];

export interface FloatingActionOption {
  id: string;
  labelKey: LabelKey;
  icon: string;
}

export const FLOATING_ACTIONS: readonly FloatingActionOption[] = [
  { id: "sync", labelKey: "ui.menu.default_sync", icon: "refresh-cw" },
  { id: "inventorySync", labelKey: "ui.menu.inventory_sync", icon: "list-checks" },
  { id: "fullSync", labelKey: "ui.menu.full_sync", icon: "cloud-sync" },
  { id: "pullDelta", labelKey: "ui.tools.deltaPull", icon: "cloud-download" },
  { id: "pullFull", labelKey: "ui.tools.fullPull", icon: "cloud-download" },
  { id: "pushDelta", labelKey: "ui.tools.deltaPush", icon: "cloud-upload" },
  { id: "pushFull", labelKey: "ui.tools.fullPush", icon: "cloud-upload" },
  { id: "openPanel", labelKey: "ui.tools.openPanel", icon: "panel-top" },
  { id: "openLog", labelKey: "ui.log.title", icon: "scroll-text" },
  { id: "viewFailures", labelKey: "ui.tools.viewFailures", icon: "circle-alert" },
  { id: "conflicts", labelKey: "ui.menu.conflicts", icon: "git-merge" },
  { id: "syncSettings", labelKey: "setting.tab.sync", icon: "list-filter" },
  { id: "settings", labelKey: "ui.menu.settings", icon: "settings" },
  { id: "wsClients", labelKey: "ui.system.websocketClients", icon: "monitor" },
  { id: "shareManage", labelKey: "ui.share_manage.title", icon: "share-2" },
  { id: "recycleBin", labelKey: "ui.recycle_bin.title", icon: "archive-restore" },
  { id: "testConnection", labelKey: "ui.tools.testConnection", icon: "search-check" },
];

export function isFloatingActionId(value: string | undefined): boolean {
  return !!value && FLOATING_ACTIONS.some(action => action.id === value);
}

export function getFloatingAction(id: string | undefined): FloatingActionOption {
  return FLOATING_ACTIONS.find(action => action.id === id) ?? FLOATING_ACTIONS[0];
}

export function floatingActionLabel(id: string | undefined): string {
  return $(getFloatingAction(id).labelKey);
}

export async function runFloatingAction(plugin: FastSync, id: string | undefined): Promise<void> {
  const action = getFloatingAction(id).id;
  switch (action) {
    case "sync":
      await startupSync(plugin);
      return;
    case "inventorySync":
      await startupInventorySync(plugin);
      return;
    case "fullSync":
      await startupFullSync(plugin);
      return;
    case "pullDelta":
      plugin.menuManager.oneWay("pull", true);
      return;
    case "pullFull":
      plugin.menuManager.oneWay("pull", false);
      return;
    case "pushDelta":
      plugin.menuManager.oneWay("push", true);
      return;
    case "pushFull":
      plugin.menuManager.oneWay("push", false);
      return;
    case "openPanel":
      await plugin.openDashboard();
      return;
    case "openLog":
      await plugin.activateLogView();
      return;
    case "viewFailures":
      await plugin.activateLogView(true);
      return;
    case "conflicts":
      new ConflictListModal(plugin.app, plugin).open();
      return;
    case "syncSettings":
    case "settings": {
      const setting = (plugin.app as AppWithInternal).setting;
      if (action === "syncSettings") plugin.settingTab.activeTab = "SYNC";
      setting?.open();
      setting?.openTabById(plugin.manifest.id);
      return;
    }
    case "wsClients":
      new WSClientsModal(plugin.app, plugin).open();
      return;
    case "shareManage":
      new ShareManageModal(plugin.app, plugin).open();
      return;
    case "recycleBin":
      new RecycleBinModal(plugin.app, plugin).open();
      return;
    case "testConnection": {
      try {
        const result = await plugin.api.testServerConnection();
        showSyncNotice(formatConnectionTestMessage(result), 8000);
      } catch (error) {
        showSyncNotice(error instanceof Error ? error.message : String(error), 8000);
      }
      return;
    }
    default:
      await startupSync(plugin);
  }
}
