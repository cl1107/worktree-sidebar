# Worktrees

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/cl1107.worktree-sidebar?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=cl1107.worktree-sidebar)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/cl1107/worktree-sidebar/blob/master/LICENSE)

在一个 VS Code 窗口中浏览和管理所有本地 Git Worktree，按 worktree 并行查看文件、处理变更、运行任务，以及启动终端或 AI Agent 会话。

![Worktrees 插件界面预览](assets/screenshot.png)

## 核心特性

- **统一 Worktree 与 Sessions 侧栏**：活动栏 **Worktrees** 视图同时包含 **Sessions** 会话列表与 **Worktrees** 文件树——自动发现同一仓库下的主工作树与所有 linked worktree，按需展开文件树、搜索文件，并实时展示改动数、上游领先/落后提交数与活跃会话状态。
- **多 AI Agent 原生集成**：在 worktree 行内一键打开或唤回 **Codex**、**Freehand**、**Antigravity**、**Copilot** 会话，更多会话（含 **Grok**）收拢在 `…` 菜单中。
- **独立会话、辅助侧边栏与代码引用**：Codex（`app-server`）、Freehand（`freehand web`）、Antigravity（`agy acp`）与 Copilot（Agent Host Protocol）均绑定到目标 worktree 目录，支持同一窗口多分支并行开发、编辑器与辅助侧边栏互移，以及编辑器内快捷键引用代码或文件；Codex、Antigravity 与 Freehand 标签页支持重启 VS Code 后恢复。
- **完整 Git 与任务工作流**：无需加入多根工作区即可在原生 Source Control 查看改动、快进 Pull / 推送 Push、跨 worktree 迁移未提交改动、运行 npm scripts / shell 任务，以及基于提交图检查并安全清理已合并 worktree。

## 安装

### 从 VS Code 扩展商店安装（推荐）

- 打开 [VS Code Marketplace - Worktrees](https://marketplace.visualstudio.com/items?itemName=cl1107.worktree-sidebar) 点击 **Install**
- 或在 VS Code 扩展视图中搜索 `cl1107.worktree-sidebar`
- 或在终端执行：

```sh
code --install-extension cl1107.worktree-sidebar
```

### 环境要求

- macOS，VS Code `1.95` 或更高版本
- 支持 `git worktree list --porcelain -z` 的系统 Git
- AI CLI 不随扩展打包。按需安装并登录 `codex`、`freehand`、`agy`、`grok`；Copilot TUI 需要独立 `copilot` CLI，默认 Copilot GUI 只需要 VS Code 的 Agent Host 和 Copilot 登录。
- 在 Sessions 标题栏点击 **Manage Agents**（或命令面板运行 `Worktrees: Manage Agents`）打开独立管理页，检查运行时路径和版本、按需安装、更新或登录。安装命令先在页面预览确认，然后在可见的终端执行；完成后关闭终端或手动 Refresh。macOS/Linux 提供安装引导，其他平台请使用各 Agent 官方文档。找不到 CLI 时可通过 Set CLI Path 打开预设配置，必要时重新加载 VS Code。

## 快速开始

1. 在 VS Code 中打开任意本地 Git 仓库或其 worktree 目录。
2. 从活动栏打开 **Worktrees** 视图，当前仓库的所有 worktree 会自动列出；打开任意终端或 Agent 后，上方 **Sessions** 视图会按 worktree 聚合展示所有活跃会话。
3. 在目标 worktree 行上点击对应按钮：
   - **放大镜**：在当前 worktree 内快速搜文件
   - **终端 / Agent 图标**：打开或唤回对应 worktree 的会话
   - **`…` 菜单**：切换已有会话、新建会话（含 Grok）或执行 Git / 位置 / 任务操作
4. 点击视图顶部 **`+`**（New Worktree）可检出已有分支或基于指定引用创建新 worktree，确认前会展示分支、提交和目标路径预览。

## AI Agent 集成

| Agent | 入口位置 | 默认模式 | 可选终端模式 |
| --- | --- | --- | --- |
| **Codex** | Worktree 行内 | 内置聊天 GUI（`codex app-server`） | `worktreeSidebar.codexInterface: "tui"` |
| **Freehand** | Worktree 行内 | 内嵌 Web UI（`freehand web --background`） | `worktreeSidebar.freehandInterface: "tui"` |
| **Antigravity** | Worktree 行内 | 内置聊天 GUI（`agy acp`） | `worktreeSidebar.agyInterface: "tui"` |
| **Copilot** | Worktree 行内 | 内置聊天 GUI（Agent Host Protocol） | `worktreeSidebar.copilotInterface: "tui"` |
| **Grok** | `…` 菜单 | 编辑器终端（`grok`） | — |

### Sessions 会话列表、辅助侧边栏与快捷引用

- **Agent 首页**：在辅助侧边栏选好 worktree 和 Agent 后可以直接发起任务。支持粘贴、拖入或选择 PNG、JPEG、GIF、WebP 图片，也可以只发送图片。启动失败时保留草稿；如果模型不支持图片，可以更换模型或移除附件后再发送。近期会话、可用模型选项也在首页显示。有对话记录后切换 Agent 时，可以选择交接；确认后会生成一份临时上下文草稿，原会话不会关闭。请检查草稿和引用文件后再发送。
- **模型和权限**：首页的设置应用于当前 Agent 和 worktree 即将新建的会话，不会修改其他会话。Codex 和 Copilot 在提供选项时可直接选择模型；Antigravity 的模型列表需先在该 worktree 连上一次。首页和会话内的权限菜单都在 WebView 内，免审批权限需要再次确认；工具审批仍由各 Agent 按选定模式处理。
- **Sessions 视图**：位于 Worktrees 侧栏顶部，按 worktree 分组列出所有已打开的 Agent GUI 与终端会话，实时标注 `Working`、`Unread`、`Side Bar` 状态。点击任意会话即可快速聚焦并联动定位所属 worktree；支持行内新建会话、一键移入/移出辅助侧边栏和关闭会话。
- **辅助侧边栏停靠**：可在 Codex、Antigravity、Freehand 或 Copilot 的编辑器标题栏按钮、**编辑器标签页右键菜单**，或 **Sessions 视图** 行内选择 **Move Agent to Secondary Side Bar**（或 **Move Session to Secondary Side Bar**）将当前会话移到辅助侧边栏（默认在右侧）；选择 **Move Agent to Editor** 可移回编辑器。辅助侧边栏一次显示一个会话，新建或切换会话时，原会话留在后台，运行中的任务会继续。点击 **History** 可在右栏搜索并切回会话。点击右栏聊天顶部的 **×** 可关闭当前会话并回到空闲页，不影响其他后台会话。输入框中的分支按钮支持搜索分支名和 Worktree 路径，在对话中选择其他目录会进入该目录的新会话页。也可以将 `worktreeSidebar.guiLocation` 设为 `"sidebar"`，让新建 GUI 会话默认直接打开在辅助侧边栏。
- **代码与文件快捷引用**：在代码编辑器中按 **⌘⌥K**（Windows / Linux 用 **Ctrl+Alt+K**），可将所选代码、相对路径和行号添加到当前 worktree 的 Agent 草稿；没有选区时添加当前文件引用。也可以通过编辑器右键菜单 **Add Selection to Agent** / **Add Current File to Agent** 分别添加。同一 worktree 打开多个 GUI 时，会先选择目标会话；引用内容填入草稿后由你确认发送。
- **自动命名**：新会话可根据首轮对话生成标题。默认优先使用已配置的命名模型，其次尝试 VS Code 的模型。若只想在本机生成标题，将 `worktreeSidebar.sessionNaming.provider` 设为 `"rule"`；也可用 `worktreeSidebar.sessionNaming.enabled` 关闭自动命名。

### Copilot GUI

使用本机 VS Code 的 Agent Host Protocol（AHP）连接 Copilot。请先在 VS Code 中登录 GitHub Copilot 并启用 Agent Host。插件使用随 VS Code 提供的 `code-tunnel agent endpoints` 发现本机套接字，按所选 worktree 创建会话。支持流式回复、文件与符号补全、工具审批和停止当前轮次。已在 macOS 的 VS Code 1.150 上验证本机连接。

在输入框下方选择模型和推理强度。可用选项由 Agent Host 提供，新会话会沿用上次仍可用的选择。选择支持图片的模型后，可粘贴或拖入图片。输入 `/` 可搜索技能，也可以直接拖入当前 worktree 的文件。权限菜单只调整当前会话的工具审批方式。

点击聊天顶部的 **History**，或在辅助侧边栏选择 Copilot 历史记录，即可搜索并继续当前 worktree 的 Agent Host 会话。关闭面板会保留已发送过消息的会话。历史记录按工作目录完整路径匹配。仅在 Copilot CLI 中保存的会话可能只出现在 CLI 的 `/resume` 列表中。

### 内置聊天能力（Codex / Antigravity / Copilot）

- **上下文与补全**：输入 `@` 搜索当前 worktree 文件、目录与代码符号；Codex 与 Antigravity 支持输入 `/`（Codex 亦支持 `$`）唤起技能与命令，支持右键 **Add to Codex** 或按住 Shift 拖入文件。
- **流式渲染与长会话性能**：支持 Markdown 与代码块增量渲染、折叠活动步骤延迟挂载与已完成回合 `content-visibility` 优化，减少长会话滚动与流式输出开销，并显示每轮活动耗时。
- **附件与消息队列**：Codex 与 Antigravity 支持粘贴/拖入图片、回复中排队追问（Codex 支持 **Steer**）与停止当前轮次。
- **模型、权限、历史与导出**：Codex 与 Antigravity 提供内联模型与思考程度下拉选择并分别记忆偏好与权限模式（Manual approval / Approve for me / Full access），运行中切换配置会暂存至下一轮生效；支持按当前 worktree 搜索并恢复历史会话、改名、分叉/回退、压缩上下文、查看 Diff、将活跃或历史会话导出为 Markdown（`.md`），以及审批、提问与任务完成时的提示音通知。

### Freehand Web UI

- 点击 Freehand 图标会在编辑器标签页中打开本机 `freehand web` 并自动定位到当前 worktree。
- 复用 Freehand 后台服务（`freehand web --background`）与已有登录态，关闭或重载 VS Code 不会中断运行中的任务。

## Worktree 操作

- **文件树与定位**：直接展开目录或用 **Find File in Worktree** 搜索；文件树内文件/目录右键支持 **Open**、**Open to the Side**、**Reveal in Finder**、**Add to Codex**、**Open Terminal Here**，以及 **Copy Path / Copy Relative Path / Copy Name**；编辑器标题右键可 **Reveal in Worktree File Tree**。
- **Git 协作**：右键 **View Changes in Source Control** 无需修改工作区即可在原生 SCM 查看 Diff 和提交；支持 **Pull Worktree**（干净且仅快进）、**Push Worktree**（自动跟踪上游）与 **Move Changes to Worktree…**（保留暂存与未跟踪文件并留存备份 stash）。
- **任务与清理**：**Run Task in Worktree** 可在指定 worktree 执行 npm scripts、shell 命令或文件夹任务；仓库菜单的 **Review Merged Worktrees** 按提交图核对合并状态，移除前自动校验目录干净、无未保存文件且已关闭相关终端与编辑器（Detached HEAD 自动创建保留分支）。

## 常用设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `worktreeSidebar.codexInterface` | `"gui"` | Codex 启动模式（`gui` / `tui`） |
| `worktreeSidebar.freehandInterface` | `"web"` | Freehand 启动模式（`web` / `tui`） |
| `worktreeSidebar.agyInterface` | `"gui"` | Antigravity 启动模式（`gui` / `tui`） |
| `worktreeSidebar.copilotInterface` | `"gui"` | Copilot 启动模式（`gui` / `tui`） |
| `worktreeSidebar.guiLocation` | `"editor"` | 新 GUI 会话的位置，`sidebar` 表示辅助侧边栏 |
| `worktreeSidebar.terminalLocation` | `"editor"` | 终端打开位置（`editor` / `panel`） |
| `worktreeSidebar.hiddenNames` | `[".git", "node_modules"]` | 侧栏文件树和文件搜索中隐藏的名称 |
| `worktreeSidebar.agentPresets` | 内置 5 个预设 | 自定义 CLI 预设（支持 `interactiveShell` 以兼容 Zsh/Bash alias） |
| `worktreeSidebar.notificationSound.*` | `true` | 审批、提问与任务完成时的提示音开关 |

遇到 Git 或 Agent 问题时，可通过命令面板运行 **Worktrees: Show Worktrees Log** 查看日志。

## 开发与本地构建

需要 Node.js 22+：

```sh
git clone https://github.com/cl1107/worktree-sidebar.git
cd worktree-sidebar
npm ci
npm test
npm run package
```

推送与 `package.json` 版本一致的 `v<version>` 标签后，GitHub Actions（`.github/workflows/publish.yml`）会自动运行测试、打包并通过 OIDC 发布到 VS Code Marketplace。

## 许可证

[MIT](https://github.com/cl1107/worktree-sidebar/blob/master/LICENSE)
