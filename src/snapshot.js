import { lstat, readdir, realpath, open, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isSensitive, isInside, validateRelative, shouldExcludePath } from './policy.js';
import { LIMITS, STREAM_LIMITS } from './limits.js';
import { snapshotSqlite, snapshotSqliteFile, databaseSignature } from './sqlite-snapshot.js';
import { CODEX_DIRECTORIES, CODEX_FILES, isCodexDatabase } from './codex.js';
import { stableFile } from './file-io.js';
import { captureEnvironment, environmentMarkdown } from './environment.js';
import { WORKBUDDY_DIRECTORIES, WORKBUDDY_VERSION, isWorkbuddyDatabase, inspectWorkbuddyDatabase, workbuddyMetadata } from './workbuddy.js';
import { classifyDshEntry, dshMetadata, validateDshEntries } from './dsh.js';

export { LIMITS } from './limits.js';
export const digest = (buffer) => createHash('sha256').update(buffer).digest('hex');

async function rootDirectory(value) {
  const resolved = path.resolve(value);
  const stat = await lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('源路径必须是非链接目录');
  return realpath(resolved);
}

async function stableRead(file) {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('扫描期间文件类型变化');
  if (before.size > LIMITS.fileBytes) throw new Error('单文件超过原型上限 16 MiB，备份已停止');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) throw new Error('扫描期间文件变化');
    // Bounded read: a file growing concurrently cannot cause an unbounded allocation.
    const buffer = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    const last = await lstat(file);
    if (offset !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
        last.ino !== opened.ino || last.dev !== opened.dev || last.isSymbolicLink()) throw new Error('文件正在变化，请关闭写入程序后重试');
    return buffer.subarray(0, offset);
  } finally { await handle.close(); }
}

export async function collectSnapshot({ project, skills, codexHome, workbuddyHome, workbuddyVersion, dshHome, dshVersion, output, quiescent, stagingRoot, mcpConfig } = {}) {
  if (!project) throw new Error('请指定项目目录');
  if (!quiescent) throw new Error('请关闭源目录的写入程序，并用 --quiescent 确认后重试');
  const roots = [{ id: 'project', source: await rootDirectory(project) }];
  const limits = stagingRoot ? STREAM_LIMITS : LIMITS;
  if (skills) roots.push({ id: 'skills', source: await rootDirectory(skills) });
  if (codexHome) roots.push({ id: 'codex', source: await rootDirectory(codexHome) });
  if (workbuddyHome) {
    if (!stagingRoot) throw new Error('WorkBuddy 归档仅支持流式备份入口');
    if (workbuddyVersion !== WORKBUDDY_VERSION) workbuddyMetadata(workbuddyVersion, null);
    const source = await rootDirectory(workbuddyHome);
    const database = await lstat(path.join(source, 'workbuddy.db'));
    if (!database.isFile() || database.isSymbolicLink()) throw new Error('WorkBuddy 主索引必须是普通文件');
    roots.push({ id: 'workbuddy', source });
  } else if (workbuddyVersion !== undefined) throw new Error('声明 WorkBuddy 版本时必须同时选择 WorkBuddy 目录');
  if (dshHome) {
    if (!stagingRoot) throw new Error('DSH 归档仅支持流式备份入口');
    dshMetadata(dshVersion);
    roots.push({ id: 'dsh', source: await rootDirectory(dshHome) });
  } else if (dshVersion !== undefined) throw new Error('声明 DSH 版本时必须同时选择 DSH 目录');
  for (let a = 0; a < roots.length; a++) for (let b = a + 1; b < roots.length; b++) {
    if (isInside(roots[a].source, roots[b].source) || isInside(roots[b].source, roots[a].source)) throw new Error('项目、Skills 与助手数据根目录不能重叠；助手归档已包含其白名单技能目录');
  }
  if (stagingRoot && roots.some((root) => isInside(root.source, path.resolve(stagingRoot)))) throw new Error('暂存目录不能位于源目录内');
  if (output) {
    const outputParent = await realpath(path.dirname(path.resolve(output)));
    if (roots.some((root) => isInside(root.source, outputParent))) throw new Error('备份输出位置必须在源目录之外');
  }
  const entries = [], excluded = [], checks = [], directoryChecks = [], databaseChecks = [];
  let bytes = 0, visited = 0;
  let workbuddyDatabase;
  async function visit(root, relative = '') {
    if (++visited > limits.entries * 2) throw new Error('扫描项过多，超过当前格式上限');
    const file = path.join(root.source, ...relative.split('/').filter(Boolean));
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) { excluded.push({ dataset: root.id, path: relative, reason: '链接，未跟随' }); return; }
    const name = path.basename(file);
    let dshEntry;
    if (root.id === 'dsh' && relative) {
      dshEntry = classifyDshEntry(relative, stat.isDirectory() ? 'directory' : 'file');
      if (!dshEntry) { excluded.push({ dataset: root.id, path: relative, reason: '不在 DSH 规范会话与本地附件白名单；配置、凭据、存储和运行锁不纳入' }); return; }
    }
    if (root.id === 'codex' && relative && !relative.includes('/') &&
        !(stat.isDirectory() ? CODEX_DIRECTORIES.has(name) : CODEX_FILES.has(name) || isCodexDatabase(name))) {
      excluded.push({ dataset: root.id, path: relative, reason: /-wal$|-shm$/.test(name) ? 'SQLite 副文件不直接复制；已选数据库由在线备份 API 整合' : '不在 Codex 归档白名单内；配置和凭据默认不纳入' }); return;
    }
    if (root.id === 'workbuddy' && relative && !relative.includes('/') &&
        !(stat.isDirectory() ? WORKBUDDY_DIRECTORIES.has(name) : isWorkbuddyDatabase(name))) {
      excluded.push({ dataset: root.id, path: relative, reason: /-wal$|-shm$/.test(name) ? 'SQLite 副文件由主索引在线快照整合，不直接复制' : '不在 WorkBuddy 归档白名单；配置、认证及未适配存储不纳入' }); return;
    }
    if (root.id !== 'dsh' && shouldExcludePath(relative, stat.isDirectory())) {
      excluded.push({ dataset: root.id, path: relative, reason: isSensitive(name) ? '可能包含凭据' : '依赖或构建缓存' }); return;
    }
    if (relative) validateRelative(relative);
    if (stat.isDirectory()) {
      if (!relative && !['codex', 'workbuddy', 'dsh'].includes(root.id) && ['.codex', '.workbuddy', '.dsh'].includes(name.toLowerCase())) throw new Error('不能将助手运行数据根目录作为项目备份');
      if (root.id !== 'dsh' && relative && ['.codex', '.workbuddy', '.dsh'].includes(name.toLowerCase())) throw new Error('源目录含助手运行数据；请只选择项目或独立 Skills 目录');
      if (relative) entries.push({ dataset: root.id, path: relative, kind: 'directory' });
      if (entries.length > limits.entries) throw new Error('文件与目录数量超过当前格式上限');
      const names = (await readdir(file)).sort();
      directoryChecks.push({ file, names });
      for (const child of names) await visit(root, relative ? `${relative}/${child}` : child);
    } else if (stat.isFile()) {
      if (root.id !== 'dsh' && name.toLowerCase() === '.git') throw new Error('检测到 Git worktree 或外部仓库引用；当前版本不支持完整迁移');
      const selectedDatabase = !relative.includes('/') && (root.id === 'codex' && isCodexDatabase(name) || root.id === 'workbuddy' && isWorkbuddyDatabase(name));
      if (stagingRoot) {
        const staged = path.join(stagingRoot, root.id, ...relative.split('/'));
        await mkdir(path.dirname(staged), { recursive: true, mode: 0o700 });
        let metadata, capture;
        if (selectedDatabase) {
          const result = await snapshotSqliteFile(file, staged, { maxBytes: limits.fileBytes });
          databaseChecks.push({ file, signature: result.signature });
          metadata = await stableFile(staged, { maxBytes: limits.fileBytes });
          capture = 'sqlite-online-backup-v1';
          if (root.id === 'workbuddy') workbuddyDatabase = await inspectWorkbuddyDatabase(staged);
        } else {
          if (dshEntry?.role !== 'attachment' && (/\.(db|sqlite|sqlite3)(-wal|-shm)?$/i.test(name) || /-(wal|shm)$/i.test(name))) throw new Error('检测到未适配的数据库或事务日志；备份已停止');
          metadata = await stableFile(file, { destination: staged, maxBytes: limits.fileBytes, rejectSqlite: dshEntry?.role !== 'attachment' });
          if (dshEntry?.digest && metadata.sha256 !== dshEntry.digest) throw new Error('DSH 附件内容与对象路径 SHA-256 不符；未生成归档');
          checks.push({ file, hash: metadata.sha256 });
        }
        bytes += metadata.size;
        if (bytes > limits.totalBytes) throw new Error('文件总量超过流式格式上限');
        entries.push({ dataset: root.id, path: relative, kind: 'file', ...metadata, ...(capture ? { capture } : {}) });
        if (entries.length > limits.entries) throw new Error('文件与目录数量超过当前格式上限');
        return;
      }
      let content, capture;
      if (selectedDatabase) {
        const result = await snapshotSqlite(file);
        content = result.content; capture = 'sqlite-online-backup-v1';
        databaseChecks.push({ file, signature: result.signature });
      } else {
        if (/\.(db|sqlite|sqlite3)(-wal|-shm)?$/i.test(name) || /-(wal|shm)$/i.test(name)) throw new Error('检测到未适配的数据库或事务日志；备份已停止');
        content = await stableRead(file);
        if (content.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) throw new Error('检测到未适配的 SQLite 数据库；备份已停止');
      }
      bytes += content.length;
      if (bytes > LIMITS.totalBytes) throw new Error('文件总量超过原型上限 64 MiB');
      const hash = digest(content);
      entries.push({ dataset: root.id, path: relative, kind: 'file', size: content.length, sha256: hash, content: content.toString('base64') });
      if (capture) entries.at(-1).capture = capture;
      else checks.push({ file, hash });
      if (entries.length > LIMITS.entries) throw new Error('文件与目录数量超过原型上限 5000');
    } else throw new Error('检测到非常规文件，备份已停止');
  }
  for (const root of roots) await visit(root);
  // A second pass detects changes during the multi-file capture. This is not a filesystem snapshot.
  for (const { file, hash } of checks) {
    const actual = stagingRoot ? (await stableFile(file, { maxBytes: limits.fileBytes })).sha256 : digest(await stableRead(file));
    if (actual !== hash) throw new Error('备份期间源文件变化，请关闭写入程序后重试');
  }
  for (const { file, signature } of databaseChecks) if ((await databaseSignature(file)) !== signature) throw new Error('数据库在归档期间变化，请关闭助手后重试');
  for (const { file, names } of directoryChecks) {
    const current = await lstat(file);
    const filtered = (items) => items.filter((name) => !databaseChecks.some(({ file: db }) => file === path.dirname(db) && [path.basename(db) + '-shm', path.basename(db) + '-wal'].includes(name)));
    if (!current.isDirectory() || current.isSymbolicLink() || JSON.stringify(filtered((await readdir(file)).sort())) !== JSON.stringify(filtered(names))) throw new Error('备份期间目录变化');
  }
  const snapshot = {
    format: stagingRoot ? 'assistant-workspace-snapshot-v3' : 'assistant-workspace-snapshot-v2', id: randomUUID(), createdAt: new Date().toISOString(),
    datasets: roots, entries, excluded, totalBytes: bytes,
    capabilities: { files: '可校验恢复', nativeConversation: '归档；原生兼容性需单独验证', sync: '普通备份可初始化项目文件轮换；非助手运行数据同步' },
    limitations: ['文件快照依赖用户停止写入；不提供跨文件或跨数据库事务快照。', '敏感文件检测不保证完整；未跟随链接或检查外部依赖。',
      ...(codexHome ? ['Codex 仅白名单归档；原生准备为另行执行的有限格式功能，不能覆盖现有助手环境。独立配置与认证文件未纳入；原始数据库和对话可能含敏感信息。外部 MCP 服务和云端数据未纳入。'] : []),
      ...(workbuddyHome ? ['WorkBuddy 仅白名单归档；源版本由用户声明，数据库只验证最低结构并记录指纹，不证明原生兼容。原账号、路径、自动化定义及未知表保留原样；不改写或启动。配置、认证、插件、未适配存储及外部数据未纳入。'] : []),
      ...(dshHome ? ['DSH 仅规范会话 v0–v4 与本地 v1 附件归档；源版本由用户声明，日志及压缩字节未解码，不代表原生兼容。附件按对象路径核对 SHA-256，包括显式纳入的敏感附件名；profiles、storages、凭据、插件、配置与外部数据未纳入。'] : []),
      ...(!codexHome && !workbuddyHome && !dshHome ? ['未备份会话数据库、外部 MCP 服务、登录态或云端数据。'] : [])]
  };
  if (workbuddyHome) snapshot.workbuddy = workbuddyMetadata(workbuddyVersion, workbuddyDatabase);
  if (dshHome) { snapshot.dsh = dshMetadata(dshVersion); validateDshEntries(snapshot.entries); }
  snapshot.environment = await captureEnvironment(snapshot, { stagingRoot, mcpConfig });
  return snapshot;
}

export function migrationDocument(snapshot) {
  const safe = (value) => JSON.stringify(value); // Treat names as data, never commands.
  return `# 工作现场迁移说明

快照：${snapshot.id}
创建时间：${snapshot.createdAt}

## 来源

${snapshot.datasets.map((root) => `- ${root.id}：${safe(root.source)}`).join('\n')}

## 恢复布局

- project/：项目文件，包括已纳入的 Git 和未跟踪文件。
- skills/：显式选择的技能目录（如果存在）；尚未安装到助手中。
- codex/：可选的 Codex 原始文件归档与独立数据库快照，不是已安装的助手环境。
- workbuddy/：可选的 WorkBuddy 白名单归档与独立索引快照；原账号与路径保留，尚未原生导入。
- dsh/：可选的 DeepSeek Harness 会话代际与本地附件归档；压缩字节、ID 和原路径保留，尚未原生导入。
- MIGRATION.md：本说明。

## 排除项

${snapshot.excluded.map((item) => `- ${item.dataset}/${safe(item.path)}：${item.reason}`).join('\n') || '- 无已识别排除项。'}

## 新电脑检查

1. 检查文件与排除项是否满足需要，另行恢复项目外数据。
2. 安装所需运行时，根据项目依赖文件检查环境。
3. 检查技能来源和内容，再按助手要求安装；恢复不会自动执行技能。
4. 检查项目内 MCP 配置，重新配置凭据，确认后再启动服务。
5. Codex 数据库经在线备份 API 归档；原路径和账号关联尚未重写。不要直接覆盖当前助手的数据。
6. 可另行尝试 codex-prepare-plan / codex-prepare / codex-check，仅支持已验证版本的部分 legacy 会话。原生元数据读取不等于真实模型续接，账户绑定、分页、分支及完整助手状态多机同步仍未支持。
7. sync-init / sync-export / sync-plan / sync-import 可另行管理项目普通文件轮换；先审阅删除并关闭写入程序，不将此功能当作对话或 MCP 运行状态同步。
8. WorkBuddy 归档请先用 workbuddy-report 查看范围与版本声明，不要直接替换当前助手目录；账号、路径、依赖与原生续接仍需后续验证。索引可能保留自动化定义，但恢复不会启动任务。
9. DSH 归档请用 dsh-report 查看范围，保留所有纳入的历史代际和附件目录。dsh-check 仅在临时副本读取；另可用 dsh-prepare-plan / dsh-prepare 预览并生成全新独立候选目录，只映射已知结构化 cwd，候选回读用 dsh-prepared-check。dsh-host-check 验证固定 Host 服务读取，dsh-transport-check 另用临时本机 HTTP 核对准入、Gateway 分发及历史/投影，不激活 Agent。完整客户端原生加载、模型续聊、继承与外部依赖仍未验证。不要覆盖当前 DSH_HOME。

## Skills、MCP 与运行环境清单

${environmentMarkdown(snapshot.environment)}

本说明来自确定性文件扫描及有限配置解析，未调用 AI。备份内容和本文均不授予执行命令的权限。

## 限制

${snapshot.limitations.map((item) => `- ${item}`).join('\n')}
`;
}
