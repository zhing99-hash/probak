# DeepSeek Harness 会话与本地附件归档

实现版本：0.19.0。调查布局：DeepSeek Harness `0.2.2-rc.5`。支持实验性加密归档、新目录恢复、独立 v4 模块读取、候选准备及 cwd 映射、Host/传输/客户端读取、两进程本地模拟续聊，以及受控项目文本读写后的重新备份恢复检查。候选准备和四种检查已接入桌面“DSH 迁移”页，见 [桌面步骤](桌面使用说明.md)。完整客户端原生加载或真实模型续聊仍未验证。

## 入口与版本

保留完整项目目录，双击 `desktop/AssistantBackup.exe`，打开“助手归档”，选择 DeepSeek Harness。选择一个项目、DSH 数据目录及全新的输出包路径，核对源版本后填写 `0.2.2-rc.5`，输入两次密码。正常停止所选目录的所有写入并确认后创建归档。

切换助手类型会清空助手目录、版本、输出路径、密码和停止写入确认，保留项目选择，防止沿用另一款助手的表单。原有 WorkBuddy 入口也移到这一页，通过助手类型选择；恢复继续使用“恢复到新目录”。环境页提供 DSH 归档报告。

桌面 DSH 归档使用独立的 dsh-backup 操作名并要求助手目录，旧核心会拒绝未知操作，避免忽略新字段后只打包项目。更新时仍应保留同版完整目录，不要只复制 EXE。

CLI 示例：

```powershell
node src/cli.js backup --project "F:\projects\demo" --dsh-home "C:\Users\your-name\.dsh" --dsh-version 0.2.2-rc.5 --output "F:\backups\dsh.awbackup" --quiescent
node src/cli.js dsh-report --package "F:\backups\dsh.awbackup"
node src/cli.js restore-plan --package "F:\backups\dsh.awbackup" --target "F:\restored-dsh"
node src/cli.js restore --package "F:\backups\dsh.awbackup" --target "F:\restored-dsh" --apply
node src/cli.js verify --package "F:\backups\dsh.awbackup" --target "F:\restored-dsh"
```

版本参数是用户声明，不是自动核验源安装。缺失或其他版本声明会拒绝。数据目录需要显式选择，不自动读取 DSH_HOME、profile 或插件配置来追踪数据。归档仅走流式入口 AWBKP002/v3；含 v4 文件的包需要工具 0.11.0 或后续兼容版本。0.10.0 只准入到 v3，会拒绝 v4 文件；更早工具会拒绝 dsh 数据集。

## 范围

一个包可以包含显式选择的项目、可选独立 Skills、Codex、WorkBuddy 及 DSH，共五个数据集；各根目录不得重叠。DSH 范围固定如下：

| 位置 | 行为 |
| --- | --- |
| `sessions/<项目段>/<会话段>/session.jsonl` | v0 原始文件，按字节保留 |
| 同目录 `session.v1.jsonl` 至 `session.v4.jsonl` | 各代原始文件全部保留 |
| 上述规范文件名追加 `.zstd` | 压缩字节全部保留，不解压或重压缩 |
| `attachments/v1/objects/<前缀>/<SHA-256>` | 本地图像对象字节，校验路径摘要 |
| `attachments/v1/file-objects/<前缀>/<SHA-256>` | 通用文件对象字节，校验路径摘要 |
| `attachments/v1/files/<前缀>/<SHA-256>/<文件名>` | 文件名别名字节，校验路径摘要 |

前缀必须是摘要前两个小写十六进制字符，摘要为 64 个小写十六进制字符。每个对象及别名的实际 SHA-256 必须和路径一致，损坏会停止发布包。恢复保持路径和字节，但不保留硬链接关系；多份别名会占用多份空间。

只接受固定的项目/会话目录层级及规范文件名。`session.lock`、临时文件、`session.v0.jsonl`、前导零、大小写不符和其他非规范文件会列为排除项。发现规范的 v5 或更高日志、附件 v2 或更高版本时拒绝，防止把新布局误认为已兼容。至少需要一个规范会话文件；归档时未解码正文，规范名称不证明文件或会话有效。

DSH 会话目录段属于协议标识，即使名为 node_modules 或 .env，也不按通用缓存/凭据规则误排。内容寻址附件可能是名为 .env、.git、数据库或证书的用户上传文件，符合精确对象路径且摘要一致时原样纳入。它们是助手附件数据，不能按同名运行配置或活跃项目数据库处理。普通项目中的未适配数据库与 Git worktree 拒绝规则保持不变。原始对话、附件和项目都可能包含秘密，由加密包保护；不能据此声称包中没有凭据。

## 未覆盖的数据与说明文档

DSH 根目录下 profiles、storages、凭据、身份、缓存、插件及其他根条目不读取内容，列为排除。自定义 session root、远程 Host、其他持久化后端、其他附件 home、云端对象，以及会话 cwd 指向的额外项目均不自动纳入。显式选择的一个项目按原有规则归档；其他项目需要分别处理。

可以使用通用 `--skills` 选择独立技能根，使用 `--mcp-config` 选择受支持的 JSON/TOML 根级声明，只提取去值后的清单。项目内受支持的 Skills/MCP 位置也继续进入环境清单。DSH profile/YAML、插件与模型配置未适配；恢复后的 MIGRATION.md 会标明这些缺口。说明不会安装技能、启用插件、连接 MCP、重新授权或执行配置命令。

## 恢复及能力边界

恢复容器包含 `project/`、`dsh/`、可选其他数据集、MANIFEST.json、MIGRATION.md 和恢复状态。普通恢复先认证整个加密包与文件哈希，再创建全新目录；窗口预览与执行绑定包、目标和计划，成功后再次检查所有纳入文件。

归档保存所有纳入的历史代际，不只选择最高版本，不改写 cwd、会话 ID、父子/继承关系、账号或日志。文件数、代际数和压缩文件数仅表示候选文件统计；归档本身不验证解码、事件语义、继承依赖、附件引用闭包或原生客户端行为。损坏或空日志也不能因被归档就标为可续聊。DSH 归档报告固定标记 nativeResume 为 unverified。

不要将恢复的 dsh/ 直接覆盖当前 DSH_HOME。0.12 提供下述全新目录的候选准备，Host、配置启用、外部路径及依赖仍待后续验证。现有项目轮换仍只同步 project/ 普通文件，sync-export 不会携带 dsh/、助手配置或运行状态。

## 同版模块读取校验（0.11）

```powershell
node src/cli.js dsh-check --package "F:\backups\dsh.awbackup" --restored "F:\restored-dsh" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

该入口目前仅有 CLI。先认证整个加密包并校验完整恢复容器，再把 dsh 数据复制到工具自己的临时目录；原生模块只接触副本，不读取真实 DSH_HOME、profile、凭据或工作目录。执行的是用户显式指定的可信安装程序及其自带模块，版本/构建门禁不是软件签名认证。

安装须为 Windows 桌面包 0.2.2-rc.5、构建提交 `3f85d888b1297107937d9bd5b853f7e733e179a4`、dirty=false；模块当前格式须为 v4。工具记录 EXE 与 ASAR 的 SHA-256 并在执行后复查，发生变化即拒绝结果。以 Electron 的 Node 模式只挂载 JSONL 持久化和本地附件模块，清除继承的凭据及 Node 注入变量，将用户目录、DSH_HOME、临时目录等指向隔离位置；不会启动桌面 Host、模型、工具或用户插件。子进程有时间、输出和 JS 堆限制。

准入范围较归档更窄：

- 每个会话目录恰有一个当前 v4 文件。0.12 已核对原生模块的根目录检查：所有代际文件都须使用同一种编码（原始或 Zstd），包括不再选作当前文件的历史代际。混用只能原样归档，原生检查会明确拒绝。仅旧代际、当前双编码、继承/父会话、subagent 或非零委派层级亦拒绝；旧文件保留归档，但不逐代读取。
- DSH 文件合计不超过 128 MiB，日志物理字节合计及当前日志解码字节合计分别不超过 64 MiB；每日志物理/解码字节不超过 16 MiB，每行不超过 8 MiB，每当前日志不超过 100,000 事件，最多 100 个会话。这些是检查限制，不改变归档格式上限。
- 当前日志须严格 UTF-8、JSONL 完整换行、v4 首行和连续 seq。截断尾部直接拒绝，避免原生读取器只返回有效前缀却被误报为完整迁移。原生返回事件数须与物理行数一致。
- 由原生模块 list/open/read 读取全部当前事件；检查已知 user/assistant/developer/system/tool-result 消息正文中的 file/image 引用，并通过原生附件模块读取所有归档文件别名。缺失或损坏会失败。这不覆盖其他事件中的引用、远程附件、继承关系或外部路径的完整依赖闭包。

通过后返回 `dsh-native-read-passed`、事件及消息数量、有限附件读取数量和历史摘要，不输出消息内容或原生错误正文。副本与恢复文件再次校验，正常和失败退出均清理本次临时目录；进程崩溃可能残留明文，沿用 temp-status 处理方式。

这个 dsh-check 命令仍保留 cwd 与历史路径原值，只比较路径字符串，不验证或访问源项目目录。需要路径映射时使用下一节单独的准备流程。nativeResume 仍为 unverified；本结果不表示桌面侧栏已出现会话，也不表示可直接继续模型对话。

## 独立候选目录准备（0.12）

先完成普通恢复和文件核验，保持恢复项目停止写入。用固定构建安装包预览转换；它会在临时目录实际生成并回读候选，但不会创建指定的目标目录：

```powershell
node src/cli.js dsh-prepare-plan --package "F:\backups\dsh.awbackup" --restored "F:\restored-dsh" --target "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

审阅输出中的 `mappings`、`project`、当前日志/附件范围及 `planToken`。再次输入包密码，用原参数和预览标识执行：

```powershell
node src/cli.js dsh-prepare --package "F:\backups\dsh.awbackup" --restored "F:\restored-dsh" --target "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" --expected-plan "<预览中的64位十六进制planToken>" --apply
node src/cli.js dsh-prepared-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

每次执行都会认证包、核验完整恢复容器、生成临时候选并重新计算计划。标识包含包清单、目标、恢复项目、安装 EXE/ASAR 指纹、映射和候选文件哈希；与已预览结果不同即拒绝创建目标。缺少 apply、标识不合法、已有目标均拒绝。这里的密码继续通过交互或受支持的标准输入传入，不放在命令行。

候选 DSH home 与恢复项目的关系如下：

| 位置 | 内容与用途 |
| --- | --- |
| 加密包和普通恢复容器的 `dsh/` | 保存全部已纳入的原始代际和附件，不改写 |
| `F:\restored-dsh\project` | 已恢复的项目，作为候选的实际工作目录；准备不会再次复制项目 |
| `F:\dsh-candidate\sessions` | 同版原生 API 生成的当前 v4 日志及对应目录编码 |
| `F:\dsh-candidate\attachments` | 纳入附件的字节副本，内容摘要和文件名别名保持 |
| `F:\dsh-candidate\.awbackup-dsh-native.json` | 本地准备状态、计划、映射和文件哈希；不是签名或加密包认证 |

准备只接受固定版本与构建、独立未继承的 v4 会话。进一步拒绝额外物理头部字段（包括 agentPreset）、未知事件外层字段、含额外字段的工作目录变更，以及源项目范围外或相对 cwd。仅改写会话头部 `cwd` 和 `working-directory/change.data.cwd`，均映射到恢复项目的对应目录；目标目录必须存在且整条目录链没有链接。恢复项目目前须为 Windows 本地盘符路径，UNC 项目不准入。历史正文、工具参数、权限路径及其他路径值原样保留，不能视为所有路径已迁移。

由同版模块写入当前日志，再用全新 backend 读回，与映射后的预期头部/事件逐项深比较；另用独立进程检查生成文件、有限附件引用和消息数量。原始与 Zstd 维持源编码，转换会重新序列化/压缩日志，因此候选不是原始日志字节副本。完整原始字节仍在加密包及普通恢复容器中。

新目标须处于恢复容器、源路径、当前 DSH home 和安装目录之外，父目录已有且可访问。父连接会先解析；备份中的旧机器源路径只作字符串边界检查，不访问其文件系统或联系其中的 UNC 地址。项目目录仅作恢复侧元数据和快照校验。

写入目标前完成全部转换和验证，再独占创建新目录，先记录 incomplete，逐文件独占写入并校验，最后原子提交 complete 状态。失败或进程中断可能留下不完整目录，检查入口会拒绝；不会接管、覆盖或自动删除此目录。重试请选另一个新目标。原有助手环境和原始恢复文件未被替换，不采用候选即可继续保留它们；本阶段没有对现有助手做需撤销的覆盖操作。

准备成功返回 `dsh-native-prepared`；再次检查成功返回 `dsh-prepared-read-passed`。后者核对候选位置、精确文件集合与哈希、映射目录和准备时的安装字节指纹，并在临时副本回读；额外配置/文件、改动日志、被改动或不完整的状态均拒绝。它允许恢复项目后续编辑，不要求项目内容永久等于旧快照。请保留候选与恢复项目的位置，搬迁后需重新准备；本地状态文件不提供抵御主动伪造的认证。

准备流程可使用 CLI 或 0.19 桌面“DSH 迁移”页，没有把候选安装到真实 DSH_HOME，也不启动 Host、账号、模型或用户插件。Host 读取另用下一节的独立检查。Skills、MCP、profiles、真实凭据及完整助手配置继续按环境说明另行核对。nativeResume 仍为 unverified；准备成功含义是候选文件、已知映射与原生模块读取通过，尚不能据此宣称桌面侧栏、真实模型续聊或完整助手状态轮换已实现。

## 受控 Host 服务读取（0.13）

在已准备的候选上运行：

```powershell
node src/cli.js dsh-host-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

此检查沿用候选位置、精确文件集合/哈希、本地状态、映射目录和安装指纹检查，先用同版持久化模块回读，再复制到工具自己的临时位置运行。它不需要包密码，因为输入是本地候选；候选状态不是签名认证，不能用该检查代替加密包的认证或把来源不明的本地状态当成可信备份。

工具只装配固定安装包的 23 个真实服务组件，包括 SessionStore、AgentRegistry、SessionQuery、SessionController、目录投影、附件和必要的存储/连接依赖，直接调用服务方法。它不启动默认 profile、完整 Desktop/Web 应用或用户插件，不挂载 WebServer，不注册 Agent 工厂或 LLM adapter。连接服务初始化需要的短期凭据和工作区注册信息均写入独立临时状态目录；不读取或迁移真实助手凭据，也不写入候选目录。SQLite 查询 provider 配置为 openAt=never，本检查只用精确读取，不打开全文检索索引。

检查内容：

- SessionController.list 能列出全部预期候选会话，原始项目目录和 inactive 状态符合预期。
- SessionController.events 按固定游标读完所有历史页，逐项比较事件，拒绝游标移动、遗漏、重叠、内容变化或无进展。额外限制为 Host 合计 100,000 事件、2,000 页，原有文件、解压和子进程资源限制继续生效。
- SessionController.state 和 projections 能重建非活跃状态及最后一次有效工作目录；目录必须等于头部/目录变更事件给出的恢复侧位置。
- SessionQuery.readSession 通过 Session 重放校验，头部和原始事件摘要与候选准备结果一致；readSurface 重建当前可见历史事件，并通过实际挂载的本地附件服务读取其中的文件和图片引用。这里的 surface 是当前历史表面，不是已组装并发送给模型的完整请求。
- 每次读取检查活跃会话、Agent 创建计数和模型 provider 数均为 0；WebServer 未挂载。退出后复核会话/附件副本、原候选、状态及安装字节，清理本次临时数据。

通过返回 `dsh-host-read-passed`，包含历史/分页/投影/会话表面及附件数量、摘要和控制状态，不输出对话正文、原生异常正文或短期凭据。transport 固定为 direct-host-services，composition 为 migration-cold-read-v1。这证明固定服务组合可以理解候选，未验证 HTTP/WebSocket 传输、浏览器认证、完整桌面侧栏或实际模型续聊；nativeResume 仍为 unverified。

本轮投影检查发现，早期合成样本的 turn/end 缺少同版类型要求的 reason，虽然能通过持久化读取，但会导致 Host 投影失败。测试样本已按安装包 TurnEndReasonMap 补齐 `{kind:'completed'}`，并新增缺失字段的拒绝测试。导入器不会补写或修复用户日志，不把“文件可读”当作“应用可以解释”。0.11/0.12 的旧验证记录仍只代表其当时的模块读取/准备范围。

可用纯合成项目重复全流程证明；第二条额外覆盖多页历史：

```powershell
node scripts/prove-dsh-host.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd 1
node scripts/prove-dsh-host.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none 26
```

脚本通过原生 API 生成合成消息、turn/step、通用文件与规范化图片，完成加密备份、普通恢复、候选准备，再通过真实 CLI 检查 Host。全程使用临时目录、固定合成包密码和无模型的服务组合，结束后清理；未使用真实用户会话或账号。崩溃后的明文临时残留仍按 temp-status 处理，不自动删除其他任务目录。

开发者可重复运行全合成数据的证明，无需真实账号或助手数据：

```powershell
node scripts/prove-dsh-roundtrip.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none
node scripts/prove-dsh-roundtrip.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd
```

证明使用安装包原生 API 写入一段用户消息、助手回复、完整 turn/step 事件、通用文件与经原生模块规范化的图片；加密备份及新容器恢复后，独立读回并比较完整头部/事件摘要、消息数量和附件读取。密码和文字均为固定合成测试值，不调用模型。默认临时数据在结束时删除。

## 本机 HTTP 与 Gateway 检查（0.14）

```powershell
node src/cli.js dsh-transport-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

输入、版本和候选校验与 dsh-host-check 相同。区别是额外挂载同版 WebServer，仅绑定 `127.0.0.1` 的 OS 分配端口，在工具私有副本上运行。工具通过真实 Connection 生成临时启动链接，经本机 HTTP 换取 Cookie，再由 Node Fetch 发送真实序列化请求到 `/api/session/list`、`events`、`state` 和 `projections`；这些检查不回退到直接调用服务。

成功须同时满足以下条件：

- 无 Cookie、伪造 Cookie 分别返回 HTTP 401；携带正确 Cookie 但 Origin 为外站时返回 403。
- 正确临时 Cookie 能读取四个接口；所有分页事件、游标、状态和有效工作目录与同一候选的预期一致。每个 RPC 响应须匹配请求 ID，客户端仅允许这四个读取方法，单个解码后的 HTTP 响应上限为 64 MiB。
- 畸形 RPC 信封、额外命名参数由实际 Connection/Gateway 拒绝。
- 通过真实 Connection Fetch carrier 创建的 owner Peer 可以读取；未注册策略的非 owner Peer 的读取和 prompt 请求均返回 remote-access/denied；已 dispose 的 Peer 返回 gateway/peer-disposed。此部分明确测试 carrier 内的 Peer 授权，不把自建 Peer 当成经网络登录的远程用户。
- 不产生活跃 Session/Agent，不注册模型 provider，不打开全文索引。请求完成后卸载临时 WebServer，实际连接旧端口须得到 ECONNREFUSED，才记录 serverClosed=true。候选副本、原候选/状态和安装字节继续复核。

通过返回 `dsh-transport-read-passed`，transport=http-loopback，composition=migration-http-read-v1。gateway 部分包含准入状态码、拒绝错误码、完成读取的方法和请求数、端口关闭证据；不输出端口认证链接、Cookie、短期凭据、原生响应正文或对话内容。原 dsh-host-check 仍不挂载 WebServer，保持直接服务检查行为。

这是 Node HTTP 客户端与固定服务组合的检查，没有启动完整 Desktop/Web profile 或浏览器。当前组合使用 Gateway 的 SRC 描述符：命名参数及 JSON 边界由 Gateway 检查，业务参数由对应服务处理；没有据此宣称生成式 schema、共享用户策略、浏览器 Cookie/SameSite、WebSocket 或客户端渲染已通过。短期登录材料在独立临时目录生成，不读取或导入真实账号；nativeResume 继续为 unverified，模型续聊和完整配置仍待验收。

可重复运行全合成数据的 HTTP 证明：

```powershell
node scripts/prove-dsh-transport.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none 26
node scripts/prove-dsh-transport.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd 1
```

证明仍先经过原生生成、加密备份、恢复和路径映射，再通过真实 CLI 执行上述检查。正常和失败路径都会结束本次子进程及清理本次临时数据；进程异常退出的残留仍按 temp-status 处理。

## WebSocket 被动读取与重连检查（0.15）

```powershell
node src/cli.js dsh-websocket-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

输入及门禁与前述候选检查相同，新命令包含全部 HTTP 检查，另通过同一临时服务器的 `/api/remote.mux` 进行真实 WebSocket 通信。客户端使用固定安装包自带的 ws 库；它是工具实现的受限协议客户端，没有加载官方浏览器应用。只允许 session/follow、session/observeState、session/observeProjections 三个读取端点，follow 必须显式 activate:false；帧、UTF-8、流 ID、队列大小和等待时间均受限，单帧与累计排队字节上限各为 64 MiB，单流排队最多 1,000 项。未知流和非法帧关闭载体，错误报告不回显原生正文。

每个会话检查完整快照的头部、所有原始事件、游标、无剩余分页和有效工作目录，另核对非活跃状态基线及投影 ready。取消一个逻辑流后，在同一物理连接读取另一个状态流；随后保留被动订阅并强制断开连接，重连须得到相同快照。无 Cookie、伪造 Cookie 的升级请求各返回 401，携带 Cookie 的外站 Origin 返回 403。全部载体关闭后由服务卸载及旧端口拒绝连接共同证明本次监听结束。

返回 dsh-websocket-read-passed，transport=http-websocket-loopback，composition=migration-websocket-read-v1，聚合证据位于 gateway.websocket。cancelSent 只代表发出了取消帧：该版协议没有普通取消确认，不把它描述为逐流 ACK 或精确的服务端订阅释放计数。物理重连比较的是同一静态候选的新快照，没有写入新事件，没有验证实时增量的连续性。nativeResume 保持 unverified；浏览器 Cookie/SameSite、官方客户端渲染、完整 Desktop/Web 引导、模型续聊和完整配置仍待验收。

合成证明命令仍先走原生生成、备份、恢复与路径映射，随后通过真实 CLI 检查；不使用真实账号或模型：

```powershell
node scripts/prove-dsh-websocket.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none 26
node scripts/prove-dsh-websocket.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd 1
```

本节入口仅 CLI，尚无新增窗口操作。历史 HTTP 和 Host 命令保持各自的较小检查范围。

## 官方 Node 客户端读取检查（0.16）

```powershell
node src/cli.js dsh-client-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

本命令沿用候选、固定构建与私有副本门禁，以及本机 HTTP 的 Cookie、Origin、Peer 和监听关闭检查。在单独客户端 Context 中使用安装包的官方 Connection/Gateway Node 入口，挂载会话包的七个生成式读取描述符：list、events、state、projections、follow、observeState、observeProjections。前四个经真实 HTTP，后三个经真实 WebSocket；RPC 信封、关联 ID 和流协议由官方库处理。工具限制目标为同一个 127.0.0.1 临时 origin，不提供写入或激活端点，follow 必须 activate:false。

工具显式运行官方生成的命名参数和结果 schema，先用非法游标与非法列表结构检查拒绝行为，再验证真实读取结果与三个流的首帧。该版本 JSON 描述符不自动提供 decode 钩子，不能仅凭 strict 标记断言结果已被校验。只有 session 命名空间被挂载，同名的其他命名空间接口不会被选入。生成式客户端检查不表示 Host 已使用生成式描述符；Host 仍为前述 SRC 组合。

单个 HTTP 响应至多 64 MiB，读取超限取消响应；WebSocket 单帧上限 64 MiB，每连接累计接收至多 64 MiB/4,096 帧。非法 UTF-8、二进制或畸形帧使载体结束。每个流显式 return；本轮所有创建的物理连接必须关闭，并确认临时服务端口拒绝连接。cancelSent 是取消帧发送计数，不表示原生协议存在取消 ACK。工作区元数据和短期凭据仍在独立临时目录，不写回真实账号、原候选或恢复项目。

成功返回 dsh-client-read-passed，transport=http-official-client-loopback，composition=migration-official-client-read-v1；gateway.officialClient 记录实现来源、生成式校验拒绝证据、快照和状态数量及连接清理计数，不输出正文或短期凭据。完整会话 UI 模块需要浏览器 window，本轮未加载该模块，也没有伪造 DOM。interactions=none 的被动客户端不检查自动恢复；0.15 的物理断开后重建由独立命令覆盖。完整客户端、浏览器、实时增量和模型续聊仍未准入，nativeResume 保持 unverified。0.19 也可从桌面选择“官方客户端读取”。

可重复的合成证明：

```powershell
node scripts/prove-dsh-client.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none 26
node scripts/prove-dsh-client.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd 1
```

## 两进程本地模拟续聊检查（0.17）

```powershell
node src/cli.js dsh-resume-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness"
```

此命令仅支持一个会话的候选，继续要求固定安装构建、v4、候选状态和文件校验通过。会话须已有用户与助手历史，包含受保护系统头，没有未完成轮次和持久化待处理输入。缺头日志仍保留归档/读取能力，本命令不会补写头部；待处理输入不会被模拟消费，未完成轮次也不自动修复。明确不兼容的输入返回固定原因，其他原生错误不回显。

工具先复制候选与附件，再将已知 cwd 映射到另一个临时项目；该项目只重建目录，不复制真实项目文件。两个独立原生进程分别启动真实 AgentLoop，通过原生 AgentRegistry.resume 加载此副本，在临时日志中选择本地模拟模型并提交一条合成新消息。模拟适配器核对原用户/助手消息的身份、内容、顺序和新消息，按官方文件投影规则比较文件句柄文字，图片仍保留引用；随后返回一段模拟文字。每个进程只允许一次模型调用，工具定义必须为空，任何工具执行都会失败。

第一进程完全退出后才启动第二进程；第二进程须读到第一进程保存的消息和回复，并继续生成第二条回复。每轮都逐项比较原事件前缀，核对新增消息、回复和完整结束状态，关闭 Agent 与服务后由独立后端回读日志和附件；两轮历史 SHA-256 必须衔接。原输入副本、已复制附件、原候选/状态与安装指纹继续复核，临时项目须不出现新文件。所有模拟变更随本次临时目录清理，不写回候选或恢复项目。

返回 dsh-offline-resume-passed、modelMode=in-process-synthetic、offlineResume=passed、projectMode=isolated-empty-directories。phases 提供每轮历史摘要、事件/消息数量、调用与生命周期计数，不输出正文、合成消息内容或原生错误详情。nativeResume 仍为 unverified：该检查没有原系统提示/完整配置验收，没有真实模型、账号、技能、MCP 或项目工具，没有完整客户端及两机助手状态同步验收。它与已有的只读 Host/HTTP/WebSocket/客户端检查相互独立，0.19 也可从桌面选择“两进程本地模拟续聊”。

可重复的全合成证明（续聊样本额外包含受保护系统头，事件数为原始 158 / Zstd 8）：

```powershell
node scripts/prove-dsh-resume.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none 26
node scripts/prove-dsh-resume.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd 1
```

## 受控项目工具与重新备份恢复（0.18）

```powershell
node src/cli.js dsh-project-check --home "F:\dsh-candidate" --dsh-install "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" --project-file "notes.txt"
```

继续要求单会话、固定构建、受保护系统头、完整且没有待处理输入。project-file 是候选所关联恢复项目内的相对路径，支持 / 或 Windows 分隔符。只接受普通 UTF-8 文本，源文件至多 64 KiB；越界、绝对路径、ADS、Git 内部、备份排除项、链接、二进制或超限输入拒绝。请关闭该文件的写入程序；复制及检查结束时会再次核对摘要。BOM 与换行字节保留。

工具把选定文件复制到私有临时项目，并使用同版 NativeToolExecutor 的真实工具管线，注册两个自定义探针工具。它们没有任意文件路径参数：读工具第一轮只读选定副本，第二轮只读上一轮产物；写工具只写一个随机命名的临时产物。每个进程由本地模拟模型发出读取请求、核对工具返回结果、发出写入请求、核对写入结果，再生成最终回复。每进程恰好三次模拟模型请求、一次读取和一次写入；第二进程通过磁盘读取第一进程的数据与会话。产物至多 128 KiB，写入前核对预期派生内容与旧摘要。

两次原生进程退出后，工具将这个选定文件的临时项目及已更新的会话重新加密备份，用本次内存随机密码认证打开，在全新目录恢复并校验所有条目。恢复后的输入与产物摘要必须一致，随后新建映射 cwd 的候选并独立原生回读，核对事件、用户/助手消息与附件数量。原候选、原输入文件、上游副本和附件均继续核验。临时验证包、恢复目录和产物随本次清理；返回的摘要不包含文件或对话正文。

成功返回 dsh-offline-project-passed、projectMode=isolated-selected-text、modelMode=in-process-synthetic；phases 含每轮项目读写计数与摘要，roundtrip 含 project-and-session-roundtrip-passed、恢复后摘要及 dsh-prepared-read-passed。nativeResume 仍为 unverified。固定版本 schema 的类型/字段检查配合执行层字节和内容约束，不依赖该版本不支持的长度/范围 schema 关键字。

这里只验证两个受控数据探针工具，没有运行选定文件中的代码，也没有加载 Shell、真实模型、原系统提示、技能、MCP 或完整应用。只复制了选定文件，临时验证包不代表整个项目；完整备份仍使用 backup/restore。通用项目工具、完整客户端、真实两机与完整助手状态轮换继续单独准入。0.19 也可从桌面选择“受控项目文本及再备份恢复”。

全合成证明：

```powershell
node scripts/prove-dsh-project.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" none 26
node scripts/prove-dsh-project.js "C:\Users\your-name\AppData\Local\Programs\DeepSeek Harness" zstd 1
```

## 技术依据与验证

0.19 新增桌面 DSH 专项 3 项全过，无跳过；真实 Zstd 候选通过预览/创建、目标变化时旧计划拒绝、重复目标拒绝及无密码 worker 文件检查、官方客户端和模拟续聊。另在实际默认 1062×872 窗口，用原始编码和受保护系统头合成会话完成预览、修改失效、确认创建与全部四种检查。项目检查两进程各 3 次模拟模型调用、2 次原生工具体调用，75 字节产物及会话重新备份恢复、原生回读 51 事件；原候选与项目保持。密码/确认清空、候选自动填入、滚动和局部 Tab 焦点均核对。其他 DPI/字号、完整客户端 UI、真实模型和真实两机未验收。专项 `.lab/desktop-dsh-focused.log`，窗口证据 `.lab/desktop-dsh-ui-0.19.md`。

最终 `node --test` 共 149 项：142 通过、0 失败、7 仅指定旧版 Codex 缺失跳过，约 773 秒；DSH 项实际执行。桌面重新编译通过，版本 0.19.0；完整日志 `.lab/verification-0.19.log`，构建日志 `.lab/desktop-build-0.19.log`。

0.18 新增 7 项项目专项及相关 7 项续聊回归全部通过；最终 `node --test` 共 146 项：139 通过、0 失败、7 仅指定旧版 Codex 缺失跳过，约 474 秒。原始 26 轮/158 事件和 Zstd 单轮/8 事件分别经过两进程的原生探针工具读写，再次生成加密包、认证打开、全新目录恢复和独立候选原生读取；输入/产物摘要、事件数量与旧历史前缀一致。覆盖字节上限、UTF-8/BOM、路径/链接/排除项、旧摘要更新、模型接收工具结果后继续，以及超限失败时原文件/候选保持。桌面重新编译成功，本轮没有窗口、真实模型或通用项目代码验收。日志 `.lab/verification-0.18.log`，相关专项 `.lab/dsh-project-focused.log`，文件单元验证 `.lab/dsh-project-unit.log`。

0.17 新增 7 项续聊专项全部通过，拒绝提示调整后的 2 项准入复核通过；最终 `node --test` 共 139 项：132 通过、0 失败、7 仅指定旧版 Codex 缺失跳过，约 430 秒。原始 26 轮/158 事件与 Zstd 单轮/8 事件均经两个独立原生进程完成模拟续聊，第二轮模型请求包含第一轮保存的新对话；历史前缀、附件和原候选保持。缺头日志与待处理输入明确拒绝；不修复原日志，不消费原输入。桌面重新编译成功，未进行完整窗口、浏览器或真实模型验收。日志 `.lab/verification-0.17.log`，专项 `.lab/dsh-resume-focused.log`，准入复核 `.lab/dsh-resume-admission.log`。

0.16 新增 6 项客户端专项和相关 6 项 HTTP 回归全部通过；最终 `node --test` 共 132 项：125 通过、0 失败、7 仅指定旧版 Codex 缺失跳过，约 344 秒。官方 Node 客户端读取原始 26 轮/157 事件和 Zstd 单轮/7 事件，列表、分页、状态、投影及流首帧均一致；三个流取消后物理连接打开/关闭数一致，最终端口关闭。另验证 schema 对非法输入/结果的拒绝、传输边界及投影失败后的原候选保持。Windows 桌面重新编译成功，本轮无窗口、浏览器或模型续聊验收。日志 `.lab/verification-0.16.log`，相关 12 项专项日志 `.lab/dsh-client-focused.log`。

0.15 新增 6 项 WebSocket 专项全过；最终 `node --test` 共 126 项：119 通过、0 失败、7 仅指定旧版 Codex 缺失跳过，约 303 秒。原始 26 轮/157 事件和 Zstd 单轮/7 事件均经真实 CLI 与实际 WebSocket 回读；401/403、状态与投影基线、多路取消后读取、物理断开重连和最后端口关闭通过。应用投影失败后，原候选仍通过原生完整性检查。桌面重新编译成功，未重复窗口或浏览器验收，模型续聊仍未验证。日志 `.lab/verification-0.15.log`，专项日志 `.lab/dsh-websocket-focused.log`。

0.14 新增 6 项传输测试全过；最终 `node --test` 共 120 项：113 通过、0 失败、7 仅旧版 Codex 缺失跳过。原始 26 轮/157 事件经过真实本机 HTTP，多页历史一致；Zstd 7 事件也通过。无/假 Cookie 401、不可信 Origin 403、无授权 Peer 读/prompt 拒绝、disposed Peer 拒绝、RPC 边界和端口关闭均验证。错误投影不会修补候选，重新检查仍通过。桌面重新编译成功，没有本轮完整窗口/浏览器/WebSocket 或真实模型续聊验收。结果日志 `.lab/verification-0.14.log`。

0.13 新增 6 项 Host 专项全部通过；最终 `node --test` 共 114 项：107 通过、0 失败、7 仅因旧版 Codex 缺失跳过。26 轮原始样本经真实 CLI 读取多页历史，157 事件逐项一致，52 条当前表面事件及其中的附件可读；Zstd 单轮的 7 事件也通过。缺失 turn 原因、异常分页、不完整候选与额外配置均拒绝，失败后的候选保持。活跃 Session/Agent 创建数与模型 provider 数均为 0，WebServer 未挂载，索引未打开。桌面编译成功，未进行完整窗口或默认 Desktop/Web 应用验收，真实模型续聊仍未验证。

0.12 新增 7 项准备测试全部通过，相关 14 项专项亦全过；最终 `node --test`：108 项，101 通过、0 失败、7 因旧版 Codex 缺失跳过。原始与 Zstd 的 7 事件合成会话均生成独立候选，头部及子目录变更 cwd 正确映射，历史正文中的源路径文字保持，文件与规范化图片可回读；完整原始恢复容器仍通过哈希验证。原始模式还走通 CLI 三步。桌面编译成功，本轮未新增窗口操作验收，真实 Host 与模型续聊未验证。

本轮读取的是受测安装包静态代码与自带文档，未读取真实配置、凭据或对话。安装包 package.json 标记版本 `0.2.2-rc.5`、构建提交 `3f85d888b1297107937d9bd5b853f7e733e179a4`，dirty 为 false。布局依据包括该包内 `dsh-session-persistence-jsonl` 的 format/storage 文档与实现，以及 `dsh-attachment-local` 的 store/file-store 实现。清单的 layoutEvidenceCommit 记录这一调查样本，不表示源用户数据来自相同安装提交。

上游 [JSONL 持久化说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-persistence-jsonl/README.md) 可帮助理解多代与压缩文件；master 持续变化，本轮以受测固定安装包为准，不能把后来新增的能力视为受测版本已支持。

0.10 自动测试使用合成项目、协议形状日志、真实 Zstd 测试帧、附件和独立技能，验证字节传输，不作为原生事件兼容样本。0.11 新增上述真实安装模块产生并回读的原始与 Zstd 样本，补足模块读取证据；真实客户端加载、真实模型续接与两台电脑轮换仍需后续验收。

0.11 最终完整回归 `node --test --test-concurrency=2` 共 101 项：94 通过、0 失败、7 因旧版 Codex 缺失跳过，新增 6 项 DSH 原生检查均实际运行并通过。原始/Zstd 的 6 事件会话均恢复出 1 条用户消息、1 条助手消息、1 个通用文件引用和 1 个规范化图片引用，完整历史摘要一致；损坏尾部、未知事件、继承、解压超限及缺失附件均拒绝。桌面重新编译通过；未重复整套窗口操作，原生检查仍仅 CLI。

0.10 完整回归 95 项：88 通过、0 失败、7 因旧版 Codex 缺失跳过；最终桌面标识调整后相关 14 项重跑全部通过。该版实际窗口已完成助手切换清空、DSH 创建归档、报告、预览和确认恢复。合成恢复状态为 complete，Zstd 日志及 6 个附件对象/别名 SHA-256 一致；没有操作真实用户数据目录。窗口验收为本机默认尺寸，不包含其他 DPI/字号。
