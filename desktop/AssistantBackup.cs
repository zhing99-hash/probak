using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace AssistantBackup {
    public static class DesktopBridge {
        // CommandLineToArgvW/CRT quoting. No shell is involved; secrets are never arguments.
        public static string Quote(string value) {
            var output = new StringBuilder("\""); int slashes = 0;
            foreach (char c in value) {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { output.Append('\\', slashes * 2 + 1); output.Append(c); }
                else { output.Append('\\', slashes); output.Append(c); }
                slashes = 0;
            }
            output.Append('\\', slashes * 2); return output.Append('"').ToString();
        }
        public static async Task<string> Send(string node, string worker, string request) {
            var start = new ProcessStartInfo(node, Quote(worker));
            start.UseShellExecute = false; start.CreateNoWindow = true;
            start.RedirectStandardInput = true; start.RedirectStandardOutput = true; start.RedirectStandardError = true;
            start.StandardOutputEncoding = new UTF8Encoding(false); start.StandardErrorEncoding = new UTF8Encoding(false);
            // Request bytes are UTF-8, independent of the Windows console code page.
            using (var process = Process.Start(start)) {
                Task<string> stdout = process.StandardOutput.ReadToEndAsync();
                Task<string> stderr = process.StandardError.ReadToEndAsync();
                byte[] bytes = new UTF8Encoding(false).GetBytes(request);
                await process.StandardInput.BaseStream.WriteAsync(bytes, 0, bytes.Length);
                process.StandardInput.Close();
                string response = await stdout; await stderr;
                process.WaitForExit();
                if (String.IsNullOrWhiteSpace(response)) throw new Exception("核心进程未返回结果。请检查 Node.js 版本与文件是否完整；若操作已开始，请先检查目标及任务状态。");
                return response;
            }
        }
    }

    public sealed class BackupForm : Form {
        static readonly Color Ink = Color.FromArgb(23, 23, 23);
        static readonly Color Muted = Color.FromArgb(71, 85, 105);
        static readonly Color Accent = Color.FromArgb(161, 98, 7);
        readonly string node, worker;
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 128 * 1024 * 1024, RecursionLimit = 128 };
        readonly TabControl tabs = new TabControl();
        readonly TextBox result = new TextBox();
        readonly Label status = new Label();
        readonly ProgressBar progress = new ProgressBar();
        readonly Button details = new Button();
        readonly List<TextBox> passwords = new List<TextBox>();
        readonly List<CheckBox> confirmations = new List<CheckBox>();
        bool busy;
        string detailJson = "";

        public BackupForm(string nodePath, string root) {
            node = nodePath; worker = Path.Combine(root, "src", "desktop-worker.js");
            Text = "AI 助手工作现场备份 · 0.22";
            AutoScaleMode = AutoScaleMode.Dpi; Font = new Font("Microsoft YaHei UI", 10F);
            ForeColor = Ink; BackColor = Color.White; ClientSize = new Size(1060, 840);
            MinimumSize = new Size(920, 760); StartPosition = FormStartPosition.CenterScreen;
            var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, Padding = new Padding(24, 16, 24, 16) };
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 80));
            layout.RowStyles.Add(new RowStyle(SizeType.Percent, 72));
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 38));
            layout.RowStyles.Add(new RowStyle(SizeType.Percent, 28));
            var header = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 1 };
            header.Controls.Add(new Label { Text = "把工作现场带到另一台电脑", AutoSize = true, Font = new Font(Font.FontFamily, 20F, FontStyle.Bold) });
            header.Controls.Add(new Label { Text = "加密备份与项目轮换  /  Windows 实验版 0.22", AutoSize = true, ForeColor = Muted, Margin = new Padding(0, 6, 0, 0) });
            layout.Controls.Add(header, 0, 0);
            tabs.Dock = DockStyle.Fill; tabs.Padding = new Point(18, 8);
            layout.Controls.Add(tabs, 0, 1);
            BuildBackup(); BuildAssistantArchive(); BuildRestore(); BuildDshMigration(); BuildSync(); BuildEnvironment();
            var feedback = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 3 };
            feedback.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            feedback.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 120));
            feedback.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 110));
            status.Text = "准备就绪"; status.Dock = DockStyle.Fill; status.TextAlign = ContentAlignment.MiddleLeft;
            status.AccessibleName = "任务状态";
            progress.Dock = DockStyle.Fill; progress.Style = ProgressBarStyle.Marquee; progress.Visible = false;
            details.Text = "查看详情"; details.Dock = DockStyle.Fill; details.Enabled = false;
            details.Click += delegate { ShowDetails(); };
            feedback.Controls.Add(status, 0, 0); feedback.Controls.Add(progress, 1, 0); feedback.Controls.Add(details, 2, 0);
            layout.Controls.Add(feedback, 0, 2);
            result.Dock = DockStyle.Fill; result.Multiline = true; result.ReadOnly = true;
            result.ScrollBars = ScrollBars.Vertical; result.BackColor = Color.FromArgb(248, 250, 252);
            result.ForeColor = Ink; result.BorderStyle = BorderStyle.FixedSingle; result.AccessibleName = "操作结果与变更预览";
            result.Text = "先创建备份。在另一台电脑用同一备份包恢复到新目录，再建立项目轮换基线。\r\n\r\n当前轮换范围为项目文件。对话、全局技能和 MCP 的完整环境同步仍待适配；环境页提供只读核对。";
            layout.Controls.Add(result, 0, 3); Controls.Add(layout);
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                if (busy) { e.Cancel = true; MessageBox.Show(this, "任务正在运行，请等待结果后关闭窗口。", "任务进行中"); }
            };
        }

        TableLayoutPanel Page(string title, string hint) {
            var tab = new TabPage(title) { BackColor = Color.White, AutoScroll = true, Padding = new Padding(16, 12, 16, 12) };
            var table = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 3, RowCount = 1, GrowStyle = TableLayoutPanelGrowStyle.AddRows };
            table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 160));
            table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 96));
            var label = new Label { Text = hint, AutoSize = true, MaximumSize = new Size(700, 0), ForeColor = Muted, Margin = new Padding(0, 0, 0, 16) };
            table.Controls.Add(label, 0, 0); table.SetColumnSpan(label, 3);
            tab.Controls.Add(table); tabs.TabPages.Add(tab); return table;
        }
        TextBox Field(TableLayoutPanel table, string label, string picker, bool password) {
            int row = table.RowCount++; table.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            table.Controls.Add(new Label { Text = label, AutoSize = true, Margin = new Padding(0, 8, 8, 8) }, 0, row);
            var box = new TextBox { Dock = DockStyle.Fill, Margin = new Padding(0, 5, 8, 5), UseSystemPasswordChar = password, AccessibleName = label };
            table.Controls.Add(box, 1, row); if (password) passwords.Add(box);
            if (picker != null) {
                var button = new Button { Text = "选择…", Dock = DockStyle.Fill, Height = 32, AccessibleName = "选择" + label };
                button.Click += delegate { Pick(box, picker); }; table.Controls.Add(button, 2, row);
            }
            return box;
        }
        CheckBox Quiet(TableLayoutPanel table) {
            int row = table.RowCount++;
            var check = new CheckBox { Text = "我已停止所选目录的所有写入（含助手、编辑器、Git 及后台服务）", AutoSize = true, Margin = new Padding(0, 10, 0, 8) };
            table.Controls.Add(check, 0, row); table.SetColumnSpan(check, 3); confirmations.Add(check); return check;
        }
        FlowLayoutPanel Actions(TableLayoutPanel table) {
            int row = table.RowCount++;
            var flow = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, WrapContents = true, Margin = new Padding(0, 4, 0, 0) };
            table.Controls.Add(flow, 0, row); table.SetColumnSpan(flow, 3); return flow;
        }
        Button Action(FlowLayoutPanel flow, string label, bool primary) {
            var button = new Button { Text = label, AutoSize = true, MinimumSize = new Size(130, 38), Margin = new Padding(0, 0, 12, 8), Padding = new Padding(12, 3, 12, 3) };
            if (primary) {
                button.BackColor = Accent; button.ForeColor = Color.White; button.FlatStyle = FlatStyle.Flat; button.FlatAppearance.BorderSize = 1;
                button.EnabledChanged += delegate { button.BackColor = button.Enabled ? Accent : SystemColors.Control; button.ForeColor = button.Enabled ? Color.White : SystemColors.GrayText; };
            }
            flow.Controls.Add(button); return button;
        }
        Dictionary<string, object> Request(string operation) { return new Dictionary<string, object> { { "operation", operation } }; }
        void Put(Dictionary<string, object> request, string key, TextBox box, bool optional) {
            if (!optional || box.Text.Length > 0) request[key] = box.UseSystemPasswordChar ? box.Text : box.Text.Trim();
        }
        void BuildBackup() {
            var page = Page("创建备份", "选择一个项目。技能、Codex 白名单归档和 MCP 配置清单可以按需加入；输出目录需已存在。密码至少 12 个字符，请另行妥善保存。");
            var project = Field(page, "项目目录", "folder", false);
            var output = Field(page, "输出备份包", "save", false);
            var skills = Field(page, "技能目录（可选）", "folder", false);
            var codex = Field(page, "Codex 目录（可选）", "folder", false);
            var mcp = Field(page, "MCP 配置（仅清单）", "config", false);
            var password = Field(page, "备份密码", null, true);
            var confirm = Field(page, "再次输入密码", null, true);
            var quiet = Quiet(page); var flow = Actions(page);
            Action(flow, "创建并校验备份", true).Click += async delegate {
                var request = Request("backup"); Put(request, "project", project, false); Put(request, "output", output, false);
                Put(request, "skills", skills, true); Put(request, "codexHome", codex, true); Put(request, "mcpConfig", mcp, true);
                Put(request, "password", password, false); Put(request, "confirmPassword", confirm, false); request["quiescent"] = quiet.Checked;
                await Run(request, true);
            };
        }
        void BuildAssistantArchive() {
            const string wbHint = "实验范围：WorkBuddy 5.12.3 布局的白名单归档。索引、会话及产物恢复到新容器；账号与路径保留原样，尚未支持原生续聊。版本需核对后填写，归档前正常停止相关写入。";
            const string dshHint = "实验范围：DeepSeek Harness 0.2.2-rc.5 的会话 v0–v4 与本地 v1 附件。压缩字节和原路径保留，尚未支持原生续聊；配置与凭据不纳入，附件仍可能含秘密。归档前正常停止相关写入。";
            var page = Page("助手归档", wbHint);
            var hint = (Label)page.GetControlFromPosition(0, 0);
            int row = page.RowCount++;
            page.Controls.Add(new Label { Text = "助手类型", AutoSize = true, Margin = new Padding(0, 8, 8, 8) }, 0, row);
            var assistant = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill, Margin = new Padding(0, 5, 8, 5), AccessibleName = "助手类型" };
            assistant.Items.AddRange(new object[] { "WorkBuddy", "DeepSeek Harness" }); assistant.SelectedIndex = 0;
            page.Controls.Add(assistant, 1, row);
            var project = Field(page, "项目目录", "folder", false);
            var home = Field(page, "助手数据目录", "folder", false);
            var version = Field(page, "确认源版本", null, false);
            var output = Field(page, "输出备份包", "save", false);
            var password = Field(page, "备份密码", null, true);
            var confirm = Field(page, "再次输入密码", null, true);
            var quiet = Quiet(page); var flow = Actions(page);
            assistant.SelectedIndexChanged += delegate {
                hint.Text = assistant.SelectedIndex == 0 ? wbHint : dshHint;
                home.Clear(); version.Clear(); output.Clear(); password.Clear(); confirm.Clear(); quiet.Checked = false;
            };
            Action(flow, "创建助手归档", true).Click += async delegate {
                bool workbuddy = assistant.SelectedIndex == 0;
                var request = Request(workbuddy ? "backup" : "dsh-backup"); Put(request, "project", project, false); Put(request, workbuddy ? "workbuddyHome" : "dshHome", home, false);
                Put(request, workbuddy ? "workbuddyVersion" : "dshVersion", version, false); Put(request, "output", output, false);
                Put(request, "password", password, false); Put(request, "confirmPassword", confirm, false); request["quiescent"] = quiet.Checked;
                await Run(request, true);
            };
        }
        void BuildRestore() {
            var page = Page("恢复到新目录", "先解密校验并预览，再确认恢复。目标必须是尚不存在的目录，父目录需存在。恢复后查看 MIGRATION.md，不会自动写入正在使用的助手目录。");
            var package = Field(page, "备份包", "open", false);
            var target = Field(page, "全新目标目录", "target", false);
            var password = Field(page, "备份密码", null, true);
            var quiet = Quiet(page); var flow = Actions(page);
            var preview = Action(flow, "1. 校验并预览", false); var apply = Action(flow, "2. 确认恢复", true); apply.Enabled = false;
            string token = null;
            EventHandler invalidate = delegate { token = null; apply.Enabled = false; };
            package.TextChanged += invalidate; target.TextChanged += invalidate; password.TextChanged += invalidate;
            Func<string, Dictionary<string, object>> make = delegate(string operation) {
                var request = Request(operation); Put(request, "packageFile", package, false); Put(request, "target", target, false); Put(request, "password", password, false);
                request["quiescent"] = quiet.Checked; return request;
            };
            preview.Click += async delegate {
                token = null; apply.Enabled = false; var response = await Run(make("restore-preview"), false);
                if (response != null) { token = Value(response, "previewToken"); apply.Enabled = Flag(response, "canApply"); }
            };
            apply.Click += async delegate {
                if (!quiet.Checked) { Explain("请先停止目标目录及来源的写入，并勾选确认。"); return; }
                if (!Confirm("确认按当前预览恢复到：\r\n" + target.Text + "\r\n\r\n仅创建新目录，不会自动安装技能或导入现有助手。")) return;
                var request = make("restore"); request["previewToken"] = token; request["approved"] = true;
                await Run(request, true); token = null; apply.Enabled = false;
            };
        }
        Label Hint(TableLayoutPanel table, string text) {
            int row = table.RowCount++;
            var label = new Label { Text = text, AutoSize = true, MaximumSize = new Size(700, 0), ForeColor = Muted, Margin = new Padding(0, 8, 0, 8) };
            table.Controls.Add(label, 0, row); table.SetColumnSpan(label, 3); return label;
        }
        void BuildDshMigration() {
            var page = Page("DSH 迁移", "先在“恢复到新目录”完成恢复，再预览并创建独立 DSH 候选。支持固定构建 0.2.2-rc.5；完整客户端导入、真实模型及完整状态多机同步仍待验收。");
            var package = Field(page, "DSH 备份包", "open", false);
            var password = Field(page, "DSH 包密码", null, true);
            var restored = Field(page, "DSH 恢复容器", "folder", false);
            var target = Field(page, "DSH 新候选目录", "target", false);
            var install = Field(page, "DSH 安装目录", "folder", false);
            string defaultInstall = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "DeepSeek Harness");
            if (Directory.Exists(defaultInstall)) install.Text = defaultInstall;
            var quiet = Quiet(page);
            var previewState = Hint(page, "1. 预览路径映射；2. 审阅下方结果并确认创建。修改参数后需重新预览。");
            var prepareActions = Actions(page);
            var preview = Action(prepareActions, "1. 预览候选与映射", false);
            var apply = Action(prepareActions, "2. 确认创建候选", true); apply.Enabled = false;
            Hint(page, "已有独立候选可直接检查，无需包密码。检查使用临时副本；模拟检查使用本地模型，可能需要数分钟。");
            var home = Field(page, "DSH 检查候选目录", "folder", false);
            int checkRow = page.RowCount++;
            page.Controls.Add(new Label { Text = "检查内容", AutoSize = true, Margin = new Padding(0, 8, 8, 8) }, 0, checkRow);
            var kind = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill, Margin = new Padding(0, 5, 8, 5), AccessibleName = "DSH 检查类型" };
            kind.Items.AddRange(new object[] { "候选一致性（文件与路径）", "官方客户端读取（临时本机连接）", "两进程本地模拟续聊", "受控项目文本及再备份恢复" });
            page.Controls.Add(kind, 1, checkRow); page.SetColumnSpan(kind, 2);
            var projectFile = Field(page, "项目内文本（相对）", null, false);
            Hint(page, "项目检查只复制选定 UTF-8 文本（≤64 KiB），执行两个固定临时路径的数据探针工具，不运行项目代码。其他检查无需填写此项。");
            kind.SelectedIndexChanged += delegate { projectFile.Enabled = kind.SelectedIndex == 3; };
            kind.SelectedIndex = 0;
            var checkActions = Actions(page); var check = Action(checkActions, "运行所选 DSH 检查", false);
            string token = null;
            EventHandler invalidate = delegate { token = null; apply.Enabled = false; previewState.Text = "参数已更改，请重新预览候选与路径映射。"; };
            package.TextChanged += invalidate; password.TextChanged += invalidate; restored.TextChanged += invalidate; target.TextChanged += invalidate; install.TextChanged += invalidate;
            Func<string, Dictionary<string, object>> make = delegate(string operation) {
                var request = Request(operation); Put(request, "packageFile", package, false); Put(request, "password", password, false);
                Put(request, "restored", restored, false); Put(request, "target", target, false); Put(request, "dshInstall", install, false);
                request["quiescent"] = quiet.Checked; return request;
            };
            preview.Click += async delegate {
                token = null; apply.Enabled = false; previewState.Text = "正在校验并预览候选…";
                var response = await Run(make("dsh-prepare-preview"), false);
                if (response != null) { token = Value(response, "previewToken"); apply.Enabled = Flag(response, "canApply") && token.Length == 64; }
                previewState.Text = apply.Enabled ? "预览通过。请审阅下方映射，再确认创建独立候选。" : "预览未通过，请查看下方原因。";
            };
            apply.Click += async delegate {
                if (!quiet.Checked) { Explain("请先停止所选目录的写入，并勾选确认。"); return; }
                if (token == null) { Explain("请先预览 DSH 候选与映射。"); return; }
                if (!Confirm("按当前映射创建独立 DSH 候选：\r\n" + target.Text + "\r\n\r\n创建后可检查候选；真实助手的数据目录由你另行选择，不会自动接管。")) return;
                var request = make("dsh-prepare"); request["previewToken"] = token; request["approved"] = true;
                var response = await Run(request, true); token = null; apply.Enabled = false;
                if (response != null) {
                    object value; var preparedResult = response.TryGetValue("result", out value) ? value as Dictionary<string, object> : null;
                    home.Text = preparedResult == null ? target.Text : Value(preparedResult, "target");
                    previewState.Text = "独立候选已创建，可以运行下方检查。";
                } else previewState.Text = "创建未完成。请查看候选状态；重试时使用全新目标并重新预览。";
            };
            check.Click += async delegate {
                var request = Request("dsh-candidate-check"); Put(request, "home", home, false); Put(request, "dshInstall", install, false);
                request["checkKind"] = new string[] { "files", "client", "resume", "project" }[kind.SelectedIndex];
                if (kind.SelectedIndex == 3) Put(request, "projectFile", projectFile, false);
                await Run(request, false);
            };
        }
        void BuildSync() {
            var page = Page("项目轮换", "A、B 电脑需用同一初始包分别恢复和初始化。恢复容器指包含 project 子目录的外层目录。轮换仅同步项目文件；每次换机前导出，在另一端预览后导入。");
            var workspace = Field(page, "恢复容器目录", "folder", false);
            var incoming = Field(page, "初始包 / 传入包", "open", false);
            var output = Field(page, "导出包（新路径）", "save", false);
            var password = Field(page, "包密码", null, true);
            var confirm = Field(page, "导出时再次输入", null, true);
            var quiet = Quiet(page); var flow = Actions(page);
            var state = Action(flow, "查看状态", false); var init = Action(flow, "首次建立基线", false);
            var export = Action(flow, "导出本机项目", false); var preview = Action(flow, "1. 预览传入变更", false);
            var apply = Action(flow, "2. 确认导入", true); apply.Enabled = false;
            string token = null; int deletions = 0;
            EventHandler invalidate = delegate { token = null; apply.Enabled = false; };
            workspace.TextChanged += invalidate; incoming.TextChanged += invalidate; password.TextChanged += invalidate;
            Func<string, Dictionary<string, object>> make = delegate(string operation) {
                var request = Request(operation); Put(request, "workspace", workspace, false); Put(request, "packageFile", incoming, false);
                Put(request, "output", output, false); Put(request, "password", password, false); Put(request, "confirmPassword", confirm, false);
                request["quiescent"] = quiet.Checked; return request;
            };
            state.Click += async delegate { await Run(make("sync-status"), false); token = null; apply.Enabled = false; };
            init.Click += async delegate {
                if (!quiet.Checked) { Explain("请先停止写入并勾选确认。"); return; }
                if (!Confirm("用选定初始包核对恢复内容并建立项目轮换基线？\r\n另一台电脑应使用同一初始包，分别恢复和初始化。")) return;
                var request = make("sync-init"); request["approved"] = true; await Run(request, true);
            };
            export.Click += async delegate { await Run(make("sync-export"), true); token = null; apply.Enabled = false; };
            preview.Click += async delegate {
                token = null; apply.Enabled = false; var response = await Run(make("sync-preview"), false);
                if (response != null) { token = Value(response, "previewToken"); apply.Enabled = Flag(response, "canApply"); deletions = Convert.ToInt32(response["deletions"]); }
            };
            apply.Click += async delegate {
                if (!quiet.Checked) { Explain("请先停止写入并勾选确认。"); return; }
                string message = "确认按当前预览更新以下恢复容器中的项目文件？\r\n" + workspace.Text;
                if (deletions > 0) message += "\r\n\r\n将删除 " + deletions + " 个文件。请先审阅下方的删除列表；确认即授权这些删除。";
                if (!Confirm(message)) return;
                var request = make("sync-import"); request["previewToken"] = token; request["approved"] = true; request["allowDelete"] = deletions > 0;
                await Run(request, true); token = null; apply.Enabled = false;
            };
        }
        void BuildEnvironment() {
            var page = Page("环境检查", "对照包内环境清单检查技能、PATH 与变量存在状态。不会安装技能、执行配置命令或连接 MCP；配置值、服务授权及版本兼容需按迁移说明继续核对。");
            var package = Field(page, "备份包", "open", false);
            var skills = Field(page, "技能根目录（可选）", "folder", false);
            var password = Field(page, "备份密码", null, true);
            var flow = Actions(page);
            Action(flow, "只读检查环境", true).Click += async delegate {
                var request = Request("environment-check"); Put(request, "packageFile", package, false);
                Put(request, "targetSkills", skills, true); Put(request, "password", password, false); await Run(request, false);
            };
            Action(flow, "查看 WorkBuddy 归档报告", false).Click += async delegate {
                var request = Request("workbuddy-report"); Put(request, "packageFile", package, false);
                Put(request, "password", password, false); await Run(request, false);
            };
            Action(flow, "查看 DSH 归档报告", false).Click += async delegate {
                var request = Request("dsh-report"); Put(request, "packageFile", package, false);
                Put(request, "password", password, false); await Run(request, false);
            };
        }
        async Task<Dictionary<string, object>> Run(Dictionary<string, object> request, bool write) {
            if (busy) return null;
            busy = true; tabs.Enabled = false; progress.Visible = true; details.Enabled = false;
            string operation = Value(request, "operation");
            bool dsh = operation == "dsh-prepare-preview" || operation == "dsh-prepare" || operation == "dsh-candidate-check";
            status.ForeColor = Ink; status.Text = dsh ? "正在执行 DSH 操作，请等待完成…" : "正在处理，请等待校验完成…";
            result.Text = dsh ? "正在校验 DSH 数据与固定构建。准备及模拟检查可能需要数分钟，请等待结果。" : "正在执行所选操作。大备份包的认证与哈希校验可能需要较长时间。";
            try {
                string payload = json.Serialize(request);
                string raw = await DesktopBridge.Send(node, worker, payload);
                var response = json.Deserialize<Dictionary<string, object>>(raw);
                bool ok = Flag(response, "ok"); detailJson = raw;
                result.Text = Value(response, "summary"); status.Text = ok ? "操作完成" : "操作未完成，请查看原因";
                status.ForeColor = ok ? Ink : Color.FromArgb(153, 27, 27); details.Enabled = true;
                return ok ? response : null;
            } catch (Exception) {
                // Avoid surfacing request text, passwords, or deserializer excerpts.
                detailJson = ""; result.Text = dsh ? "无法完成 DSH 请求。请检查 Node.js 24.14+ 与程序文件。若已开始创建候选，请先检查目标状态；不完整目标不会被覆盖，重试需全新目录并重新预览。" : "无法完成桌面请求。请检查 Node.js 24.14+ 及程序文件。若已开始写入，先检查恢复目录或用 sync-status 查看任务状态，再决定后续操作。";
                status.Text = "通信或运行异常"; status.ForeColor = Color.FromArgb(153, 27, 27); return null;
            } finally {
                request.Clear(); busy = false; tabs.Enabled = true; progress.Visible = false;
                if (write) { foreach (var box in passwords) box.Clear(); foreach (var check in confirmations) check.Checked = false; }
            }
        }
        void ShowDetails() {
            using (var dialog = new Form { Text = "本次操作详情（可能包含本机路径）", Size = new Size(880, 620), StartPosition = FormStartPosition.CenterParent, Font = Font }) {
                var text = new TextBox { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Both, Dock = DockStyle.Fill, WordWrap = false };
                try { text.Text = Pretty(json.DeserializeObject(detailJson), 0); } catch { text.Text = "详情不可用"; }
                dialog.Controls.Add(text); dialog.ShowDialog(this);
            }
        }
        string Pretty(object value, int depth) {
            var dict = value as Dictionary<string, object>;
            if (dict != null) { var items = new List<string>(); foreach (var pair in dict) items.Add(new string(' ', (depth + 1) * 2) + json.Serialize(pair.Key) + ": " + Pretty(pair.Value, depth + 1)); return "{\r\n" + String.Join(",\r\n", items) + "\r\n" + new string(' ', depth * 2) + "}"; }
            var array = value as object[];
            if (array != null) { var items = new List<string>(); foreach (var item in array) items.Add(new string(' ', (depth + 1) * 2) + Pretty(item, depth + 1)); return "[\r\n" + String.Join(",\r\n", items) + "\r\n" + new string(' ', depth * 2) + "]"; }
            return json.Serialize(value);
        }
        static string Value(Dictionary<string, object> data, string key) { object value; return data.TryGetValue(key, out value) && value != null ? value.ToString() : ""; }
        static bool Flag(Dictionary<string, object> data, string key) { object value; return data.TryGetValue(key, out value) && value is bool && (bool)value; }
        bool Confirm(string message) { return MessageBox.Show(this, message, "确认当前预览", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.OK; }
        void Explain(string message) { status.Text = "需要补充确认"; result.Text = message; }
        void Pick(TextBox box, string kind) {
            if (kind == "folder") {
                using (var dialog = new FolderBrowserDialog { Description = box.AccessibleName, ShowNewFolderButton = false }) {
                    if (Directory.Exists(box.Text)) dialog.SelectedPath = box.Text;
                    if (dialog.ShowDialog(this) == DialogResult.OK) box.Text = dialog.SelectedPath;
                }
            } else if (kind == "save" || kind == "target") {
                using (var dialog = new SaveFileDialog { Title = kind == "target" ? "选择已有父目录，填写尚不存在的新目录名" : "新备份包", Filter = kind == "target" ? "新目录名|*.*" : "加密备份包|*.awbackup", AddExtension = kind != "target", DefaultExt = kind == "target" ? "" : "awbackup", OverwritePrompt = true }) {
                    if (dialog.ShowDialog(this) == DialogResult.OK) box.Text = dialog.FileName;
                }
            } else {
                using (var dialog = new OpenFileDialog { Title = box.AccessibleName, Filter = kind == "config" ? "MCP 配置|*.json;*.toml|所有文件|*.*" : "加密备份包|*.awbackup", CheckFileExists = true }) {
                    if (dialog.ShowDialog(this) == DialogResult.OK) box.Text = dialog.FileName;
                }
            }
        }
    }
    public static class Program {
        static string FindNode(string root) {
            var candidates = new List<string>(); candidates.Add(Path.Combine(root, "desktop", "runtime", "node.exe"));
            foreach (string folder in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
                try { if (folder.Trim().Length > 0) candidates.Add(Path.Combine(folder.Trim(' ', '"'), "node.exe")); } catch (ArgumentException) { }
            }
            candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "node", "bin", "node.exe"));
            foreach (string candidate in candidates) if (File.Exists(candidate)) return candidate;
            return null;
        }
        [STAThread] public static void Main() {
            Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
            string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
            string node = FindNode(root);
            if (node == null || !File.Exists(Path.Combine(root, "src", "desktop-worker.js"))) {
                MessageBox.Show("请保留完整项目目录，并安装 Node.js 24.14+ 到 PATH；也可将已有 Node 运行时放到 desktop/runtime/node.exe。", "无法启动桌面入口"); return;
            }
            Application.Run(new BackupForm(node, root));
        }
    }
}
