# Worktrees

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/cl1107.worktree-sidebar?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=cl1107.worktree-sidebar)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/cl1107/worktree-sidebar/blob/master/LICENSE)

在一个 VS Code 窗口中浏览和管理所有本地 Git Worktree，按 worktree 并行查看文件、处理变更、运行任务，以及启动终端或 AI Agent 会话。

## 核心特性

- **统一 Worktree 侧栏**：自动发现同一仓库下的主工作树与所有 linked worktree，按需展开文件树、搜索文件，并实时展示改动数与上游领先/落后提交数。
- **多 AI Agent 原生集成**：在 worktree 行内一键打开或唤回 **Codex**、**Freehand**、**Antigravity**、**Copilot** 会话，更多会话（含 **Grok**）收拢在 `…` 菜单中。
- **独立会话与工作树绑定**：Codex（`app-server`）、Freehand（`freehand web`）、Antigravity（`agy acp`）均以编辑器标签页绑定到目标 worktree 目录，支持同一窗口多分支并行开发，重启 VS Code 后可恢复标签页。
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
- 按需安装并登录你要使用的 AI CLI（如 `codex`、`freehand`、`agy`、`copilot`、`grok`）

## 快速开始

1. 在 VS Code 中打开任意本地 Git 仓库或其 worktree 目录。
2. 从活动栏打开 **Worktrees** 视图，当前仓库的所有 worktree 会自动列出。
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

### 辅助侧边栏与快捷引用

在 Codex、Antigravity、Freehand 或 Copilot 编辑器标题栏选择 **Move Agent to Secondary Side Bar**，即可将当前会话移到辅助侧边栏（默认在右侧）。选择 **Move Agent to Editor** 可移回编辑器。侧边栏一次显示一个会话，换入其他会话时，原会话会回到编辑器。

在代码编辑器中按 **⌘⌥K**（Windows / Linux 用 **Ctrl+Alt+K**），可将所选代码、相对路径和行号添加到草稿。没有选区时添加当前文件引用。也可以通过右键菜单分别添加文件或选区。同一 worktree 打开多个 GUI 时，先选择目标会话。添加引用后由你确认并发送。

### Copilot GUI

使用本机 VS Code 的 Agent Host Protocol（AHP）连接 Copilot。请先在 VS Code 中登录 GitHub Copilot 并启用 Agent Host。插件使用随 VS Code 提供的 `code-tunnel agent endpoints` 发现本机套接字，按所选 worktree 创建会话。支持流式回复、文件与符号补全、工具审批和停止当前轮次。已在 macOS 的 VS Code 1.150 上验证本机连接。

### 内置聊天能力（Codex / Antigravity）

- **上下文与补全**：输入 `@` 搜索当前 worktree 文件、目录与代码符号；输入 `/`（Codex 亦支持 `$`）唤起技能与命令；支持右键 **Add to Codex** 或按住 Shift 拖入文件。
- **附件与消息队列**：支持粘贴/拖入图片、回复中排队追问（Codex 支持 **Steer**）与停止当前轮次。
- **模型、权限与历史**：分别记忆模型、推理强度与权限模式（Manual approval / Approve for me / Full access）；支持按当前 worktree 搜索并恢复历史会话、改名、压缩上下文、查看 Diff 以及提示音通知。

### Freehand Web UI

- 点击 Freehand 图标会在编辑器标签页中打开本机 `freehand web` 并自动定位到当前 worktree。
- 复用 Freehand 后台服务（`freehand web --background`）与已有登录态，关闭或重载 VS Code 不会中断运行中的任务。

## Worktree 操作

- **文件与定位**：直接展开目录或用 **Find File in Worktree** 搜索；编辑器标题右键可 **Reveal in Worktree File Tree**。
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
