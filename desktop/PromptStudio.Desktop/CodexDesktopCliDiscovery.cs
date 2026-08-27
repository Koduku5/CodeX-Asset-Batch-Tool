using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace KA.PromptStudio.Desktop;

internal static class CodexDesktopCliDiscovery
{
    private const int MaximumDirectoryEntriesInspected = 256;
    private const int MaximumHashDirectoriesProbed = 32;
    private const int MaximumConcurrentVersionProbes = 4;
    private const int MaximumVersionStreamBytes = 4096;
    private const long MaximumCliFileBytes = 512L * 1024 * 1024;
    private static readonly string[] VersionProbeEnvironmentKeys =
    [
        "ALLUSERSPROFILE", "APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH",
        "LOCALAPPDATA", "PATH", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES",
        "PROGRAMFILES(X86)", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP",
        "USERPROFILE", "WINDIR"
    ];
    private static readonly TimeSpan ProductionProbeTimeout = TimeSpan.FromSeconds(5);
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private static readonly Regex HashDirectoryPattern = new(
        "^[0-9a-fA-F]{16}$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly Regex VersionLinePattern = new(
        "^codex-cli\\s+(?<version>[^\\s]+)\\s*$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    public static Task<CodexDesktopCliDiscoveryManifest> DiscoverAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.Run(() => DiscoverFromWindowsAsync(cancellationToken), cancellationToken);
    }

    private static Task<CodexDesktopCliDiscoveryManifest> DiscoverFromWindowsAsync(
        CancellationToken cancellationToken)
    {
        var localApplicationData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrWhiteSpace(localApplicationData))
            throw new DirectoryNotFoundException("Windows 未返回 LOCALAPPDATA，无法定位 Codex Desktop CLI 安装根。");
        var trustedAnchor = Path.TrimEndingDirectorySeparator(Path.GetFullPath(localApplicationData));
        var allowedRoot = Path.Combine(trustedAnchor, "OpenAI", "Codex", "bin");
        var codexHome = ResolveCodexHome(
            Environment.GetEnvironmentVariable("CODEX_HOME"),
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
        var runningPaths = CodexDesktopProcessEvidence.FindProvenRunningCliPaths();
        return DiscoverAsync(
            new CodexDesktopCliDiscoveryOptions(
                trustedAnchor,
                allowedRoot,
                codexHome,
                runningPaths,
                ProductionProbeTimeout),
            cancellationToken);
    }

    internal static async Task<CodexDesktopCliDiscoveryManifest> DiscoverAsync(
        CodexDesktopCliDiscoveryOptions options,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(options);
        ValidateProbeTimeout(options.ProbeTimeout);
        var trustedAnchor = Path.TrimEndingDirectorySeparator(Path.GetFullPath(options.TrustedAnchor));
        var allowedRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(options.AllowedRoot));
        var codexHome = Path.TrimEndingDirectorySeparator(Path.GetFullPath(options.CodexHome));
        EnsureBoundedAbsolutePath(trustedAnchor, nameof(options.TrustedAnchor));
        EnsureBoundedAbsolutePath(allowedRoot, nameof(options.AllowedRoot));
        EnsureBoundedAbsolutePath(codexHome, nameof(options.CodexHome));
        if (!IsPathAtOrBelow(trustedAnchor, allowedRoot))
            throw new InvalidDataException("Codex Desktop CLI 安装根不在可信 LOCALAPPDATA 根内。");

        if (!Directory.Exists(allowedRoot)
            || !HasSafeExistingPathComponents(trustedAnchor, allowedRoot, requireLeafDirectory: true))
        {
            return EmptyManifest(allowedRoot, codexHome);
        }

        var runningPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var value in options.RunningDesktopCliPaths)
        {
            try
            {
                var full = Path.GetFullPath(value);
                if (IsSafeCandidatePath(allowedRoot, full, out _)) runningPaths.Add(full);
            }
            catch (Exception error) when (error is ArgumentException or IOException or NotSupportedException)
            {
                // Untrusted process evidence is only a priority hint. Invalid paths are downgraded.
            }
        }

        var descriptors = EnumerateCandidatePaths(allowedRoot, runningPaths);
        using var probeGate = new SemaphoreSlim(MaximumConcurrentVersionProbes);
        var probeTasks = descriptors.Select(descriptor => ProbeCandidateAsync(
            allowedRoot,
            descriptor,
            runningPaths.Contains(descriptor.Path),
            options.ProbeTimeout,
            probeGate,
            cancellationToken));
        var probed = await Task.WhenAll(probeTasks).ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();

        var candidates = probed
            .Where(candidate => candidate is not null)
            .Cast<ProbedCandidate>()
            .OrderByDescending(candidate => candidate.Manifest.Running)
            .ThenByDescending(candidate => candidate.SemanticVersion)
            .ThenBy(candidate => candidate.Manifest.Source == CodexDesktopCliDiscoveryContract.TopLevelSource ? 1 : 0)
            .ThenBy(candidate => candidate.Manifest.Path, StringComparer.OrdinalIgnoreCase)
            .Take(CodexDesktopCliDiscoveryContract.MaximumCandidates)
            .Select(candidate => candidate.Manifest)
            .ToArray();

        return new CodexDesktopCliDiscoveryManifest
        {
            AllowedRoot = allowedRoot,
            CodexHome = codexHome,
            Candidates = candidates
        };
    }

    internal static string ResolveCodexHome(string? explicitCodexHome, string userProfile)
    {
        var selected = string.IsNullOrWhiteSpace(explicitCodexHome)
            ? Path.Combine(
                string.IsNullOrWhiteSpace(userProfile)
                    ? throw new DirectoryNotFoundException("Windows 未返回用户目录，无法定位 CODEX_HOME。")
                    : userProfile,
                ".codex")
            : explicitCodexHome;
        if (!Path.IsPathFullyQualified(selected))
            throw new InvalidDataException("CODEX_HOME 必须是绝对路径。");
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(selected));
        EnsureBoundedAbsolutePath(full, "CODEX_HOME");
        return full;
    }

    private static CodexDesktopCliDiscoveryManifest EmptyManifest(string allowedRoot, string codexHome) => new()
    {
        AllowedRoot = allowedRoot,
        CodexHome = codexHome,
        Candidates = []
    };

    private static IReadOnlyList<CandidateDescriptor> EnumerateCandidatePaths(
        string allowedRoot,
        IReadOnlyCollection<string> provenRunningPaths)
    {
        var results = new List<CandidateDescriptor>(
            MaximumHashDirectoriesProbed + CodexDesktopCliDiscoveryContract.MaximumCandidates + 1);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void Add(string path, CandidatePathKind kind)
        {
            var full = Path.GetFullPath(path);
            if (seen.Add(full)) results.Add(new CandidateDescriptor(full, kind));
        }

        foreach (var runningPath in provenRunningPaths
                     .OrderBy(path => path, StringComparer.OrdinalIgnoreCase)
                     .Take(CodexDesktopCliDiscoveryContract.MaximumCandidates))
        {
            if (IsSafeCandidatePath(allowedRoot, runningPath, out var runningKind))
                Add(runningPath, runningKind);
        }

        var topLevel = Path.Combine(allowedRoot, "codex.exe");
        if (IsSafeCandidatePath(allowedRoot, topLevel, out var topLevelKind)
            && topLevelKind == CandidatePathKind.TopLevel)
        {
            Add(topLevel, topLevelKind);
        }

        var inspected = 0;
        var hashes = 0;
        try
        {
            foreach (var directory in Directory.EnumerateDirectories(allowedRoot))
            {
                inspected += 1;
                if (inspected > MaximumDirectoryEntriesInspected || hashes >= MaximumHashDirectoriesProbed) break;
                var name = Path.GetFileName(Path.TrimEndingDirectorySeparator(directory));
                if (!HashDirectoryPattern.IsMatch(name)) continue;
                var candidate = Path.Combine(directory, "codex.exe");
                if (!IsSafeCandidatePath(allowedRoot, candidate, out var kind)
                    || kind != CandidatePathKind.HashDirectory) continue;
                Add(candidate, kind);
                hashes += 1;
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // A partially unreadable installation is not trusted. Already proven paths remain candidates.
        }
        return results;
    }

    private static async Task<ProbedCandidate?> ProbeCandidateAsync(
        string allowedRoot,
        CandidateDescriptor descriptor,
        bool hasRunningDesktopEvidence,
        TimeSpan timeout,
        SemaphoreSlim probeGate,
        CancellationToken cancellationToken)
    {
        var entered = false;
        try
        {
            await probeGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            entered = true;
            if (!IsSafeCandidatePath(allowedRoot, descriptor.Path, out var currentKind)
                || currentKind != descriptor.Kind) return null;
            var firstSha = await ComputeSha256Async(descriptor.Path, cancellationToken).ConfigureAwait(false);
            var versionText = await ReadVersionAsync(
                descriptor.Path,
                timeout,
                cancellationToken).ConfigureAwait(false);
            if (!CodexSemanticVersion.TryParse(versionText, out var semanticVersion)) return null;
            if (!IsSafeCandidatePath(allowedRoot, descriptor.Path, out currentKind)
                || currentKind != descriptor.Kind) return null;
            var secondSha = await ComputeSha256Async(descriptor.Path, cancellationToken).ConfigureAwait(false);
            if (!CryptographicOperations.FixedTimeEquals(
                Convert.FromHexString(firstSha),
                Convert.FromHexString(secondSha))) return null;

            var source = hasRunningDesktopEvidence
                ? CodexDesktopCliDiscoveryContract.RunningDesktopSource
                : descriptor.Kind == CandidatePathKind.HashDirectory
                    ? CodexDesktopCliDiscoveryContract.HashDirectorySource
                    : CodexDesktopCliDiscoveryContract.TopLevelSource;
            return new ProbedCandidate(
                new CodexDesktopCliCandidate
                {
                    Path = descriptor.Path,
                    Source = source,
                    Running = hasRunningDesktopEvidence,
                    Version = versionText,
                    Sha256 = secondSha
                },
                semanticVersion);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return null;
        }
        catch (Exception error) when (error is
            ArgumentException
            or IOException
            or InvalidDataException
            or InvalidOperationException
            or NotSupportedException
            or UnauthorizedAccessException)
        {
            return null;
        }
        finally
        {
            if (entered) probeGate.Release();
        }
    }

    private static async Task<string> ComputeSha256Async(string path, CancellationToken cancellationToken)
    {
        var info = new FileInfo(path);
        if (!info.Exists || info.Length is <= 0 or > MaximumCliFileBytes)
            throw new InvalidDataException("Codex Desktop CLI 文件大小无效。");
        await using var stream = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete,
            bufferSize: 128 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        var digest = await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
        return Convert.ToHexStringLower(digest);
    }

    private static async Task<string> ReadVersionAsync(
        string executable,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        using var probeHome = CreateVersionProbeHome();
        var probeHost = Environment.ProcessPath
            ?? throw new InvalidOperationException("无法定位可信的 Codex 版本探针宿主。");
        EnsureBoundedAbsolutePath(probeHost, "probeHost");
        var start = new ProcessStartInfo
        {
            FileName = probeHost,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = AppContext.BaseDirectory
        };
        if (string.Equals(
            Path.GetFileNameWithoutExtension(probeHost),
            "dotnet",
            StringComparison.OrdinalIgnoreCase))
        {
            var entryAssembly = Assembly.GetEntryAssembly()?.Location;
            if (string.IsNullOrWhiteSpace(entryAssembly) || !Path.IsPathFullyQualified(entryAssembly))
                throw new InvalidOperationException("无法定位 Codex 版本探针宿主程序集。");
            start.ArgumentList.Add(entryAssembly);
        }
        start.ArgumentList.Add(CodexVersionProbeHost.InvocationArgument);
        var inherited = VersionProbeEnvironmentKeys
            .Select(key => (Key: key, Value: Environment.GetEnvironmentVariable(key)))
            .Where(entry => !string.IsNullOrEmpty(entry.Value))
            .ToArray();
        start.Environment.Clear();
        foreach (var entry in inherited) start.Environment[entry.Key] = entry.Value!;
        start.Environment["CODEX_HOME"] = probeHome.Path;
        using var process = new Process { StartInfo = start };
        using var timeoutSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutSource.CancelAfter(timeout);
        Task<byte[]>? stdoutTask = null;
        Task<byte[]>? stderrTask = null;
        WindowsJobObject? probeJob = null;
        try
        {
            if (!process.Start()) throw new InvalidOperationException("Codex Desktop CLI 版本探针没有启动。");
            var attachment = WindowsJobObject.TryAttach(process);
            if (OperatingSystem.IsWindows() && (!attachment.Attached || attachment.Job is null))
            {
                throw new InvalidOperationException(
                    $"Codex Desktop CLI 版本探针无法加入 Windows Job（{attachment.Stage}"
                    + (attachment.NativeErrorCode is { } nativeError ? $"/{nativeError}" : string.Empty)
                    + "）。");
            }
            probeJob = attachment.Job;
            stdoutTask = ReadBoundedStreamAsync(
                process.StandardOutput.BaseStream,
                MaximumVersionStreamBytes,
                timeoutSource.Token);
            stderrTask = ReadBoundedStreamAsync(
                process.StandardError.BaseStream,
                MaximumVersionStreamBytes,
                timeoutSource.Token);
            var request = JsonSerializer.Serialize(new { version = 1, executable });
            if (Encoding.UTF8.GetByteCount(request) > 4096)
                throw new InvalidDataException("Codex Desktop CLI 版本探针请求超过安全上限。");
            await process.StandardInput.WriteLineAsync(request.AsMemory(), timeoutSource.Token)
                .ConfigureAwait(false);
            await process.StandardInput.FlushAsync(timeoutSource.Token).ConfigureAwait(false);
            process.StandardInput.Close();
            await process.WaitForExitAsync(timeoutSource.Token).ConfigureAwait(false);
            var streams = await Task.WhenAll(stdoutTask, stderrTask).ConfigureAwait(false);
            if (process.ExitCode != 0) throw new InvalidDataException("Codex Desktop CLI --version 返回非零状态。");

            var stdout = StrictUtf8.GetString(streams[0]);
            var stderr = StrictUtf8.GetString(streams[1]);
            var matches = EnumerateLines(stdout)
                .Concat(EnumerateLines(stderr))
                .Select(line => VersionLinePattern.Match(line))
                .Where(match => match.Success)
                .Select(match => match.Groups["version"].Value)
                .ToArray();
            if (matches.Length != 1)
                throw new InvalidDataException("Codex Desktop CLI --version 必须返回唯一 codex-cli 行。");
            if (Encoding.UTF8.GetByteCount(matches[0]) > CodexDesktopCliDiscoveryContract.MaximumVersionUtf8Bytes)
                throw new InvalidDataException("Codex Desktop CLI 版本文本超过安全上限。");
            return matches[0];
        }
        catch
        {
            TryKill(process);
            if (stdoutTask is not null && stderrTask is not null)
            {
                try { await Task.WhenAll(stdoutTask, stderrTask).ConfigureAwait(false); }
                catch { /* Preserve the authoritative probe failure. */ }
            }
            throw;
        }
        finally
        {
            TryKill(process);
            probeJob?.Dispose();
        }
    }

    private static VersionProbeHomeLease CreateVersionProbeHome()
    {
        var root = Path.GetFullPath(Path.Combine(
            Path.GetTempPath(),
            "KA Asset Batch",
            "codex-version-probes"));
        Directory.CreateDirectory(root);
        if (!IsSafeExistingFileSystemEntry(root, requireDirectory: true))
            throw new InvalidDataException("Codex 版本探针临时根不是安全目录。");
        var leaf = Guid.NewGuid().ToString("N");
        var probeHome = Path.Combine(root, leaf);
        Directory.CreateDirectory(probeHome);
        if (!IsSafeExistingFileSystemEntry(probeHome, requireDirectory: true))
            throw new InvalidDataException("Codex 版本探针临时 HOME 不是安全目录。");
        return new VersionProbeHomeLease(probeHome);
    }

    private static void TryDeleteVersionProbeHome(string probeHome)
    {
        try
        {
            var full = Path.GetFullPath(probeHome);
            var parent = Path.GetDirectoryName(full);
            var expectedParent = Path.GetFullPath(Path.Combine(
                Path.GetTempPath(),
                "KA Asset Batch",
                "codex-version-probes"));
            var leaf = Path.GetFileName(full);
            if (!string.Equals(parent, expectedParent, StringComparison.OrdinalIgnoreCase)
                || !Regex.IsMatch(leaf, "^[0-9a-f]{32}$", RegexOptions.CultureInvariant)) return;
            if (Directory.Exists(full)) Directory.Delete(full, recursive: true);
        }
        catch
        {
            // A bounded probe HOME is diagnostic residue only; discovery must not fail on cleanup.
        }
    }

    private static async Task<byte[]> ReadBoundedStreamAsync(
        Stream stream,
        int maximumBytes,
        CancellationToken cancellationToken)
    {
        using var buffered = new MemoryStream(Math.Min(maximumBytes, 4096));
        var chunk = new byte[1024];
        var exceeded = false;
        while (true)
        {
            var count = await stream.ReadAsync(chunk, cancellationToken).ConfigureAwait(false);
            if (count == 0) break;
            var remaining = maximumBytes - checked((int)buffered.Length);
            if (remaining > 0) buffered.Write(chunk, 0, Math.Min(remaining, count));
            if (count > remaining) exceeded = true;
        }
        if (exceeded) throw new InvalidDataException("Codex Desktop CLI 版本探针输出超过安全上限。");
        return buffered.ToArray();
    }

    private static IEnumerable<string> EnumerateLines(string value)
    {
        using var reader = new StringReader(value);
        while (reader.ReadLine() is { } line) yield return line;
    }

    private static bool IsSafeCandidatePath(
        string allowedRoot,
        string candidatePath,
        out CandidatePathKind kind)
    {
        kind = CandidatePathKind.Invalid;
        try
        {
            var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(allowedRoot));
            var candidate = Path.GetFullPath(candidatePath);
            EnsureBoundedAbsolutePath(candidate, "candidate.path");
            if (!IsPathAtOrBelow(root, candidate)) return false;
            var relative = Path.GetRelativePath(root, candidate);
            var segments = relative.Split(
                [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                StringSplitOptions.RemoveEmptyEntries);
            if (segments.Length == 1
                && string.Equals(segments[0], "codex.exe", StringComparison.OrdinalIgnoreCase))
            {
                kind = CandidatePathKind.TopLevel;
            }
            else if (segments.Length == 2
                && HashDirectoryPattern.IsMatch(segments[0])
                && string.Equals(segments[1], "codex.exe", StringComparison.OrdinalIgnoreCase))
            {
                kind = CandidatePathKind.HashDirectory;
            }
            else
            {
                return false;
            }
            return HasSafeExistingPathComponents(root, candidate, requireLeafDirectory: false);
        }
        catch (Exception error) when (error is
            ArgumentException
            or IOException
            or NotSupportedException
            or UnauthorizedAccessException)
        {
            kind = CandidatePathKind.Invalid;
            return false;
        }
    }

    private static bool HasSafeExistingPathComponents(
        string anchor,
        string target,
        bool requireLeafDirectory)
    {
        var fullAnchor = Path.TrimEndingDirectorySeparator(Path.GetFullPath(anchor));
        var fullTarget = Path.GetFullPath(target);
        if (!IsPathAtOrBelow(fullAnchor, fullTarget)) return false;
        if (!IsSafeExistingFileSystemEntry(fullAnchor, requireDirectory: true)) return false;
        var cursor = fullAnchor;
        var relative = Path.GetRelativePath(fullAnchor, fullTarget);
        foreach (var segment in relative.Split(
            [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
            StringSplitOptions.RemoveEmptyEntries))
        {
            if (segment is "." or "..") return false;
            cursor = Path.Combine(cursor, segment);
            var isLeaf = string.Equals(
                Path.TrimEndingDirectorySeparator(cursor),
                Path.TrimEndingDirectorySeparator(fullTarget),
                StringComparison.OrdinalIgnoreCase);
            if (!IsSafeExistingFileSystemEntry(cursor, requireDirectory: !isLeaf || requireLeafDirectory))
                return false;
        }
        return true;
    }

    private static bool IsSafeExistingFileSystemEntry(string path, bool requireDirectory)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0) return false;
        var isDirectory = (attributes & FileAttributes.Directory) != 0;
        return requireDirectory == isDirectory;
    }

    private static bool IsPathAtOrBelow(string root, string path)
    {
        var fullRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var fullPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        return string.Equals(fullRoot, fullPath, StringComparison.OrdinalIgnoreCase)
            || fullPath.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static void EnsureBoundedAbsolutePath(string value, string field)
    {
        if (!Path.IsPathFullyQualified(value)
            || Encoding.UTF8.GetByteCount(value) > CodexDesktopCliDiscoveryContract.MaximumPathUtf8Bytes)
        {
            throw new InvalidDataException($"{field} 不是有界绝对路径。");
        }
    }

    private static void ValidateProbeTimeout(TimeSpan timeout)
    {
        if (timeout < TimeSpan.FromMilliseconds(100) || timeout > TimeSpan.FromSeconds(10))
            throw new ArgumentOutOfRangeException(nameof(timeout), "Codex CLI 版本探针超时必须在 100ms 到 10s 之间。");
    }

    private static void TryKill(Process process)
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch
        {
            // Probe timeout and validation errors remain authoritative.
        }
    }

    private enum CandidatePathKind
    {
        Invalid,
        TopLevel,
        HashDirectory
    }

    private sealed record CandidateDescriptor(string Path, CandidatePathKind Kind);

    private sealed record ProbedCandidate(
        CodexDesktopCliCandidate Manifest,
        CodexSemanticVersion SemanticVersion);

    private sealed class VersionProbeHomeLease(string path) : IDisposable
    {
        public string Path { get; } = path;

        public void Dispose() => TryDeleteVersionProbeHome(Path);
    }
}

internal sealed record CodexDesktopCliDiscoveryOptions(
    string TrustedAnchor,
    string AllowedRoot,
    string CodexHome,
    IReadOnlyCollection<string> RunningDesktopCliPaths,
    TimeSpan ProbeTimeout);
