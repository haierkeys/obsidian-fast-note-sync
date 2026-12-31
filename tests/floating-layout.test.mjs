import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const code = readFileSync(new URL("../src/lib/ui/floating.ts", import.meta.url), "utf8");
const api = {};
runInNewContext(ts.transpileModule(code, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, { exports: api, require: () => ({}) });

function bounds(width, height, extra = {}) {
  return api.floatingBounds(0, 0, width, height, {
    phone: true, headerBottom: 104, navbarTop: height - 84, safeLeft: 0, safeRight: 0, ...extra,
  });
}

test("floating phone controls stay between bars on narrow, wide, square and folded displays", () => {
  for (const [width, height] of [[320, 568], [390, 844], [480, 640], [540, 720], [344, 882],
    [320, 820], [600, 600], [673, 740], [844, 390], [640, 360], [568, 320]]) {
    const b = bounds(width, height);
    assert.ok(b.top >= 112 && b.bottom <= height - 92);
    assert.ok(b.bottom - b.top <= (width - 16) * 16 / 9 + 0.01);
    const popupWidth = Math.min(352, b.right - b.left);
    for (const top of [b.top, (b.top + b.bottom - 44) / 2, b.bottom - 44]) {
      const horizontal = b.right - b.left >= popupWidth + 52;
      const h = api.floatingPopupHeight(b, { top, bottom: top + 44 }, popupWidth, horizontal);
      assert.ok(h > 0 && h <= b.bottom - b.top && h <= popupWidth * 16 / 9);
      if (!horizontal && b.bottom - b.top >= 348) {
        assert.ok(top - h - 8 >= b.top - 0.01 || top + 44 + h + 8 <= b.bottom + 0.01);
      }
    }
  }
});

test("floating phone panel respects keyboard panning and landscape cutouts", () => {
  const b = api.floatingBounds(20, 145, 780, 214, {
    phone: true, headerBottom: 104, navbarTop: 420, safeLeft: 32, safeRight: 18,
  });
  assert.deepEqual([b.left, b.right, b.top, b.bottom], [60, 774, 153, 351]);
  assert.equal(api.floatingPopupHeight(b, { top: 230, bottom: 274 }, 352, true), 198);
});

test("the phone portrait cap does not apply to tablets or desktop windows", () => {
  const tablet = bounds(768, 1366, { phone: false, headerBottom: 151, navbarTop: 1332 });
  assert.equal(api.floatingPopupHeight(tablet, { top: 650, bottom: 694 }, 352, true), 1165);
  const desktop = api.floatingBounds(0, 0, 410, 1100);
  assert.deepEqual([desktop.top, desktop.bottom, desktop.left, desktop.right], [8, 1092, 8, 402]);
});
