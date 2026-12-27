import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load_ts.mjs";

const timers = new Map();
let sequence = 0;
const win = {
  setTimeout(cb) { timers.set(++sequence, cb); return sequence; },
  clearTimeout(id) { timers.delete(id); },
};
function element() {
  return {
    win, children: [], classList: { add() {} },
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
    createSpan({ cls, attr }) { return this.appendChild({ ...element(), cls, attr }); },
    createDiv() { return this.appendChild(element()); },
    setAttribute(k, v) { this[k] = v; },
    addEventListener(k, cb) { this[k] = cb; },
    remove() {
      const parent = this.parentElement;
      parent.children = parent.children.filter(child => child !== this);
      this.parentElement = null;
    },
  };
}

const body = element();
const activeDocument = {
  body, createElement: element, createDocumentFragment: element,
  querySelector: () => body.children[0],
};
let desktop;
const Platform = { isMobile: false };
const { showSyncNotice } = loadTsModule("src/lib/utils/ui_notice.ts", {
  globals: { activeDocument },
  mocks: {
    "../../i18n/lang": {},
    "../sync/sync_log_manager": {},
    obsidian: {
      Platform, setIcon: (el, icon) => { el.icon = icon; },
      Notice: class {
        constructor(fragment, duration) {
          desktop = { content: fragment.children[0], duration };
        }
        hide() { desktop.hidden = true; }
      },
    },
  },
});

const first = showSyncNotice("<img>", 0, { tone: "success" });
assert.equal(desktop.content.className, "fns-notice-content is-success");
const [icon, text] = desktop.content.children;
assert.equal(icon.icon, "circle-check");
assert.equal(icon.attr["aria-hidden"], "true");
assert.equal(text.textContent, "<img>");
assert.equal(desktop.duration, 0);
first.setMessage("Updated");
assert.equal(text.textContent, "Updated");
assert.equal(desktop.content.children[0], icon);
first.hide();
assert.equal(desktop.hidden, true);

// Explicit info tone renders the blue info icon, while untoned calls render neutral text with no misleading icon.
showSyncNotice("FYI", 2500, { tone: "info" });
assert.equal(desktop.content.className, "fns-notice-content is-info");
assert.equal(desktop.content.children.length, 2);
assert.equal(desktop.content.children[0].icon, "info");
assert.equal(desktop.content.children[1].textContent, "FYI");

showSyncNotice("Plain failure");
assert.equal(desktop.content.className, "fns-notice-content");
assert.equal(desktop.content.children.length, 1);
assert.equal(desktop.content.children[0].textContent, "Plain failure");

showSyncNotice("Custom icon", 2500, { icon: "upload" });
assert.equal(desktop.content.className, "fns-notice-content");
assert.equal(desktop.content.children.length, 2);
assert.equal(desktop.content.children[0].icon, "upload");

Platform.isMobile = true;
const old = showSyncNotice("Old", 0);
assert.equal(body.children.length, 1);
assert.equal(body.children[0].role, "status");
assert.equal(body.children[0].children[0].className, "fns-notice-content");
assert.equal(body.children[0].children[0].children.length, 1, "untoned mobile notice should not render an info icon");
assert.equal(body.children[0].children[0].children[0].textContent, "Old");

const warn = showSyncNotice("Conflict", 0, { tone: "warning" });
assert.equal(body.children.length, 1);
assert.equal(body.children[0].role, "alert");
assert.equal(body.children[0].children[0].className, "fns-notice-content is-warning");
assert.equal(body.children[0].children[0].children[0].icon, "alert-triangle");
warn.hide();
timers.values().next().value();
timers.clear();

const current = showSyncNotice("Error", 1000, { tone: "error", icon: null });
old.hide();
assert.equal(body.children.length, 1);
const toast = body.children[0];
assert.equal(toast.role, "alert");
assert.equal(toast.children[0].className, "fns-notice-content is-error");
assert.equal(toast.children[0].children.length, 1);
current.setMessage("Changed");
assert.equal(toast.children[0].children[0].textContent, "Changed");
current.hide();
current.hide();
assert.equal(timers.size, 1);
timers.values().next().value();
assert.equal(body.children.length, 0, "dismiss even when animations are disabled");
toast.animationend();
assert.equal(timers.size, 0);
