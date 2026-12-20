using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Launcher
{
    private const string Address = "http://127.0.0.1:4173";

    [STAThread]
    private static int Main(string[] args)
    {
        bool smokePat = args.Length == 1 && args[0] == "--smoke-test-pat";
        bool smokeTest = smokePat || (args.Length == 1 && args[0] == "--smoke-test");
        Application.EnableVisualStyles();
        bool ownsMutex;
        using (var mutex = new Mutex(true, @"Local\FohServicePlanner", out ownsMutex))
        {
            if (!ownsMutex)
            {
                if (!smokeTest) MessageBox.Show("FOH Service Planner is already running. Use its existing window.", "FOH Service Planner");
                return 1;
            }
            return Run(smokeTest, smokePat);
        }
    }

    private sealed class SignIn
    {
        public bool PersonalToken;
        public string Id;
        public string Secret;
    }

    private static int Run(bool smokeTest, bool smokePat)
    {
        string appDir = AppDomain.CurrentDomain.BaseDirectory;
        string dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FOH Service Planner");
        string clientIdFile = Path.Combine(appDir, "oauth-client-id.txt");
        string clientId = File.Exists(clientIdFile) ? File.ReadAllText(clientIdFile).Trim() : "";
        SignIn signIn = smokeTest
            ? new SignIn { PersonalToken = smokePat, Id = "test-token-id", Secret = "test-token-secret" }
            : ChooseSignIn(clientId.Length > 0);
        if (signIn == null) return 0;
        if (signIn.PersonalToken)
            dataDir = Path.Combine(dataDir, "personal-token-profiles", ProfileId(signIn.Id));

        var start = new ProcessStartInfo(Path.Combine(appDir, "node.exe"), "\"src\\server.js\"");
        start.WorkingDirectory = appDir;
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        var environmentKeys = new System.Collections.Generic.List<string>();
        foreach (System.Collections.DictionaryEntry item in start.EnvironmentVariables) environmentKeys.Add((string)item.Key);
        foreach (string key in environmentKeys)
        {
            if (key.StartsWith("FOH_", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("PLANNING_CENTER_", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("WING_", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("WEBSITE_", StringComparison.OrdinalIgnoreCase) ||
                key.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase))
                start.EnvironmentVariables.Remove(key);
        }
        start.EnvironmentVariables["FOH_LOCAL_OAUTH"] = signIn.PersonalToken ? "false" : "true";
        start.EnvironmentVariables["FOH_LOCAL_PAT"] = signIn.PersonalToken ? "true" : "false";
        start.EnvironmentVariables["FOH_SKIP_ENV_FILE"] = "true";
        start.EnvironmentVariables["FOH_AUTH_ENFORCE"] = "false";
        start.EnvironmentVariables["FOH_RUNS_DIR"] = Path.Combine(dataDir, "runs");
        start.EnvironmentVariables["FOH_DATA_DIR"] = dataDir;
        start.EnvironmentVariables["PORT"] = "4173";
        if (signIn.PersonalToken)
        {
            start.EnvironmentVariables["PLANNING_CENTER_CLIENT_ID"] = signIn.Id;
            start.EnvironmentVariables["PLANNING_CENTER_SECRET"] = signIn.Secret;
        }
        else if (clientId.Length > 0) start.EnvironmentVariables["PLANNING_CENTER_OAUTH_CLIENT_ID"] = clientId;

        try
        {
            using (var ready = new ManualResetEvent(false))
            using (var process = new Process())
            {
                string error = "";
                process.StartInfo = start;
                process.OutputDataReceived += (sender, e) => {
                    if (e.Data == "FOH Service Planner UI: " + Address) ready.Set();
                };
                process.ErrorDataReceived += (sender, e) => {
                    if (e.Data != null) lock (ready) error += e.Data + Environment.NewLine;
                };
                process.Start();
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                bool started = ready.WaitOne(TimeSpan.FromSeconds(15)) && !process.HasExited;
                if (!started)
                {
                    if (!process.HasExited) process.Kill();
                    process.WaitForExit();
                    if (!smokeTest) MessageBox.Show("The planner could not start. Port 4173 may already be in use.\n\n" + error, "FOH Service Planner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
                if (smokeTest)
                {
                    try
                    {
                        using (var web = new System.Net.WebClient())
                        {
                            string status = web.DownloadString(Address + "/api/status");
                            if (smokePat && (!status.Contains("\"planningCenterConfigured\":true") ||
                                !status.Contains("\"planningCenterOAuth\":false"))) return 1;
                        }
                        return 0;
                    }
                    finally
                    {
                        if (!process.HasExited) process.Kill();
                        process.WaitForExit();
                    }
                }

                using (var form = new Form())
                using (var timer = new System.Windows.Forms.Timer())
                {
                    form.Text = "FOH Service Planner";
                    form.Width = 420;
                    form.Height = 170;
                    form.StartPosition = FormStartPosition.CenterScreen;
                    var label = new Label { Left = 20, Top = 18, Width = 370, Height = 40, Text = "The planner is running on this computer.\nKeep this window open while using it." };
                    var open = new Button { Left = 20, Top = 70, Width = 155, Text = "Open planner" };
                    var close = new Button { Left = 190, Top = 70, Width = 155, Text = "Stop and close" };
                    open.Click += (sender, e) => OpenBrowser();
                    close.Click += (sender, e) => form.Close();
                    form.Controls.AddRange(new Control[] { label, open, close });
                    form.Shown += (sender, e) => OpenBrowser();
                    timer.Interval = 1000;
                    timer.Tick += (sender, e) => {
                        if (process.HasExited) {
                            timer.Stop();
                            MessageBox.Show("The planner stopped unexpectedly.\n\n" + error, "FOH Service Planner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                            form.Close();
                        }
                    };
                    timer.Start();
                    Application.Run(form);
                    if (!process.HasExited) {
                        process.Kill();
                        process.WaitForExit();
                    }
                }
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (!smokeTest) MessageBox.Show(ex.Message, "FOH Service Planner", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string ProfileId(string tokenId)
    {
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(tokenId))).Replace("-", "").ToLowerInvariant();
    }

    private static SignIn ChooseSignIn(bool oauthConfigured)
    {
        using (var form = new Form())
        {
            form.Text = "Connect to Planning Center";
            form.ClientSize = new System.Drawing.Size(560, 355);
            form.StartPosition = FormStartPosition.CenterScreen;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            var oauth = new RadioButton { Left = 20, Top = 18, Width = 510, Checked = true, Text = "Sign in through Planning Center (OAuth)" };
            var oauthInfo = new Label { Left = 42, Top = 45, Width = 490, Height = 33,
                Text = oauthConfigured ? "Sign in with your own Planning Center account." : "Unavailable in this preview: the publisher's app registration is missing." };
            var pat = new RadioButton { Left = 20, Top = 85, Width = 510, Text = "Use a personal access token" };
            var warning = new Label { Left = 42, Top = 112, Width = 490, Height = 48,
                Text = "Planning Center prohibits personal access tokens in distributed desktop apps, even when each user creates their own token. Use OAuth for a distributed app." };
            var link = new LinkLabel { Left = 42, Top = 162, Width = 480, Text = "Open Planning Center personal access tokens" };
            var idLabel = new Label { Left = 42, Top = 195, Width = 110, Text = "Token ID:" };
            var id = new TextBox { Left = 155, Top = 192, Width = 350, Enabled = false };
            var secretLabel = new Label { Left = 42, Top = 230, Width = 110, Text = "Token secret:" };
            var secret = new TextBox { Left = 155, Top = 227, Width = 350, Enabled = false, UseSystemPasswordChar = true };
            var note = new Label { Left = 42, Top = 258, Width = 490, Height = 35, Text = "Tokens stay in memory and must be entered again after restarting. Saved plans are separated by token ID." };
            var start = new Button { Left = 325, Top = 306, Width = 95, Text = "Continue" };
            var cancel = new Button { Left = 430, Top = 306, Width = 95, Text = "Cancel", DialogResult = DialogResult.Cancel };
            SignIn result = null;
            pat.CheckedChanged += (sender, e) => { id.Enabled = pat.Checked; secret.Enabled = pat.Checked; };
            link.LinkClicked += (sender, e) => {
                try { Process.Start(new ProcessStartInfo("https://api.planningcenteronline.com/personal_access_tokens") { UseShellExecute = true }); }
                catch (Exception ex) { MessageBox.Show("Could not open Planning Center: " + ex.Message, form.Text); }
            };
            start.Click += (sender, e) => {
                if (oauth.Checked && !oauthConfigured) {
                    MessageBox.Show("The publisher must configure the OAuth app registration before this option can be used.", form.Text);
                    return;
                }
                if (pat.Checked && (String.IsNullOrWhiteSpace(id.Text) || String.IsNullOrWhiteSpace(secret.Text))) {
                    MessageBox.Show("Enter both the token ID and token secret.", form.Text);
                    return;
                }
                result = new SignIn { PersonalToken = pat.Checked, Id = id.Text.Trim(), Secret = secret.Text.Trim() };
                form.DialogResult = DialogResult.OK;
                form.Close();
            };
            form.Controls.AddRange(new Control[] { oauth, oauthInfo, pat, warning, link, idLabel, id, secretLabel, secret, note, start, cancel });
            form.AcceptButton = start;
            form.CancelButton = cancel;
            form.ShowDialog();
            return result;
        }
    }

    private static void OpenBrowser()
    {
        try { Process.Start(new ProcessStartInfo(Address) { UseShellExecute = true }); }
        catch (Exception ex) { MessageBox.Show("Could not open the browser: " + ex.Message, "FOH Service Planner"); }
    }
}
