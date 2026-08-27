using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = false
    };

    private static async Task<int> Main(string[] args)
    {
        if (CodexVersionProbeHost.IsInvocation(args)) return await CodexVersionProbeHost.RunAsync();
        if (args is ["--version"]) return await RunFakeVersionProbeAsync();
        if (args is ["--live"])
        {
            var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(CancellationToken.None);
            Console.WriteLine(Encoding.UTF8.GetString(Convert.FromBase64String(manifest.ToEnvironmentPayload())));
            return 0;
        }
        if (args is ["--sleep"])
        {
            await Task.Delay(TimeSpan.FromSeconds(30));
            return 0;
        }
        if (args is ["--sleep-child", var childMarkerPath])
        {
            await File.WriteAllTextAsync(childMarkerPath, Environment.ProcessId.ToString());
            await Task.Delay(TimeSpan.FromSeconds(30));
            return 0;
        }
        if (args is ["--job-host", var jobMarkerPath])
        {
            if (!string.Equals(await Console.In.ReadLineAsync(), "activate", StringComparison.Ordinal))
                return 94;
            using var child = Process.Start(new ProcessStartInfo
            {
                FileName = Environment.ProcessPath
                    ?? throw new InvalidOperationException("Job host process path is unavailable."),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                ArgumentList = { "--sleep-child", jobMarkerPath }
            }) ?? throw new InvalidOperationException("Job host child did not start.");
            var deadline = DateTime.UtcNow.AddSeconds(5);
            while (!File.Exists(jobMarkerPath) && DateTime.UtcNow < deadline) await Task.Delay(10);
            if (!File.Exists(jobMarkerPath)) return 95;
            await Task.Delay(TimeSpan.FromSeconds(30));
            return 0;
        }

        var testRoot = Path.Combine(
            Path.GetTempPath(),
            "ka-codex-desktop-discovery-tests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(testRoot);
        try
        {
            VerifySemanticVersionOrdering();
            VerifyCodexHomePrecedence(testRoot);
            VerifyParentChainEvidence();
            VerifyRuntimeRefreshContract(testRoot);
            await VerifyMissingInstallationIsAvailableToTheUiAsync(testRoot);
            await VerifyDiscoveryAndBoundedHandoffAsync(testRoot);
            await VerifyVersionProbeEnvironmentIsolationAsync(testRoot);
            await VerifyCandidateLimitAsync(testRoot);
            await VerifyReparseRejectionWhenSupportedAsync(testRoot);
            VerifyJobAttachmentIsDiagnosable(testRoot);
            Console.WriteLine("DESKTOP_CODEX_DISCOVERY_BEHAVIOR_OK");
            return 0;
        }
        finally
        {
            var expectedParent = Path.GetFullPath(Path.Combine(
                Path.GetTempPath(),
                "ka-codex-desktop-discovery-tests")) + Path.DirectorySeparatorChar;
            var resolved = Path.GetFullPath(testRoot);
            if (resolved.StartsWith(expectedParent, StringComparison.OrdinalIgnoreCase))
            {
                for (var attempt = 0; attempt < 5; attempt += 1)
                {
                    try
                    {
                        Directory.Delete(resolved, recursive: true);
                        break;
                    }
                    catch (IOException) when (attempt < 4)
                    {
                        await Task.Delay(100);
                    }
                    catch (UnauthorizedAccessException) when (attempt < 4)
                    {
                        await Task.Delay(100);
                    }
                }
            }
        }
    }

    private static async Task<int> RunFakeVersionProbeAsync()
    {
        var processPath = Environment.ProcessPath
            ?? throw new InvalidOperationException("Fake CLI process path is unavailable.");
        var fixturePath = processPath + ".fixture.json";
        var fixture = JsonSerializer.Deserialize<FakeCliFixture>(
            await File.ReadAllTextAsync(fixturePath),
            JsonOptions) ?? throw new InvalidDataException("Fake CLI fixture is invalid.");
        if (fixture.DelayMilliseconds > 0) await Task.Delay(fixture.DelayMilliseconds);
        var observedCodexHome = Environment.GetEnvironmentVariable("CODEX_HOME");
        if (!string.IsNullOrEmpty(fixture.RecordCodexHomePath))
            await File.WriteAllTextAsync(fixture.RecordCodexHomePath, observedCodexHome ?? string.Empty);
        if (!string.IsNullOrEmpty(fixture.RejectCodexHome)
            && string.Equals(observedCodexHome, fixture.RejectCodexHome, StringComparison.OrdinalIgnoreCase))
        {
            return 92;
        }
        if (!string.IsNullOrEmpty(fixture.RejectEnvironmentVariable)
            && Environment.GetEnvironmentVariable(fixture.RejectEnvironmentVariable) is not null)
        {
            return 91;
        }
        if (!string.IsNullOrEmpty(fixture.Stdout)) await Console.Out.WriteAsync(fixture.Stdout);
        if (!string.IsNullOrEmpty(fixture.Stderr)) await Console.Error.WriteAsync(fixture.Stderr);
        return fixture.ExitCode;
    }

    private static void VerifySemanticVersionOrdering()
    {
        True(CodexSemanticVersion.TryParse("1.10.0", out var oneTen), "1.10.0 parses");
        True(CodexSemanticVersion.TryParse("1.9.0", out var oneNine), "1.9.0 parses");
        True(oneTen.CompareTo(oneNine) > 0, "SemVer compares numeric components");
        True(CodexSemanticVersion.TryParse("2.0.0", out var release), "release parses");
        True(CodexSemanticVersion.TryParse("2.0.0-alpha.10", out var alphaTen), "pre-release parses");
        True(CodexSemanticVersion.TryParse("2.0.0-alpha.2", out var alphaTwo), "numeric pre-release parses");
        True(release.CompareTo(alphaTen) > 0, "release outranks pre-release");
        True(alphaTen.CompareTo(alphaTwo) > 0, "pre-release numeric identifiers are numeric");
        True(!CodexSemanticVersion.TryParse("1.02.0", out _), "leading zero is rejected");
        True(!CodexSemanticVersion.TryParse("1.0", out _), "partial versions are rejected");
    }

    private static void VerifyCodexHomePrecedence(string testRoot)
    {
        var profile = Path.Combine(testRoot, "profile");
        var explicitHome = Path.Combine(testRoot, "explicit-codex-home");
        Equal(
            Path.GetFullPath(explicitHome),
            CodexDesktopCliDiscovery.ResolveCodexHome(explicitHome, profile),
            "explicit CODEX_HOME wins");
        Equal(
            Path.GetFullPath(Path.Combine(profile, ".codex")),
            CodexDesktopCliDiscovery.ResolveCodexHome(null, profile),
            "user .codex fallback");
        Throws<InvalidDataException>(
            () => CodexDesktopCliDiscovery.ResolveCodexHome("relative-home", profile),
            "relative CODEX_HOME rejection");
    }

    private static void VerifyParentChainEvidence()
    {
        var windowsApps = Path.Combine("C:\\Program Files", "WindowsApps");
        var officialDesktop = Path.Combine(
            windowsApps,
            "OpenAI.Codex_26.820.7780.0_x64__2p2nqsd0c76g0",
            "app",
            "ChatGPT.exe");
        var cli = Path.Combine(
            "C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin",
            "0123456789abcdef",
            "codex.exe");
        var unprovenCli = Path.Combine(
            "C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin",
            "fedcba9876543210",
            "codex.exe");
        var evidence = CodexDesktopProcessEvidence.FindProvenRunningCliPaths(
            [
                new CodexDesktopProcessSnapshot(100, 200, cli),
                new CodexDesktopProcessSnapshot(200, 300, "C:\\Windows\\System32\\conhost.exe"),
                new CodexDesktopProcessSnapshot(300, 0, officialDesktop),
                new CodexDesktopProcessSnapshot(400, 500, unprovenCli),
                new CodexDesktopProcessSnapshot(500, 0, "C:\\Tools\\ChatGPT.exe")
            ],
            windowsApps);
        True(evidence.Contains(cli, StringComparer.OrdinalIgnoreCase), "official parent chain proves running CLI");
        True(!evidence.Contains(unprovenCli, StringComparer.OrdinalIgnoreCase), "same-name untrusted parent is not proof");
    }

    private static void VerifyRuntimeRefreshContract(string testRoot)
    {
        var manifest = new CodexDesktopCliDiscoveryManifest
        {
            AllowedRoot = Path.Combine(testRoot, "refresh", "bin"),
            CodexHome = Path.Combine(testRoot, "refresh", "home"),
            Candidates = []
        };
        using var request = JsonDocument.Parse(CodexRuntimeRefreshContract.CreateRequestBody(manifest));
        var requestProperties = request.RootElement.EnumerateObject().ToArray();
        Equal(1, requestProperties.Length, "refresh request exact field count");
        Equal("manifestBase64", requestProperties[0].Name, "refresh request exact field name");
        True(request.RootElement.GetRawText().Contains("candidates", StringComparison.Ordinal) == false,
            "refresh request does not expose raw candidates");

        var response = CodexRuntimeRefreshContract.ParseResponse(
            """{"ok":true,"data":{"refreshed":true,"state":"starting"}}"""u8);
        True(response.Refreshed, "refresh response flag");
        Equal("starting", response.State, "refresh response public state");
        Throws<InvalidDataException>(
            () => CodexRuntimeRefreshContract.ParseResponse(
                """{"ok":true,"data":{"refreshed":true,"state":"ready","candidates":[]}}"""u8),
            "refresh response raw candidate rejection");
        Throws<InvalidDataException>(
            () => CodexRuntimeRefreshContract.ParseResponse(
                """{"ok":true,"data":{"refreshed":true,"state":"unknown"}}"""u8),
            "refresh response unknown state rejection");
    }

    private static async Task VerifyMissingInstallationIsAvailableToTheUiAsync(string testRoot)
    {
        var anchor = Path.Combine(testRoot, "missing-installation");
        Directory.CreateDirectory(anchor);
        var missingBin = Path.Combine(anchor, "OpenAI", "Codex", "bin");
        var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(
            new CodexDesktopCliDiscoveryOptions(
                anchor,
                missingBin,
                Path.Combine(testRoot, "missing-installation-home"),
                [],
                TimeSpan.FromSeconds(1)),
            CancellationToken.None);
        Equal(0, manifest.Candidates.Count, "missing Codex Desktop becomes an empty manifest");
        using var payload = JsonDocument.Parse(Convert.FromBase64String(manifest.ToEnvironmentPayload()));
        Equal(0, payload.RootElement.GetProperty("candidates").GetArrayLength(),
            "missing Codex Desktop still emits a valid v1 handoff");
    }

    private static async Task VerifyDiscoveryAndBoundedHandoffAsync(string testRoot)
    {
        var anchor = Path.Combine(testRoot, "local-app-data");
        var bin = Path.Combine(anchor, "OpenAI", "Codex", "bin");
        Directory.CreateDirectory(bin);
        var running = await InstallFakeCliAsync(
            Path.Combine(bin, "1111111111111111"),
            new FakeCliFixture("codex-cli 1.9.0\n", string.Empty, 0, 0));
        var newest = await InstallFakeCliAsync(
            Path.Combine(bin, "2222222222222222"),
            new FakeCliFixture(
                new string('x', 3000) + "\ncodex-cli 1.10.0\n",
                new string('y', 3000) + "\n",
                0,
                0));
        await InstallFakeCliAsync(
            Path.Combine(bin, "3333333333333333"),
            new FakeCliFixture("codex-cli 2.0.0\n", "codex-cli 2.0.0\n", 0, 0));
        await InstallFakeCliAsync(
            Path.Combine(bin, "4444444444444444"),
            new FakeCliFixture("codex-cli 3.0.0\n", string.Empty, 0, 5000));
        await InstallFakeCliAsync(
            Path.Combine(bin, "5555555555555555"),
            new FakeCliFixture("codex-cli 03.0.0\n", string.Empty, 0, 0));
        var topLevel = await InstallFakeCliAsync(
            bin,
            new FakeCliFixture("codex-cli 99.0.0\n", string.Empty, 0, 0));

        var nested = Path.Combine(bin, "6666666666666666", "nested");
        await InstallFakeCliAsync(nested, new FakeCliFixture("codex-cli 99.0.0\n", string.Empty, 0, 0));
        var evil = await InstallFakeCliAsync(
            Path.Combine(anchor, "OpenAI", "Codex", "bin-evil", "7777777777777777"),
            new FakeCliFixture("codex-cli 100.0.0\n", string.Empty, 0, 0));

        var options = new CodexDesktopCliDiscoveryOptions(
            anchor,
            bin,
            Path.Combine(testRoot, "codex-home"),
            [running, evil],
            TimeSpan.FromSeconds(2));
        var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(options, CancellationToken.None);
        Equal(3, manifest.Candidates.Count, "only valid one-level candidates survive");
        Equal(running, manifest.Candidates[0].Path, "proven running CLI is first");
        Equal(CodexDesktopCliDiscoveryContract.RunningDesktopSource, manifest.Candidates[0].Source, "running source");
        True(manifest.Candidates[0].Running, "running flag");
        Equal(topLevel, manifest.Candidates[1].Path, "highest non-running SemVer is next regardless of layout");
        Equal("99.0.0", manifest.Candidates[1].Version, "top-level candidate still requires the full version and handshake path");
        Equal(CodexDesktopCliDiscoveryContract.TopLevelSource, manifest.Candidates[1].Source, "top-level source");
        Equal(newest, manifest.Candidates[2].Path, "hash candidate follows by numeric SemVer");
        Equal("1.10.0", manifest.Candidates[2].Version, "numeric SemVer selection");
        Equal(CodexDesktopCliDiscoveryContract.HashDirectorySource, manifest.Candidates[2].Source, "hash source");
        True(manifest.Candidates.All(candidate => !candidate.Path.Contains("bin-evil", StringComparison.OrdinalIgnoreCase)), "bin-evil rejected");
        True(manifest.Candidates.All(candidate => !candidate.Path.Contains("nested", StringComparison.OrdinalIgnoreCase)), "nested candidate rejected");
        Equal(
            await Sha256Async(newest),
            manifest.Candidates[2].Sha256,
            "candidate SHA-256");

        var payload = manifest.ToEnvironmentPayload();
        Equal("KA_CODEX_DESKTOP_DISCOVERY_B64", CodexDesktopCliDiscoveryContract.EnvironmentVariableName, "environment variable name");
        True(payload.Length <= CodexDesktopCliDiscoveryContract.MaximumEnvironmentPayloadCharacters, "payload is bounded");
        using var payloadDocument = JsonDocument.Parse(Convert.FromBase64String(payload));
        Equal(1, payloadDocument.RootElement.GetProperty("version").GetInt32(), "payload version");
        Equal(bin, payloadDocument.RootElement.GetProperty("allowedRoot").GetString(), "payload root");
        Equal(3, payloadDocument.RootElement.GetProperty("candidates").GetArrayLength(), "payload candidates");

        var unproven = await CodexDesktopCliDiscovery.DiscoverAsync(
            options with { RunningDesktopCliPaths = [] },
            CancellationToken.None);
        Equal(topLevel, unproven.Candidates[0].Path, "unproven process is downgraded behind the highest SemVer");
        Equal(newest, unproven.Candidates[1].Path, "hash layout is only a tie-breaker after SemVer");
        Equal(CodexDesktopCliDiscoveryContract.HashDirectorySource, unproven.Candidates[2].Source, "unproven running path becomes ordinary hash candidate");
        True(unproven.Candidates.All(candidate => !candidate.Running), "unproven candidates have no running flag");
    }

    private static async Task VerifyVersionProbeEnvironmentIsolationAsync(string testRoot)
    {
        const string secretName = "KA_DISCOVERY_PROBE_SECRET";
        var anchor = Path.Combine(testRoot, "probe-environment");
        var bin = Path.Combine(anchor, "OpenAI", "Codex", "bin");
        var realCodexHome = Path.Combine(testRoot, "probe-environment-home");
        var observedCodexHomePath = Path.Combine(testRoot, "observed-probe-home.txt");
        var cli = await InstallFakeCliAsync(
            Path.Combine(bin, "aaaaaaaaaaaaaaaa"),
            new FakeCliFixture(
                "codex-cli 4.0.0\n",
                string.Empty,
                0,
                0,
                secretName,
                realCodexHome,
                observedCodexHomePath));
        Environment.SetEnvironmentVariable(secretName, "must-not-reach-unverified-candidate");
        try
        {
            var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(
                new CodexDesktopCliDiscoveryOptions(
                    anchor,
                    bin,
                    realCodexHome,
                    [cli],
                    TimeSpan.FromSeconds(5)),
                CancellationToken.None);
            Equal(1, manifest.Candidates.Count, "version probe receives only its allowlisted environment");
            Equal(cli, manifest.Candidates[0].Path, "environment-isolated candidate remains valid");
            var observedCodexHome = await File.ReadAllTextAsync(observedCodexHomePath);
            True(!string.Equals(observedCodexHome, realCodexHome, StringComparison.OrdinalIgnoreCase),
                "version probe never receives the real CODEX_HOME");
            True(!Directory.Exists(observedCodexHome), "isolated version-probe HOME is cleaned after discovery");
        }
        finally
        {
            Environment.SetEnvironmentVariable(secretName, null);
        }
    }

    private static async Task VerifyCandidateLimitAsync(string testRoot)
    {
        var anchor = Path.Combine(testRoot, "candidate-limit");
        var bin = Path.Combine(anchor, "OpenAI", "Codex", "bin");
        Directory.CreateDirectory(bin);
        for (var index = 0; index < 18; index += 1)
        {
            await InstallFakeCliAsync(
                Path.Combine(bin, index.ToString("x16")),
                new FakeCliFixture($"codex-cli 1.0.{index}\n", string.Empty, 0, 0));
        }
        var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(
            new CodexDesktopCliDiscoveryOptions(
                anchor,
                bin,
                Path.Combine(testRoot, "limit-home"),
                [],
                TimeSpan.FromSeconds(2)),
            CancellationToken.None);
        Equal(CodexDesktopCliDiscoveryContract.MaximumCandidates, manifest.Candidates.Count, "manifest candidate cap");
        Equal("1.0.17", manifest.Candidates[0].Version, "highest SemVer survives cap");
        Equal("1.0.2", manifest.Candidates[^1].Version, "lowest omitted candidates do not displace higher versions");

        string? provenOutsideEnumeration = null;
        for (var index = 18; index < 48; index += 1)
        {
            var installed = await InstallFakeCliAsync(
                Path.Combine(bin, index.ToString("x16")),
                new FakeCliFixture($"codex-cli 1.0.{index}\n", string.Empty, 0, 0));
            if (index == 47) provenOutsideEnumeration = installed;
        }
        var withProcessEvidence = await CodexDesktopCliDiscovery.DiscoverAsync(
            new CodexDesktopCliDiscoveryOptions(
                anchor,
                bin,
                Path.Combine(testRoot, "limit-home"),
                [provenOutsideEnumeration!],
                TimeSpan.FromSeconds(2)),
            CancellationToken.None);
        Equal(provenOutsideEnumeration, withProcessEvidence.Candidates[0].Path,
            "a safe process-evidence path is probed even beyond directory enumeration bounds");
        True(withProcessEvidence.Candidates[0].Running, "direct process-evidence candidate remains preferred");

        var oversized = new CodexDesktopCliDiscoveryManifest
        {
            AllowedRoot = bin,
            CodexHome = Path.Combine(testRoot, "limit-home"),
            Candidates = Enumerable.Range(0, 17).Select(index => new CodexDesktopCliCandidate
            {
                Path = Path.Combine(bin, index.ToString("x16"), "codex.exe"),
                Source = CodexDesktopCliDiscoveryContract.HashDirectorySource,
                Running = false,
                Version = $"1.0.{index}",
                Sha256 = new string('a', 64)
            }).ToArray()
        };
        Throws<InvalidDataException>(() => oversized.ToEnvironmentPayload(), "oversized manifest rejection");

        var uppercaseSha = oversized with
        {
            Candidates = [oversized.Candidates[0] with { Sha256 = new string('A', 64) }]
        };
        Throws<InvalidDataException>(() => uppercaseSha.ToEnvironmentPayload(), "uppercase SHA-256 rejection");
    }

    private static async Task VerifyReparseRejectionWhenSupportedAsync(string testRoot)
    {
        var anchor = Path.Combine(testRoot, "reparse");
        var bin = Path.Combine(anchor, "OpenAI", "Codex", "bin");
        var outside = Path.Combine(testRoot, "outside-reparse-target");
        Directory.CreateDirectory(bin);
        var outsideCli = await InstallFakeCliAsync(
            outside,
            new FakeCliFixture("codex-cli 50.0.0\n", string.Empty, 0, 0));
        var link = Path.Combine(bin, "aaaaaaaaaaaaaaaa");
        try
        {
            Directory.CreateSymbolicLink(link, outside);
        }
        catch (Exception error) when (error is UnauthorizedAccessException or IOException or PlatformNotSupportedException)
        {
            Console.WriteLine("DESKTOP_CODEX_DISCOVERY_REPARSE_TEST_SKIPPED");
            return;
        }
        True(File.Exists(outsideCli), "reparse target fixture exists");
        var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(
            new CodexDesktopCliDiscoveryOptions(
                anchor,
                bin,
                Path.Combine(testRoot, "reparse-home"),
                [Path.Combine(link, "codex.exe")],
                TimeSpan.FromSeconds(1)),
            CancellationToken.None);
        Equal(0, manifest.Candidates.Count, "reparse candidate is rejected");

        var linkRoot = Path.Combine(anchor, "linked-bin");
        Directory.CreateSymbolicLink(linkRoot, outside);
        var linkedRootManifest = await CodexDesktopCliDiscovery.DiscoverAsync(
            new CodexDesktopCliDiscoveryOptions(
                anchor,
                linkRoot,
                Path.Combine(testRoot, "reparse-home"),
                [],
                TimeSpan.FromSeconds(1)),
            CancellationToken.None);
        Equal(0, linkedRootManifest.Candidates.Count, "reparse installation root is rejected");
    }

    private static void VerifyJobAttachmentIsDiagnosable(string testRoot)
    {
        var markerPath = Path.Combine(testRoot, "job-child.pid");
        using var child = Process.Start(new ProcessStartInfo
        {
            FileName = Environment.ProcessPath
                ?? throw new InvalidOperationException("Job test process path is unavailable."),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            ArgumentList = { "--job-host", markerPath }
        }) ?? throw new InvalidOperationException("Job test child did not start.");
        var attachment = WindowsJobObject.TryAttach(child);
        True(!string.IsNullOrWhiteSpace(attachment.Stage), "job attachment stage is diagnosable");
        if (OperatingSystem.IsWindows())
        {
            True(attachment.Attached, $"Windows Job attachment failed at {attachment.Stage}/{attachment.NativeErrorCode}");
            NotNull(attachment.Job, "attached Job handle");
            child.StandardInput.WriteLine("activate");
            child.StandardInput.Close();
            var markerDeadline = DateTime.UtcNow.AddSeconds(5);
            while (!File.Exists(markerPath) && DateTime.UtcNow < markerDeadline) Thread.Sleep(10);
            True(File.Exists(markerPath), "already-attached host creates its descendant only after activation");
            int? descendantPid = null;
            var readableDeadline = DateTime.UtcNow.AddSeconds(5);
            while (descendantPid is null && DateTime.UtcNow < readableDeadline)
            {
                try { descendantPid = int.Parse(File.ReadAllText(markerPath)); }
                catch (IOException) { Thread.Sleep(10); }
            }
            True(descendantPid is not null, "activated descendant publishes a readable process identity");
            attachment.Job!.Dispose();
            True(child.WaitForExit(5000), "closing Job terminates sidecar child");
            True(WaitForProcessExitAsync(descendantPid!.Value, TimeSpan.FromSeconds(5)).GetAwaiter().GetResult(),
                "closing Job also terminates descendants created after attachment");
        }
        else
        {
            True(!attachment.Attached && attachment.Stage == "platform-unsupported", "non-Windows diagnostic");
            child.Kill(entireProcessTree: true);
        }
    }

    private static async Task<string> InstallFakeCliAsync(string directory, FakeCliFixture fixture)
    {
        Directory.CreateDirectory(directory);
        var sourceExecutable = Environment.ProcessPath
            ?? throw new InvalidOperationException("Harness process path is unavailable.");
        var destinationExecutable = Path.Combine(directory, "codex.exe");
        File.Copy(sourceExecutable, destinationExecutable, overwrite: true);
        foreach (var source in Directory.EnumerateFiles(AppContext.BaseDirectory))
        {
            var extension = Path.GetExtension(source);
            if (extension is not (".dll" or ".json")) continue;
            var destination = Path.Combine(directory, Path.GetFileName(source));
            if (!string.Equals(source, destination, StringComparison.OrdinalIgnoreCase))
                File.Copy(source, destination, overwrite: true);
        }
        await File.WriteAllTextAsync(
            destinationExecutable + ".fixture.json",
            JsonSerializer.Serialize(fixture, JsonOptions),
            new UTF8Encoding(false));
        return Path.GetFullPath(destinationExecutable);
    }

    private static async Task<string> Sha256Async(string path)
    {
        await using var stream = File.OpenRead(path);
        return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream));
    }

    private static async Task<bool> WaitForProcessExitAsync(int processId, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                using var process = Process.GetProcessById(processId);
                if (process.HasExited) return true;
            }
            catch (ArgumentException)
            {
                return true;
            }
            await Task.Delay(25);
        }
        return false;
    }

    private static void Equal<T>(T expected, T actual, string label)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new InvalidOperationException($"{label}: expected {expected}, actual {actual}");
    }

    private static void True(bool value, string label)
    {
        if (!value) throw new InvalidOperationException(label);
    }

    private static void NotNull(object? value, string label)
    {
        if (value is null) throw new InvalidOperationException(label);
    }

    private static void Throws<TException>(Action action, string label)
        where TException : Exception
    {
        try
        {
            action();
        }
        catch (TException)
        {
            return;
        }
        throw new InvalidOperationException(label);
    }

    private sealed record FakeCliFixture(
        string Stdout,
        string Stderr,
        int ExitCode,
        int DelayMilliseconds,
        string? RejectEnvironmentVariable = null,
        string? RejectCodexHome = null,
        string? RecordCodexHomePath = null);
}
