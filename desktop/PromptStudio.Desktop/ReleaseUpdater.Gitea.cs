using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

/// <summary>
/// Gitea adapter for the provider-neutral Release updater. It consumes only the
/// anonymous latest-release API and same-instance release assets.
/// </summary>
internal sealed partial class ReleaseUpdater
{
    private const string UpdateManifestFileName = "update-manifest.json";

    private static HttpMessageHandler CreateDefaultHandler() => new HttpClientHandler
    {
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None,
        UseProxy = true,
        Proxy = null
    };

    private static Uri BuildLatestReleaseEndpoint(UpdateConfiguration configuration) => new(
        configuration.BaseUri,
        $"api/v1/repos/{Uri.EscapeDataString(configuration.Owner)}/" +
        $"{Uri.EscapeDataString(configuration.Repository)}/releases/latest");

    private async Task<(byte[] Bytes, GiteaRelease Release)> FetchLatestUpdateManifestAsync(
        UpdateConfiguration configuration,
        CancellationToken cancellationToken)
    {
        var release = await FetchLatestReleaseAsync(configuration, cancellationToken).ConfigureAwait(false);
        var manifest = FindRequiredAsset(release.Assets, UpdateManifestFileName);
        if (manifest.Size > MaximumUpdateManifestBytes)
            throw new InvalidDataException($"{UpdateManifestFileName} exceeds {MaximumUpdateManifestBytes} bytes.");
        var bytes = await FetchManifestAssetAsync(
            configuration,
            release,
            manifest,
            cancellationToken).ConfigureAwait(false);
        return (bytes, release);
    }

    private async Task<GiteaRelease> FetchLatestReleaseAsync(
        UpdateConfiguration configuration,
        CancellationToken cancellationToken)
    {
        var endpoint = BuildLatestReleaseEndpoint(configuration);
        using var request = CreateApiRequest(endpoint);
        using var response = await _httpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
        if (!IsExactLatestReleaseUri(response.RequestMessage?.RequestUri, configuration))
            throw new InvalidDataException("Latest Release API returned an untrusted URL.");
        if (response.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            throw new InvalidDataException(DescribeGiteaStatus(response.StatusCode));
        if (response.StatusCode != HttpStatusCode.OK)
            throw new HttpRequestException(
                DescribeGiteaStatus(response.StatusCode),
                null,
                response.StatusCode);
        if (response.Content.Headers.ContentEncoding.Count > 0)
            throw new InvalidDataException("Latest Release API used an unexpected content encoding.");
        var bytes = await ReadLimitedBytesAsync(
            response.Content,
            MaximumReleaseMetadataBytes,
            cancellationToken).ConfigureAwait(false);
        return ParseGiteaRelease(bytes, configuration);
    }

    private async Task<byte[]> FetchManifestAssetAsync(
        UpdateConfiguration configuration,
        GiteaRelease release,
        ReleaseAsset manifest,
        CancellationToken cancellationToken)
    {
        var currentUri = manifest.DownloadUri;
        for (var redirects = 0; redirects <= MaximumRedirects; redirects++)
        {
            using var request = CreateAssetRequest(currentUri);
            var response = await _httpClient.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken).ConfigureAwait(false);
            if (!IsAllowedAssetRequestUri(
                    response.RequestMessage?.RequestUri,
                    configuration.BaseUri,
                    configuration.Owner,
                    configuration.Repository,
                    release.TagName,
                    manifest.Name,
                    manifest.ProviderAssetId,
                    redirects > 0))
            {
                response.Dispose();
                throw new InvalidDataException("Update manifest returned an untrusted URL.");
            }
            if (!IsRedirect(response.StatusCode))
            {
                using (response)
                {
                    if (response.StatusCode == HttpStatusCode.NotFound)
                        throw new InvalidDataException($"Release asset {UpdateManifestFileName} was not found.");
                    if (response.StatusCode != HttpStatusCode.OK)
                        throw new HttpRequestException(
                            $"Release asset {UpdateManifestFileName} returned HTTP {(int)response.StatusCode}.",
                            null,
                            response.StatusCode);
                    if (response.Content.Headers.ContentEncoding.Count > 0)
                        throw new InvalidDataException("Update manifest used an unexpected content encoding.");
                    return await ReadLimitedBytesAsync(
                        response.Content,
                        MaximumUpdateManifestBytes,
                        cancellationToken).ConfigureAwait(false);
                }
            }
            if (redirects == MaximumRedirects)
            {
                response.Dispose();
                throw new HttpRequestException("Too many update manifest redirects.");
            }
            var location = response.Headers.Location;
            response.Dispose();
            if (location is null) throw new HttpRequestException("Update manifest redirect has no Location.");
            var nextUri = location.IsAbsoluteUri ? location : new Uri(currentUri, location);
            if (!IsAllowedAssetRequestUri(
                    nextUri,
                    configuration.BaseUri,
                    configuration.Owner,
                    configuration.Repository,
                    release.TagName,
                    manifest.Name,
                    manifest.ProviderAssetId,
                    allowSameInstanceRedirect: true))
            {
                throw new InvalidDataException("Update manifest redirected outside the configured Gitea instance.");
            }
            currentUri = nextUri;
        }
        throw new HttpRequestException("Update manifest redirect failed.");
    }

    private static HttpRequestMessage CreateApiRequest(Uri uri)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.UserAgent.ParseAdd($"KA-Asset-Batch-Updater/{CurrentVersion}");
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        return request;
    }

    private static string DescribeGiteaStatus(HttpStatusCode statusCode) => statusCode switch
    {
        HttpStatusCode.NotFound => "The configured Gitea repository is not publicly readable or has no stable Release.",
        HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => "The configured Gitea repository is not anonymously readable.",
        HttpStatusCode.TooManyRequests => "Gitea rate limited the update request.",
        _ => $"Gitea returned HTTP {(int)statusCode}."
    };

    private static GiteaRelease ParseGiteaRelease(
        byte[] responseBytes,
        UpdateConfiguration configuration)
    {
        using var document = JsonDocument.Parse(responseBytes, new JsonDocumentOptions
        {
            AllowTrailingCommas = false,
            CommentHandling = JsonCommentHandling.Disallow,
            MaxDepth = 12
        });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("Gitea latest Release response must be an object.");

        var tagName = RequireApiString(root, "tag_name", 32);
        if (!TryParseTag(tagName, out var version))
            throw new InvalidDataException("Latest Release tag must use exact vX.Y.Z syntax.");
        if (RequireApiBoolean(root, "draft") || RequireApiBoolean(root, "prerelease"))
            throw new InvalidDataException("Latest Release must not be a draft or pre-release.");

        var assetsElement = RequireUniqueApiProperty(root, "assets");
        if (assetsElement.ValueKind != JsonValueKind.Array)
            throw new InvalidDataException("Gitea latest Release assets must be an array.");
        var assets = new List<ReleaseAsset>();
        var assetNames = new HashSet<string>(StringComparer.Ordinal);
        foreach (var assetElement in assetsElement.EnumerateArray())
        {
            if (assets.Count >= 128) throw new InvalidDataException("Gitea latest Release has too many assets.");
            if (assetElement.ValueKind != JsonValueKind.Object)
                throw new InvalidDataException("Gitea latest Release contains an invalid asset.");
            var name = RequireApiString(assetElement, "name", 128);
            if (!assetNames.Add(name))
                throw new InvalidDataException($"Gitea latest Release contains duplicate asset {name}.");
            var sizeElement = RequireUniqueApiProperty(assetElement, "size");
            if (!sizeElement.TryGetInt64(out var size) || size is <= 0 or > MaximumInstallerBytes)
                throw new InvalidDataException($"Gitea Release asset {name} has an invalid size.");
            var downloadUrl = RequireApiString(assetElement, "browser_download_url", 2048);
            var providerAssetId = RequireApiString(assetElement, "uuid", 36);
            if (!IsCanonicalProviderAssetId(providerAssetId))
            {
                throw new InvalidDataException($"Gitea Release asset {name} has an invalid UUID.");
            }
            if (!Uri.TryCreate(downloadUrl, UriKind.Absolute, out var downloadUri)
                || !IsExpectedReleaseAssetUri(
                    downloadUri,
                    configuration.BaseUri,
                    configuration.Owner,
                    configuration.Repository,
                    tagName,
                    name,
                    providerAssetId))
            {
                throw new InvalidDataException($"Gitea Release asset {name} has an untrusted download URL.");
            }
            assets.Add(new ReleaseAsset(name, downloadUri, size, providerAssetId));
        }

        if (assets.Count == 0) throw new InvalidDataException("Gitea latest Release has no assets.");
        var publishedAt = ReadOptionalApiTimestamp(root, "published_at");
        return new GiteaRelease(
            tagName,
            version,
            BuildReleasePageUri(configuration, tagName),
            publishedAt,
            assets);
    }

    private static JsonElement RequireUniqueApiProperty(JsonElement element, string propertyName)
    {
        var count = 0;
        var result = default(JsonElement);
        foreach (var property in element.EnumerateObject())
        {
            if (!string.Equals(property.Name, propertyName, StringComparison.Ordinal)) continue;
            count++;
            result = property.Value;
        }
        if (count != 1)
            throw new InvalidDataException($"Gitea response field {propertyName} must appear exactly once.");
        return result;
    }

    private static string RequireApiString(JsonElement element, string propertyName, int maximumLength)
    {
        var value = RequireUniqueApiProperty(element, propertyName);
        if (value.ValueKind != JsonValueKind.String)
            throw new InvalidDataException($"Gitea response field {propertyName} must be a string.");
        var text = value.GetString() ?? string.Empty;
        if (text.Length is < 1 || text.Length > maximumLength || text.Any(char.IsControl))
            throw new InvalidDataException($"Gitea response field {propertyName} is invalid.");
        return text;
    }

    private static bool RequireApiBoolean(JsonElement element, string propertyName)
    {
        var value = RequireUniqueApiProperty(element, propertyName);
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidDataException($"Gitea response field {propertyName} must be a boolean.");
        return value.GetBoolean();
    }

    private static DateTimeOffset? ReadOptionalApiTimestamp(JsonElement element, string propertyName)
    {
        var values = element.EnumerateObject()
            .Where(property => string.Equals(property.Name, propertyName, StringComparison.Ordinal))
            .Select(property => property.Value)
            .ToArray();
        if (values.Length == 0) return null;
        if (values.Length == 1 && values[0].ValueKind == JsonValueKind.Null) return null;
        if (values.Length != 1 || values[0].ValueKind != JsonValueKind.String)
            throw new InvalidDataException($"Gitea response field {propertyName} is invalid.");
        var text = values[0].GetString();
        if (!DateTimeOffset.TryParse(
                text,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var timestamp))
        {
            throw new InvalidDataException($"Gitea response field {propertyName} is invalid.");
        }
        return timestamp;
    }

    private static ReleaseAsset FindRequiredAsset(IReadOnlyList<ReleaseAsset> assets, string name)
    {
        var matches = assets.Where(asset => asset.Name == name).ToArray();
        if (matches.Length != 1)
            throw new InvalidDataException($"Latest Release must contain exactly one {name} asset.");
        return matches[0];
    }

    private static async Task<byte[]> ReadLimitedBytesAsync(
        HttpContent content,
        int maximumBytes,
        CancellationToken cancellationToken)
    {
        if (content.Headers.ContentLength > maximumBytes)
            throw new InvalidDataException($"Update response exceeds {maximumBytes} bytes.");
        await using var input = await content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var output = new MemoryStream();
        var buffer = new byte[32 * 1024];
        while (true)
        {
            var read = await input.ReadAsync(buffer.AsMemory(), cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            if (output.Length + read > maximumBytes)
                throw new InvalidDataException($"Update response exceeds {maximumBytes} bytes.");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    private static AvailableUpdate ParseUpdateManifest(
        byte[] responseBytes,
        UpdateConfiguration configuration,
        GiteaRelease release)
    {
        var jsonOffset = responseBytes.AsSpan().StartsWith(new byte[] { 0xEF, 0xBB, 0xBF }) ? 3 : 0;
        using var document = JsonDocument.Parse(responseBytes.AsMemory(jsonOffset), new JsonDocumentOptions
        {
            AllowTrailingCommas = false,
            CommentHandling = JsonCommentHandling.Disallow,
            MaxDepth = 8
        });
        var root = document.RootElement;
        RequireExactObject(root, "Update manifest", "schemaVersion", "product", "version", "target", "asset", "checksumAsset");
        if (!root.GetProperty("schemaVersion").TryGetInt32(out var schemaVersion) || schemaVersion != 1)
            throw new InvalidDataException("Update manifest schemaVersion must be 1.");
        if (RequireJsonString(root, "product", 64) != "KA Asset Batch")
            throw new InvalidDataException("Update manifest product is invalid.");
        var versionText = RequireJsonString(root, "version", 31);
        if (!TryParseVersion(versionText, out var version))
            throw new InvalidDataException("Update manifest version must use exact X.Y.Z syntax.");
        if (version != release.Version)
            throw new InvalidDataException("Update manifest version does not match the latest stable Release tag.");
        if (RequireJsonString(root, "target", 32) != "win-x64")
            throw new InvalidDataException("Update manifest target is invalid.");
        if (RequireJsonString(root, "checksumAsset", 128) != ChecksumsFileName)
            throw new InvalidDataException("Update manifest checksum asset is invalid.");
        _ = FindRequiredAsset(release.Assets, ChecksumsFileName);

        var asset = root.GetProperty("asset");
        RequireExactObject(asset, "Update manifest asset", "name", "bytes", "sha256");
        var expectedName = $"{InstallerNamePrefix}{version}.exe";
        if (RequireJsonString(asset, "name", 128) != expectedName)
            throw new InvalidDataException($"Update manifest must name {expectedName}.");
        if (!asset.GetProperty("bytes").TryGetInt64(out var size) || size is <= 0 or > MaximumInstallerBytes)
            throw new InvalidDataException("Update installer size is invalid or exceeds 2 GiB.");
        var installer = FindRequiredAsset(release.Assets, expectedName);
        if (installer.Size != size)
            throw new InvalidDataException("Update installer size does not match the Gitea Release asset.");
        var sha256 = RequireJsonString(asset, "sha256", 64);
        if (!IsLowerHexHash(sha256)) throw new InvalidDataException("Update installer SHA-256 is invalid.");

        return new AvailableUpdate(
            configuration.BaseUri,
            configuration.Owner,
            configuration.Repository,
            release.TagName,
            version,
            release.ReleasePageUri,
            release.PublishedAt,
            installer,
            sha256);
    }

    private static void RequireExactObject(JsonElement element, string label, params string[] required)
    {
        if (element.ValueKind != JsonValueKind.Object) throw new InvalidDataException($"{label} is not an object.");
        var expected = new HashSet<string>(required, StringComparer.Ordinal);
        var actual = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in element.EnumerateObject())
        {
            if (!actual.Add(property.Name)) throw new InvalidDataException($"{label} has duplicate fields.");
            if (!expected.Contains(property.Name)) throw new InvalidDataException($"{label} has an unknown field.");
        }
        if (!actual.SetEquals(expected)) throw new InvalidDataException($"{label} is missing required fields.");
    }

    private static string RequireJsonString(JsonElement element, string propertyName, int maximumLength)
    {
        if (!element.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.String)
            throw new InvalidDataException($"Update manifest field {propertyName} is missing.");
        var text = value.GetString() ?? string.Empty;
        if (text.Length is < 1 || text.Length > maximumLength || text.Any(char.IsControl))
            throw new InvalidDataException($"Update manifest field {propertyName} is invalid.");
        return text;
    }

    private static bool TryParseVersion(string text, out UpdateVersion version)
    {
        version = default;
        var parts = text.Split('.');
        if (parts.Length != 3) return false;
        Span<int> values = stackalloc int[3];
        for (var index = 0; index < parts.Length; index++)
        {
            var part = parts[index];
            if (part.Length == 0
                || part.Length > 1 && part[0] == '0'
                || !part.All(character => character is >= '0' and <= '9')
                || !int.TryParse(part, NumberStyles.None, CultureInfo.InvariantCulture, out values[index]))
                return false;
        }
        version = new UpdateVersion(values[0], values[1], values[2]);
        return true;
    }

    private static bool TryParseTag(string tagName, out UpdateVersion version)
    {
        version = default;
        return tagName.Length is >= 6 and <= 32 && tagName[0] == 'v'
            && TryParseVersion(tagName[1..], out version);
    }

    private static bool IsLowerHexHash(string value) => value.Length == 64
        && value.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static Uri BuildReleasePageUri(UpdateConfiguration configuration, string tagName) => new(
        configuration.BaseUri,
        $"{Uri.EscapeDataString(configuration.Owner)}/" +
        $"{Uri.EscapeDataString(configuration.Repository)}/releases/tag/{Uri.EscapeDataString(tagName)}");

    private static void ValidateUpdateForDownload(AvailableUpdate update, UpdateConfiguration configuration)
    {
        if (!SameInstance(update.InstanceBaseUri, configuration.BaseUri)
            || !string.Equals(update.Owner, configuration.Owner, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(update.Repository, configuration.Repository, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("Release does not belong to the configured Gitea repository.");
        }
        if (!TryParseTag(update.TagName, out var version) || version != update.Version)
            throw new InvalidDataException("Release tag must use exact vX.Y.Z syntax and match its version.");
        if (update.ReleasePageUri != BuildReleasePageUri(configuration, update.TagName))
            throw new InvalidDataException("Release page URL is invalid.");
        var installerName = $"{InstallerNamePrefix}{version}.exe";
        if (update.Installer.Name != installerName
            || update.Installer.Size is <= 0 or > MaximumInstallerBytes
            || !IsCanonicalProviderAssetId(update.Installer.ProviderAssetId)
            || !IsExpectedReleaseAssetUri(
                update.Installer.DownloadUri,
                configuration.BaseUri,
                update.Owner,
                update.Repository,
                update.TagName,
                installerName,
                update.Installer.ProviderAssetId))
        {
            throw new InvalidDataException("Installer asset is invalid.");
        }
        if (!IsLowerHexHash(update.ExpectedSha256))
            throw new InvalidDataException("Installer SHA-256 is invalid.");
    }

    private static bool IsCanonicalProviderAssetId(string value) =>
        Guid.TryParseExact(value, "D", out var guid)
        && string.Equals(value, guid.ToString("D"), StringComparison.Ordinal);

    private static bool IsExpectedReleaseAssetUri(
        Uri? uri,
        Uri instanceBaseUri,
        string owner,
        string repository,
        string tagName,
        string assetName,
        string providerAssetId)
    {
        if (uri is null || !IsCleanSameInstanceUri(uri, instanceBaseUri, allowQuery: false)) return false;
        var segments = uri.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        try
        {
            if (segments.Length == 2)
            {
                return Uri.UnescapeDataString(segments[0]) == "attachments"
                    && Uri.UnescapeDataString(segments[1]) == providerAssetId;
            }
            if (segments.Length != 6) return false;
            return string.Equals(Uri.UnescapeDataString(segments[0]), owner, StringComparison.OrdinalIgnoreCase)
                && string.Equals(Uri.UnescapeDataString(segments[1]), repository, StringComparison.OrdinalIgnoreCase)
                && Uri.UnescapeDataString(segments[2]) == "releases"
                && Uri.UnescapeDataString(segments[3]) == "download"
                && Uri.UnescapeDataString(segments[4]) == tagName
                && Uri.UnescapeDataString(segments[5]) == assetName;
        }
        catch (UriFormatException)
        {
            return false;
        }
    }

    private static bool IsAllowedAssetRequestUri(
        Uri? uri,
        Uri instanceBaseUri,
        string owner,
        string repository,
        string tagName,
        string assetName,
        string providerAssetId,
        bool allowSameInstanceRedirect)
    {
        if (IsExpectedReleaseAssetUri(
                uri,
                instanceBaseUri,
                owner,
                repository,
                tagName,
                assetName,
                providerAssetId))
        {
            return true;
        }
        return allowSameInstanceRedirect
            && uri is not null
            && IsCleanSameInstanceUri(uri, instanceBaseUri, allowQuery: true);
    }

    private static bool IsExactLatestReleaseUri(Uri? uri, UpdateConfiguration configuration) =>
        uri is not null && uri == BuildLatestReleaseEndpoint(configuration);

    private static bool IsCleanSameInstanceUri(Uri uri, Uri instanceBaseUri, bool allowQuery) => uri.IsAbsoluteUri
        && uri.Scheme == Uri.UriSchemeHttps
        && string.Equals(uri.Host, instanceBaseUri.Host, StringComparison.OrdinalIgnoreCase)
        && uri.Port == instanceBaseUri.Port
        && uri.IsDefaultPort
        && string.IsNullOrEmpty(uri.UserInfo)
        && string.IsNullOrEmpty(uri.Fragment)
        && (allowQuery || string.IsNullOrEmpty(uri.Query));

    private static bool SameInstance(Uri left, Uri right) =>
        string.Equals(left.Scheme, right.Scheme, StringComparison.OrdinalIgnoreCase)
        && string.Equals(left.Host, right.Host, StringComparison.OrdinalIgnoreCase)
        && left.Port == right.Port;

    private sealed record GiteaRelease(
        string TagName,
        UpdateVersion Version,
        Uri ReleasePageUri,
        DateTimeOffset? PublishedAt,
        IReadOnlyList<ReleaseAsset> Assets);
}
