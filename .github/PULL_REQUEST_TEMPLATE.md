> [!IMPORTANT]
> Please clearly describe the goal and scope of **all** code changes in the PR description. PRs containing changes outside the stated scope may be closed.
>
> 提交 PR 时，请在描述中清晰说明**所有**代码修改的目标与修改范围；如果包含超出描述范围之外的修改内容，PR 可能会被关闭。

## PR Description / PR 描述内容

<!-- Please describe your PR here, including the goal and scope of all code changes (modules, files, and key modifications) -->
<!-- 请在此描述 PR 内容，清晰说明本次修改的目标与所有代码修改范围（模块、文件与核心改动） -->



<!-- Linked Issue (Optional): `Closes #xxx` (auto-close on merge) or `Refs #xxx` (reference only); leave blank or remove if not applicable -->
<!-- 关联 Issue（可选）：`Closes #xxx`（合并后自动关闭）或 `Refs #xxx`（仅关联引用，不自动关闭）；无对应 Issue 可留空或删除 -->



### UI Notes (Recommended for UI Changes) / 界面说明（涉及 UI 改动时尽量提供）

<!-- If this PR changes the UI, interactions, or styles, please provide a description, screenshots, or screen recordings -->
<!-- 如涉及界面、交互或样式改动，请尽量补充文字说明、截图或录屏 -->

## Checklist / 提交前检查清单

- [ ] All code change goals and scopes are clearly described above, with no undeclared out-of-scope changes / 已在上方描述中完整说明**所有**代码修改的目标与修改范围，不包含超出描述范围的额外修改
- [ ] Based on the latest `master` branch and focused on a single goal / 基于最新 `master` 分支开发，PR 聚焦单一目标
- [ ] Passed type check and build (`pnpm run check`, `pnpm run build`) / 已通过类型检查与构建（`pnpm run check`、`pnpm run build`）
- [ ] Code and style checks passed (`pnpm run lint` for TS/TSX; styles edited in `src/**/*.scss`, passed `pnpm run lint:css`, and compiled into `styles.css`) / 代码与样式符合规范（TS/TSX 通过 `pnpm run lint`；样式修改在 `src/**/*.scss` 中完成、通过 `pnpm run lint:css` 并同步更新 `styles.css`）
- [ ] No version bumps (`manifest.json`, `package.json`, `versions.json`) and no unrelated/generated files (`main.js`, `data.json`, etc.) / 未修改版本号（`manifest.json`、`package.json`、`versions.json`）且未提交无关产物（`main.js`、`data.json` 等）
- [ ] Unit tests under `tests/` added or updated for sync logic changes or bug fixes (if applicable) / 同步逻辑改动或 Bug 修复已补充或更新 `tests/` 下对应单元测试（如适用）
- [ ] Updated `src/i18n/` for any added or modified user-facing text (if applicable) / 新增或修改用户可见文案已同步更新 `src/i18n/`（如适用）
