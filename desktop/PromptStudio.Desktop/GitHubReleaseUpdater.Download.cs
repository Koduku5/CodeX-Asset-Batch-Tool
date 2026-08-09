using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;

namespace KA.PromptStudio.Desktop;

internal sealed partial class GitHubReleaseUpdater
{
    /// <summary>
    /// Downloads and verifies an update only when explicitly called. A successful
    /// result includes the verified lowercase SHA-256 for a second pre-install check.
    /// </summary>
    public async Task<UpdateDownloadResult> DownloadAsync(
        AvailableUpdate update,
        IProgress<UpdateDownloadProgress>? progress = null,
        CancellationToken cancellationToken = default)
    {
        ThrowIfDisposed();
        ArgumentNullException.ThrowIfNull(update);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(DownloadTimeout);
        var operationToken = timeout.Token;

        var configurationResult = ReadConfiguration(_configurationPath);
        if (configurationResult.Status == UpdateConfigurationStatus.Disabled)
            return DownloadResult(UpdateDownloadStatus.Disabled, configurationResult.Message, update);
        if (!configurationResult.CanCheckForUpdates || configurationResult.Configuration is null)
            return DownloadResult(UpdateDownloadStatus.ConfigurationError, configurationResult.Message, update);
        try
        {
            ValidateUpdateForDownload(update, configurationResult.Configuration);
        }
        catch (InvalidDataException error)
        {
            return DownloadResult(UpdateDownloadStatus.InvalidRelease, error.Message, update);
        }

        try
        {
            await _operationGate.WaitAsync(operationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return DownloadResult(UpdateDownloadStatus.Cancelled, "Update download cancelled.", update);
        }
        catch (OperationCanceledException)
        {
            return DownloadResult(UpdateDownloadStatus.NetworkError, "Update download timed out.", update);
        }

        string? partialPath = null;
        try
        {
            operationToken.ThrowIfCancellationRequested();
            ClearStaleUpdateCache();
            var directory = _updatesDirectory;
            if (string.IsNullOrWhiteSpace(directory)) throw new IOException("LocalAppData is unavailable.");
            Directory.CreateDirectory(directory);

            Report(progress, UpdateDownloadStage.DownloadingChecksums, 0, update.Checksums.Size);
            var checksumBytes = await DownloadSmallAssetAsync(
                update,
                update.Checksums,
                MaximumChecksumsBytes,
                progress,
                operationToken).ConfigureAwait(false);
            var expectedHash = ParseExpectedChecksum(checksumBytes, update.Installer.Name);

            var installerPath = Path.Combine(directory, update.Installer.Name);
            partialPath = installerPath + ".partial";
            var actualHash = await DownloadInstallerAsync(
                update,
                partialPath,
                progress,
                operationToken).ConfigureAwait(false);
            Report(progress, UpdateDownloadStage.VerifyingInstaller, update.Installer.Size, update.Installer.Size);
            if (!CryptographicOperations.FixedTimeEquals(actualHash, expectedHash))
                throw new UpdateIntegrityException("Installer SHA-256 does not match SHA256SUMS.txt.");

            operationToken.ThrowIfCancellationRequested();
            var actualHashText = Convert.ToHexString(actualHash).ToLowerInvariant();
            File.Move(partialPath, installerPath, overwrite: true);
            partialPath = null;
            Report(progress, UpdateDownloadStage.Completed, update.Installer.Size, update.Installer.Size);
            return new UpdateDownloadResult(
                UpdateDownloadStatus.Downloaded,
                $"Version {update.Version} downloaded and verified.",
                update.Version,
                installerPath,
                update.Installer.Size,
                actualHashText);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return DownloadResult(UpdateDownloadStatus.Cancelled, "Update download cancelled; partial data was removed.", update);
        }
        catch (OperationCanceledException)
        {
            return DownloadResult(UpdateDownloadStatus.NetworkError, "Update download timed out; partial data was removed.", update);
        }
        catch (UpdateIntegrityException error)
        {
            return DownloadResult(UpdateDownloadStatus.IntegrityError, error.Message, update);
        }
        catch (InvalidDataException error)
        {
            return DownloadResult(UpdateDownloadStatus.InvalidRelease, error.Message, update);
        }
        catch (HttpRequestException error)
        {
            return DownloadResult(UpdateDownloadStatus.NetworkError, $"Update download failed: {SafeMessage(error)}", update);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return DownloadResult(UpdateDownloadStatus.StorageError, $"Cannot store update: {SafeMessage(error)}", update);
        }
        finally
        {
            if (partialPath is not null)
            {
                try
                {
                    File.Delete(partialPath);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    // The next attempt opens this untrusted path with FileMode.Create.
                }
            }
            _operationGate.Release();
        }
    }

    private static UpdateDownloadResult DownloadResult(
        UpdateDownloadStatus status,
        string message,
        AvailableUpdate update) => new(status, message, update.Version);

    private async Task<byte[]> DownloadSmallAssetAsync(
        AvailableUpdate update,
        GitHubReleaseAsset asset,
        int maximumBytes,
        IProgress<UpdateDownloadProgress>? progress,
        CancellationToken cancellationToken)
    {
        using var response = await SendAssetRequestAsync(update, asset, cancellationToken).ConfigureAwait(false);
        ValidateAssetResponse(response, asset, maximumBytes);
        await using var input = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var output = new MemoryStream(checked((int)asset.Size));
        var buffer = new byte[32 * 1024];
        long received = 0;
        while (true)
        {
            var read = await input.ReadAsync(buffer.AsMemory(), cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            received += read;
            if (received > asset.Size || received > maximumBytes)
                throw new UpdateIntegrityException($"{asset.Name} exceeds the declared size.");
            output.Write(buffer, 0, read);
            Report(progress, UpdateDownloadStage.DownloadingChecksums, received, asset.Size);
        }
        if (received != asset.Size) throw new UpdateIntegrityException($"{asset.Name} is incomplete.");
        return output.ToArray();
    }

    private async Task<byte[]> DownloadInstallerAsync(
        AvailableUpdate update,
        string partialPath,
        IProgress<UpdateDownloadProgress>? progress,
        CancellationToken cancellationToken)
    {
        using var response = await SendAssetRequestAsync(update, update.Installer, cancellationToken).ConfigureAwait(false);
        ValidateAssetResponse(response, update.Installer, MaximumInstallerBytes);
        await using var input = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        await using var output = new FileStream(partialPath, new FileStreamOptions
        {
            Mode = FileMode.Create,
            Access = FileAccess.Write,
            Share = FileShare.None,
            BufferSize = CopyBufferBytes,
            Options = FileOptions.Asynchronous | FileOptions.SequentialScan | FileOptions.WriteThrough
        });
        using var hasher = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[CopyBufferBytes];
        long received = 0;
        var progressStep = Math.Max(1, update.Installer.Size / 100);
        var nextProgress = progressStep;
        Report(progress, UpdateDownloadStage.DownloadingInstaller, 0, update.Installer.Size);
        while (true)
        {
            var read = await input.ReadAsync(buffer.AsMemory(), cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            received += read;
            if (received > update.Installer.Size || received > MaximumInstallerBytes)
                throw new UpdateIntegrityException("Installer exceeds the declared size.");
            hasher.AppendData(buffer, 0, read);
            await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
            if (received >= nextProgress || received == update.Installer.Size)
            {
                Report(progress, UpdateDownloadStage.DownloadingInstaller, received, update.Installer.Size);
                nextProgress = received + progressStep;
            }
        }
        if (received != update.Installer.Size) throw new UpdateIntegrityException("Installer download is incomplete.");
        await output.FlushAsync(cancellationToken).ConfigureAwait(false);
        output.Flush(flushToDisk: true);
        return hasher.GetHashAndReset();
    }

    private async Task<HttpResponseMessage> SendAssetRequestAsync(
        AvailableUpdate update,
        GitHubReleaseAsset asset,
        CancellationToken cancellationToken)
    {
        var currentUri = asset.DownloadUri;
        for (var redirects = 0; redirects <= MaximumRedirects; redirects++)
        {
            using var request = CreateAssetRequest(currentUri);
            var response = await _httpClient.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken).ConfigureAwait(false);
            if (!IsAllowedAssetRequestUri(response.RequestMessage?.RequestUri, update, asset.Name, redirects > 0))
            {
                response.Dispose();
                throw new InvalidDataException($"Asset {asset.Name} returned an untrusted URL.");
            }
            if (!IsRedirect(response.StatusCode)) return response;
            if (redirects == MaximumRedirects)
            {
                response.Dispose();
                throw new HttpRequestException("Too many asset redirects.");
            }

            var location = response.Headers.Location;
            response.Dispose();
            if (location is null) throw new HttpRequestException("Asset redirect has no Location.");
            var nextUri = location.IsAbsoluteUri ? location : new Uri(currentUri, location);
            if (!IsAllowedAssetRequestUri(nextUri, update, asset.Name, allowDeliveryHost: true))
                throw new InvalidDataException($"Asset {asset.Name} redirected outside trusted GitHub delivery hosts.");
            currentUri = nextUri;
        }
        throw new HttpRequestException("Asset redirect failed.");
    }

    private static HttpRequestMessage CreateAssetRequest(Uri uri)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.UserAgent.ParseAdd($"KA-Asset-Batch-Updater/{CurrentVersion}");
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/octet-stream"));
        return request;
    }

    private static bool IsAllowedAssetRequestUri(
        Uri? uri,
        AvailableUpdate update,
        string assetName,
        bool allowDeliveryHost)
    {
        if (IsExpectedGitHubAssetUri(uri, update.Owner, update.Repository, update.TagName, assetName)) return true;
        if (!allowDeliveryHost || uri is null || !uri.IsAbsoluteUri || uri.Scheme != Uri.UriSchemeHttps
            || !uri.IsDefaultPort || !string.IsNullOrEmpty(uri.UserInfo) || !string.IsNullOrEmpty(uri.Fragment))
            return false;

        if (string.Equals(uri.Host, "release-assets.githubusercontent.com", StringComparison.OrdinalIgnoreCase))
            return uri.AbsolutePath.StartsWith("/github-production-release-asset/", StringComparison.Ordinal);
        return string.Equals(uri.Host, "objects.githubusercontent.com", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsRedirect(HttpStatusCode statusCode) => statusCode is
        HttpStatusCode.MovedPermanently
        or HttpStatusCode.Found
        or HttpStatusCode.SeeOther
        or HttpStatusCode.TemporaryRedirect
        or HttpStatusCode.PermanentRedirect;

    private static void ValidateAssetResponse(HttpResponseMessage response, GitHubReleaseAsset asset, long maximumBytes)
    {
        if (response.StatusCode != HttpStatusCode.OK)
            throw new HttpRequestException(
                $"Asset {asset.Name} returned HTTP {(int)response.StatusCode}.",
                null,
                response.StatusCode);
        if (response.Content.Headers.ContentEncoding.Count > 0)
            throw new InvalidDataException($"Asset {asset.Name} used an unexpected content encoding.");
        var length = response.Content.Headers.ContentLength;
        if (length.HasValue && (length.Value <= 0 || length.Value > maximumBytes || length.Value != asset.Size))
            throw new UpdateIntegrityException($"Asset {asset.Name} response size is inconsistent.");
    }

    private static byte[] ParseExpectedChecksum(ReadOnlySpan<byte> checksumBytes, string installerName)
    {
        string text;
        try
        {
            text = StrictUtf8.GetString(checksumBytes);
        }
        catch (DecoderFallbackException error)
        {
            throw new UpdateIntegrityException("SHA256SUMS.txt is not valid UTF-8.", error);
        }

        byte[]? expected = null;
        foreach (var rawLine in text.Split('\n'))
        {
            var line = rawLine.EndsWith('\r') ? rawLine[..^1] : rawLine;
            if (line.Length == 0) continue;
            if (line.Length < 67 || line[64] != ' ' || line[65] is not (' ' or '*') || !IsHexHash(line.AsSpan(0, 64)))
                throw new UpdateIntegrityException("SHA256SUMS.txt contains a malformed entry.");
            var fileName = line[66..];
            if (fileName.Length == 0 || fileName.IndexOfAny(new[] { '\0', '\r', '\n' }) >= 0)
                throw new UpdateIntegrityException("SHA256SUMS.txt contains an invalid filename.");
            if (!string.Equals(fileName, installerName, StringComparison.Ordinal)) continue;
            if (expected is not null) throw new UpdateIntegrityException("SHA256SUMS.txt has a duplicate installer entry.");
            expected = Convert.FromHexString(line[..64]);
        }
        return expected ?? throw new UpdateIntegrityException("SHA256SUMS.txt has no exact installer entry.");
    }

    private static bool IsHexHash(ReadOnlySpan<char> value)
    {
        if (value.Length != 64) return false;
        foreach (var character in value)
        {
            if (character is not (>= '0' and <= '9')
                and not (>= 'a' and <= 'f')
                and not (>= 'A' and <= 'F'))
                return false;
        }
        return true;
    }

    private static void Report(
        IProgress<UpdateDownloadProgress>? progress,
        UpdateDownloadStage stage,
        long received,
        long? total) => progress?.Report(new UpdateDownloadProgress(stage, received, total));

    private sealed class UpdateIntegrityException : Exception
    {
        public UpdateIntegrityException(string message) : base(message) { }
        public UpdateIntegrityException(string message, Exception innerException) : base(message, innerException) { }
    }
}
