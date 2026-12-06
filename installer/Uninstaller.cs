using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Yummy Uninstaller & Maintenance")]
[assembly: AssemblyDescription("Modern Uninstaller and Reinstaller for Yummy Anime Desktop")]
[assembly: AssemblyCompany("ClearName666")]
[assembly: AssemblyProduct("Yummy")]
[assembly: AssemblyVersion("2.1.0.2")]
[assembly: AssemblyFileVersion("2.1.0.2")]

namespace YummyUninstaller
{
    static class NativeMethods
    {
        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, int wParam, int lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, int dwFlags);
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
            Font = new Font("Segoe UI Semibold", 9.8f, FontStyle.Bold);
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
            using (GraphicsPath path = RoundedRect(rect, 10))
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

    class UninstallerForm : Form
    {
        private readonly string _installDir;
        private readonly bool _reinstallDefault;
        private CheckBox _wipeDataCheck;
        private Label _statusLabel;
        private Panel _progressTrack;
        private Panel _progressFill;
        private OledButton _uninstallBtn;
        private OledButton _reinstallBtn;
        private OledButton _cancelBtn;
        private bool _busy;

        public UninstallerForm(string installDir, bool reinstallDefault)
        {
            _installDir = installDir;
            _reinstallDefault = reinstallDefault;

            Text = "Удаление и обслуживание Yummy";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(560, 370);
            BackColor = Color.FromArgb(6, 6, 10);
            ForeColor = Color.White;
            DoubleBuffered = true;
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);

            BuildUI();
        }

        private void BuildUI()
        {
            Panel titleBar = new Panel { Dock = DockStyle.Top, Height = 48, BackColor = Color.Black };
            titleBar.MouseDown += (s, e) =>
            {
                if (e.Button == MouseButtons.Left)
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(Handle, 0xA1, 0x2, 0);
                }
            };

            Label brand = new Label
            {
                Text = "●  YUMMY — УПРАВЛЕНИЕ ПРОГРАММОЙ",
                ForeColor = Color.FromArgb(255, 42, 95),
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(20, 15)
            };
            brand.MouseDown += (s, e) =>
            {
                if (e.Button == MouseButtons.Left)
                {
                    NativeMethods.ReleaseCapture();
                    NativeMethods.SendMessage(Handle, 0xA1, 0x2, 0);
                }
            };

            Button closeX = new Button
            {
                Text = "✕",
                FlatStyle = FlatStyle.Flat,
                Size = new Size(40, 32),
                Location = new Point(Width - 48, 8),
                ForeColor = Color.FromArgb(160, 165, 185),
                BackColor = Color.Black,
                Cursor = Cursors.Hand
            };
            closeX.FlatAppearance.BorderSize = 0;
            closeX.Click += (s, e) => { if (!_busy) Close(); };

            titleBar.Controls.Add(brand);
            titleBar.Controls.Add(closeX);
            Controls.Add(titleBar);

            Label heading = new Label
            {
                Text = _reinstallDefault ? "Переустановка или удаление Yummy" : "Удаление программы Yummy",
                Font = new Font("Segoe UI", 15f, FontStyle.Bold),
                ForeColor = Color.White,
                AutoSize = true,
                Location = new Point(28, 68)
            };
            Controls.Add(heading);

            Label desc = new Label
            {
                Text = "Папка программы: " + _installDir + "\nВыберите полное удаление всех компонентов с компьютера или чистую переустановку.",
                Font = new Font("Segoe UI", 9.5f),
                ForeColor = Color.FromArgb(162, 166, 186),
                Size = new Size(504, 44),
                Location = new Point(30, 104)
            };
            Controls.Add(desc);

            _wipeDataCheck = new CheckBox
            {
                Text = "Удалить все данные сессий, кэш Chromium и настройки (полная очистка профиля)",
                Checked = false,
                Font = new Font("Segoe UI", 9.5f),
                ForeColor = Color.FromArgb(230, 232, 240),
                AutoSize = true,
                Location = new Point(32, 162),
                Cursor = Cursors.Hand
            };
            Controls.Add(_wipeDataCheck);

            _statusLabel = new Label
            {
                Text = "Готов к выполнению",
                Font = new Font("Segoe UI", 9f),
                ForeColor = Color.FromArgb(145, 150, 170),
                Size = new Size(500, 22),
                Location = new Point(30, 212)
            };
            Controls.Add(_statusLabel);

            _progressTrack = new Panel
            {
                Size = new Size(500, 8),
                Location = new Point(30, 240),
                BackColor = Color.FromArgb(22, 22, 32)
            };
            _progressFill = new Panel
            {
                Size = new Size(0, 8),
                Location = new Point(0, 0),
                BackColor = Color.FromArgb(255, 42, 95)
            };
            _progressTrack.Controls.Add(_progressFill);
            Controls.Add(_progressTrack);

            _uninstallBtn = new OledButton
            {
                Text = "Удалить целиком",
                IsPrimary = !_reinstallDefault,
                Size = new Size(176, 40),
                Location = new Point(30, 294)
            };
            _uninstallBtn.Click += (s, e) => StartFullUninstall();

            _reinstallBtn = new OledButton
            {
                Text = "Переустановить с GitHub",
                IsPrimary = _reinstallDefault,
                Size = new Size(204, 40),
                Location = new Point(216, 294)
            };
            _reinstallBtn.Click += (s, e) => StartOnlineReinstall();

            _cancelBtn = new OledButton
            {
                Text = "Отмена",
                IsPrimary = false,
                Size = new Size(100, 40),
                Location = new Point(430, 294)
            };
            _cancelBtn.Click += (s, e) => { if (!_busy) Close(); };

            Controls.Add(_uninstallBtn);
            Controls.Add(_reinstallBtn);
            Controls.Add(_cancelBtn);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (Pen borderPen = new Pen(Color.FromArgb(35, 255, 255, 255), 1f))
            {
                e.Graphics.DrawRectangle(borderPen, 0, 0, Width - 1, Height - 1);
            }
        }

        private void SetProgress(int pct, string msg)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action(() => SetProgress(pct, msg)));
                return;
            }
            int clamped = Math.Max(0, Math.Min(100, pct));
            _progressFill.Width = (int)(500 * (clamped / 100.0));
            _statusLabel.Text = msg;
        }

        private void LockButtons()
        {
            _busy = true;
            _uninstallBtn.Enabled = false;
            _reinstallBtn.Enabled = false;
            _cancelBtn.Enabled = false;
            _wipeDataCheck.Enabled = false;
        }

        private void StartFullUninstall()
        {
            bool wipeData = _wipeDataCheck.Checked;
            LockButtons();

            Thread worker = new Thread(() =>
            {
                try
                {
                    Program.PerformUninstallEngine(_installDir, wipeData, SetProgress);
                    Invoke(new Action(() =>
                    {
                        _busy = false;
                        MessageBox.Show(
                            this,
                            "Программа Yummy и все выбранные компоненты полностью удалены с вашего компьютера.",
                            "Удаление завершено",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information
                        );
                        Close();
                    }));
                }
                catch (Exception ex)
                {
                    Invoke(new Action(() =>
                    {
                        _busy = false;
                        MessageBox.Show(this, "Ошибка при удалении:\n" + ex.Message, "Yummy", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        Close();
                    }));
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void StartOnlineReinstall()
        {
            LockButtons();
            try
            {
                SetProgress(60, "Открытие страницы загрузок GitHub...");
                Process.Start(new ProcessStartInfo("https://github.com/ClearName666/Yummy/releases/latest")
                {
                    UseShellExecute = true
                });
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "Откройте в браузере:\nhttps://github.com/ClearName666/Yummy/releases/latest\n\n(" + ex.Message + ")", "Yummy", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            _busy = false;
            Close();
        }
    }

    static class Program
    {
        private const string UNINSTALL_REG_KEY = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\YummyOLED";

        [STAThread]
        static int Main(string[] args)
        {
            NativeMethods.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silent = false;
            bool wipeDataSilent = false;
            bool reinstallMode = false;
            string installDir = Path.GetDirectoryName(Application.ExecutablePath);

            foreach (string a in args ?? new string[0])
            {
                if (string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (string.Equals(a, "/WIPE-DATA", StringComparison.OrdinalIgnoreCase))
                {
                    wipeDataSilent = true;
                }
                else if (string.Equals(a, "/reinstall", StringComparison.OrdinalIgnoreCase))
                {
                    reinstallMode = true;
                }
                else if (a.StartsWith("--dir=", StringComparison.OrdinalIgnoreCase))
                {
                    installDir = a.Substring(6).Trim('"');
                }
            }

            if (silent)
            {
                PerformUninstallEngine(installDir, wipeDataSilent, (p, m) => { });
                return 0;
            }

            UninstallerForm form = new UninstallerForm(installDir, reinstallMode);
            Application.Run(form);
            return 0;
        }

        public static void PerformUninstallEngine(string installDir, bool wipeUserData, Action<int, string> progress)
        {
            progress(10, "Завершение запущенных процессов Yummy...");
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
            Thread.Sleep(900);

            progress(30, "Удаление ярлыков Рабочего стола и меню «Пуск»...");
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                foreach (string lnk in new[] { "Yummy.lnk", "YummyOLED.lnk", "YummyOLED Anime.lnk" })
                {
                    string p = Path.Combine(desktop, lnk);
                    if (File.Exists(p)) File.Delete(p);
                }

                string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                foreach (string smName in new[] { "Yummy", "YummyOLED" })
                {
                    string startMenuFolder = Path.Combine(programs, smName);
                    if (Directory.Exists(startMenuFolder))
                    {
                        Directory.Delete(startMenuFolder, true);
                    }
                }
            }
            catch { }

            progress(50, "Очистка записей реестра Windows...");
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(UNINSTALL_REG_KEY, false);
            }
            catch { }

            if (wipeUserData)
            {
                progress(70, "Удаление кэша и пользовательских данных...");
                try
                {
                    string localData = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "YummyOLED"
                    );
                    ForceDeleteDirectory(localData);
                }
                catch { }
            }

            progress(88, "Удаление всех файлов программы...");
            if (!string.IsNullOrEmpty(installDir) && Directory.Exists(installDir))
            {
                ForceDeleteDirectory(installDir);
            }

            progress(100, "Удаление успешно завершено!");
        }

        private static void ForceDeleteDirectory(string targetDir)
        {
            if (string.IsNullOrEmpty(targetDir) || !Directory.Exists(targetDir)) return;
            string selfExe = Path.GetFullPath(Application.ExecutablePath);
            foreach (string file in Directory.GetFiles(targetDir, "*", SearchOption.AllDirectories))
            {
                try
                {
                    File.SetAttributes(file, FileAttributes.Normal);
                    if (string.Equals(Path.GetFullPath(file), selfExe, StringComparison.OrdinalIgnoreCase))
                    {
                        NativeMethods.MoveFileExW(file, null, 0x4);
                    }
                    else
                    {
                        File.Delete(file);
                    }
                }
                catch { }
            }
            foreach (string dir in Directory.GetDirectories(targetDir, "*", SearchOption.AllDirectories))
            {
                try
                {
                    File.SetAttributes(dir, FileAttributes.Normal);
                    Directory.Delete(dir, true);
                }
                catch { }
            }
            try
            {
                File.SetAttributes(targetDir, FileAttributes.Normal);
                Directory.Delete(targetDir, true);
            }
            catch
            {
                NativeMethods.MoveFileExW(targetDir, null, 0x4);
            }
        }
    }
}
