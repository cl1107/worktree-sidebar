# Worktrees

Worktrees 是一款面向 macOS 的 VS Code 扩展。它在同一窗口列出当前 Git 仓库的主工作树和其他 worktree，让你分别浏览文件、查看和提交改动、运行项目任务，以及在指定 worktree 中打开终端或 AI 会话。

## 安装

使用 macOS、VS Code 1.95 或更新版本，以及支持 `git worktree list --porcelain -z` 的系统 Git。从源码构建还需要 Node.js 22 或更新版本及 npm。

```sh
git clone https://github.com/cl1107/worktree-sidebar.git
cd worktree-sidebar
npm ci
npm run package
```

在 VS Code 扩展视图右上角的菜单中选择 **Install from VSIX…**，打开项目目录生成的 `worktree-sidebar-*.vsix`。也可在启用 `code` 命令后运行 `code --install-extension worktree-sidebar-*.vsix`。

## 快速开始

1. 在 VS Code 打开 Git 仓库下的文件夹，然后从活动栏进入 **Worktrees**。已有的 worktree 会自动列出。
2. 展开任意 worktree 并点击文件，或选择行上的 **Find File in Worktree**，按文件名或相对路径搜索。
3. 选择顶部的 **New Worktree**，可检出已有分支，或从本地分支、已有远端跟踪引用创建分支。确认前可以预览分支、提交和目标目录。
4. 在目标 worktree 行打开终端或 AI 会话。使用哪个 AI 工具，就在本机安装并登录对应的 CLI。

## 工作树操作

- 展开 worktree 和文件夹可按需浏览文件。点击文件直接打开对应路径。可悬停编辑器标签查看同名文件的完整路径。
- worktree 行上的终端、Codex、Grok、Antigravity 和 Copilot CLI 按钮会打开或唤回对应会话，默认显示在编辑器区域。「…」保留已打开的 Agent 会话和新建会话入口，并按终端与任务、位置、Git、工作树管理分组显示右键操作。跨分支搜索可使用多根工作区，并通过 `./<工作区文件夹名>/` 限定范围。
- 点击 worktree 行上的放大镜（**Find File in Worktree**），按文件名或相对路径搜索并按回车打开。搜索包含已跟踪文件和 Git 未忽略的未跟踪文件，并沿用扩展的隐藏名称设置。
- Worktree 行显示改动文件数和相对本机上游引用的领先/落后提交数。右键 **View Changes in Source Control** 将所选 worktree 打开到 VS Code 原生源代码管理，无需加入工作区。在仓库列表里可选择对应 worktree，像平常一样查看 Diff、暂存和提交。
- 右键 **Run Task in Worktree** 可运行项目的 npm scripts 或输入 shell 命令，执行目录指向所选 worktree。已加入工作区的 worktree 也可运行其 VS Code 文件夹任务，沿用任务自身配置。
- 要把未提交改动移到同仓库的另一棵 worktree，从源 worktree 右键选择 **Move Changes to Worktree…**。目标必须干净。操作保留暂存状态并包含未跟踪文件。备份留在共享 stash 中，成功后打开目标 SCM。请先保存文件并暂停正在写入两个目录的 Agent。
- 右键 worktree 可 **Pull Worktree** 或 **Push Worktree**。Pull 要求干净的 worktree，并只允许快进。Push 默认推到当前分支跟踪的上游。首次推送可以选择远端并确认建立跟踪。
- 仓库菜单的 **Review Merged Worktrees** 按所选引用的提交图检查合并结果。Squash 或 rebase 产生的新提交可能无法覆盖原分支的 SHA，可在核对后通过普通 **Remove Worktree** 移除。两种入口均保留本地分支。
- 移除使用普通 Git 移除，要求目录干净、解锁、从当前工作区移出，关闭相关终端和 Codex 编辑器，并处理未保存的文件。Detached HEAD 先创建保留分支。请在确认时检查其他窗口、外部进程及目录中的忽略文件。

## Codex GUI

在 VS Code 用户设置中将 `worktreeSidebar.codexInterface` 设为 `gui`，然后点击目标 worktree 行上的 Codex 图标。默认使用 `gui`，可改为 `tui` 打开终端。GUI 将所选 worktree 的绝对路径设为 Codex 会话工作目录，可以在同一窗口并行使用多个 worktree。编辑器显示流式回复、命令输出、文件改动和审批请求，可停止当前回复。打开 **History** 后可直接输入关键词，搜索当前 worktree 的 Codex 会话标题。选择结果可恢复会话并继续对话。输入区的 **Model** 可选择模型和推理强度。Codex 与 Antigravity 分别保存最近的选择，新会话和重启 VS Code 后也会沿用。已选过模型的历史会话会恢复该会话的选择。

在 VS Code 文件资源管理器、编辑器或 Worktrees 文件树右键选择 **Add to Codex**，可将文件加到所属 worktree 的 Codex 输入区。也可以从文件资源管理器或 Worktrees 文件树拖入同一 worktree 的 Codex 编辑器，放下时请按住 Shift。发送消息时会带上所选文件的相对路径。

GUI 直接从 Codex 预设的 `executable` 启动本机 CLI 的 `app-server`，沿用 CLI 的登录状态和 Codex 配置。可以使用 VS Code 的 PATH 或指定绝对路径。GUI 启动参数由扩展管理，预设的 `args` 和 `interactiveShell` 用于 TUI。建议使用已验证的 Codex CLI 0.167.2 或更新版本。打开聊天编辑器时会在后台启动 Codex 进程，同一窗口中使用相同可执行文件的会话共享进程。

## Antigravity GUI

点击目标 worktree 行上的 Antigravity 图标，在 VS Code 编辑器中使用本机 `agy acp`。会话绑定所选 worktree，支持流式回复、工具状态、权限确认和停止回复。**History** 可搜索并恢复同一 worktree 的历史会话。「…」可以切换或新开 Antigravity 编辑器。

GUI 使用 Antigravity 预设的 `executable`，沿用本机 agy 的登录和会话存储。请使用支持 ACP 会话加载和列表的 agy，可从 VS Code 的 PATH 读取，也可填写绝对路径。需要登录时，在终端运行 `agy acp --login`。将 `worktreeSidebar.agyInterface` 设为 `tui` 可改用原来的终端预设和 shell 参数。

## 聊天输入和权限

在输入区输入 `@` 或点击 **@**，可在输入框内搜索并选择当前 worktree 的文件和目录。工作区语言服务提供代码符号时，也可以按组件名跳到源码位置。输入 `/` 或点击 **Skill** 可打开行内技能菜单。Codex 也支持用 `$` 打开已启用的 Skill 列表。Antigravity 的菜单来自当前 ACP 会话提供的技能和命令。

Codex 聊天默认使用 **Manual approval**，权限请求由你处理。**Approve for me** 允许在工作树中写入，并将提权请求交给 Codex 自动审查。**Full access** 允许直接访问文件系统和网络。切换权限后应用于后续消息，并成为该工具之后所有新会话的默认值，包括其他 worktree 和重启 VS Code 后新开的会话。Codex 与 Antigravity 分别记住各自的选择。Antigravity 使用其 ACP 会话公布的权限模式、模型和思考强度。切换 Antigravity 的 **Full access** 会重新连接当前会话，交互式问题仍可在聊天里回答。

点击 **New chat** 可以在同一 worktree 另开独立会话。用 **+**、粘贴截图或拖入图片可添加图片，发送前可以预览和移除。聊天支持当前 worktree 内的 Markdown 图片预览。点击回复下的 **Copy** 可以复制 Markdown 原文，代码块也可单独复制。

回复过程中可以编辑并排队下一条消息，也可以重排、取消或继续待发消息。Codex 可用 **Steer** 把追问发到正在运行的轮次。停止当前轮次会暂停队列。重启 VS Code 时会恢复原有聊天标签页、草稿和未发附件，待发队列会保留并等待手动继续。

顶部 **⋯** 提供改名、压缩上下文和 worktree Diff。Codex 还可从某条消息分叉或回退会话。回退只修改会话历史，工作树文件保持原状。Activity 内的文件改动可打开 VS Code 原生 Diff，任务进度和上下文用量会在引擎报告时显示。

## 其他设置

在 **Worktrees** 设置中可修改 `hiddenNames`、`terminalLocation` 和 `agentPresets`。终端预设配置使用 `id`、`name`、`executable`、`args` 和可选的 `interactiveShell`。直接执行支持绝对路径或 VS Code 的 PATH。Zsh 或 Bash 的 alias（如 `agy`）请用交互 shell。终端唤回针对当前窗口，本机已有的 CLI 会话可使用各工具自己的恢复命令。

出现 Git 错误时，可以从视图菜单或命令面板打开 **Worktrees: Show Worktrees Log**。

## 开发

安装依赖后，运行 `npm test` 编译 TypeScript 并执行测试，运行 `npm run package` 构建 VSIX。

## 发布到 VS Code Marketplace

扩展标识为 `cl1107.worktree-sidebar`。首次发布前，在 Marketplace 的 `cl1107` 发布者下创建 **Trusted Publishing** 策略。填写 Repository owner 为 `cl1107`、Repository 为 `worktree-sidebar`、Workflow 为 `publish.yml`，Environment 留空。[发布者管理](https://marketplace.visualstudio.com/manage/publishers/cl1107)

发布时，提交 `package.json` 与 `package-lock.json` 中的版本更新，再推送与版本一致的 `v<版本>` 标签。GitHub Actions 会核对版本、运行测试、构建 VSIX，再通过 OIDC 将该 VSIX 发布到 Marketplace。推送 `master` 和提交 PR 时会运行测试与打包检查。

## 许可证

项目采用 MIT 许可证。[LICENSE](https://github.com/cl1107/worktree-sidebar/blob/master/LICENSE)
