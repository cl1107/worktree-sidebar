# Worktrees 0.1.0 验证记录

环境为 macOS 27.2.1 arm64、VS Code 1.148.0、Git 2.54.0。Git 操作均使用独立的临时仓库。Extension Host 测试和 VSIX 安装使用隔离的用户数据及扩展目录。

## 自动实测

| 验收项 | 结果 |
| --- | --- |
| 仓库接管和去重 | 独立窗口以 linked checkout 为根，可见主 checkout 与两个 feat worktree。Extension Host 从两个 linked 根目录发现同一仓库，额外加入一个根目录后仍只显示一组。 |
| 文件和刷新 | 原生编辑器通过 TreeItem 的真实 URI 打开并各自保存两个同名文件。外部新增和删除触发展开目录刷新。安装包的原生侧栏实测展开并点击文件，编辑器路径指向所选 worktree。 |
| 终端和 Agent | 两个真实集成终端中的探针分别验证 cwd、Git 分支及继承的环境变量。覆盖切换后唤回、另开会话及关闭后清除标记。Codex、Grok 和 agy 在真实集成终端用 `--version` 启动并退出码为 0。 |
| 创建 | 从显式引用建分支、检出已有本地分支、已占用分支定位、取消预览无变化。还覆盖空目录、目标重叠、非法分支、符号链接目标和起点移动。 |
| 安全移除 | 已锁定、工作区根目录、未保存外部文档、管理中的终端、Git 脏目录和未跟踪文件均能阻止移除。覆盖用户确认时生成未跟踪文件的重验。清洁目录移除后，本地分支仍存在。 |
| 清理 | 真实提交图覆盖普通合并和 squash 的区别。Extension Host 验证目标引用及短 SHA、确认期间目标引用移动时拒绝，以及逐个移除并保留分支。 |
| 边缘状态与窗口 | 覆盖中英文、空格及 Git 记录中带换行的路径，Detached 浏览、终端、保留分支和移除，目录缺失仍保留记录。自动操作真实 VS Code 界面验证可从分支 A 窗口将分支 B 打开到第二个窗口。 |
| VSIX | `unzip -tq` 通过，隔离 profile 安装后列出 `local-worktrees.worktree-sidebar@0.1.0`，最终包启动后原生侧栏显示三棵工作树。 |

复跑 Git 测试用 `npm test`。复跑 Extension Host 测试用 `node test/run-host.cjs`，可通过 `WORKTREE_VSCODE` 指定 VS Code 可执行文件。已安装三种 CLI 时，可从登录 shell 传入 `WORKTREE_TEST_INSTALLED_CLI=1` 复测版本启动。Extension Host 测试由脚本驱动部分选项和确认，使用真实编辑器、终端、Git 和工作区 API。

## 手工探测

在登录 Zsh 执行 `type` 和各 CLI 的 `--version`。Codex 0.167.2、Grok 1.0.92、Antigravity CLI 1.5.18 均可调用，`agy` 由本机 alias 解析。终端测试只运行无模型请求的探针和版本查询。

## 未覆盖

完整右键菜单的人工逐项操作、Finder 命令的桌面结果、Output 面板的人工检查、实际 CLI 模型对话与跨重启会话恢复，以及 macOS 之外的平台。应用在 Git 移除前重新检查状态，外部进程仍可能在最后一次检查与 Git 执行之间产生变化，最终由 Git 的默认移除检查兜底。

最终 VSIX SHA-256 为 `d1f1c33249a017d9f88c0398948d7f76aaa3def53ca1bdb53b90095929e08b15`。

## 0.2.0 更新验证

- `npm test` 四项通过。新增临时 bare 远端测试，覆盖首次推送并设置上游、快进 Pull、分叉时拒绝 Pull 和 Push，以及上游变化后的重验。
- macOS 隔离 Extension Host 回归通过。通过 `TabInputTerminal` 确认终端位于编辑器标签页。直达 Codex、Grok、Antigravity 分别用 `--version` 正常退出，额外 Agent 只出现在「更多」。实际 Worktree 命令通过临时 bare 远端验证首次 Push、干净检查、Pull 和后续 Push。
- VSIX 压缩完整性通过，隔离配置安装并列出 `local-worktrees.worktree-sidebar@0.2.0`。SHA-256 为 `41d5418f0d938416eb1f1c729865d9cb622685ae89b659b0e08bace98640dad7`。
- 此版未使用真实网络远端或发送模型请求，未实测不同侧栏宽度下的按钮布局。

## 0.2.1 图标验证

构建、VSIX 完整性检查和 macOS 隔离安装通过。通过已安装扩展的真实 Worktrees 侧栏确认，Default Dark Modern 与 Default Light Modern 都为 Codex、Grok 和 Antigravity 选用了对应的 SVG。此轮仅验证图标与打包，Agent 启动沿用 0.2.0 的验证。

## 0.3.0 Worktree 状态、Diff 与任务

- `npm test` 五项通过。新增真实仓库测试验证领先/落后、带空格和换行的重命名路径、同一文件同时存在暂存和未暂存改动。
- 隔离的 macOS VS Code Extension Host 验证行上状态、暂存与未暂存内容的基线、未跟踪文件相对空内容的原生 Diff。
- 验证工作区外的 npm script 使用所选 worktree 的 cwd 和 `WORKTREE_PATH`，以及工作区内配置的 VS Code 文件夹任务继承所选目录的作用域。
- VSIX 完整性检查和隔离安装通过。此轮没有单独实测冲突、二进制 Diff 或自定义 shell 命令。

## 0.3.1 原生源代码管理

五项 Git 测试、隔离 Extension Host 和 VSIX 隔离安装通过。测试以工作区外的临时 linked checkout 验证，命令通过内置 Git 注册了准确的仓库路径，已暂存和未暂存状态分别出现在原生 Git 模型中。重复打开复用同一仓库，工作区根目录保持原样。单选模式下的仓库选择沿用 VS Code 原生列表。

## 0.3.2 Agent 多会话

五项 Git 测试、macOS 隔离 Extension Host 和 VSIX 隔离安装通过。会话菜单测试使用真实 VS Code 编辑器终端和无模型请求的探针。验证同一 worktree 并行启动、编号、精确唤回、快捷图标按最近使用唤回、关闭后移除条目，以及另一个 worktree 的会话隔离。

## 0.3.3 跨 Worktree 移动改动

七项 Git 测试、隔离 macOS Extension Host 和 VSIX 隔离安装通过。用真实临时仓库验证：精确 stash 标识、暂存与未暂存版本及未跟踪文件的转移、原有 stash 保留、目标脏状态阻止转移、忽略文件重叠保护、冲突后保留备份。Extension Host 验证取消无改动、确认期间新增目标文件会中止，以及成功后注册并打开目标 SCM。外部进程持续写入时仍存在 Git 命令之间的并发窗口。

## 0.3.4 Worktree 文件搜索

八项真实 Git 测试、隔离 macOS Extension Host、VSIX 完整性检查和隔离安装均通过。Git 测试覆盖已跟踪、未跟踪、已删除、被忽略和其他 worktree 的文件。Extension Host 验证能打开工作区外的同名文件，且路径和内容都来自目标 worktree。已在安装后的 VS Code 界面实测行内放大镜、按相对路径筛选以及按回车打开文件。
