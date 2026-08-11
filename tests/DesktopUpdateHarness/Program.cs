using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal static class Program
{
    private const string BaseUrl = "https://git.dopamine.video";
    private const string Owner = "vault";
    private const string Repository = "koduku5";

    private static async Task Main(string[] args)
    {
        if (args is ["--live", var liveConfigurationPath])
        {
            using var handler = new HttpClientHandler
            {
                AllowAutoRedirect = false,
                AutomaticDecompression = DecompressionMethods.None
            };
            using var updater = new ReleaseUpdater(
                handler,
                liveConfigurationPath,
                Path.Combine(Path.GetTempPath(), "ka-asset-batch-updater-live"));
            var result = await updater.CheckAsync();
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                status = result.Status.ToString(),
                result.Message,
                currentVersion = result.CurrentVersion.ToString(),
                availableVersion = result.Update?.Version.ToString()
            }));
            return;
        }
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
                schemaVersion = 2,
                enabled = true,
                provider = "gitea",
                baseUrl = BaseUrl,
                owner = Owner,
                repository = Repository
            }));

            await DownloadsAndVerifiesAValidRelease(configurationPath, testRoot);
            await ClassifiesMissingManifestAsInvalidRelease(configurationPath, testRoot);
            await ClassifiesMissingOrPrivateReleaseAsInvalidRelease(configurationPath, testRoot);
            await RejectsAPreRelease(configurationPath, testRoot);
            await RejectsAnUntrustedMetadataAsset(configurationPath, testRoot);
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

    private static async Task ClassifiesMissingManifestAsInvalidRelease(
        string configurationPath,
        string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.1.0");
        using var handler = new FixtureHandler(fixture, manifestNotFound: true);
        using var updater = new ReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "missing-manifest"));
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.InvalidRelease, check.Status, "missing manifest classification");
    }

    private static async Task ClassifiesMissingOrPrivateReleaseAsInvalidRelease(
        string configurationPath,
        string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.1.0");
        using var handler = new FixtureHandler(fixture, releaseNotFound: true);
        using var updater = new ReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "missing-release"));
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.InvalidRelease, check.Status, "missing or private release classification");
    }

    private static async Task RejectsAPreRelease(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.1.0");
        using var handler = new FixtureHandler(fixture, prerelease: true);
        using var updater = new ReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "prerelease"));
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.InvalidRelease, check.Status, "pre-release rejection");
    }

    private static async Task RejectsAnUntrustedMetadataAsset(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.1.0");
        using var handler = new FixtureHandler(fixture, untrustedMetadataAsset: true);
        using var updater = new ReleaseUpdater(
            handler,
            configurationPath,
            Path.Combine(testRoot, "metadata-url"));
        var check = await updater.CheckAsync();
        Equal(UpdateCheckStatus.InvalidRelease, check.Status, "untrusted metadata asset rejection");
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
        using var updater = new ReleaseUpdater(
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
        using var updater = new ReleaseUpdater(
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
        using var updater = new ReleaseUpdater(handler, configurationPath, output);
        var check = await updater.CheckAsync();
        var download = await updater.DownloadAsync(check.Update!);
        Equal(UpdateDownloadStatus.IntegrityError, download.Status, "checksum mismatch rejection");
        True(!Directory.Exists(output) || !Directory.EnumerateFiles(output, "*.partial").Any(), "failed partial cleanup");
    }

    private static async Task RejectsAnInvalidTag(string configurationPath, string testRoot)
    {
        var fixture = ReleaseFixture.Create("1.4.0", manifestVersion: "v1.4.0");
        using var handler = new FixtureHandler(fixture);
        using var updater = new ReleaseUpdater(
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
        using var updater = new ReleaseUpdater(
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
            using var updater = new ReleaseUpdater(handler, configurationPath, candidateRoot);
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
            using var updater = new ReleaseUpdater(handler, configurationPath, rootLink);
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
        using var updater = new ReleaseUpdater(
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
        string Sha256,
        byte[] ManifestJson)
    {
        public static ReleaseFixture Create(
            string version,
            bool checksumMatches = true,
            string? manifestVersion = null)
        {
            var tag = "v" + version;
            var installerName = $"KA-Asset-Batch-Setup-{version}.exe";
            var installerBytes = Encoding.UTF8.GetBytes($"fixture-installer-{version}");
            var sha256 = Convert.ToHexString(SHA256.HashData(installerBytes)).ToLowerInvariant();
            var publishedHash = checksumMatches ? sha256 : new string('0', 64);
            var manifestPayload = JsonSerializer.SerializeToUtf8Bytes(new
            {
                schemaVersion = 1,
                product = "KA Asset Batch",
                version = manifestVersion ?? version,
                target = "win-x64",
                asset = new
                {
                    name = installerName,
                    bytes = installerBytes.Length,
                    sha256 = publishedHash
                },
                checksumAsset = "SHA256SUMS.txt"
            });
            var manifestJson = Encoding.UTF8.GetPreamble().Concat(manifestPayload).ToArray();
            return new ReleaseFixture(
                version,
                tag,
                installerName,
                installerBytes,
                sha256,
                manifestJson);
        }
    }

    private sealed class FixtureHandler(
        ReleaseFixture fixture,
        bool untrustedRedirect = false,
        bool manifestNotFound = false,
        bool releaseNotFound = false,
        bool prerelease = false,
        bool untrustedMetadataAsset = false) : HttpMessageHandler
    {
        public int RequestCount { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RequestCount++;
            var uri = request.RequestUri ?? throw new InvalidOperationException("fixture request URI missing");
            if (!string.Equals(uri.Host, new Uri(BaseUrl).Host, StringComparison.OrdinalIgnoreCase))
                return Task.FromResult(Response(HttpStatusCode.NotFound, request, Array.Empty<byte>()));

            var latestPath = $"/api/v1/repos/{Owner}/{Repository}/releases/latest";
            if (uri.AbsolutePath == latestPath)
            {
                if (releaseNotFound)
                    return Task.FromResult(Response(HttpStatusCode.NotFound, request, Array.Empty<byte>()));

                var assets = new List<object>
                {
                    Asset(fixture.InstallerName, fixture.InstallerBytes.Length, untrustedMetadataAsset),
                    Asset("SHA256SUMS.txt", fixture.Sha256.Length + fixture.InstallerName.Length + 3)
                };
                if (!manifestNotFound)
                    assets.Add(Asset("update-manifest.json", fixture.ManifestJson.Length));
                var release = JsonSerializer.SerializeToUtf8Bytes(new
                {
                    tag_name = fixture.TagName,
                    draft = false,
                    prerelease,
                    published_at = "2026-08-11T00:00:00Z",
                    assets
                });
                return Task.FromResult(Response(HttpStatusCode.OK, request, release));
            }

            const string attachmentPrefix = "/attachments/";
            if (uri.AbsolutePath.StartsWith(attachmentPrefix, StringComparison.Ordinal))
            {
                var providerAssetId = Uri.UnescapeDataString(uri.AbsolutePath[attachmentPrefix.Length..]);
                var name = providerAssetId switch
                {
                    "11111111-1111-1111-1111-111111111111" => fixture.InstallerName,
                    "22222222-2222-2222-2222-222222222222" => "SHA256SUMS.txt",
                    "33333333-3333-3333-3333-333333333333" => "update-manifest.json",
                    _ => string.Empty
                };
                if (name == fixture.InstallerName && untrustedRedirect)
                {
                    var redirect = Response(HttpStatusCode.Found, request, Array.Empty<byte>());
                    redirect.Headers.Location = new Uri("https://example.invalid/untrusted");
                    return Task.FromResult(redirect);
                }
                var content = name switch
                {
                    "update-manifest.json" => fixture.ManifestJson,
                    "SHA256SUMS.txt" => Encoding.UTF8.GetBytes($"{fixture.Sha256}  {fixture.InstallerName}\n"),
                    _ when name == fixture.InstallerName => fixture.InstallerBytes,
                    _ => Array.Empty<byte>()
                };
                if (content.Length == 0)
                    return Task.FromResult(Response(HttpStatusCode.NotFound, request, content));
                return Task.FromResult(Response(HttpStatusCode.OK, request, content));
            }

            return Task.FromResult(Response(HttpStatusCode.NotFound, request, Array.Empty<byte>()));
        }

        private static object Asset(string name, int size, bool untrusted = false) => new
        {
            name,
            size,
            uuid = AssetUuid(name),
            browser_download_url = untrusted
                ? $"https://example.invalid/{Uri.EscapeDataString(name)}"
                : $"{BaseUrl}/attachments/{AssetUuid(name)}"
        };

        private static string AssetUuid(string name) => name switch
        {
            "SHA256SUMS.txt" => "22222222-2222-2222-2222-222222222222",
            "update-manifest.json" => "33333333-3333-3333-3333-333333333333",
            _ => "11111111-1111-1111-1111-111111111111"
        };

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
