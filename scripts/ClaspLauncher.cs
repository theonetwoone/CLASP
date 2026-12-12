using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        try
        {
            string root = Path.GetDirectoryName(Application.ExecutablePath);
            string electron = Path.Combine(root, "node_modules", "electron", "dist", "electron.exe");
            if (!File.Exists(electron))
            {
                MessageBox.Show("CLASP runtime missing:\n" + electron, "CLASP", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            var psi = new ProcessStartInfo(electron)
            {
                WorkingDirectory = root,
                UseShellExecute = false,
                Arguments = "." + QuoteArguments(args)
            };
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            try
            {
                string logDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "clasp");
                Directory.CreateDirectory(logDir);
                File.AppendAllText(Path.Combine(logDir, "launch.log"), DateTime.Now + " launcher error: " + ex + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
            MessageBox.Show("CLASP could not start:\n" + ex.Message, "CLASP", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static string QuoteArguments(string[] args)
    {
        if (args == null || args.Length == 0) return string.Empty;
        var sb = new StringBuilder();
        foreach (string arg in args)
        {
            sb.Append(' ');
            if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0)
            {
                sb.Append(arg);
                continue;
            }
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { backslashes++; continue; }
                if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                    sb.Append(c);
                }
            }
            sb.Append('\\', backslashes * 2);
            sb.Append('"');
        }
        return sb.ToString();
    }
}
