using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Setup
{
    private const string Name = "FOH Service Planner";
    private static string InstallDir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Name); } }
    private static string MenuDir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Name); } }
    private const string RegistryKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\FOHServicePlanner";

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        try
        {
            if (args.Length == 2 && args[0] == "--test-install")
            {
                Extract(args[1]);
                return 0;
            }
            if (args.Length == 1 && args[0] == "--uninstall") return Uninstall();
            if (args.Length != 0) return 1;
            if (!Environment.Is64BitOperatingSystem)
                throw new InvalidOperationException("This installer requires 64-bit Windows.");
            if (MessageBox.Show("Install FOH Service Planner for this Windows user?\n\nOAuth requires a publisher registration. Planning Center prohibits personal access tokens in distributed desktop apps.", Name, MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return 0;
            EnsureNotRunning();
            Directory.CreateDirectory(InstallDir);
            Extract(InstallDir);
            string installer = Path.Combine(InstallDir, "Uninstall.exe");
            File.Copy(Assembly.GetExecutingAssembly().Location, installer, true);
            Directory.CreateDirectory(MenuDir);
            CreateShortcut(Path.Combine(MenuDir, Name + ".lnk"), Path.Combine(InstallDir, "FOH Service Planner.exe"), "");
            CreateShortcut(Path.Combine(MenuDir, "Uninstall " + Name + ".lnk"), installer, "--uninstall");
            using (var key = Registry.CurrentUser.CreateSubKey(RegistryKey))
            {
                key.SetValue("DisplayName", Name);
                key.SetValue("DisplayVersion", "0.1.0");
                key.SetValue("Publisher", "FOH Service Planner");
                key.SetValue("InstallLocation", InstallDir);
                key.SetValue("UninstallString", "\"" + installer + "\" --uninstall");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
            if (MessageBox.Show("Installation complete. Open FOH Service Planner now?", Name, MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                Process.Start(Path.Combine(InstallDir, "FOH Service Planner.exe"));
            return 0;
        }
        catch (Exception ex)
        {
            if (args.Length != 2 || args[0] != "--test-install") MessageBox.Show(ex.Message, Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void Extract(string target)
    {
        Directory.CreateDirectory(target);
        string root = Path.GetFullPath(target).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
        using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
        {
            foreach (var entry in archive.Entries)
            {
                string path = Path.GetFullPath(Path.Combine(root, entry.FullName));
                if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Invalid installer file path.");
                if (String.IsNullOrEmpty(entry.Name)) { Directory.CreateDirectory(path); continue; }
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                entry.ExtractToFile(path, true);
            }
        }
    }

    private static void CreateShortcut(string shortcut, string target, string arguments)
    {
        Type type = Type.GetTypeFromProgID("WScript.Shell");
        dynamic shell = Activator.CreateInstance(type);
        dynamic link = shell.CreateShortcut(shortcut);
        link.TargetPath = target;
        link.Arguments = arguments;
        link.WorkingDirectory = InstallDir;
        link.Save();
    }

    private static int Uninstall()
    {
        if (MessageBox.Show("Uninstall FOH Service Planner? Your saved plans will remain in your local user data.", Name, MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 0;
        EnsureNotRunning();
        string shortcut = Path.Combine(MenuDir, Name + ".lnk");
        if (File.Exists(shortcut)) File.Delete(shortcut);
        shortcut = Path.Combine(MenuDir, "Uninstall " + Name + ".lnk");
        if (File.Exists(shortcut)) File.Delete(shortcut);
        if (Directory.Exists(MenuDir) && Directory.GetFileSystemEntries(MenuDir).Length == 0) Directory.Delete(MenuDir);
        Registry.CurrentUser.DeleteSubKeyTree(RegistryKey, false);
        foreach (string file in Directory.GetFiles(InstallDir))
            if (!String.Equals(file, Assembly.GetExecutingAssembly().Location, StringComparison.OrdinalIgnoreCase)) File.Delete(file);
        foreach (string dir in Directory.GetDirectories(InstallDir)) Directory.Delete(dir, true);
        MessageBox.Show("The app was removed. Its uninstaller remains in " + InstallDir + " and can be deleted after closing this window.", Name);
        return 0;
    }

    private static void EnsureNotRunning()
    {
        try
        {
            using (Mutex.OpenExisting(@"Local\FohServicePlanner"))
                throw new InvalidOperationException("Close FOH Service Planner before installing or uninstalling it.");
        }
        catch (WaitHandleCannotBeOpenedException) { }
    }
}
