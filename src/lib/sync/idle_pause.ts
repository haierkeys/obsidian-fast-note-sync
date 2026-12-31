import type FastSync from "../../main";

const DAY = 86_400_000;

/** Local to this installation and vault. A resume never advances the deletion guard's success clock. */
export class IdlePause {
  private deadline = Infinity;
  private timer?: number;
  private locked = false;

  constructor(private plugin: FastSync, private onPause: (notify: boolean) => void) {}

  clearTimer() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(ms: number) {
    this.clearTimer();
    this.timer = window.setTimeout(() => this.refresh(), Math.min(DAY, ms));
  }

  refresh() {
    this.clearTimer();
    const store = this.plugin.localStorageManager;
    const days = Number(store.getMetadata("idlePauseDays"));
    const last = Math.max(Number(store.getMetadata("lastSyncSuccessTime")) || 0,
      Number(store.getMetadata("idleResumeTime")) || 0);
    this.deadline = Number.isSafeInteger(days) && days > 0 && last > 0 ? last + days * DAY : Infinity;
    this.locked = store.getMetadata("idlePauseLocked") === "1";
    if (this.locked) this.onPause(false);
    else if (Number.isFinite(this.deadline) && !this.blocked() && this.timer === undefined) {
      this.schedule(Math.max(1, this.deadline - Date.now()));
    }
  }

  blocked(): boolean {
    if (this.locked) return true;
    if (Date.now() < this.deadline) return false;
    const state = this.plugin.syncState;
    if (this.plugin.isSyncing || state.activeSyncContext || state.fileDownloadSessions.size ||
        state.pendingUploadHashes.size || state.pendingNoteModifies.size || state.pendingConfigModifies.size) {
      if (this.timer === undefined) this.schedule(30_000);
      return false;
    }
    this.locked = true;
    this.clearTimer();
    this.plugin.localStorageManager.setMetadata("idlePauseLocked", "1");
    this.onPause(true);
    return true;
  }

  resume() {
    if (!this.locked) return;
    const store = this.plugin.localStorageManager;
    store.setMetadata("idleResumeTime", Date.now());
    store.setMetadata("idlePauseLocked", "0");
    this.refresh();
  }
}
