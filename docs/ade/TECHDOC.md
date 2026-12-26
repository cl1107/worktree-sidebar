# Worktrees ADE · 技术设计

设计稿 · 对应 [PRD](./PRD.md) · 基线 19cbe7d · 本文中的目录、接口、配额策略和测试计划均为拟实施方案。

## 1. 技术选择和依据

**pnpm workspace 管理两款应用。ADE 使用 NSH 0.11.0 纯 TSX 模板，桌面进程直接通过 stdio 驱动本机 CLI。** UI、任务调度和协议适配均用 TypeScript。首版不引入自有 Rust crate、Node 常驻服务、监听端口或 WebView。Node 用于仓库工具、插件和单元测试。

本机检查到 pnpm 12.21.0、nsh 0.9.0、codex-cli 0.180.0、agy 1.6.4。这些是设计时的观测值。NSH 0.11.0 依据[发行标签](https://github.com/longbridge/nsh/releases/tag/v0.11.0)和[同标签标准模块](https://github.com/longbridge/nsh/blob/v0.11.0/website/modules/standard-modules.md)设计。尚未用该版本跑过双 CLI。实施时在项目工具目录或 CI 独立安装固定版本，在执行脚本前检查版本，保留全局 CLI。以该版本模板、生成的 .nsh/types 和实机测试为准。

关键约束影响架构：

- NSH 的 process.spawn 支持 cwd、stdin 管道、按行接收和进程退出事件。响应式所有者销毁会结束子进程。**进程属于应用根作用域**，不能挂在当前会话组件、文件预览、可回收列表行或会随选中项重建的 effect 上。
- TSX 运行在 QuickJS。插件依赖 vscode、Node 流、Solid 和 DOM，无法整套装入。抽出可独立测试的纯逻辑，分别实现两端的宿主接口。
- 显式 capabilities 限制可执行程序、目录和环境。启动子进程的 cwd 必须在 fs.write 范围内。应用选中目录和运行时授权是两个条件，目录选择成功不代表拥有执行权限。详见第 7 节。

## 2. 工作区迁移

当前根包是 worktree-sidebar，根目录已有 pnpm-lock.yaml 和仅配置 allowBuilds 的 pnpm-workspace.yaml，另有 package-lock.json。现有 [发布流程](../../.github/workflows/publish.yml)在根目录读取版本、npm ci、测试、生成 VSIX，再在独立任务中用 OIDC 发布。迁移要覆盖构建和发布两个任务。

```text
package.json                 private，固定 packageManager 和仓库脚本
pnpm-workspace.yaml          packages 匹配 apps/* 和 packages/*，保留 allowBuilds
pnpm-lock.yaml               唯一安装锁
apps/
  vscode/                    原插件，包含 manifest、webview、media、测试和发布素材
  ade/                       private，nsh init --template ts 生成的清单和入口
    src/
      app/                   根作用域、导航、命令、依赖装配
      ui/                    主题、基础控件、布局尺寸
      features/              projects、sessions、conversation、files
      runtime/               任务调度、历史同步、权限与恢复
      adapters/              NSH 进程、Git、文件、存储、Codex、agy
packages/
  core/                      无宿主依赖的 TypeScript，按实际复用逐项提取
docs/ade/                    PRD 与技术设计
```

### 迁移顺序与回退

1. 单独提交机械迁移。保留插件的 name、publisher、version、main、命令、视图 ID、引擎范围及相对资源结构。README、CHANGELOG、LICENSE 在打包根可用，仓库根保留许可证和入口说明。核对 vite、tsconfig、测试中的 cwd、资源链接及 .vscodeignore。GitHub 工作流仍在仓库根。
2. 固定 pnpm 版本，将 npm 嵌套脚本换成 pnpm 调用，根提供 test、package:vscode、dev:ade、check:ade。将 npm 锁与现有 pnpm 锁解析的直接依赖逐一比对，迁移到单锁，干净安装通过后移除 npm 锁。CI 使用 Node 24、固定 pnpm 和 pnpm install --frozen-lockfile。构建、发布均定位 apps/vscode，标签 v* 仍只匹配插件版本，产物路径显式指向仓库根，保留 OIDC 权限边界。ADE 使用独立检查任务，不随插件标签发布。
3. 先验证插件。pnpm 的链接布局可能让 vsce 漏装生产依赖。用独立暂存目录部署生产依赖，复制发布文件，核对 @microsoft/agent-host-protocol、ws 及传递依赖实际可解析。只有完整部署清单验证通过才用 vsce package --no-dependencies 并检查归档内容。解压到仓库外验证入口、图标、Webview 和依赖，再用 VS Code 干净配置启动。缺依赖或引入 ADE 资源均阻断发布。
4. 再引入 ADE 和 core。先用最小纯函数验证 workspace:* 在 NSH 的检查、打包和运行中都能解析，插件 CommonJS 输出也能加载。若 NSH 无法直接消费工作区包，在构建前将 core 的无依赖 ESM 和声明生成到 ADE 内部的忽略目录，CI 从空目录重建。插件侧把 core 编入产物或纳入部署清单。禁止用两份手写业务逻辑维持同步。
5. 迁移、抽取、ADE 各自可独立回退。迁移验收以前沿用 19cbe7d 的发布方式，不在同一提交改协议行为。

### 现有代码如何利用

| 2.1.9 基线 | 提取或改写 |
| --- | --- |
| [git.ts](../../src/git.ts) 的 parseWorktrees、commonDir 和 RepositoryQueue | 复用 NUL 分隔解析与按仓库串行的规则，路径判断和执行器注入 |
| [changes.ts](../../src/changes.ts) 的 parseStatus | 直接测试 porcelain v2 的改名、冲突和暂存状态 |
| [sessionHistory.ts](../../src/sessionHistory.ts) 与 [sessionManager.ts](../../src/sessionManager.ts) | 复用去重、优先级和搜索规则，分离 VS Code 面板及历史缓存。ADE 的 Agent 联合类型只含 codex、agy |
| [chatStore.ts](../../webview/store/chatStore.ts) 与 [chatDrafts.ts](../../src/chatDrafts.ts) | 提取发送确认的行为用例，ADE 按会话和草稿修订号实现，去掉 Webview 消息回传与 VS Code 存储依赖 |
| [stdioRpc.ts](../../src/stdioRpc.ts)、[codexGui.ts](../../src/codexGui.ts)、[agyGui.ts](../../src/agyGui.ts) | 参考请求映射、历史回放和错误处理。替换 node:child_process、readline、面板及取消令牌，保留两套协议差异 |

迁移时同步更新上表的相对链接。首批 core 只收录已被两个应用使用的解析器与排序函数。

## 3. 数据与身份

Git 决定仓库、当前分支和文件状态。Agent 保存原生上下文。ADE 拥有本地 UUID、导航、别名、草稿、索引和发送记录。ID 不使用行号、标题、分支名或数组位置。

```ts
type Agent = 'codex' | 'agy'
type Project = { id: string, commonDir: string, label: string, trusted: boolean }
type Worktree = {
  id: string, projectId: string, gitDir: string, root: string,
  branch?: string, head?: string, availability: 'ready' | 'missing' | 'changed'
}
type Session = {
  id: string, worktreeId: string, agent: Agent, nativeId?: string,
  boundCwd: string, alias?: string, updatedAt: number, unread: boolean
}
type FileRef = { path: string, range?: [number, number], snapshot?: string }
type Draft = { sessionId: string, revision: number, text: string, refs: FileRef[] }
type Attempt = {
  id: string, sessionId: string, revision: number, epoch: number,
  nativeTurnId?: string, status: 'prepared' | 'accepted' | 'unknown' | 'ended'
}
```

- Project 用规范化 git common dir 查重。添加时从所选目录运行 git rev-parse --path-format=absolute --git-common-dir 和 --show-toplevel。用 git worktree list --porcelain -z 枚举，在每个可访问根查询 --absolute-git-dir 作为工作树管理目录。主树和关联树共享 commonDir，各自 gitDir 不同。路径规范化用物理目录解析，首版拒绝无法可靠解析的别名和链接环，不按字符串前缀或统一转小写判等。
- worktreeId 绑定确认过的项目、管理目录和工作路径。发现目录缺失保留记录。刷新、发送、授权前复核三者及登记状态。监测到路径重用、Git 元数据更换或无法证明连续性时冻结原绑定。移动后可重新添加，旧 Session 保持原 boundCwd，不自动迁移。分支变化显示旧值和新值，继续前需确认。首次观察前发生的同路径完全替换无法仅凭路径识别，需在验证阶段评估稳定文件标识。
- Session 首发前已有本地 ID。收到 nativeId 后原位补齐，索引唯一键为 (agent, canonicalCwd, nativeId)，另验 worktreeId 与绑定一致。历史与实时结果合并在同一串行写入中完成，保留本地别名和未发草稿。原生 ID 缺失、cwd 不明或仅匹配父目录的历史不自动归属。历史分页以 Agent 和工作树隔离游标，重复游标停止并提示。
- 导航保存 selectedWorktreeId、selectedSessionId、上一位置和展开集。选会话时从它反推工作树、项目和文件根，一次提交选择。文件展开及预览按 worktreeId 保存，草稿和滚动锚点按 sessionId 保存。搜索结果只持引用。离开项目时历史读取可取消，任务本身继续。

## 4. 从发送到恢复

应用根持有 SessionRuntime，按 sessionId 管理连接和消息。每个已连接的会话独占一个 CLI 子进程，便于隔离崩溃、取消和双向请求。浏览历史不为每条记录启动进程。空闲且可恢复的连接优先回收，无法恢复的连接回收前明确提示。首版设置全局最多 4 个执行轮次、2 个历史读取任务、8 个常驻 Agent 连接，Git 单独限并发 2。达到限额时展示对应任务，保留输入，不静默排队。该数值是可调策略。

### 一次提交的时序

1. 点击发送捕获 sessionId、worktreeId、revision 和不可变输入。以 worktreeId 原子占用执行位置，再核验项目、cwd、分支和文件引用。等待审批、等待回答及停止中继续占用。新建工作树等 Git 写操作另按 projectId 串行。
2. 每次连接分配递增 epoch。新建或恢复原生会话，验证返回的身份，持久化绑定。把 attemptId、输入快照及 prepared 状态写入本地，成功后才写 stdin。只允许同一连接的当前尝试更新状态。双击、重复回调、过期进程事件均不能再次写入。
3. Codex 以匹配的 turn/start 响应或 turn/started 认领原生轮次。agy 的 session/prompt 响应通常标志结束，首个可归属本轮的实时更新、权限请求或成功终态才确认接收。历史回放和无关状态通知不能确认。仅在草稿版本未变化时清除已提交内容。
4. 例如 A 的 revision=7 发送后，输入框开始新的编辑缓冲区，用户写下 revision=8，切到 B。A 的确认到达只更新 A 的第 7 版发送记录。失败时第 7 版可手动取回，绝不覆盖第 8 版或 B 的文本。明确未写入时可直接恢复到未编辑的空缓冲区。
5. 终态先持久化、撤销待处理请求，再释放占用，刷新原工作树状态。停止先发协议取消，等待终态，超时提供终止专属进程的明确操作。断线后标为 unknown，确认本地进程退出且用户核对任务状态后才解锁。不能假定共享的外部服务已停止。
6. 重启把未结束的尝试转入待核对，按原生 ID 查历史。只有可靠的原生轮次匹配才能自动定为已结束。无法证明时展示发送快照和最近记录，让用户决定是否重新提交。应用不提供跨进程恰好一次保证。

事件路由键为 (sessionId, epoch, nativeId)，有原生轮次 ID 时同时校验。反向请求键为 (connectionId, epoch, rpcId)，保留数字与字符串类型。审批按钮首次点击立即禁用，写回前复核请求仍有效。多请求按到达顺序展示，旧连接的决定不得发给新连接。用户切换窗口只改变订阅，后台事件禁止通过当前选中项推断接收者。

## 5. 双协议适配

使用 NSH 的 process.spawn(program, args, { cwd, stdin: "pipe", lines: true })。stdout 一行一条 JSON，stderr 单独做限长脱敏诊断。写入 JSON 后加换行。区分响应、通知和服务端请求，未知通知忽略并计数，未知请求返回协议错误。握手默认 15 秒，历史请求 30 秒，执行中的轮次不套用短 RPC 超时。进程退出时清理所有等待者。

| 阶段 | [Codex App Server](https://developers.openai.com/codex/app-server/) | [agy ACP](https://agentclientprotocol.com/protocol/session-setup) |
| --- | --- | --- |
| 启动 | codex app-server，initialize 后发送 initialized，沿用其省略 jsonrpc 的格式 | agy acp，JSON-RPC 2.0，initialize 协商 v1，仅声明已实现的客户端能力 |
| 发现历史 | thread/list，按 cwd 过滤后再次精确校验 | 仅声明 sessionCapabilities.list 时调用 session/list，按 cwd、cursor 分页 |
| 新建 / 续聊 | thread/start 或 thread/resume，传入工作树 cwd 并校验返回 thread.id | session/new 或支持 loadSession 时 session/load，传绝对 cwd、mcpServers 空数组及续聊所需 sessionId |
| 回看 | 优先分页 thread/turns/list，根据版本用 thread/read 回退 | 在 load 响应前将 session/update 收入临时回放区，成功后整体替换，失败保留旧视图 |
| 对话 | turn/start，按 item ID 合并增量，turn/completed 判定完成、失败或中断 | session/prompt，按 session/update 类型处理文本和工具事件，用 prompt 响应的 stopReason 判定结果 |
| 决策 | item/commandExecution/requestApproval、item/fileChange/requestApproval、支持时处理 item/tool/requestUserInput | session/request_permission 按原 options 返回所选 optionId 或取消，提问只启用已实现且协商成功的形式 |
| 停止 | turn/interrupt 带 threadId 和 turnId | session/cancel 通知带 sessionId，继续等待原 prompt 结束 |

权限请求按提供方原始选项映射。默认不启用自动批准、不扩张 CLI 本身的访问策略，不将工具输出解释成控制请求。仅列历史但不支持加载时显示条目与限制；不可列表但可加载时只恢复 ADE 已知 ID。加载失败不调用新建来伪装续聊。对尚未验证的实验性能力单独设开关，避免默认全开。协议回归以本机 CLI 生成的 schema、协商结果与脱敏录制为准。

[NSH 0.11 进程限制](https://github.com/longbridge/nsh/blob/v0.11.0/website/modules/standard-modules.md#processes)包括每 VM 32 个子进程、按行模式单行 8 MiB、单进程待写 stdin 1 MiB、run 每输出流 8 MiB。首版限制序列化请求为 512 KiB，历史优先小分页。超限明确提示，禁止截断 JSON 或重试已提交的轮次。批量合并文本增量，每帧至多提交一次可见更新，终态先排空对应增量。后台只更新其会话缓存和摘要。

## 6. 文件与变更

由 FileService 接受 worktreeId 和相对路径，拒绝绝对路径、NUL、父级穿越和 .git 路径段。基于已核验的根逐段 lstat，符号链接只读链接信息，子模块和嵌套仓库视作独立边界。预览前后复查文件身份和修改时间，文件变化时丢弃结果。文件树、预览与差异读取携带 (worktreeId, relativePath, generation)，旧结果只可写回匹配的缓存。

- readdir 按需列一层。NSH 单目录最多 10,000 个名字或 1 MiB 名称数据，超限在该目录显示原因，保留其他目录操作。先 stat，普通文本预览上限 1 MiB，二进制只显示元数据，选区总计上限 128 KiB。发送时重新读取并比对选区，引用序列化为明确标记的路径和引用文本，两端使用同一规则。
- 运行 git status --porcelain=v2 --branch -z --untracked-files=normal，展开未跟踪目录时再限定范围查询。暂存差异用 git diff --cached，未暂存用 git diff，均关闭外部 diff、textconv、颜色及分页，使用 --literal-pathspecs 和 -- 隔离路径。改名同时保留新旧路径，冲突单列，二进制及过大结果说明限制。只读查询避免不必要的索引写入。
- 创建前校验分支名、起点提交、目标父目录授权和未占用状态。以参数数组执行 git worktree add，禁止 --force。成功或失败均重新枚举，部分创建时报告实际分支和目录，不自动删除。路径含空格、换行、中文、前导短横线和特殊 pathspec 字符均要测试。
- 每次手动刷新、重新聚焦、轮次结束按工作树合并刷新请求。预览被外部修改后提示重载，不依赖 NSH 提供文件监听接口。未选中项目只更新轻量状态，禁止全盘递归遍历。

## 7. 存储与信任边界

### 本机数据

单实例、单写入者。以 process.dataDir 下的版本目录保存项目登记和 UI 偏好，按工作树拆分会话摘要，按会话拆分草稿与未决发送快照。重要的绑定、草稿版本和尝试状态放在同一会话文件内，摘要是可重建索引。文件名只用本地生成的 ID。输入防抖 300 ms，切换、发送、正常退出前立即刷新。写失败保留内存草稿并提示未保存，关键发送记录写失败则不发送。

同目录临时写入、校验后 rename 替换，保留上次有效版本，保守限制单文件 4 MiB，超限分片。启动先校验 schemaVersion，未知新版本只读打开。升级先备份再迁移，失败保留原文件。验证平台原子替换和单实例能力，无法排除第二写入者时阻止第二实例写入。异常断电时不承诺最后一次未刷盘输入可恢复。

默认不复制完整原生聊天记录，不保存凭证、审批令牌或原始协议日志。已完成后移除临时输入快照。草稿、路径、标题、未决输入可能含源代码，写入本机用户私有目录，诊断信息仅包含阶段、错误码、版本与匿名 ID。失去原生历史时可展示本地索引和草稿，不能承诺恢复消息正文。

### 权限

- 在 nsh.json 显式配置 process.execute，仅允许 git、codex、agy。环境按需白名单，启动时检查从 Finder 启动的 PATH、CLI 登录状态及配置目录可达性。缺失时提供命令名、错误和重新检测，不复制 CLI 密钥，不执行项目提供的程序路径。
- 首个开发构建明确指定应用数据目录及一个用于测试的开发目录作为 fs.read / fs.write 根。目录外的工作树展示不可用原因。发布前实测选目录后的持久授权机制。若只能声明静态根，需明确提供允许范围的配置和重新加载方式，不能默认开放整盘。多项目跨目录授权是发布前必须解决的条件。
- 目录检查用于防止误操作。逐段检查仍有并发替换窗口，CLI 子进程也可能访问 cwd 之外的路径。面向可信本地仓库，在运行 Git 写操作、加载历史或启动 Agent 前确认信任。发现归属异常即撤销当前绑定的执行资格，禁用旧批准，停止相关本地进程并提示核对。不宣称工作树是操作系统沙箱。
- Markdown 只渲染安全文本、代码及受控链接。文件链接统一经过 FileService，外部 URL 需用户主动打开。无自动加载远端图片，无自动执行命令链接。

## 8. NSH 界面实现约定

采用 0.11.0 的 TSX 模板和生成入口，nsh.json 不含 rust 字段。先落地应用主题和公共控件，再组合业务界面。

- 在 ui/theme 集中定义背景、正文、次要文字、边界、选中、焦点、警告、错误和成功的语义色及深浅主题。组件只读 token。统一 4、8、12、16 的间距层级，桌面紧凑行以 28 pt 为基准，随字体增大，不用固定高度裁字。
- 在 nsh/base 行为上封装按钮、菜单、弹窗、搜索框、树行、状态标记和分栏。键盘上下移动、左右展开收起、Enter 激活、Esc 返回。焦点、选中和悬停分别处理。审批不靠颜色区分，默认焦点不放在允许按钮上。
- 以内容最小宽度分配空间。左栏初始 264 pt，右栏 304 pt，中央优先保留 520 pt，正文最大约 800 pt。低于三栏最小宽度时收起右栏，再不足时收起左栏。实际阈值计入分隔和文字缩放。检查 1440×900、1024×768、760×680 下的中英文长标题、长路径与大号字体。
- 组件只初始化一次。模块状态按 ID 标准化，signal 保存原始值，computed 派生可见树行、待处理计数和当前会话。List 虚拟化展开后的平铺树和消息，行内不保存与业务 ID 相关的状态。切换时使用稳定键和消息锚点，向前加载历史保持可见位置。
- resource 或请求代次处理异步读取，清理只取消读操作。根级调度器负责子进程生命周期。输入法组合期间禁止提交，发送快捷键与按钮共用同一提交命令。退出拦截、行选区、滚动锚定和持久目录授权先做平台验证，异步事件不能假设可同步阻止系统关闭。

## 9. 实施顺序与验收证据

| 阶段 | 交付 | 验证与停止条件 |
| --- | --- | --- |
| M0 工作区 | 插件独立包、锁文件、CI、ADE 空模板 | 干净安装，现有插件构建、类型检查、132 项基线测试、VSIX 清单及实际启动通过；NSH 版本和共享包解析正确 |
| M1 技术验证 | 最小 TSX 进程试验、两套协议录制 | 使用临时 Git 仓库，在真实桌面分别握手、发送、取消、审批、回放，切换视图不杀进程。核验目录权限、单实例、退出、Finder 环境和未登录行为。失败先修正设计，不隐式替换 TSX 技术栈 |
| M2 任务导航 | 主题控件、项目和工作树、历史与搜索 | PRD A1、A2、A5。模拟重复游标、同名项目、独立克隆、历史乱序 |
| M3 完整对话 | 两种 Agent、后台执行、草稿和待处理 | A3、A4、A7、A9。覆盖同号 RPC、回放期间审批、重复终态、进程退出、切换与迟到确认 |
| M4 文件和恢复 | 预览、差异、选区引用、持久化恢复 | A6、A8、A10。覆盖改名、同名文件、越界链接、超限、退出中断、目录重建和损坏存储 |

每阶段串行运行受影响的纯逻辑测试和协议录制测试。ADE 包执行 nsh check、nsh build、nsh test，真实桌面用 nsh run 检查键盘、对话切换、滚动和视觉效果。无头测试不能代替实机检查。双 CLI 认证环境只在手动集成测试使用，CI 用脱敏样本和模拟进程，不触发真实计费任务。

性能预算为首版目标。固定一台 Apple Silicon Mac，记录型号、内存、系统、NSH 版本和数据集。生成 20 个项目、100 棵工作树、5,000 条本地摘要和单会话 2,000 条消息。测 30 次已缓存切换，从按下到正确标题、首屏消息和文件根同时可见，P95 ≤ 150 ms。测 10 次冷启动，本地导航可操作中位数 ≤ 2 s，不等待远端历史。四个工作树并行输入模拟增量，连续切换 100 次，跨会话事件、错误授权和重复发送必须为零。超标时先采集追踪并定位耗时阶段。

### 待验证的决策

最早验证三个会改变设计的问题。第一，NSH 0.11.0 在发行应用中如何对多个任意位置的仓库持久授权。第二，当前 agy 是否为所用账号返回列表、加载和权限能力，Codex 是否需要实验开关才能提供目标交互。第三，根作用域创建的连接能否跨页面存活并在退出时可靠清理。任一验证失败都需记录实测版本、复现步骤、受影响的验收项和可行选择，再决定是否调整产品范围。
