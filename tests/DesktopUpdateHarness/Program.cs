using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal static class Program
{
    private const string Owner = "Koduku5";
    private const string Repository = "KA-Asset-Batch-Releases";

    private static async Task Main()
    {
        var testRoot = Path.Combine(
            Path.GetTempPath(),
            "ka-asset-batch-updater-tests",
            Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(testRoot);
        try
        {
            var configurationPath = Path.Combine(testRoot, "update-config.json");
            await File.WriteAllTextAsync(configurationPath, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                enabled = true,
                owner = Owner,
                repository = Repository
            }));

            await DownloadsAndVerifiesAValidRelease(configurationPath, testRoot);
            await RejectsAnUntrustedRedirect(configurationPath, testRoot);
            await RejectsAChecksumMismatch(configurationPath, testRoot);
            await RejectsAnInvalidTag(configurationPath, testRoot);
            await RejectsAnUnsafeCacheRoot(configurationPath, testRoot);
            if (!await RejectsReparseCachePathsWhenSupported(configurationPath, testRoot))
                Console.WriteLine("DESKTOP_UPDATER_REPARSE_TEST_SKIPPED");
            await HonorsCallerCancellation(configurationPath, testRoot);
            Console.WriteLine("DESKTOP_UPDATER_BEHAVIOR_OK");
        }
        finally
        {
            var expectedParent = Path.GetFullPath(Path.Combine(
                Path.GetTempPath(),
                "ka-asset-batch-updater-tests")) + Path.DirectorySeparatorChar;
            var resolved = Path.GetFullPath(testRoot);
            if (resolved.StartsWith(expectedParent, StringComparison.OrdinalIgnoreCase))
                Directory.Delete(resolved, recursive: true);
        }
    }

    private static async Task DownloadsAndVerifiesAValidRelease(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.1.0");
        using var handler = new FixtureHandler(fixture);
        var output = Path.Combine(testRoot, "valid");
        Directory.CreateDirectory(output);
        var staleOnStartup = Path.Combine(output, "KA-Asset-Batch-Setup-0.6.0.exe");
        var partialOnStartup = staleOnStartup + ".partial";
        var unrelatedFile = Path.Combine(output, "keep-user-file.txt");
        var nestedDirectory = Path.Combine(output, "nested");
        var nestedInstaller = Path.Combine(nestedDirectory, "KA-Asset-Batch-Setup-0.7.0.exe");
        Directory.CreateDirectory(nestedDirectory);
        await File.WriteAllTextAsync(staleOnStartup, "stale");
        await File.WriteAllTextAsync(partialOnStartup, "partial");
        await File.WriteAllTextAsync(unrelatedFile, "keep");
        await File.WriteAllTextAsync(nestedInstaller, "keep nested");
        using var updater = new GitHubReleaseUpdater(
            handler,
            configurationPath,
            output,
            clearStaleCacheOnConstruction: true);
        Equal(0, handler.RequestCount, "constructing the updater must not use the network");
        True(!File.Exists(staleOnStartup), "startup removes stale installer");
        True(!File.Exists(partialOnStartup), "startup removes stale partial");
        True(File.Exists(unrelatedFile), "startup preserves unrelated file");
        True(File.Exists(nestedInstaller), "startup does not recurse");

        var staleBeforeCheck = Path.Combine(output, "KA-Asset-Batch-Setup-0.8.0.exe");
        var partialBeforeCheck = staleBeforeCheck + ".partial";
        await File.WriteAllTextAsync(staleBeforeCheck, "stale");
        await File.WriteAllTextAsync(partialBeforeCheck, "partial");

        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.UpdateAvailable, check.Status, "valid newer release status");
        NotNull(check.Update, "valid newer release metadata");
        True(!File.Exists(staleBeforeCheck), "explicit check removes stale installer");
        True(!File.Exists(partialBeforeCheck), "explicit check removes stale partial");
        True(File.Exists(unrelatedFile), "explicit check preserves unrelated file");
        True(File.Exists(nestedInstaller), "explicit check does not recurse");

        var staleBeforeDownload = Path.Combine(output, "KA-Asset-Batch-Setup-0.9.0.exe");
        var partialBeforeDownload = staleBeforeDownload + ".partial";
        await File.WriteAllTextAsync(staleBeforeDownload, "stale");
        await File.WriteAllTextAsync(partialBeforeDownload, "partial");
        var progress = new List<UpdateDownloadProgress>();
        var download = await updater.DownloadAsync(
            check.Update!,
            new InlineProgress<UpdateDownloadProgress>(progress.Add));

        Equal(UpdateDownloadStatus.Downloaded, download.Status, "valid download status");
        NotNull(download.Sha256, "verified checksum");
        Equal(fixture.Sha256, download.Sha256!, "verified checksum");
        True(File.Exists(download.InstallerPath), "verified installer must exist");
        var bytes = await File.ReadAllBytesAsync(download.InstallerPath!);
        True(bytes.SequenceEqual(fixture.InstallerBytes), "downloaded installer bytes");
        True(progress.Any(value => value.Stage == UpdateDownloadStage.Completed), "completed progress event");
        True(!File.Exists(download.InstallerPath + ".partial"), "partial file must be removed");
        True(!File.Exists(staleBeforeDownload), "new download removes stale installer");
        True(!File.Exists(partialBeforeDownload), "new download removes stale partial");
        True(File.Exists(unrelatedFile), "new download preserves unrelated file");
        True(File.Exists(nestedInstaller), "new download does not recurse");
    }

    private static async Task RejectsAnUntrustedRedirect(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.2.0");
        using var handler = new FixtureHandler(fixture, untrustedRedirect: true);
        using var updater = new GitHubReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "redirect"));
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.UpdateAvailable, check.Status, "redirect fixture check");
        var download = await updater.DownloadAsync(check.Update!);
        Equal(UpdateDownloadStatus.InvalidRelease, download.Status, "untrusted redirect rejection");
    }

    private static async Task RejectsAChecksumMismatch(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.3.0", checksumMatches: false);
        using var handler = new FixtureHandler(fixture);
        var output = Path.Combine(testRoot, "checksum");
        using var updater = new GitHubReleaseUpdater(handler, configurationPath, output);
        var check = await updater.CheckAsync();
        var download = await updater.DownloadAsync(check.Update!);
        Equal(UpdateDownloadStatus.IntegrityError, download.Status, "checksum mismatch rejection");
        True(!Directory.Exists(output) || !Directory.EnumerateFiles(output, "*.partial").Any(), "failed partial cleanup");
    }

    private static async Task RejectsAnInvalidTag(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.4.0", tagPrefix: "");
        using var handler = new FixtureHandler(fixture);
        using var updater = new GitHubReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "tag"));
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.InvalidRelease, check.Status, "invalid tag rejection");
    }

    private static async Task RejectsAnUnsafeCacheRoot(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.6.0");
        using var handler = new FixtureHandler(fixture);
        var output = Path.Combine(testRoot, "cache-root-is-file");
        await File.WriteAllTextAsync(output, "not a directory");
        using var updater = new GitHubReleaseUpdater(
            handler,
            configurationPath,
            output,
            clearStaleCacheOnConstruction: true);
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.StorageError, check.Status, "unsafe cache root rejection");
        Equal(0, handler.RequestCount, "unsafe cache root must fail before network access");
        True(File.Exists(output), "unsafe cache root is not deleted");
    }

    private static async Task<bool> RejectsReparseCachePathsWhenSupported(
        string configurationPath,
        string testRoot)
    {
        var targetFile = Path.Combine(testRoot, "reparse-target-installer.exe");
        await File.WriteAllTextAsync(targetFile, "keep target");
        var candidateRoot = Path.Combine(testRoot, "candidate-reparse");
        Directory.CreateDirectory(candidateRoot);
        var candidateLink = Path.Combine(candidateRoot, "KA-Asset-Batch-Setup-0.5.0.exe");
        try
        {
            File.CreateSymbolicLink(candidateLink, targetFile);
        }
        catch (Exception error) when (IsUnavailableReparseTest(error))
        {
            return false;
        }

        try
        {
            var fixture = ReleaseFixture.Create("1.7.0");
            using var handler = new FixtureHandler(fixture);
            using var updater = new GitHubReleaseUpdater(handler, configurationPath, candidateRoot);
            var check = await updater.CheckAsync();
            Equal(UpdateCheckStatus.StorageError, check.Status, "candidate reparse rejection");
            Equal(0, handler.RequestCount, "candidate reparse fails before network access");
            Equal("keep target", await File.ReadAllTextAsync(targetFile), "candidate target preserved");
        }
        finally
        {
            if (File.Exists(candidateLink)) File.Delete(candidateLink);
        }

        var targetRoot = Path.Combine(testRoot, "reparse-target-root");
        Directory.CreateDirectory(targetRoot);
        var marker = Path.Combine(targetRoot, "marker.txt");
        await File.WriteAllTextAsync(marker, "keep root target");
        var rootLink = Path.Combine(testRoot, "root-reparse");
        try
        {
            Directory.CreateSymbolicLink(rootLink, targetRoot);
        }
        catch (Exception error) when (IsUnavailableReparseTest(error))
        {
            return false;
        }

        try
        {
            var fixture = ReleaseFixture.Create("1.8.0");
            using var handler = new FixtureHandler(fixture);
            using var updater = new GitHubReleaseUpdater(handler, configurationPath, rootLink);
            var check = await updater.CheckAsync();
            Equal(UpdateCheckStatus.StorageError, check.Status, "root reparse rejection");
            Equal(0, handler.RequestCount, "root reparse fails before network access");
            Equal("keep root target", await File.ReadAllTextAsync(marker), "root target preserved");
        }
        finally
        {
            if (Directory.Exists(rootLink)) Directory.Delete(rootLink);
        }
        return true;
    }

    private static bool IsUnavailableReparseTest(Exception error) =>
        error is IOException or UnauthorizedAccessException or PlatformNotSupportedException or NotSupportedException;

    private static async Task HonorsCallerCancellation(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.5.0");
        using var handler = new FixtureHandler(fixture);
        using var updater = new GitHubReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "cancel"));
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        var result = await updater.CheckAsync(cancellation.Token);
        Equal(UpdateCheckStatus.Cancelled, result.Status, "caller cancellation");
        Equal(0, handler.RequestCount, "cancelled check must not send a request");
    }

    private static void Equal<T>(T expected, T actual, string name) where T : notnull
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new InvalidOperationException($"{name}: expected {expected}, actual {actual}");
    }

    private static void NotNull(object? value, string name)
    {
        if (value is null) throw new InvalidOperationException($"{name}: value was null");
    }

    private static void True(bool condition, string name)
    {
        if (!condition) throw new InvalidOperationException($"{name}: condition was false");
    }

    private sealed class InlineProgress<T>(Action<T> report) : IProgress<T>
    {
        public void Report(T value) => report(value);
    }

    private sealed record ReleaseFixture(
        string Version,
        string TagName,
        string InstallerName,
        byte[] InstallerBytes,
        byte[] ChecksumBytes,
        string Sha256,
        byte[] ReleaseJson)
    {
        public static ReleaseFixture Create(
            string version,
            bool checksumMatches = true,
            string tagPrefix = "v")
        {
            var tag = tagPrefix + version;
            var installerName = $"KA-Asset-Batch-Setup-{version}.exe";
            var installerBytes = Encoding.UTF8.GetBytes($"fixture-installer-{version}");
            var sha256 = Convert.ToHexString(SHA256.HashData(installerBytes)).ToLowerInvariant();
            var publishedHash = checksumMatches ? sha256 : new string('0', 64);
            var checksumBytes = Encoding.ASCII.GetBytes($"{publishedHash}  {installerName}\n");
            var baseUrl = $"https://github.com/{Owner}/{Repository}/releases/download/{tag}";
            var releaseJson = JsonSerializer.SerializeToUtf8Bytes(new
            {
                tag_name = tag,
                draft = false,
                prerelease = false,
                published_at = "2026-08-10T00:00:00Z",
                assets = new object[]
                {
                    new
                    {
                        name = installerName,
                        size = installerBytes.Length,
                        state = "uploaded",
                        browser_download_url = $"{baseUrl}/{installerName}"
                    },
                    new
                    {
                        name = "SHA256SUMS.txt",
                        size = checksumBytes.Length,
                        state = "uploaded",
                        browser_download_url = $"{baseUrl}/SHA256SUMS.txt"
                    }
                }
            });
            return new ReleaseFixture(
                version,
                tag,
                installerName,
                installerBytes,
                checksumBytes,
                sha256,
                releaseJson);
        }
    }

    private sealed class FixtureHandler(
        ReleaseFixture fixture,
        bool untrustedRedirect = false) : HttpMessageHandler
    {
        public int RequestCount { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RequestCount++;
            var uri = request.RequestUri ?? throw new InvalidOperationException("fixture request URI missing");
            if (uri.Host == "api.github.com")
                return Task.FromResult(Response(HttpStatusCode.OK, request, fixture.ReleaseJson));

            if (uri.Host == "github.com")
            {
                var isChecksum = uri.AbsolutePath.EndsWith("/SHA256SUMS.txt", StringComparison.Ordinal);
                var target = untrustedRedirect
                    ? new Uri("https://example.invalid/untrusted")
                    : new Uri($"https://release-assets.githubusercontent.com/github-production-release-asset/1/{(isChecksum ? "checksums" : "installer")}?token=test");
                var redirect = Response(HttpStatusCode.Found, request, Array.Empty<byte>());
                redirect.Headers.Location = target;
                return Task.FromResult(redirect);
            }

            if (uri.Host == "release-assets.githubusercontent.com")
            {
                var content = uri.AbsolutePath.EndsWith("/checksums", StringComparison.Ordinal)
                    ? fixture.ChecksumBytes
                    : fixture.InstallerBytes;
                return Task.FromResult(Response(HttpStatusCode.OK, request, content));
            }

            return Task.FromResult(Response(HttpStatusCode.NotFound, request, Array.Empty<byte>()));
        }

        private static HttpResponseMessage Response(
            HttpStatusCode status,
            HttpRequestMessage request,
            byte[] content) => new(status)
            {
                RequestMessage = request,
                Content = new ByteArrayContent(content)
            };
    }
}
