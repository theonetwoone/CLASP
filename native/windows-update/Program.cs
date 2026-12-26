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
    private bool verified;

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

    // Match the exact installation, including a detached Link left over from
    // a previous session. Never signal or terminate an application.
    private static string ProcessBlocker(string file, string label, int owner, string[] owned) {
        string blocked = null;
        foreach (var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(file))) {
            using (process) {
                if (blocked != null || process.Id == owner || Array.IndexOf(owned, process.Id.ToString()) >= 0) continue;
                try {
                    if (String.Equals(process.MainModule.FileName, file, StringComparison.OrdinalIgnoreCase))
                        blocked = label + " (PID " + process.Id + ") is using " + Path.GetFileName(file) +
                            ". Close " + label + " and try the update again.";
                } catch (InvalidOperationException) { /* Process exited. */ }
                catch (System.ComponentModel.Win32Exception) { /* Other user. File checks still apply. */ }
            }
        }
        return blocked;
    }

    private static string LockedFile(string file, string advice) {
        try {
            using (File.Open(file, FileMode.Open, FileAccess.Read, FileShare.None)) {}
        } catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        catch (IOException ex) {
            int code = ex.HResult & 65535;
            if (code != 32 && code != 33) throw;
            return Path.GetFileName(file) + " is in use. " + advice;
        }
        return null;
    }

    private string Blocker(int owner, string[] owned) {
        var resources = Path.Combine(Path.GetDirectoryName(args[3]), "resources");
        var link = Path.Combine(resources, "CLASP-Link.exe");
        // The owner legitimately holds app.asar until it has quit.
        return ProcessBlocker(link, "CLASP Link", 0, new string[0])
            ?? ProcessBlocker(args[3], "CLASP", owner, owned)
            ?? LockedFile(link, "Close CLASP Link and try the update again.")
            ?? (owner > 0 ? null : LockedFile(Path.Combine(resources, "app.asar"), "Close other copies of CLASP and try again."));
    }

    private async Task<string> WaitForRelease(int owner, int timeoutMs) {
        var clock = Stopwatch.StartNew();
        var owned = owner == 0 ? new string[0] :
            (Environment.GetEnvironmentVariable("CLASP_UPDATE_OWNED_PIDS") ?? "").Split(',');
        for (;;) {
            string reason = await Task.Run(() => Blocker(owner, owned));
            if (reason == null || clock.ElapsedMilliseconds >= timeoutMs) return reason;
            await Task.Delay(250);
        }
    }

    private async Task<Process> StartVerifiedSetup(string file, string sha256) {
        // Keep writes and renames excluded from verification through CreateProcess.
        using (var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha = SHA256.Create()) {
            var actual = BitConverter.ToString(await Task.Run(() => sha.ComputeHash(stream))).Replace("-", "");
            if (!actual.Equals(sha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("The download changed. Open CLASP and download the update again.");
            verified = true;
            Stage("Waiting for CLASP to release its files…");
            string blocked = await WaitForRelease(0, 6000);
            if (blocked != null) throw new IOException(blocked);
            // The user approved this folder and this digest in the app.
            // The installer independently checks the registered target.
            var start = new ProcessStartInfo(file, "/S --updated /currentuser") {
                UseShellExecute = false, WorkingDirectory = folder
            };
            start.EnvironmentVariables["CLASP_UPDATE_TARGET"] = Path.GetDirectoryName(args[3]);
            return Process.Start(start);
        }
    }

    private void Stage(string text) {
        status.Text = text;
        try {
            File.AppendAllText(Path.Combine(folder, "update.log"),
                DateTime.UtcNow.ToString("o") + " " + text + Environment.NewLine);
        } catch (IOException) {} catch (UnauthorizedAccessException) {}
    }

    private async Task Reopen(string executable) {
        Stage("Starting the updated CLASP…");
        using (var desktop = Process.Start(new ProcessStartInfo(executable, "--updated") {
            WorkingDirectory = Path.GetDirectoryName(executable), UseShellExecute = true
        })) {
            if (desktop == null) throw new IOException("Windows did not return a CLASP process.");
            var clock = Stopwatch.StartNew();
            int responsive = 0;
            while (clock.ElapsedMilliseconds < 60000) {
                await Task.Delay(250);
                desktop.Refresh();
                if (desktop.HasExited)
                    throw new IOException("CLASP closed during startup (0x" + desktop.ExitCode.ToString("X8") + ").");
                if (desktop.MainWindowHandle != IntPtr.Zero && desktop.Responding) {
                    if (++responsive >= 3) return;
                } else responsive = 0;
            }
            throw new TimeoutException("Windows has not confirmed an open CLASP window yet. Check the taskbar.");
        }
    }

    private async void Run(object sender, EventArgs e) {
        string setup = null;
        bool installedOk = false;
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
                Stage("Checking for other applications using this installation…");
                string blocked = await WaitForRelease(pid, 750);
                Environment.SetEnvironmentVariable("CLASP_UPDATE_OWNED_PIDS", null);
                if (blocked != null) {
                    Stage(blocked);
                    File.WriteAllText(Path.Combine(folder, "blocked"), blocked);
                    return;
                }
                Stage("Waiting for CLASP to close…");
                using (File.Create(Path.Combine(folder, "ready"))) {}
                if (!await Task.Run(() => owner.WaitForExit(120000)))
                    throw new TimeoutException("CLASP is still open. Finish your work and try the update again.");
            }
            var confirmed = Path.Combine(folder, "confirmed");
            if (!File.Exists(confirmed) || File.ReadAllText(confirmed) != version) {
                Stage("Installation cancelled before confirmation."); return;
            }
            setup = Path.Combine(folder, "CLASP.Setup." + version + ".exe");
            Stage("Checking the downloaded installer…");
            using (var installer = await StartVerifiedSetup(setup, args[2])) {
                Stage("Installing CLASP " + version + " in your current folder. Your settings and models stay in place.");
                await Task.Run(() => installer.WaitForExit());
                if (installer.ExitCode == 32)
                    throw new IOException(await WaitForRelease(0, 0) ??
                        "Files are in use. Close CLASP Link and any other copies of CLASP, then run Setup.");
                if (installer.ExitCode == 33)
                    throw new IOException("The registered folder differs from the open copy. Run Setup and confirm the folder.");
                if (installer.ExitCode != 0)
                    throw new IOException("Setup stopped (code " + installer.ExitCode + "). Run Setup to review the installation.");
            }
            Stage("Checking the installed version…");
            var actual = FileVersionInfo.GetVersionInfo(args[3]);
            var installed = actual.ProductMajorPart + "." + actual.ProductMinorPart + "." + actual.ProductBuildPart;
            if (installed != version)
                throw new IOException("This copy is still version " + installed + ". Check the installation folder.\n\n" + args[3]);
            installedOk = true;
            await Reopen(args[3]);
            Stage("CLASP " + version + " is open.");
            await Task.Delay(700);
        } catch (Exception ex) {
            string title = installedOk ? "CLASP updated but could not reopen" : "CLASP update incomplete";
            Stage(title + ". " + ex.Message);
            string path = installedOk ? Path.GetDirectoryName(args[3]) : folder;
            string recovery = installedOk ? "Open the application folder?" :
                verified ? "Open the folder containing the verified installer?" : "Open the update log folder?";
            if (MessageBox.Show(this, ex.Message + "\n\n" + recovery + "\n" + path, title,
                    MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes) {
                try { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); }
                catch (Exception err) { Stage(err.Message); }
            }
        } finally {
            if (setup != null && (installedOk || !verified)) {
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
