# WorkBuddy 白名单归档与隔离恢复

实现版机：0.22.0。调查布局：WorkBuddy 5.12.3。支持实验性加密归档、新目录恢复、测测固定构建的只读索引与 JSONL 元数据检查、有限平面文机完整读取，以及独立候选的路径映射、预览和检查。尚未支持将归档装入真实 WorkBuddy 并续聊。

## 使用入口

桌面双击 `desktop/AssistantBackup.exe`，在 0.10 起的“助手归档”页选择 WorkBuddy（0.9 为“WorkBuddy 归档”独立页）。选择一个项目、WorkBuddy 数据目录、全新的包路径；核对源版机后填写 `5.12.3`，输入两次密码。正常退出所选目录的写入程序并勾选确认后归档。窗口不会自动终止 WorkBuddy，也不自动读取其配置位置。

CLI 示例：

```powershell
node src/cli.js backup --project "F:\projects\demo" --workbuddy-home "C:\Users\your-name\.workbuddy" --workbuddy-version 5.12.3 --output "F:\backups\workbuddy.awbackup" --quiescent
node src/cli.js workbuddy-report --package "F:\backups\workbuddy.awbackup"
node src/cli.js restore-plan --package "F:\backups\workbuddy.awbackup" --target "F:\restored-workbuddy"
node src/cli.js restore --package "F:\backups\workbuddy.awbackup" --target "F:\restored-workbuddy" --apply
node src/cli.js verify --package "F:\backups\workbuddy.awbackup" --target "F:\restored-workbuddy"
```

密码默认隐藏输入，自动化可用既有 `--password-stdin`。包路径不能已存在，其父目录需存在并支持硬链接发布；目标必须是全新目录。源项目、技能、Codex 与 WorkBuddy 根目录不能重叠。普通恢复页可直接预览并恢复这种包；环境页可查看 WorkBuddy 归档报告或执行技能只读检查。

`--workbuddy-version` 是用户声明，不是从数据库推断或自动证明的版机。其他值和缺失声明均拒绝；最低索引结构不符也拒绝发布包。当前包格式为 AWBKP002/v3，旧工具会拒绝新增的 workbuddy 数据集，导入电脑应使用 0.9.0 或支持该数据集的后续版机。

## 归档范围

- 用户显式选择的一个项目：保留纳入的 Git、未提交及未跟踪文件，遵循原有排除规则。
- WorkBuddy 根索引 `workbuddy.db`：通过 SQLite 在线备份 API 合并已提交 WAL，生成独立数据库，转为 DELETE 日志模式并执行 quick_check。WAL/SHM 不作为文件复制。
- 白名单目录（存在才纳入）：`projects`、`sessions`、`workspace`、`skills`、`memory`、`attachments`、`blobs`、`file-history`、`media-index`、`artifact-index`、`file-tree-manifests`、`unified-asset`。

其他根条目均列为排除，包括 settings.json、keyblob、app、插件、日志以及未适配 storage。通用凭据、缓存及链接排除规则在白名单内部继续生效。纳入目录中发现额外数据库、事务日志、SQLite 内容或 Git worktree 外部引用时停止，不把不测支持的数据当普通文件复制。

上述范围不是 WorkBuddy 全部数据。外部 cwd 所指项目须显式选择；额外项目、云端、浏览器登录态、连接器服务、未下载对象及其他外部数据并不自动纳入。文件名过滤不能识别全部秘密，原始对话、项目、索引与技能仍可能包含敏感信息，由加密包保护。

## 索引结构与账号边界

机轮结构依据为机机 WorkBuddy 5.12.3 安装程序包中的 `main/storage.js` 与 `main/main-bootstrap.js`，只阅读程序静态代码，没有打开真实用户数据库。代码确认了 sessions、workspaces、自动化与同步记录等表以及 projects 下的会话文件位置；不复制该程序的实现代码进入产品。

归档时仅对新生成的暂存数据库执行结构检查：sessions 必须含 id、cwd、user_id、created_at、updated_at；workspaces 必须含 path、last_opened_at。结构检查最多 1024 个对象、2 MiB 结构元数据。清单保存 schema SHA-256、表数及未识别表数，不输出会话行、标题或账号值。未知表随完整索引原样保留，并不解释其内容；最低结构通过不等于原生兼容。

索引中的账号标识、原 cwd、历史删除状态、自动化定义及其他记录均不改写。它可能包含多个账号或自动化设置。恢复过程只创建文件，不运行自动化或启用服务；不能直接把此索引替换到当前助手环境中。后续原生准备须另行验证账号、路径、关联数据及自动化状态，并具备可审阅的恢复与回滚方案。

## 恢复、技能与环境

恢复容器含 `project/`、`workbuddy/`、可选其他数据集、`MANIFEST.json`、`MIGRATION.md` 和恢复状态。完成后逐文件校验；中断或失败保留 incomplete 状态，不能当作完整恢复。

WorkBuddy `skills/` 内的 SKILL.md 进入环境清单，保存纳入文件树哈希。`environment-check --target-skills "F:\restored-workbuddy\workbuddy\skills"` 可核对对应技能内容，但不安装技能或验证助手识别。WorkBuddy settings.json 与插件 MCP 格式尚未适配，不读取这些配置；可以通过通用 `--mcp-config` 显式选择测支持的根级 JSON/TOML 声明，仅提取去值后的清单。迁移文档会说明缺口。

项目文件轮换仍仅处理恢复容器中的 project/。即使初始包包含 WorkBuddy，后续 sync-export 不会携带 workbuddy/；不代表对话、索引、全局技能或 MCP 状态已在两机同步。

## 一致性与验证状态

0.20 的新增只读校验见下一节；下述 0.9 归档验证记录不等同于完整客户端导入。

归档依赖用户正常停止所选目录写入并显式确认。逐文件二次哈希、目录变更和主库/非空 WAL 元数据检查可检测部分变化，但不是进程检测或跨数据库全局事务快照。SQLite 只读打开已关闭的 WAL 模式索引也可能创建零字节 WAL 与 SHM；零字节 WAL 无帧，签名按缺失处理，避免把 SQLite 自身的副文件创建误报为内容变化；非空 WAL 仍严格检测。源主库和 WAL 数据不由机工具改写或 checkpoint，SHM 及目录元数据可能按 SQLite 机制变化。主库、WAL 与现存 SHM 必须是普通文件，拒绝已观察到的链接。暂存与异常清理沿用 [开发进度](开发进度.md) 中说明的明文空间与残留边界。

自动测试使用合成索引、会话、项目产物和附件，验证已提交 WAL 在新目录中可独立读取、源主库/WAL 字节未改写、恢复哈希一致、排除项、技能检查、版机/结构门禁、协议清单拒绝、共享内存链接防护以及 CLI/桌面服务往返。真实账号、机机业务数据库、WorkBuddy 客户端原生加载与两台电脑往返尚未验收。

最终完整回归：87 项中 80 通过、0 失败、7 因旧版 Codex 缺失跳过，8 项 WorkBuddy 专项全部通过。原生窗口也已实际完成合成数据的首次归档、预览、确认和新目录恢复，恢复状态 complete、项目产物 SHA-256 一致。此次没有读取真实用户数据库或将数据导入当前 WorkBuddy 环境。

## 同版官方模块只读校验（0.20）

先按前述普通流程完成加密备份和全新目录恢复，再执行：

```powershell
node src/cli.js workbuddy-check --package "F:\backups\workbuddy.awbackup" --restored "F:\restored-workbuddy" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3"
```

需要完整恢复容器、包密码及显式可信安装目录。机入口仅 CLI，尚无 WorkBuddy 检查按钮。包格式仍为 AWBKP002/v3；0.9 起的归档可供新检查器使用，旧核心拒绝未知命令，不改变旧归档或放宽版机。

固定安装门禁先有界读取 ASAR 清单，核对 @genie/workbuddy-desktop / 5.12.3，再核对测测字节：app.asar SHA-256 为 `8c2d0f605073d1c3bff211cb5df86cbbd257f0954f81ac6665f5c60f49c4301e`，WorkBuddy-app.exe 为 `4596b1af23c30a8c86c9b1bd7175bc4653326f7fe5a48965a2baa37cc2883d9d`。相同版机号但字节不同也拒绝；这是版机门禁和变化检测，不是软件签名认证。

检查先认证整包并全量校验恢复容器，再复制所有纳入的 WorkBuddy 文件到机次私有临时目录。完整 JSONL 以严格 UTF-8、完整换行和对象行检查语法，不忽略坏尾部。索引只读查询 sessions/workspaces 的所有列并生成摘要；每个机地索引会话必须恰有一个同名 JSONL，反向也须完全关联。存在 transport 列时仅接测 local。未知表仍按原样归档，不查询或执行其内容。

独立进程使用安装包自带的 Electron Node 和 main/sqlite.js、main/storage.js。官方 SQLite 包装器以 readonly 打开副机，数据库预检须通过，再调用未初始化数据库服务的 extractSessionInfoFromJsonl。所有日志的官方 cwd 必须与索引精确一致；官方与工具只读索引的摘要须相同。结束后复核副机条目、文件字节、安装指纹和完整原恢复容器。没有读取真实用户助手目录或旧 cwd 所指文件。

没有调用 initialize、openDatabase、迁移、重建、修复或会话仓库激活。静态调查确认正常初始化会执行迁移、MRU 回填，错误时还可能恢复或重建，故不将其作为当前只读校验入口。自动化定义和账号标识继续保留原样，不运行或改写。

进程环境只保留必要 Windows 路径，用户目录、配置和缓存指向私有位置，剥离凭据、代理及 Node 注入变量。加载器只允许 Node 内置模块和测测 ASAR main 中的打包模块，拒绝 unpacked/外部代码；JavaScript 钩子拒绝网络、子进程和 Worker，任一尝试都使检查失败。它们不是操作系统沙箱，也不把安装指纹当作来源真实性证明。

当前上限：WorkBuddy 副机 128 MiB、10000 条目；索引 32 MiB；单个 JSONL 16 MiB、总 JSONL 64 MiB、100 个会话、100000 记录；索引 sessions/workspaces 总计 10000 行、规范化摘要输入 16 MiB。单行沿用 8 MiB 上限，独立进程堆 256 MiB、30 秒、请求 256 KiB、输出 1 MiB。未做最大规模性能验收。

成功状态为 workbuddy-native-read-passed，reader=installed-sqlite-and-jsonl-metadata、initialization=not-run、nativeResume=unverified。报告只有数量、摘要与范围，没有对话正文、标题或账号值。官方元数据函数只采样首部 64 KiB 中前 30 行，并在特定情况下扫描尾部 32 KiB；它不是完整历史重放。完整 JSONL 语法通过也不证明事件语义、附件闭包、账号可用、路径已迁移或客户端能续聊。

可重复合成证明：

```powershell
node scripts/prove-workbuddy-roundtrip.js
```

可用 AWB_WORKBUDDY_INSTALL 指定同一测测构建的其他安装位置。证明只生成合成索引、消息、项目产物和附件，完成加密备份、恢复及官方只读校验，核对已知 cwd、标题和时间元数据摘要，结束清理机次临时数据。真实账号/客户端、完整历史语义、原生候选准备、cwd 转换和两机助手状态同步仍待独立验收。

0.20 验证：WorkBuddy 原生/归档、备份恢复、流式包与桌面服务相关回归 42 项全过，0 失败、0 跳过，其中新增原生专项 6 项实际运行；约 63 秒。独立合成证明同时通过，1 会话、1 工作区、1 JSONL/3 记录，元数据摘要匹配，禁止操作尝试数 0，未初始化数据库。桌面重新编译通过，新检查仍仅 CLI，没有机轮新增窗口或全量 DSH 专项验收。日志 `.lab/verification-0.20-related.log`、`.lab/workbuddy-native-proof.log`、`.lab/desktop-build-0.20.log`。

## 官方完整文机历史读取（0.21）

```powershell
node src/cli.js workbuddy-history-check --package "F:\backups\workbuddy.awbackup" --restored "F:\restored-workbuddy" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3"
```

机入口仍仅 CLI。先完成 0.20 的包认证、完整恢复校验、官方只读索引/元数据和关联检查，再在同一个私有副机中运行安装包的官方 cli/server.cjs → readSession。显式使用已归档 projectKey、原 cwd 和 includeSubagents=false，不传 maxHistoryBytes；逐条深比较官方结果和全部原日志，记录顺序、内容及数量均须相同。返回窗口、目标、子会话或额外状态字段也不接测，不把仅有数量一致当作历史完整证据。

首批仅准入 projects/<项目标识>/<会话标识>.jsonl：无分支、无压缩和无外部依赖的平面文机记录。message 只允许 type、role、cwd、timestamp、content、可选 id，role 为 user/assistant，时间为非负有限数；cwd 如存在须与索引一致，id 如存在须非空且不重复。content 为非空文机或只含 type/text 的 input_text、output_text 块。custom-title 只允许 type、timestamp、customTitle。每个会话至少含一条用户和助手消息。其他类型/字段、工具、图片/附件、session-meta、分支与压缩状态均拒绝机检查，不会修改日志来强行放行；原归档及 0.20 的较小检查范围保持。

固定 ASAR 不包含这些外置模块的实际字节，因此额外依照其已门禁清单中的 SHA-256 核对 app.asar.unpacked/node_modules。同步加载钩子同时覆盖 CJS、ESM 和嵌套依赖，校验真正交给运行时的源码及相关 package.json；拒绝清单外路径、URL 参数、链接、未知源码格式、原生扩展和摘要不符。执行结束，子进程及父进程分别重新核对所用文件，原 ASAR/EXE 仍按旧规则复核。源码不被转换、复制进产品或打补丁；Electron 对普通 JS 的原生格式判定保持。

外置代码额外限制为每文件 32 MiB、累计 128 MiB、1000 个使用文件；ASAR 头 16 MiB、目录深度 32、节点 100000。会话、记录和进程预算沿用 0.20。没有加载模型或调用会话创建/运行接口，官方 hasAgentWork 必须为 false；网络与进程拒绝钩子同步到 Node ESM 内置导出。校验成功后刷新标准输出并结束机次工作进程。所有副机和原恢复容器继续按条目、类型和字节复核。

成功状态 workbuddy-history-read-passed，reader=installed-server-readSession；报告含完整记录/消息/标题数、历史摘要、外置代码复核数量/字节和未激活 Agent 结论，不含正文、标题、账号、密码或内部依赖列表。nativeResume 保持 unverified：完整读取仅针对上述准入的文机子集，仍不证明其他历史语义、工具与附件闭包、账号授权、cwd 转换、客户端、模型续聊或完整助手状态同步。加载钩子和指纹不是操作系统沙箱或软件来源签名。

可重复证明：

```powershell
node scripts/prove-workbuddy-history.js
```

默认生成 40 轮用户/助手消息和 1 条标题，共 81 条记录，超过旧元数据采样范围。加密备份、恢复后，仅移动机次自建的合成源项目，使原 cwd 路径不存在；官方读取仍须逐条匹配。没有移动用户项目。外置源码按 ASAR 内摘要复核，原始包、恢复项目及会话保持。日志 `.lab/workbuddy-history-proof.log`。

0.21 验证：新增 7 项及 WorkBuddy 原生/归档、备份恢复、流式包和桌面服务相关回归共 49 项全过，0 失败、0 跳过，约 85 秒。40 轮/81 记录完整比较通过，旧项目路径不可用；123 个代码和包清单文件、26284362 字节复核通过，无 Agent 活动或禁止操作尝试。桌面编译通过，仍无 WorkBuddy 检查窗口；没有机轮完整 DSH 专项、真实账号/业务数据或真实两机验收。证据 `.lab/verification-0.21-related.log`、`.lab/workbuddy-history-proof.log`、`.lab/desktop-build-0.21.log`。

## 独立候选准备与路径映射（0.22）

在普通恢复完成后，预览一个尚不存在的独立目标。需要机地 Windows 盘符的恢复容器和目标；恢复项目为容器中的 project/，候选会关联它，不再复制项目。

```powershell
node src/cli.js workbuddy-prepare-plan --package "F:\backups\workbuddy.awbackup" --restored "F:\restored-workbuddy" --target "F:\workbuddy-candidate" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3"
# 审阅 mappings、projectKeys、目标与统计，复制返回的 planToken
node src/cli.js workbuddy-prepare --package "F:\backups\workbuddy.awbackup" --restored "F:\restored-workbuddy" --target "F:\workbuddy-candidate" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3" --expected-plan "<planToken>" --apply --quiescent
node src/cli.js workbuddy-prepared-check --home "F:\workbuddy-candidate" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3"
```

仅 CLI；准备操作密码沿用隐藏输入或 --password-stdin，已有候选检查无需包或密码。执行前停止恢复项目与所选目录的写入，再给出 --quiescent。计划标识绑定已认证快照、目标、恢复项目、映射、安装指纹和全部候选文件；执行重算比较。参数或文件变化须重新预览。原始包和普通恢复容器继续保持原样，候选不覆盖、接管或合并当前助手目录。

准入沿用 0.21 的平面文机历史，还要求索引只有普通表/索引、无视图/触发器/生成列；sessions/workspaces 以外的所有非内部表均为空，虚拟表拒绝。自动化、云会话、技能索引或未知表存在记录时也拒绝机阶段，不删除记录来强行放行。归档及原只读检查仍能保留其原范围。所有会话 cwd、工作区 path 必须位于机包显式选择的源项目内；映射目标目录须已在恢复项目内存在，且根及祖先不能含链接。额外未关联的 projects 子目录、目标路径或编码碰撞也拒绝。最多 1000 个不同路径映射，其他预算沿用前述检查。

转换只在私有暂存副机进行。一个 SQLite 事务更新 sessions.cwd 和 workspaces.path；检查完整行值、schema 和外键后提交，其他索引字段（包括账号、标题和原时间值）保持。日志仅改写 message 的已知 cwd，按 JSON 值保持正文、标题、ID 等其他数据；新日志的空白/换行可规范化为 LF，原始字节仍在包和普通恢复容器。projects 下对应目录按官方 cwd 编码改名，纳入的其余产物、附件字节和技能文件原样复制；这些数据没有被启用或运行。

其他索引列原样保留，不解释其中的账号、项目或额外路径关联，也不证明它们在真实客户端可用。当前候选是可审阅、可回读的派生数据，完整客户端启动及配置关联仍需独立验证。

候选先通过独立进程的官方索引/元数据回读，再用 readSession 的默认 cwd 查找（不传 projectKey）完整核对映射后的历史，确认目录编码可被实际模块找到。长中文路径按测测版机的 UTF-8 截断/摘要编码处理，便携文件名限制仍适用。已知源外路径与依赖不会被全局替换，工具层只把归档源路径作字符串比较，不探测旧目录。

发布时独占创建新目录，先写 .awbackup-workbuddy-native.json 的 incomplete 状态，复制并全量核对后原子切换 complete。失败保留现场，不自动删除或接管；重试请选新目录。check 命令只读该状态和候选，复制到机次临时目录后再次进行官方默认 cwd 回读，复核原候选和关联项目路径。候选被写入、添加文件、状态不完整、移动到别处、关联项目消失或路径变成链接时拒绝；保留原恢复容器中的 project/。状态文件是机地一致性记录，没有签名，不证明数据来源真实性。

成功准备状态 workbuddy-native-prepared，成功检查状态 workbuddy-prepared-read-passed，projectSelection=native-cwd。这不代表 WorkBuddy 启动迁移、账号授权、客户端导入或真实模型续聊通过，nativeResume 仍为 unverified。不要把候选覆盖到正在使用的 .workbuddy，也不要把检查通过当作完整助手状态双机轮换已完成。

合成证明：

```powershell
node scripts/prove-workbuddy-prepare.js
```

证明使用可准备的合成空额外表索引，旧源项目路径已不存在，走通预览、计划绑定、创建和无密码检查；正文中的旧路径文字仍保持。专项还验证长中文子目录的官方默认查找，以及非空额外表、额外项目、源外 cwd、目录连接和编码冲突拒绝。没有删除真实用户表记录或读取真实业务数据库。

0.22 验证：新增 7 项与既有 WorkBuddy 读取/归档、备份恢复、流式包和桌面服务共 56 项相关回归全部通过，0 失败、0 跳过，约 242 秒；桌面编译通过。普通合成样机为 3 条记录、1 个路径映射、3 处字段更新；长中文子目录为 2 个路径映射、4 处字段更新，均由官方默认 cwd 查找回读。既有窗口证据保持原版机范围，机轮未新增 WorkBuddy 窗口、完整 DSH 专项或真实两机验收。日志 `.lab/verification-0.22-related.log`、`.lab/workbuddy-prepare-focused.log`、`.lab/workbuddy-prepare-proof.log`、`.lab/desktop-build-0.22.log`。
