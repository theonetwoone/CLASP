// Compiled as WinExe. The app copies this helper into its private update folder.
// No shell, console window, script interpreter or additional runtime installer.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class UpdateWindow : Form {
    private readonly Label status;
    private readonly string[] args;
    private readonly string folder = AppDomain.CurrentDomain.BaseDirectory;

    private UpdateWindow(string[] args) {
        this.args = args;
        Text = "CLASP Update";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(440, 158);
        ControlBox = false;
        BackColor = Color.FromArgb(20, 23, 18);
        Controls.Add(new Label {
            Location = new Point(24, 21), Size = new Size(392, 34),
            Font = new Font("Segoe UI", 15, FontStyle.Bold),
            ForeColor = Color.FromArgb(202, 255, 0), Text = "CLASP   /   UPDATE"
        });
        status = new Label {
            Location = new Point(24, 62), Size = new Size(392, 48),
            Font = new Font("Segoe UI", 10), ForeColor = Color.White,
            Text = "Waiting for CLASP to close…"
        };
        Controls.Add(status);
        Controls.Add(new ProgressBar {
            Location = new Point(24, 121), Size = new Size(392, 10),
            Style = ProgressBarStyle.Marquee
        });
        Shown += Run;
    }

    private Process StartVerifiedSetup(string file, string sha256) {
        // Keep writes and renames excluded from verification through CreateProcess.
        using (var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha = SHA256.Create()) {
            var actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
            if (!actual.Equals(sha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("The download changed. Open CLASP and download the update again.");
            // The regular interactive setup detects the existing installation and
            // lets the user confirm its location. Do not skip its directory page.
            return Process.Start(new ProcessStartInfo(file) {
                UseShellExecute = false, WorkingDirectory = folder
            });
        }
    }

    private async void Run(object sender, EventArgs e) {
        string setup = null;
        try {
            int pid;
            if (args.Length != 4 || !int.TryParse(args[0], out pid) || pid < 1 ||
                !Regex.IsMatch(args[1], @"\A\d+\.\d+\.\d+\z") ||
                !Regex.IsMatch(args[2], @"\A[0-9a-f]{64}\z") ||
                !Path.GetFileName(args[3]).Equals("CLASP.exe", StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(args[3]))
                throw new InvalidDataException("Open CLASP and use Check for updates to start Setup.");
            string version = args[1];
            Text = "CLASP " + version + " Update";
            using (var owner = Process.GetProcessById(pid)) {
                if (!owner.MainModule.FileName.Equals(args[3], StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("The running CLASP installation changed. Please try again.");
                // Electron stays open until this handshake succeeds.
                using (File.Create(Path.Combine(folder, "ready"))) {}
                if (!await Task.Run(() => owner.WaitForExit(120000)))
                    throw new TimeoutException("CLASP is still open. Finish your work and try the update again.");
            }
            if (!File.Exists(Path.Combine(folder, "confirmed"))) return;
            setup = Path.Combine(folder, "CLASP.Setup." + version + ".exe");
            status.Text = "Verifying the download before opening Setup…";
            using (var installer = await Task.Run(() => StartVerifiedSetup(setup, args[2]))) {
                Hide();
                await Task.Run(() => installer.WaitForExit());
                if (installer.ExitCode == 1) return; // User closed the wizard.
                if (installer.ExitCode != 0)
                    throw new IOException("Setup stopped (code " + installer.ExitCode + "). Close any other copies of CLASP and try again.");
            }
            var actual = FileVersionInfo.GetVersionInfo(args[3]);
            var installed = actual.ProductMajorPart + "." + actual.ProductMinorPart + "." + actual.ProductBuildPart;
            if (installed != version)
                throw new IOException("Setup finished, but this copy is still version " + installed +
                    ". Check which folder you selected in Setup.\n\n" + args[3]);
        } catch (Exception ex) {
            MessageBox.Show(ex.Message, "CLASP update incomplete", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        } finally {
            if (setup != null) {
                try { File.Delete(setup); } catch (IOException) {} catch (UnauthorizedAccessException) {}
            }
            Close();
        }
    }

    [STAThread]
    private static void Main(string[] args) {
        Application.EnableVisualStyles();
        Application.Run(new UpdateWindow(args));
    }
}
