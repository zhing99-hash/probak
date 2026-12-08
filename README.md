# Probak · AI 助手工作现场备份

当前为 **0.22.0 实验版**，提供 Windows 桌面入口与 CLI，支持流式备份、恢复、环境清单、有限 Codex 原生准备，以及工具恢复目录内的**项目文件轮换同步**。支持 WorkBuddy 5.12.3 和 DeepSeek Harness 0.2.2-rc.5 布局的实验性归档与新目录恢复。WorkBuddy 支持固定构建的官方只读索引/元数据检查、有限平面文本完整读取，以及独立候选的路径映射、预览和检查，仅 CLI。DSH 支持独立 v4 候选准备、cwd 映射、Host/传输/客户端读取、两进程本地模拟续聊，以及受控项目文本工具产生数据后的重新备份恢复检查；候选准备和四种检查已接入桌面“DSH 迁移”页。完整客户端导入、真实模型续聊及完整助手状态多机同步尚未实现。

源码按 [MIT 许可证](LICENSE) 发布，附带解析器保留其 [BSD-3-Clause 许可](third_party/README.md)。仓库只包含源码、合成夹具生成器与脱敏说明，不包含助手本体、用户备份、真实对话、登录配置或开发机器的原始日志。原生兼容测试需要自行提供受测版本的可信安装；文档中的历史验证记录不表示公开仓库附带这些软件或日志。发布范围与复核方式见 [开源说明](docs/开源说明.md)。

## Windows 桌面入口

在本机双击 `desktop/AssistantBackup.exe`。源码检出后如没有该文件，运行：

```powershell
.\scripts\build-desktop.cmd
```

窗口提供创建备份、助手归档（选择 WorkBuddy 或 DeepSeek Harness）、新目录恢复、DSH 迁移、项目轮换和只读环境检查。恢复、候选准备与轮换导入先预览，确认执行时重新核对包与目标。DSH 页可检查候选一致性、官方 Node 客户端读取、本地模拟续聊及受控项目文本再备份恢复，已有候选无需再次输入包密码。需要完整项目目录、Windows .NET Framework 4.5+ 和 Node.js 24.14+；目前没有独立安装包，也未打包 Node 运行时。详细步骤见 [桌面使用说明](docs/桌面使用说明.md)。

## 运行

需要 Node.js 24.14 或更新版本，无需运行 npm 安装。测试环境为 Node.js 24.22.3；使用内置 `node:sqlite`，项目附带固定版本的 TOML 解析器，许可证见 [第三方说明](third_party/README.md)。

```powershell
node src/cli.js scan --project "F:\path\to\project"
node src/cli.js scan --project "F:\path\to\project" --codex-home "C:\path\to\.codex"
node --test
```

## WorkBuddy / DeepSeek Harness 适配调查

```powershell
node src/cli.js adapter-probe
node src/cli.js adapter-probe --workbuddy-home "C:\path\to\.workbuddy" --dsh-home "C:\path\to\.dsh"
```

探测命令不需要项目或密码，仅统计约定候选目录的文件元数据，并在 Windows 读取安装版本和进程观察状态。不打开数据库、不读取配置或对话内容、不创建备份。未观察到进程也不代表已停止所有写入。实际归档入口与限制见 [WorkBuddy 归档说明](docs/WorkBuddy归档说明.md) 和 [DeepSeek Harness 归档说明](docs/DeepSeekHarness归档说明.md)，调查和后续验收见 [其他助手适配记录](docs/其他助手适配记录.md)。

WorkBuddy 已恢复后，0.20 可在私有临时副本上检查官方 SQLite 包装器和 JSONL 元数据提取器：

```powershell
node src/cli.js workbuddy-check --package "F:\backups\workbuddy.awbackup" --restored "F:\restored-workbuddy" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3"
```

仅准入受测固定字节的 5.12.3 构建、索引与本地 JSONL 一一关联的有限数据。核对只读索引、完整 JSONL 语法、元数据 cwd 及前后哈希；不运行会自动迁移或修复索引的数据库初始化，不代表完整历史语义或客户端导入通过。[范围与限制](docs/WorkBuddy归档说明.md)。

0.21 可进一步用官方 readSession 校验平面文本历史的全部记录，逐条比较用户/助手消息及标题；不会设置历史截断窗口，也不激活 Agent：

```powershell
node src/cli.js workbuddy-history-check --package "F:\backups\workbuddy.awbackup" --restored "F:\restored-workbuddy" --workbuddy-install "C:\Program Files\WorkBuddy\versions\5.12.3"
```

此检查包含上一步的索引与元数据校验；外置 CJS/ESM 源码和包清单依照固定 ASAR 内的 SHA-256 逐项核对。仅接受已验证的无分支、无压缩、无工具/附件依赖的文本记录，其他数据继续原样归档；没有启用客户端或真实模型。[具体准入](docs/WorkBuddy归档说明.md)。

0.22 可用 `workbuddy-prepare-plan` 预览独立候选，审阅后以 `workbuddy-prepare --expected-plan <planToken> --apply --quiescent` 创建新目录，再用 `workbuddy-prepared-check --home <候选> --workbuddy-install <安装目录>` 检查，无需包密码。已知索引/日志 cwd 与项目目录编码映射到恢复项目，正文和其他索引值保持；额外数据库表必须为空，未验证历史依赖仍拒绝，其他索引列仅原样保留。本阶段不把候选导入真实客户端。[完整步骤](docs/WorkBuddy归档说明.md)。

DSH 已恢复后可单独进行固定构建的模块读取校验：

```powershell
node src/cli.js dsh-check --package "F:\backups\dsh.awbackup" --restored "F:\restored-dsh" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

仅支持固定 0.2.2-rc.5 构建、独立 v4 当前会话，在临时副本读取消息及有限附件引用；不映射 cwd、不启动 Host 或模型，不代表已经可续聊。详细准入与合成证明命令见 [DSH 说明](docs/DeepSeekHarness归档说明.md)。

0.12 起可用 `dsh-prepare-plan` 预览独立候选及路径映射，审阅后通过 `dsh-prepare --expected-plan <planToken> --apply` 创建全新 DSH 候选目录，再用 `dsh-prepared-check` 检查；0.19 也可从桌面“DSH 迁移”页完成。候选关联恢复容器的项目，只包含当前 v4 日志和附件；完整原始代际保留在备份与普通恢复容器。限定 Windows 本地恢复项目，准备过程不启动客户端 Host 或模型。[完整步骤与边界](docs/DeepSeekHarness归档说明.md)。

0.13 可另行检查候选在受控 Host 服务组合中的列表、分页历史、非活跃状态、有效工作目录投影和当前会话历史：

```powershell
node src/cli.js dsh-host-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

它直接调用安装包的真实 Host 服务，仅在临时副本运行，不激活 Agent；未启动完整桌面/Web 应用，不代表已验证客户端侧栏或模型续聊。详见 [受控 Host 读取说明](docs/DeepSeekHarness归档说明.md)。

0.14 可另行启动短时 `127.0.0.1` 随机端口，通过真实 Connection/Gateway 的 HTTP 读取同样的数据，并检查 Cookie 准入、Origin、Peer 拒绝及结束后的端口关闭：

```powershell
node src/cli.js dsh-transport-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

登录材料仅在本次临时环境生成，不迁移真实账号。Peer 授权负例通过实际 Connection Fetch 运行。[完整步骤与边界](docs/DeepSeekHarness归档说明.md)。

0.15 可进一步检查真实 WebSocket 的被动会话快照、状态基线、投影就绪、多路取消，以及物理断开后的快照重建：

```powershell
node src/cli.js dsh-websocket-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

新命令包含前述 HTTP 检查，运行于临时副本，明确使用 `activate:false`。未写入新事件；实时增量连续性、官方浏览器客户端、完整客户端与模型续聊仍待验收。

0.16 可使用安装包自带的官方 Node Connection/Gateway 和七个生成式会话接口，再次检查列表、分页历史、状态、投影及被动流快照：

```powershell
node src/cli.js dsh-client-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

工具显式运行官方生成的输入与输出 schema；只挂载七个读取接口，不加载依赖浏览器的完整会话 UI。此命令不验证自动重连、增量续传或模型续聊。[用法与边界](docs/DeepSeekHarness归档说明.md)。

0.17 新增本地模拟续聊检查，两个独立原生进程分别恢复会话、接收一条合成新消息并保存模拟回复；第二个进程须读到第一个进程保存的对话：

```powershell
node src/cli.js dsh-resume-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

仅单会话、完整且无待处理输入、含受保护系统头的候选。它运行真实 Agent 循环和进程内模拟模型；不调用真实模型，拒绝工具执行。全部变更位于临时副本，临时项目只重建工作目录，原候选不写入。通过仅表示模拟续聊验证成功，`nativeResume` 仍为 `unverified`；真实项目工具、完整客户端及两机助手状态同步仍待验收。[完整步骤与边界](docs/DeepSeekHarness归档说明.md)。

0.18 可额外选一个项目内普通 UTF-8 文本文件（至多 64 KiB），用本地模拟模型驱动真实原生工具执行器，在临时副本完成读写，并将新产物与会话重新加密备份、恢复和原生回读：

```powershell
node src/cli.js dsh-project-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" --project-file "notes.txt"
```

只复制选定的数据文件，两个自定义探针工具的读写路径固定在临时项目内；第二进程读取上一轮产物再更新。检查结果提供摘要，临时验证包随本次清理。备份与恢复主流程仍使用 `backup`/`restore`。通用项目代码、Shell、技能/MCP、真实模型和完整助手状态轮换继续单独验收。[步骤与限制](docs/DeepSeekHarness归档说明.md)。

## 备份和恢复

先关闭项目目录的所有写入程序。备份目标的父目录须已存在，且位于项目与 Skills 目录之外。

```powershell
node src/cli.js backup --project "F:\projects\demo" --output "F:\backups\demo.awbackup" --quiescent
# 可选：追加 --skills "C:\Users\your-name\.codex\skills"
node src/cli.js inspect --package "F:\backups\demo.awbackup"
node src/cli.js restore-plan --package "F:\backups\demo.awbackup" --target "F:\restored-demo"
node src/cli.js restore --package "F:\backups\demo.awbackup" --target "F:\restored-demo" --apply
node src/cli.js verify --package "F:\backups\demo.awbackup" --target "F:\restored-demo"
```

密码在真实交互终端中隐藏输入，至少 12 字符；备份时输入两次。自动化使用 `--password-stdin`，从标准输入提供一行密码并结束输入，不要把密码写到命令参数或脚本中。

包使用 scrypt 与 AES-256-GCM，文件名、来源路径和内容均在加密部分。包格式仍为实验版本，尚未完成独立安全审计。输出文件系统需支持硬链接；已有包不会被替换。加密包落入网盘目录不代表已上传完成。

目标目录必须不存在，恢复布局如下：

```text
restored-demo/
  project/                 项目文件
  skills/                  可选技能文件；未自动安装
  codex/                   可选 Codex 文件归档与独立数据库快照；未原生导入
  MIGRATION.md             迁移说明和新机检查步骤
  MANIFEST.json            文件哈希、排除项和来源；不含文件内容
  .awbackup-restore.json    完成或未完成状态
```

恢复不会执行脚本或安装技能。失败会保留不完整目录，原目录不被覆盖；再次尝试时选择新目录。恢复后文件、路径和报告是明文，需要自行保护。`verify` 检查项目、技能和 Codex 归档文件是否与包一致，不验证原生助手会话或外部服务。

## 大文件与暂存空间

CLI 默认写入 `AWBKP002` 流式包，不再将全部文件编码为内存中的 base64 JSON。单文件格式上限 16 GiB、文件总量上限 64 GiB、文件与目录合计 100000、清单上限 16 MiB；这些是格式约束，不代表已完成最大规模性能验收。已在 48 MiB Node 堆限制下完成 105 MiB 文件的备份与恢复，并验证了大于 16 MiB 的 WAL 数据库。进程总内存还包括堆外缓冲区和密码派生内存。

为保证错误密码或篡改包不会被解析、导出，读取流式包时会先解密到用户临时目录，验证整个包的认证标签，再校验清单和每个文件。检查包和生成恢复预览也需要完整读取、解密及磁盘空间。

备份时需要源文件暂存副本、输出包，以及写入后校验使用的明文暂存；临时盘峰值约为已纳入文件总量的两倍，输出盘另需一份包的空间。导入时临时盘需要一份解密数据，目标盘另需恢复数据；同一磁盘上这些用量叠加。工具预检可用空间，但不预留空间，也无法防止其他程序并发占满磁盘。

正常完成或捕获到错误后会清理暂存目录；断电或强制结束可能留下明文。启动时会提示已发现的暂存目录，可执行以下命令检查，确认没有任务使用后再手动清理：

```powershell
node src/cli.js temp-status
```

暂存目录使用用户临时目录及继承权限，目录模式限制在支持的平台生效；当前未单独配置 Windows ACL，不承诺物理介质安全擦除。工具不会自动删除其他进程或中断任务的目录。

仍支持读取 `AWBKP001` 旧包；旧包继续采用原有 100 MiB 包、16 MiB 单文件、64 MiB 总量的读取限制。

## Codex 归档

明确指定 `--codex-home` 才会读取其内容，默认仅备份项目。先退出 Codex 及相关后台写入程序，再执行：

```powershell
node src/cli.js backup --project "F:\projects\demo" --codex-home "C:\Users\your-name\.codex" --output "F:\backups\codex.awbackup" --quiescent
node src/cli.js codex-report --package "F:\backups\codex.awbackup"
```

归档白名单包括 `sessions/`、`archived_sessions/`、`attachments/`、`skills/`、`session_index.jsonl`、`history.jsonl`、`AGENTS.md`，以及根目录中匹配 `state_数字.sqlite`、`thread_history_数字.sqlite`、`memories_数字.sqlite` 的数据库。配置、认证文件、日志及其他目录不纳入，输出列明排除项；并不覆盖整个助手环境。

选定数据库使用 SQLite 在线备份 API 整合已提交的 WAL 数据，生成独立文件并检查完整性；不直接复制 WAL/SHM。未配对的副文件只列为排除项，不能替代数据库快照。该能力不提供多份数据库与会话文件之间的全局事务一致性；仍需用户停止写入。

`codex-report` 仅统计包内 JSONL 可读性和数据库快照数量，不输出正文，不证明助手能继续会话。流式包中的 JSONL 单行检查上限为 4 MiB，超长行计入 `oversizedLines`，原始数据仍完整归档，不截断。数据库与对话按原样归档，可能包含敏感信息。原始恢复的 `codex/` 不改写路径或账号关联；不要直接覆盖当前助手目录。

流式格式已移除旧的 16 MiB 限制，并通过大文件与合成数据库测试；尚未对正在运行的真实 Codex 数据执行全量归档。详见 [兼容性记录](docs/兼容性记录.md)。

## Codex 原生准备（有限实验能力）

先完成普通恢复。以下命令会校验恢复内容，再将选定会话准备到另一个全新的 Codex 目录，映射项目路径；不会改动原始包、原始恢复文件或当前助手环境。

```powershell
node src/cli.js codex-prepare-plan --package "F:\backups\codex.awbackup" --restored "F:\restored-demo" --target "F:\codex-native-demo" --session "会话UUID"
node src/cli.js codex-prepare --package "F:\backups\codex.awbackup" --restored "F:\restored-demo" --target "F:\codex-native-demo" --session "会话UUID" --apply
node src/cli.js codex-check --home "F:\codex-native-demo" --session "会话UUID"
```

UUID 可从 `inspect` 中的 rollout 文件名识别。若 `codex` 不在 PATH，可追加 `--codex-bin "Codex可执行文件路径"`。

目前只准入 CLI `0.171.0-alpha.13.2`，且源会话 `cli_version` 必须匹配；只准备单个未归档、未压缩、独立 legacy cli/vscode 会话。拒绝分页、分支、账户绑定、额外工作区、未知格式以及大于 8 MiB 的 JSONL 单行。实际原生往返测试使用合成 cli 会话，不代表全部真实 cli/vscode 历史均已兼容。

新目录使用离线检查配置，不复制认证、原配置、索引库、Skills、MCP 或外部附件。`codex-check` 只启动该独立目录的 App Server，并检查返回的会话 ID 和工作目录；不发起模型请求、不验证全部历史消息。配置或准备后的会话被修改时，检查会拒绝运行。该命令不是登录或启用真实模型的入口。

受控测试已让真实 Codex 进程在本机模拟模型服务上完成新一轮对话，并确认模型请求带有历史消息。真实账号、云端模型续接和桌面侧栏显示仍未验收。具体边界见 [Codex 原生准备说明](docs/Codex原生准备.md)。

## Skills、MCP 与新电脑环境检查

新备份会将环境清单放入加密包，恢复时写入 `MIGRATION.md` 和 `MANIFEST.json`。清单识别技能候选及其文件树哈希、受支持的 MCP 声明、项目根目录中的 Node/Python 版本要求。

```powershell
node src/cli.js environment-report --package "F:\backups\codex.awbackup"
node src/cli.js environment-check --package "F:\backups\codex.awbackup" --target-skills "C:\Users\your-name\.codex\skills"
```

使用 `--codex-home` 备份时，会只读解析该根目录的 `config.toml` 来提取 MCP 清单；原配置文件仍不纳入。也可在 backup 命令中追加 `--mcp-config "F:\config\mcp.toml"` 或 JSON 路径，明确选择额外清单来源；这个参数不备份该源文件。项目根的 `.mcp.json`、`mcp.json` 和依赖描述从已纳入的文件副本解析。

清单只记录服务名、类型、已知启动器、环境变量名与配置缺项。URL、命令参数、请求头值、环境变量值不会写入清单或迁移说明；因此它不能独立重建完整 MCP 配置。项目内配置文件仍可能随项目原样备份，恢复后也可能含凭据，需要自行保护。

目标检查对显式技能目录进行备份范围内的文件树比较，仅检查 PATH 中的候选文件及当前进程变量是否存在；不执行命令、不安装技能、不连接 MCP、不比较版本范围，也不认定变量存在就完成授权。未指定目标技能目录时显示“未核验”，不会假定已安装。

恢复后可将 `MIGRATION.md` 交给目标电脑上的助手，逐项检查并人工补齐配置。当前不自动执行文档建议。旧包没有环境清单时明确提示重新备份，不访问其中记录的原电脑路径。详见 [环境清单说明](docs/环境清单说明.md)。

## 项目文件 A→B→A 轮换

两台电脑先用同一个初始备份包分别恢复到本机的新目录，再分别初始化基线。日常只在当前电脑的 `project/` 中工作；停止写入后导出，把成功生成的加密包交给另一台电脑。

```powershell
# 每台电脑分别执行一次；使用同一个初始包，目录必须不存在
node src/cli.js restore --package "F:\backups\initial.awbackup" --target "F:\worksite" --apply
node src/cli.js sync-init --package "F:\backups\initial.awbackup" --workspace "F:\worksite" --quiescent

# A 工作结束后导出；输出位置需在 project/ 之外
node src/cli.js sync-export --workspace "F:\worksite" --output "F:\backups\daytime.awbackup" --quiescent

# 将包完整复制到 B，先预览，再导入；有删除时需另外确认
node src/cli.js sync-plan --package "F:\backups\daytime.awbackup" --workspace "F:\worksite"
node src/cli.js sync-import --package "F:\backups\daytime.awbackup" --workspace "F:\worksite" --apply --quiescent --allow-delete
node src/cli.js sync-status --workspace "F:\worksite"
```

B 工作结束后同样 sync-export，A 再预览、导入。普通文件的新增、修改和删除会交接；`.env`、依赖缓存等默认排除项保持本机原样。两端都修改、基线分叉、不同同步组或旧包都会停止应用，当前版本不做自动合并。

**此功能不交接 Codex 会话、Skills 数据集、MCP 全局配置或助手索引。** 即使最初的包包含这些数据，sync-export 也只导出 `project/`；它们仍保留在原始归档中。项目内的技能与配置文件会作为普通文件参与，但不代表已安装或授权。`MANIFEST.json` 与普通恢复状态保留初始恢复记录，当前同步基线由独立状态文件维护，日常用 sync-status 检查。

导入保留事务副本和日志。需要撤销最近一次成功导入，或处理已退出进程留下的中断任务时：

```powershell
node src/cli.js sync-rollback --workspace "F:\worksite" --run "任务UUID" --apply --quiescent
node src/cli.js sync-recover --workspace "F:\worksite" --run "任务UUID" --apply --quiescent
```

有后续修改时拒绝成功导入的回滚；中断恢复遇到额外文件变化也会停止，保留副本。日志缺失、元数据损坏或 PID 仍存在时不会强制接管。只将不可变加密包放到网盘传输，不把运行工作目录、状态文件或互斥数据库当作网盘同步对象。详细边界见 [项目轮换说明](docs/项目轮换说明.md)。

## 当前边界

- 不提供压缩、断点续传或增量包；项目轮换使用完整项目包，大目录检查需要多次磁盘读写。
- `--quiescent` 是用户停止写入的确认，工具没有进程检测；双遍校验不能替代文件系统一致性快照。
- 项目中的任意数据库、事务日志及外部 Git worktree 引用仍会停止备份。只支持 Codex 根目录白名单数据库的一致性归档，不是通用数据库迁移。
- 默认不跟随链接，排除常见依赖目录和部分可能包含凭据的文件；Git 内部引用不按这些名字过滤，以免丢失分支数据。输出列出排除项；Git 历史、配置及其他文件仍可能含密钥，排除规则不保证发现全部秘密。
- 项目、独立 Skills 与 Codex 根目录不能重叠。若技能位于项目内，则随项目备份；Codex 全局技能随 Codex 归档，不再单独指定其子目录。
- 不保留 ACL、时间戳、可执行位或链接。需要这些元数据时，当前版本不满足完整迁移要求。
- 迁移说明由扫描及有限配置解析生成，尚未调用 AI；未完整发现外部依赖、插件、MCP 服务本体或所有助手设置。项目内配置文件可能包含密钥，请妥善保管包及恢复目录。

CLI 输出为 JSON，可能包含本机路径和文件名；避免公开分享。

Codex 候选位置只是初步清单；原生能力限于上述受测版本和合成会话，不代表完整覆盖率。SQLite 一致性已通过隔离 WAL 样本验证，不代表跨库全局一致。项目外文件、Git 子模块/LFS、MCP 依赖与云端数据也未完整检测。`config.toml` 仅列出文件元数据，其内容可能含敏感配置。

原型采用 Node.js；运行环境需要能访问工作区及其父目录。完整开发目标见 [开发说明书](docs/开发说明书.md)，当前实现与目标差异见 [开发进度](docs/开发进度.md)。
