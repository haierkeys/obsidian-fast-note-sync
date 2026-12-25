[English](#english) / [简体中文](#简体中文)

---

## English

Thank you for contributing to **Fast Note Sync**! Please read the following guidelines before opening a Pull Request.

### 1. PR Description & Scope Requirements

> [!IMPORTANT]
> Please clearly describe the goal and scope of **all** code changes in the PR description. PRs containing changes outside the stated scope (such as undeclared refactoring, unrelated formatting, or piggybacked edits) may be closed.

- **Single Purpose**: Keep each PR focused on one clear bug fix or feature. For architectural changes or large features, please open an Issue to discuss the design first.
- **Linked Issue (Optional)**: Reference related issues if applicable — use `Closes #xxx` to auto-close on merge, or `Refs #xxx` to reference without closing.
- **UI Notes**: If your PR modifies UI, interactions, or styles, please provide a clear UI description (text notes, screenshots, or screen recordings) whenever possible.

### 2. PR Title & Commit Messages

- **PR Title**: Conventional Commits format is recommended: `<type>(<scope>): <short description>` (English or Chinese).
  - Common types:
    - `feat`: New feature
    - `fix`: Bug fix
    - `refactor`: Code refactoring without changing external behavior
    - `perf`: Performance improvement
    - `docs`: Documentation or comment updates
    - `test`: Adding or updating tests
    - `style`: Style or formatting changes
    - `chore`: Build, tooling, dependency, or other maintenance tasks
  - Examples: `fix(sync): resolve offline delete conflict`, `feat(ui): improve sync log filtering`
- **Commit Messages & Branch Names**: Keep commit messages clear and readable; strict commit formatting and branch naming conventions are not enforced.

### 3. Development Setup & Local Verification

- **Node.js**: Follow the version specified in `.node-version` (`>= 24.14.0` per `package.json`).
- **Package Manager**: Use `pnpm` (`pnpm install`). Do not modify `package-lock.json`.

Common commands:

| Command | Description |
| :--- | :--- |
| `pnpm run dev` | Start development watchers (TS + SCSS) |
| `pnpm run check` | Run TypeScript type checking (`tsc --noEmit`) |
| `pnpm run lint` | Run ESLint (including `eslint-plugin-obsidianmd`) |
| `pnpm run lint:css` | Run Stylelint on `src/**/*.scss` |
| `pnpm run test` | Run all unit tests (supports filtering via `pnpm run test <name>`) |
| `pnpm run build` | Run type check and production build |

### 4. Repository-Specific Rules

- **Do Not Bump Versions**: Changes to `manifest.json` on `master` trigger the automated release workflow (`.github/workflows/release.yml`). Regular PRs must not modify version fields in `manifest.json`, `package.json`, or `versions.json`.
- **Styles**: Edit SCSS sources under `src/styles.scss` and `src/styles/`, pass `pnpm run lint:css`, and commit the recompiled `styles.css`. Do not edit `styles.css` directly without updating SCSS sources.
- **Unit Tests**: Add or update unit tests under `tests/` when changing core sync logic (`src/lib/`) or fixing bugs, and ensure `pnpm run test` passes.
- **Linting & i18n**: Follow `eslint.config.js` and `.stylelintrc.json`. Update `src/i18n/` translation keys when adding or modifying user-facing text instead of hardcoding strings.
- **No Unrelated Artifacts**: Do not commit `main.js`, `data.json`, local debug logs, or temporary cache files.

---

## 简体中文

感谢你为 **Fast Note Sync** 贡献代码！在提交 Pull Request 之前，请先阅读以下规范。

### 1. PR 描述与修改范围要求

> [!IMPORTANT]
> 提交 PR 时，请在描述中清晰说明**所有**代码修改的目标与修改范围；如果包含超出描述范围之外的修改内容（例如未声明的顺手重构、无关格式化或夹带改动），PR 可能会被关闭。

- **单一目标**：每个 PR 应聚焦一个明确的问题或功能；涉及架构调整或较大功能前，建议先提交 Issue 讨论方案。
- **关联 Issue（可选）**：若对应已有 Issue，可在描述中注明 `Closes #xxx`（合并后自动关闭）或 `Refs #xxx`（仅关联引用，不自动关闭）。
- **界面说明**：若涉及 UI、交互或样式变动，请尽量在 PR 描述中补充界面说明（文字说明、截图或录屏），方便评审。

### 2. PR 标题与提交说明

- **PR 标题**：推荐遵循 Conventional Commits 格式：`<type>(<scope>): <简短描述>`（描述中英文均可）。
  - 常用 `type`：
    - `feat`：新功能
    - `fix`：修复 Bug
    - `refactor`：重构（不改变外部功能行为）
    - `perf`：性能优化
    - `docs`：文档或注释变更
    - `test`：新增或修改测试
    - `style`：样式或代码格式调整
    - `chore`：构建、脚本、依赖等杂项改动
  - 示例：`fix(sync): resolve offline delete conflict`、`feat(ui): 优化同步日志筛选展示`
- **Commit 信息与分支命名**：Commit 信息保持清晰可读即可，不做强格式约束；不约束贡献者的分支命名。

### 3. 开发环境与本地校验

- **Node.js**：请遵循根目录 `.node-version` 指定的版本（`package.json` 要求 `>= 24.14.0`）。
- **包管理器**：本项目统一使用 `pnpm`，请运行 `pnpm install`，不要修改 `package-lock.json`。

常用命令：

| 命令 | 说明 |
| :--- | :--- |
| `pnpm run dev` | 启动开发监听（TS + SCSS） |
| `pnpm run check` | TypeScript 类型检查（`tsc --noEmit`） |
| `pnpm run lint` | ESLint 代码检查（含 `eslint-plugin-obsidianmd`） |
| `pnpm run lint:css` | Stylelint 样式检查（`src/**/*.scss`） |
| `pnpm run test` | 运行全部单元测试（支持指定单测，如 `pnpm run test <name>`） |
| `pnpm run build` | 执行类型检查与生产构建验证 |

### 4. 本仓库关键约定

- **禁止修改版本号**：`master` 分支上 `manifest.json` 的版本变更会触发 `.github/workflows/release.yml` 自动发版流程。普通 PR 请勿修改 `manifest.json`、`package.json`、`versions.json` 中的版本号。
- **样式修改规范**：样式源码位于 `src/styles.scss` 及 `src/styles/`。需要修改样式时，必须编辑 `src/**/*.scss`、通过 `pnpm run lint:css`，并同步编译更新根目录的 `styles.css`，禁止只修改编译产物。
- **测试要求**：修改核心同步逻辑（`src/lib/`）或修复 Bug 时，请在 `tests/` 下补充或更新对应单元测试，并确保 `pnpm run test` 全部通过。
- **代码规范与多语言**：遵循 `eslint.config.js` 与 `.stylelintrc.json` 规则；新增或修改用户可见文案时，请同步更新 `src/i18n/` 中的翻译键，避免硬编码文本。
- **勿提交无关产物**：不要提交 `main.js`、`data.json`、本地调试日志或缓存文件。
