import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { startupFullSync, startupSync } from "../sync/operator";
import type { AppWithInternal } from "../utils/types";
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
  { id: "fullSync", labelKey: "ui.menu.full_sync", icon: "cloud-sync" },
  { id: "openPanel", labelKey: "ui.tools.openPanel", icon: "panel-top" },
  { id: "openLog", labelKey: "ui.log.title", icon: "scroll-text" },
  { id: "viewFailures", labelKey: "ui.tools.viewFailures", icon: "circle-alert" },
  { id: "conflicts", labelKey: "ui.menu.conflicts", icon: "git-merge" },
  { id: "syncSettings", labelKey: "setting.tab.sync", icon: "list-filter" },
  { id: "settings", labelKey: "ui.menu.settings", icon: "settings" },
  { id: "wsClients", labelKey: "ui.system.websocketClients", icon: "monitor" },
  { id: "shareManage", labelKey: "ui.share_manage.title", icon: "share-2" },
  { id: "recycleBin", labelKey: "ui.recycle_bin.title", icon: "archive-restore" },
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
      startupSync(plugin);
      return;
    case "fullSync":
      await startupFullSync(plugin);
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
    default:
      startupSync(plugin);
  }
}
