# Worktrees

Worktrees 是 macOS 本地 VS Code 扩展。在同一窗口的活动栏打开 **Worktrees**，即可浏览当前 Git 仓库的主 checkout 和其他 worktree。需要 VS Code 1.95+ 和支持 `git worktree list --porcelain -z` 的系统 Git。

- 展开 worktree 和文件夹可按需浏览文件。点击文件直接打开对应路径。可悬停编辑器标签查看同名文件的完整路径。
- worktree 行上的终端、Codex、Grok、Antigravity 和 Copilot CLI 按钮会直接打开或唤回对应终端，默认显示在编辑器区域。「…」打开当前 worktree 的 Agent 会话菜单。可切到任意已打开的编号终端，也可为四个内置预设或额外配置的预设另开会话。快捷图标会唤回该 Agent 最近使用的终端。右键可以另开会话、在新窗口打开、显式加入当前工作区、在 Finder 显示或复制路径。跨分支搜索可使用多根工作区，并通过 `./<工作区文件夹名>/` 限定范围。
- 点击 worktree 行上的放大镜（**Find File in Worktree**），按文件名或相对路径搜索并按回车打开。搜索包含已跟踪文件和 Git 未忽略的未跟踪文件，并沿用扩展的隐藏名称设置。
- Worktree 行显示改动文件数和相对本机上游引用的领先/落后提交数。右键 **View Changes in Source Control** 将所选 worktree 打开到 VS Code 原生源代码管理，无需加入工作区。在仓库列表里可选择对应 worktree，像平常一样查看 Diff、暂存和提交。
- 右键 **Run Task in Worktree** 可运行项目的 npm scripts 或输入 shell 命令，执行目录指向所选 worktree。已加入工作区的 worktree 也可运行其 VS Code 文件夹任务，沿用任务自身配置。
- 要把未提交改动移到同仓库的另一棵 worktree，从源 worktree 右键选择 **Move Changes to Worktree…**。目标必须干净。操作保留暂存状态并包含未跟踪文件。备份留在共享 stash 中，成功后打开目标 SCM。请先保存文件并暂停正在写入两个目录的 Agent。
- 顶部 **New Worktree** 可从本地分支或本机已有远端跟踪引用新建分支，也可检出已有本地分支。预览中可以确认分支、提交和目标目录。
- 右键 worktree 可 **Pull Worktree** 或 **Push Worktree**。Pull 要求干净的 worktree，并只允许快进。Push 默认推到当前分支跟踪的上游。首次推送可以选择远端并确认建立跟踪。
- 仓库菜单的 **Review Merged Worktrees** 按所选引用的提交图检查合并结果。Squash 或 rebase 产生的新提交可能无法覆盖原分支的 SHA，可在核对后通过普通 **Remove Worktree** 移除。两种入口均保留本地分支。
- 移除使用普通 Git 移除，要求目录干净、解锁、从当前工作区移出并关闭相关终端和未保存编辑器。Detached HEAD 先创建保留分支。请在确认时检查其他窗口、外部进程及目录中的忽略文件。

在 **Worktrees** 设置中可修改 `hiddenNames`、`terminalLocation` 和 `agentPresets`。预设配置使用 `id`、`name`、`executable`、`args` 和可选的 `interactiveShell`。直接执行支持绝对路径或 VS Code 的 PATH。Zsh 或 Bash 的 alias（如 `agy`）请用交互 shell。终端唤回针对当前窗口，本机已有的 CLI 会话可使用各工具自己的恢复命令。

在扩展面板使用 **Install from VSIX…** 安装。出现 Git 错误时可以从面板菜单或命令面板打开 **Worktrees: Show Worktrees Log**。

开发时运行 `npm ci`、`npm test` 和 `npm run package`。
