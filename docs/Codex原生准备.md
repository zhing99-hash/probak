# Codex 原生目录准备与验证

实现版本：0.5.0。能力为有限实验支持，不是对所有 Codex 会话的通用导入。

## 数据流程

1. 使用普通 restore 恢复加密包到新容器，保留原始 project/ 与 codex/。
2. codex-prepare-plan 验证恢复内容与包一致，检查安装版本及会话格式，生成路径映射计划。
3. codex-prepare --apply 再次检查后创建全新目录，写入转换后的单个 rollout、固定离线配置及完成标记。
4. codex-check 启动该目录下的 Codex App Server，执行 thread/read，检查返回 ID 和 cwd，不发送 turn/start。

新目录不得与当前 CODEX_HOME 相同，不得落在原数据根或已恢复容器内。已有目录不覆盖。失败会保留 incomplete 目录，不能作为完整准备使用；重试选择新的目录。

## 准入规则

- 本机 Codex 必须精确为 0.171.0-alpha.13.2；源 session_meta.cli_version 必须相同。
- 文件位于 sessions/，未压缩，文件名以指定 UUID 结尾，匹配项必须唯一；归档会话暂不准备。
- 第一行必须为 session_meta，ID 与 session_id（如存在）匹配；来源限定 cli/vscode。
- history_mode 仅允许缺省或 legacy；拒绝 ordinal、分页 lineage、分支和父会话依赖。
- 拒绝账户绑定或已记录 creator_user_id / creator_account_id 的会话，不擅自清空身份或将对话过户。
- 每行不超过 8 MiB，UTF-8 与 JSON 必须有效，顶层事件类型限制为已知集合。
- 会话工作目录及运行根必须全部位于包中选定项目根内，映射后的当前工作目录必须存在；额外项目映射暂不支持。

这是保守过滤，不是完整的 Codex 内部 schema 验证；通过准备不保证每条历史记录都被客户端理解。实际受测原生样本为合成 cli legacy 会话。其他形态保留原始归档，明确拒绝自动转换。

## 路径映射

仅修改已知位置：

- session_meta.payload.cwd 与 runtime_workspace_roots。
- turn_context.payload.cwd 与 runtime_workspace_roots。
- thread_settings_applied 事件中 thread_settings 的上述字段。

按原项目根计算相对路径，再拼接到恢复后的 project/。项目子目录保留对应层级。不会全局替换正文、工具参数或历史代码中的路径；这些文本可能仍引用旧电脑。权限配置中的路径也不自动迁移。原始加密包和恢复后的原始 codex/ 保持不变。

## 候选目录与检查

只写转换后的会话、config.toml 和 .awbackup-native.json。原始索引库、认证、MCP、Skills、记忆和外部附件不复制到该目录。历史源记录仍可能包含工具描述或其他数据；这是文件准备，不授权执行它们。

配置使用本地不可用回环端口的检查 provider，并将凭据存储限定为当前目录文件。环境只传递必要系统变量，CODEX_HOME 与 CODEX_SQLITE_HOME 定位到独立目录，不继承原有 API Key 或 Codex 存储变量。

codex-check 要求固定配置未修改、会话哈希未变化及状态 complete，随后只请求元数据。它不调用 thread/resume 或 turn/start，不验证全部历史、项目侧栏、真实授权或真实模型能力。App Server 会在独立目录创建自身索引和运行文件；检查不是该目录的纯只读操作。

客户端拒绝服务器发起的工具/审批请求，限制响应大小与等待时间，并关闭本次启动的服务器。Windows 下如无法正常退出，只终止本客户端创建的确切进程树，不按名称结束其他 Codex 进程。

## 验证证据与边界

自动测试执行：合成项目与会话，备份，恢复，转换，原生元数据读取，thread/resume，再向本机 HTTP 模拟 Responses 服务发送 turn/start。断言请求包含历史和新消息，轮次完成，并保留历史原文。此测试使用真实 Codex 二进制，但模型应答来自本地模拟服务，不消费真实模型。

未通过验收的范围：真实账号的业务会话、跨账户转换、分页/分支链、图片与外部附件、压缩 rollout、多项目、权限重建、桌面侧栏及不同电脑。候选目录默认不能用于真实模型工作；修改检查配置后 codex-check 会拒绝启动，真实工作环境重建需后续实现。

运行 `node --test test/native.test.js`。没有受测 Codex 版本时，这组测试会明确跳过；核心备份测试仍可运行。可用 AWB_TEST_CODEX 指定测试二进制。手动合成往返脚本为 `node scripts/prove-native-roundtrip.js <全新测试目录>`，只用于隔离验证。

集成测试由异步进程管理器执行，拥有独立的整体超时预算；超时时终止本次验证进程树，再做文件清理。测试不会仅强制结束 Node 外壳而留下仍占用目录的 Codex 子进程。阶段计时写到标准错误，仅用于诊断合成流程。
