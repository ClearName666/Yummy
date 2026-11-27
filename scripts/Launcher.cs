using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

class YummyLauncher
{
    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            string rootDir = AppDomain.CurrentDomain.BaseDirectory;
            string targetExe = Path.Combine(rootDir, @"dist\YummyOLED-win32-x64\YummyOLED.exe");

            if (!File.Exists(targetExe))
            {
                MessageBox.Show(
                    "Не найден исполняемый файл движка:\n" + targetExe,
                    "YummyOLED Anime",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = targetExe;
            psi.WorkingDirectory = Path.GetDirectoryName(targetExe);
            if (args != null && args.Length > 0)
            {
                psi.Arguments = string.Join(" ", args);
            }
            psi.UseShellExecute = false;
            Process.Start(psi);
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                "Ошибка запуска YummyOLED:\n" + ex.Message,
                "YummyOLED Anime",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }
    }
}
