using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Yummy Setup")]
[assembly: AssemblyDescription("Windows Installer for Yummy Anime Desktop")]
[assembly: AssemblyCompany("ClearName666")]
[assembly: AssemblyProduct("Yummy")]
[assembly: AssemblyVersion("2.1.0.2")]
[assembly: AssemblyFileVersion("2.1.0.2")]

namespace YummyInstaller
{
    static class NativeMethods
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, int wParam, int lParam);
    }

    [ComImport]
    [Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink
    {
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("000214F9-0000-0000-C000-000000000046")]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cchMaxPath, IntPtr pfd, int fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cchMaxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cchMaxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cchMaxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cchIconPath, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, int dwReserved);
        void Resolve(IntPtr hwnd, int fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    class OledButton : Button
    {
        public bool IsPrimary { get; set; }
        private bool _hover;

        public OledButton()
        {
            FlatStyle = FlatStyle.Flat;
            FlatAppearance.BorderSize = 0;
            Cursor = Cursors.Hand;
            Font = new Font("Segoe UI Semibold", 10f, FontStyle.Bold);
            ForeColor = Color.White;
            BackColor = Color.Transparent;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        }

        protected override void OnMouseEnter(EventArgs e) { _hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hover = false; Invalidate(); base.OnMouseLeave(e); }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            e.Graphics.Clear(Color.FromArgb(6, 6, 10));
            Rectangle rect = new Rectangle(1, 1, Width - 3, Height - 3);
            using (GraphicsPath path = RoundedRect(rect, 11))
            {
                if (!Enabled)
                {
                    using (SolidBrush b = new SolidBrush(Color.FromArgb(24, 24, 34)))
                        e.Graphics.FillPath(b, path);
                }
                else if (IsPrimary)
                {
                    Color c1 = _hover ? Color.FromArgb(255, 62, 112) : Color.FromArgb(255, 42, 95);
                    Color c2 = _hover ? Color.FromArgb(225, 28, 82) : Color.FromArgb(205, 18, 68);
                    using (LinearGradientBrush b = new LinearGradientBrush(rect, c1, c2, 135f))
                        e.Graphics.FillPath(b, path);
                }
                else
                {
                    Color bg = _hover ? Color.FromArgb(28, 28, 42) : Color.FromArgb(16, 16, 24);
                    using (SolidBrush b = new SolidBrush(bg))
                        e.Graphics.FillPath(b, path);
                    using (Pen p = new Pen(Color.FromArgb(_hover ? 75 : 38, 255, 255, 255), 1f))
                        e.Graphics.DrawPath(p, path);
                }
            }
            TextRenderer.DrawText(
                e.Graphics,
                Text,
                Font,
                rect,
                Enabled ? Color.White : Color.FromArgb(120, 125, 140),
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter
            );
        }

        private static GraphicsPath RoundedRect(Rectangle b, int r)
        {
            int d = r * 2;
            GraphicsPath path = new GraphicsPath();
            path.AddArc(b.X, b.Y, d, d, 180, 90);
            path.AddArc(b.Right - d, b.Y, d, d, 270, 90);
            path.AddArc(b.Right - d, b.Bottom - d, d, d, 0, 90);
            path.AddArc(b.X, b.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    class SetupWizardForm : Form
    {
        private TextBox _pathBox;
        private Label _diskSpaceLabel;
        private CheckBox _desktopCheck;
        private CheckBox _startMenuCheck;
        private CheckBox _launchAfterCheck;
        private Panel _configPanel;
        private Panel _progressPanel;
        private Label _progressTitle;
        private Label _progressDetail;
        private Panel _progressFill;
        private OledButton _installBtn;
        private OledButton _cancelBtn;
        private bool _installing;
        private bool _completed;
        private string _finalInstalledExe;

        public SetupWizardForm(string defaultDir)
        {
            Text = "Установка Yummy v" + Program.APP_VERSION;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(620, 440);
            BackColor = Color.FromArgb(6, 6, 10);
            ForeColor = Color.White;
            DoubleBuffered = true;
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);

            BuildUI(defaultDir);
            UpdateDiskSpaceInfo();
        }

        private void BuildUI(string defaultDir)
        {
            Panel titleBar = new Panel { Dock = DockStyle.Top, Height = 50, BackColor = Color.Black };
            titleBar.MouseDown += DragWindow;

            Label brand = new Label
            {
                Text = "●  YUMMY SETUP  •  v" + Program.APP_VERSION + " (Windows x64)",
                ForeColor = Color.FromArgb(255, 42, 95),
                Font = new Font("Segoe UI", 9.8f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(22, 16)
            };
            brand.MouseDown += DragWindow;

            Button minBtn = new Button
            {
                Text = "─",
                FlatStyle = FlatStyle.Flat,
                Size = new Size(38, 32),
                Location = new Point(Width - 88, 9),
                ForeColor = Color.FromArgb(160, 165, 185),
                BackColor = Color.Black,
                Cursor = Cursors.Hand
            };
            minBtn.FlatAppearance.BorderSize = 0;
            minBtn.Click += (s, e) => WindowState = FormWindowState.Minimized;

            Button closeBtn = new Button
            {
                Text = "✕",
                FlatStyle = FlatStyle.Flat,
                Size = new Size(38, 32),
                Location = new Point(Width - 46, 9),
                ForeColor = Color.FromArgb(160, 165, 185),
                BackColor = Color.Black,
                Cursor = Cursors.Hand
            };
            closeBtn.FlatAppearance.BorderSize = 0;
            closeBtn.Click += (s, e) => { if (!_installing) Close(); };

            titleBar.Controls.Add(brand);
            titleBar.Controls.Add(minBtn);
            titleBar.Controls.Add(closeBtn);
            Controls.Add(titleBar);

            Label heroTitle = new Label
            {
                Text = "Установка Yummy — Anime Desktop",
                Font = new Font("Segoe UI", 16.5f, FontStyle.Bold),
                ForeColor = Color.White,
                AutoSize = true,
                Location = new Point(30, 68)
            };
            Controls.Add(heroTitle);

            Label heroSub = new Label
            {
                Text = "Клиент для просмотра аниме на базе Chromium WebView2 с AdBlock, стопкой и апскейлом Anime4K.",
                Font = new Font("Segoe UI", 9.5f),
                ForeColor = Color.FromArgb(158, 164, 184),
                Size = new Size(560, 38),
                Location = new Point(32, 102)
            };
            Controls.Add(heroSub);

            // Config Page Panel
            _configPanel = new Panel
            {
                Location = new Point(30, 146),
                Size = new Size(560, 205),
                BackColor = Color.FromArgb(6, 6, 10)
            };

            Label dirLbl = new Label
            {
                Text = "Папка установки:",
                Font = new Font("Segoe UI Semibold", 9.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(215, 220, 235),
                AutoSize = true,
                Location = new Point(2, 4)
            };
            _configPanel.Controls.Add(dirLbl);

            Panel inputBorder = new Panel
            {
                Location = new Point(2, 28),
                Size = new Size(436, 36),
                BackColor = Color.FromArgb(14, 14, 22)
            };
            _pathBox = new TextBox
            {
                Text = defaultDir,
                BorderStyle = BorderStyle.None,
                BackColor = Color.FromArgb(14, 14, 22),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 10f),
                Location = new Point(10, 9),
                Width = 416
            };
            _pathBox.TextChanged += (s, e) => UpdateDiskSpaceInfo();
            inputBorder.Controls.Add(_pathBox);
            _configPanel.Controls.Add(inputBorder);

            OledButton browseBtn = new OledButton
            {
                Text = "Обзор...",
                IsPrimary = false,
                Location = new Point(448, 26),
                Size = new Size(108, 40)
            };
            browseBtn.Click += (s, e) =>
            {
                using (FolderBrowserDialog fbd = new FolderBrowserDialog())
                {
                    fbd.Description = "Выберите папку для установки Yummy";
                    fbd.SelectedPath = _pathBox.Text;
                    if (fbd.ShowDialog(this) == DialogResult.OK)
                    {
                        string sel = fbd.SelectedPath;
                        if (!sel.EndsWith("Yummy", StringComparison.OrdinalIgnoreCase) &&
                            !sel.EndsWith("YummyOLED", StringComparison.OrdinalIgnoreCase))
                            sel = Path.Combine(sel, "Yummy");
                        _pathBox.Text = sel;
                    }
                }
            };
            _configPanel.Controls.Add(browseBtn);

            _diskSpaceLabel = new Label
            {
                Text = "Требуется на диске: ~120 МБ",
                Font = new Font("Segoe UI", 8.8f),
                ForeColor = Color.FromArgb(130, 136, 155),
                AutoSize = true,
                Location = new Point(4, 70)
            };
            _configPanel.Controls.Add(_diskSpaceLabel);

            _desktopCheck = new CheckBox
            {
                Text = "Создать ярлык на Рабочем столе",
                Checked = true,
                Font = new Font("Segoe UI", 9.8f),
                ForeColor = Color.FromArgb(235, 238, 245),
                AutoSize = true,
                Location = new Point(4, 104),
                Cursor = Cursors.Hand
            };
            _startMenuCheck = new CheckBox
            {
                Text = "Добавить папку и деинсталлятор в меню «Пуск»",
                Checked = true,
                Font = new Font("Segoe UI", 9.8f),
                ForeColor = Color.FromArgb(235, 238, 245),
                AutoSize = true,
                Location = new Point(4, 134),
                Cursor = Cursors.Hand
            };
            _launchAfterCheck = new CheckBox
            {
                Text = "Запустить Yummy сразу после завершения установки",
                Checked = true,
                Font = new Font("Segoe UI", 9.8f),
                ForeColor = Color.FromArgb(235, 238, 245),
                AutoSize = true,
                Location = new Point(4, 164),
                Cursor = Cursors.Hand
            };

            _configPanel.Controls.Add(_desktopCheck);
            _configPanel.Controls.Add(_startMenuCheck);
            _configPanel.Controls.Add(_launchAfterCheck);
            Controls.Add(_configPanel);

            // Progress Page Panel
            _progressPanel = new Panel
            {
                Location = new Point(30, 156),
                Size = new Size(560, 190),
                BackColor = Color.FromArgb(6, 6, 10),
                Visible = false
            };

            _progressTitle = new Label
            {
                Text = "Распаковка файлов и настройка окружения...",
                Font = new Font("Segoe UI Semibold", 11f, FontStyle.Bold),
                ForeColor = Color.White,
                Size = new Size(550, 26),
                Location = new Point(2, 22)
            };
            _progressDetail = new Label
            {
                Text = "Подготовка архива...",
                Font = new Font("Segoe UI", 9.2f),
                ForeColor = Color.FromArgb(150, 155, 175),
                Size = new Size(550, 24),
                Location = new Point(2, 52)
            };

            Panel pTrack = new Panel
            {
                Location = new Point(2, 88),
                Size = new Size(552, 10),
                BackColor = Color.FromArgb(22, 22, 34)
            };
            _progressFill = new Panel
            {
                Location = new Point(0, 0),
                Size = new Size(0, 10),
                BackColor = Color.FromArgb(255, 42, 95)
            };
            pTrack.Controls.Add(_progressFill);

            _progressPanel.Controls.Add(_progressTitle);
            _progressPanel.Controls.Add(_progressDetail);
            _progressPanel.Controls.Add(pTrack);
            Controls.Add(_progressPanel);

            // Footer Buttons
            _installBtn = new OledButton
            {
                Text = "Установить Yummy →",
                IsPrimary = true,
                Size = new Size(220, 44),
                Location = new Point(370, 372)
            };
            _installBtn.Click += OnInstallClicked;

            _cancelBtn = new OledButton
            {
                Text = "Отмена",
                IsPrimary = false,
                Size = new Size(110, 44),
                Location = new Point(248, 372)
            };
            _cancelBtn.Click += (s, e) => { if (!_installing) Close(); };

            Controls.Add(_installBtn);
            Controls.Add(_cancelBtn);
        }

        private void DragWindow(object sender, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                NativeMethods.ReleaseCapture();
                NativeMethods.SendMessage(Handle, 0xA1, 0x2, 0);
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen borderPen = new Pen(Color.FromArgb(38, 255, 255, 255), 1f))
            {
                e.Graphics.DrawRectangle(borderPen, 0, 0, Width - 1, Height - 1);
            }
        }

        private void UpdateDiskSpaceInfo()
        {
            try
            {
                string root = Path.GetPathRoot(_pathBox.Text.Trim());
                if (!string.IsNullOrEmpty(root))
                {
                    DriveInfo di = new DriveInfo(root);
                    if (di.IsReady)
                    {
                        double freeGb = di.AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0);
                        _diskSpaceLabel.Text = string.Format("Требуется: ~120 МБ  •  Свободно на диске {0}: {1:0.0} ГБ", root.TrimEnd('\\'), freeGb);
                        return;
                    }
                }
            }
            catch { }
            _diskSpaceLabel.Text = "Требуется на диске: ~120 МБ";
        }

        private void SetProgress(int pct, string detail)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action(() => SetProgress(pct, detail)));
                return;
            }
            int clamped = Math.Max(0, Math.Min(100, pct));
            _progressFill.Width = (int)(552 * (clamped / 100.0));
            _progressDetail.Text = detail;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (_installing && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                return;
            }
            base.OnFormClosing(e);
        }

        private void OnInstallClicked(object sender, EventArgs e)
        {
            if (_completed)
            {
                if (_launchAfterCheck.Checked && !string.IsNullOrEmpty(_finalInstalledExe) && File.Exists(_finalInstalledExe))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = _finalInstalledExe,
                        WorkingDirectory = Path.GetDirectoryName(_finalInstalledExe),
                        UseShellExecute = true
                    });
                }
                Close();
                return;
            }

            string targetDir = _pathBox.Text.Trim();
            if (string.IsNullOrEmpty(targetDir))
            {
                MessageBox.Show(this, "Укажите папку для установки.", "Yummy Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            bool makeDesktop = _desktopCheck.Checked;
            bool makeStartMenu = _startMenuCheck.Checked;

            _installing = true;
            _configPanel.Visible = false;
            _progressPanel.Visible = true;
            _installBtn.Enabled = false;
            _cancelBtn.Enabled = false;

            Thread worker = new Thread(() =>
            {
                try
                {
                    _finalInstalledExe = Program.RunInstallation(targetDir, makeDesktop, makeStartMenu, false, 0, SetProgress);
                    Invoke(new Action(() =>
                    {
                        _installing = false;
                        _completed = true;
                        _progressTitle.Text = "✓ Yummy успешно установлен!";
                        _progressDetail.Text = "Папка: " + targetDir;
                        _progressFill.Width = 552;
                        _installBtn.Text = _launchAfterCheck.Checked ? "Запустить и выйти" : "Готово";
                        _installBtn.Enabled = true;
                    }));
                }
                catch (Exception ex)
                {
                    Invoke(new Action(() =>
                    {
                        _installing = false;
                        _configPanel.Visible = true;
                        _progressPanel.Visible = false;
                        _installBtn.Enabled = true;
                        _cancelBtn.Enabled = true;
                        MessageBox.Show(this, "Ошибка установки:\n" + ex.Message, "Yummy Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }
    }

    static class Program
    {
        public const string APP_VERSION = "2.1.0-beta.2";
        private const string PAYLOAD_RESOURCE_NAME = "Yummy.Payload.zip";
        private const string UNINSTALL_REG_KEY = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\YummyOLED";

        [STAThread]
        static int Main(string[] args)
        {
            NativeMethods.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silent = false;
            bool isUpdate = false;
            bool isPortable = false;
            bool relaunch = false;
            int waitPid = 0;
            string customDir = null;

            foreach (string a in args ?? new string[0])
            {
                if (string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (string.Equals(a, "/UPDATE", StringComparison.OrdinalIgnoreCase))
                {
                    isUpdate = true;
                }
                else if (string.Equals(a, "/PORTABLE", StringComparison.OrdinalIgnoreCase))
                {
                    isPortable = true;
                }
                else if (string.Equals(a, "/RELAUNCH", StringComparison.OrdinalIgnoreCase))
                {
                    relaunch = true;
                }
                else if (a.StartsWith("/PID=", StringComparison.OrdinalIgnoreCase))
                {
                    int.TryParse(a.Substring(5), out waitPid);
                }
                else if (a.StartsWith("/D=", StringComparison.OrdinalIgnoreCase))
                {
                    customDir = a.Substring(3).Trim('"');
                }
            }

            string defaultDir = !string.IsNullOrEmpty(customDir)
                ? customDir
                : GetExistingInstallLocation() ?? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Programs",
                    "YummyOLED"
                );

            if (silent)
            {
                try
                {
                    bool preservePortable = isPortable || (isUpdate && !File.Exists(Path.Combine(defaultDir, "installed-manifest.json")));
                    string exePath = RunInstallation(defaultDir, !isUpdate && !preservePortable, !isUpdate && !preservePortable, preservePortable, waitPid, (p, m) => { });
                    if (relaunch && File.Exists(exePath))
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = exePath,
                            WorkingDirectory = Path.GetDirectoryName(exePath),
                            UseShellExecute = true
                        });
                    }
                    return 0;
                }
                catch
                {
                    return 1;
                }
            }

            Application.Run(new SetupWizardForm(defaultDir));
            return 0;
        }

        private static string GetExistingInstallLocation()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UNINSTALL_REG_KEY))
                {
                    if (key != null)
                    {
                        string val = key.GetValue("InstallLocation") as string;
                        if (!string.IsNullOrEmpty(val)) return val;
                    }
                }
            }
            catch { }
            return null;
        }

        public static string RunInstallation(string targetDir, bool createDesktopShortcut, bool createStartMenu, bool portableMode, int waitPid, Action<int, string> progress)
        {
            progress(3, "Подготовка к установке...");
            if (waitPid > 0)
            {
                try
                {
                    using (Process running = Process.GetProcessById(waitPid))
                    {
                        running.WaitForExit(10000);
                    }
                }
                catch { }
            }

            // Close any running instances in targetDir gracefully first, then terminate if needed
            foreach (string procName in new[] { "YummyOLED", "YummyAnime" })
            {
                foreach (Process p in Process.GetProcessesByName(procName))
                {
                    using (p)
                    {
                        try
                        {
                            if (p.Id == Process.GetCurrentProcess().Id) continue;
                            if (p.CloseMainWindow())
                            {
                                p.WaitForExit(1500);
                            }
                            if (!p.HasExited)
                            {
                                p.Kill();
                                p.WaitForExit(4000);
                            }
                        }
                        catch { }
                    }
                }
            }
            Thread.Sleep(250);

            Directory.CreateDirectory(targetDir);

            // Clean up obsolete Electron v1.x runtime artifacts when upgrading to native Rust v2.0+
            foreach (string oldDir in new[] { "resources", "locales" })
            {
                try
                {
                    string dp = Path.Combine(targetDir, oldDir);
                    if (Directory.Exists(dp)) Directory.Delete(dp, true);
                }
                catch { }
            }
            foreach (string oldFile in new[] {
                "icudtl.dat", "v8_context_snapshot.bin", "snapshot_blob.bin",
                "ffmpeg.dll", "libEGL.dll", "libGLESv2.dll", "vulkan-1.dll",
                "d3dcompiler_47.dll", "dxcompiler.dll", "dxil.dll",
                "vk_swiftshader.dll", "vk_swiftshader_icd.json",
                "LICENSES.chromium.html", "LICENSE"
            })
            {
                try
                {
                    string fp = Path.Combine(targetDir, oldFile);
                    if (File.Exists(fp)) File.Delete(fp);
                }
                catch { }
            }
            try
            {
                foreach (string pak in Directory.GetFiles(targetDir, "*.pak"))
                {
                    try { File.Delete(pak); } catch { }
                }
            }
            catch { }

            long totalExtractedBytes = 0;

            using (Stream resStream = Assembly.GetExecutingAssembly().GetManifestResourceStream(PAYLOAD_RESOURCE_NAME))
            {
                if (resStream == null)
                    throw new Exception("Не найден встроенный архив установки " + PAYLOAD_RESOURCE_NAME);

                using (ZipArchive archive = new ZipArchive(resStream, ZipArchiveMode.Read))
                {
                    int totalEntries = Math.Max(1, archive.Entries.Count);
                    int idx = 0;

                    string normTargetPrefix = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;

                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        idx++;
                        string relPath = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        string fullDest = Path.GetFullPath(Path.Combine(targetDir, relPath));

                        if (!fullDest.StartsWith(normTargetPrefix, StringComparison.OrdinalIgnoreCase))
                            continue;

                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            Directory.CreateDirectory(fullDest);
                            continue;
                        }

                        Directory.CreateDirectory(Path.GetDirectoryName(fullDest));
                        for (int attempt = 0; attempt < 6; attempt++)
                        {
                            try
                            {
                                entry.ExtractToFile(fullDest, true);
                                break;
                            }
                            catch
                            {
                                if (attempt == 5) throw;
                                Thread.Sleep(450);
                            }
                        }
                        totalExtractedBytes += entry.Length;

                        if (idx % 4 == 0 || idx == totalEntries)
                        {
                            int pct = 8 + (int)((idx / (double)totalEntries) * 80.0);
                            progress(pct, "Распаковка: " + entry.Name);
                        }
                    }
                }
            }

            string mainExe = Path.Combine(targetDir, "YummyOLED.exe");
            string uninstallExe = Path.Combine(targetDir, "Uninstall-YummyOLED.exe");

            if (!portableMode)
            {
                // Write standard installation manifest so app uses %LocalAppData%\YummyOLED for user data
                string manifestJson = "{\n  \"installed\": true,\n  \"version\": \"" + APP_VERSION + "\",\n  \"installedAt\": \"" + DateTime.UtcNow.ToString("o") + "\"\n}\n";
                File.WriteAllText(Path.Combine(targetDir, "installed-manifest.json"), manifestJson, Encoding.UTF8);

                progress(92, "Регистрация в «Установленных приложениях» Windows...");
                RegisterInWindowsUninstall(targetDir, mainExe, uninstallExe, totalExtractedBytes);
            }

            string desktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            string oldDesktopLnk = Path.Combine(desktopDir, "YummyOLED.lnk");
            bool hadOldDesktop = File.Exists(oldDesktopLnk);
            string desktopLnk = Path.Combine(desktopDir, "Yummy.lnk");
            if (createDesktopShortcut || File.Exists(desktopLnk) || (hadOldDesktop && !portableMode))
            {
                progress(96, "Создание ярлыка на Рабочем столе...");
                try { if (hadOldDesktop) File.Delete(oldDesktopLnk); } catch { }
                CreateWindowsShortcut(desktopLnk, mainExe, targetDir, "Yummy — Anime Desktop Client", mainExe);
            }

            string programsDir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string oldSmDir = Path.Combine(programsDir, "YummyOLED");
            bool hadOldSm = Directory.Exists(oldSmDir);
            string smDir = Path.Combine(programsDir, "Yummy");
            if (createStartMenu || Directory.Exists(smDir) || (hadOldSm && !portableMode))
            {
                progress(98, "Добавление в меню «Пуск»...");
                try { if (hadOldSm) Directory.Delete(oldSmDir, true); } catch { }
                Directory.CreateDirectory(smDir);
                CreateWindowsShortcut(Path.Combine(smDir, "Yummy.lnk"), mainExe, targetDir, "Yummy — Anime Desktop", mainExe);
                CreateWindowsShortcut(Path.Combine(smDir, "Удалить Yummy.lnk"), uninstallExe, targetDir, "Удаление или переустановка Yummy", uninstallExe);
            }

            progress(100, "Установка успешно завершена!");
            return mainExe;
        }

        private static void RegisterInWindowsUninstall(string targetDir, string mainExe, string uninstallExe, long sizeBytes)
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UNINSTALL_REG_KEY))
            {
                if (key == null) return;
                key.SetValue("DisplayName", "Yummy — Anime Desktop", RegistryValueKind.String);
                key.SetValue("DisplayVersion", APP_VERSION, RegistryValueKind.String);
                key.SetValue("Publisher", "ClearName666", RegistryValueKind.String);
                key.SetValue("DisplayIcon", mainExe + ",0", RegistryValueKind.String);
                key.SetValue("InstallLocation", targetDir, RegistryValueKind.String);
                key.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"), RegistryValueKind.String);
                key.SetValue("UninstallString", "\"" + uninstallExe + "\"", RegistryValueKind.String);
                key.SetValue("QuietUninstallString", "\"" + uninstallExe + "\" /S", RegistryValueKind.String);
                key.SetValue("ModifyPath", "\"" + uninstallExe + "\" /reinstall", RegistryValueKind.String);
                key.SetValue("URLInfoAbout", "https://github.com/ClearName666/Yummy", RegistryValueKind.String);
                key.SetValue("EstimatedSize", (int)Math.Max(1024, sizeBytes / 1024), RegistryValueKind.DWord);
                key.SetValue("NoModify", 0, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 0, RegistryValueKind.DWord);
            }
        }

        private static void CreateWindowsShortcut(string shortcutPath, string targetExe, string workingDir, string description, string iconLocation)
        {
            try
            {
                IShellLinkW link = (IShellLinkW)new ShellLink();
                link.SetPath(targetExe);
                link.SetWorkingDirectory(workingDir);
                link.SetDescription(description);
                link.SetIconLocation(iconLocation, 0);
                System.Runtime.InteropServices.ComTypes.IPersistFile persist =
                    (System.Runtime.InteropServices.ComTypes.IPersistFile)link;
                persist.Save(shortcutPath, false);
            }
            catch { }
        }
    }
}
