using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal sealed partial class GitHubReleaseUpdater
{
    private static HttpMessageHandler CreateDefaultHandler() => new HttpClientHandler
    {
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.None
    };

    private static Uri BuildLatestReleaseEndpoint(UpdateConfiguration configuration) => new(
        $"https://api.github.com/repos/{Uri.EscapeDataString(configuration.Owner)}/" +
        $"{Uri.EscapeDataString(configuration.Repository)}/releases/latest",
        UriKind.Absolute);

    private static HttpRequestMessage CreateGitHubRequest(Uri uri)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        request.Headers.UserAgent.ParseAdd($"KA-Asset-Batch-Updater/{CurrentVersion}");
        request.Headers.TryAddWithoutValidation("X-GitHub-Api-Version", "2026-03-10");
        return request;
    }

    private static string DescribeGitHubStatus(HttpStatusCode statusCode) => statusCode switch
    {
        HttpStatusCode.NotFound => "The public repository or a stable Release was not found.",
        HttpStatusCode.Forbidden => "GitHub refused the request, possibly due to anonymous rate limiting.",
        HttpStatusCode.TooManyRequests => "GitHub rate limited the update request.",
        _ => $"GitHub returned HTTP {(int)statusCode}."
    };

    private static bool IsExactApiUri(Uri? actual, Uri expected)
    {
        if (actual is null || !IsCleanHttpsUri(actual, "api.github.com", allowQuery: false)) return false;
        return string.Equals(actual.AbsolutePath, expected.AbsolutePath, StringComparison.OrdinalIgnoreCase)
            && string.IsNullOrEmpty(actual.Query);
    }

    private static async Task<byte[]> ReadLimitedBytesAsync(
        HttpContent content,
        int maximumBytes,
        CancellationToken cancellationToken)
    {
        if (content.Headers.ContentLength > maximumBytes)
            throw new InvalidDataException($"GitHub response exceeds {maximumBytes} bytes.");

        await using var input = await content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var output = new MemoryStream();
        var buffer = new byte[32 * 1024];
        while (true)
        {
            var read = await input.ReadAsync(buffer.AsMemory(), cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            if (output.Length + read > maximumBytes)
                throw new InvalidDataException($"GitHub response exceeds {maximumBytes} bytes.");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    private static AvailableUpdate ParseLatestRelease(byte[] responseBytes, UpdateConfiguration configuration)
    {
        using var document = JsonDocument.Parse(responseBytes, new JsonDocumentOptions
        {
            AllowTrailingCommas = false,
            CommentHandling = JsonCommentHandling.Disallow,
            MaxDepth = 16
        });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("Release response is not an object.");

        var tagName = RequireJsonString(root, "tag_name", 32);
        if (!TryParseTag(tagName, out var version))
            throw new InvalidDataException("Release tag must use exact vX.Y.Z syntax.");
        if (!root.TryGetProperty("draft", out var draft)
            || draft.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || draft.GetBoolean())
            throw new InvalidDataException("Draft or malformed Release is not accepted.");
        if (!root.TryGetProperty("prerelease", out var prerelease)
            || prerelease.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || prerelease.GetBoolean())
            throw new InvalidDataException("Prerelease or malformed Release is not accepted.");

        if (!root.TryGetProperty("assets", out var assets) || assets.ValueKind != JsonValueKind.Array)
            throw new InvalidDataException("Release assets are missing.");
        var installerName = $"{InstallerNamePrefix}{version}.exe";
        GitHubReleaseAsset? installer = null;
        GitHubReleaseAsset? checksums = null;
        var count = 0;
        foreach (var element in assets.EnumerateArray())
        {
            if (++count > 1000) throw new InvalidDataException("Release has too many assets.");
            if (element.ValueKind != JsonValueKind.Object
                || !element.TryGetProperty("name", out var nameElement)
                || nameElement.ValueKind != JsonValueKind.String)
                continue;
            var name = nameElement.GetString() ?? string.Empty;
            if (name != installerName && name != ChecksumsFileName) continue;

            var asset = ParseAsset(element, configuration, tagName, name);
            if (name == installerName)
            {
                if (installer is not null) throw new InvalidDataException("Duplicate exact installer asset.");
                installer = asset;
            }
            else
            {
                if (checksums is not null) throw new InvalidDataException("Duplicate SHA256SUMS.txt asset.");
                checksums = asset;
            }
        }

        if (installer is null) throw new InvalidDataException($"Missing exact asset {installerName}.");
        if (checksums is null) throw new InvalidDataException("Missing exact asset SHA256SUMS.txt.");
        if (installer.Size is <= 0 or > MaximumInstallerBytes)
            throw new InvalidDataException("Installer size is invalid or exceeds 2 GiB.");
        if (checksums.Size is <= 0 or > MaximumChecksumsBytes)
            throw new InvalidDataException("Checksum asset size is invalid or exceeds 256 KiB.");

        DateTimeOffset? publishedAt = null;
        if (root.TryGetProperty("published_at", out var publishedElement)
            && publishedElement.ValueKind != JsonValueKind.Null)
        {
            if (publishedElement.ValueKind != JsonValueKind.String
                || !publishedElement.TryGetDateTimeOffset(out var parsedPublishedAt))
                throw new InvalidDataException("Release published_at is invalid.");
            publishedAt = parsedPublishedAt;
        }

        return new AvailableUpdate(
            configuration.Owner,
            configuration.Repository,
            tagName,
            version,
            BuildReleasePageUri(configuration, tagName),
            publishedAt,
            installer,
            checksums);
    }

    private static GitHubReleaseAsset ParseAsset(
        JsonElement element,
        UpdateConfiguration configuration,
        string tagName,
        string expectedName)
    {
        if (!element.TryGetProperty("size", out var sizeElement)
            || !sizeElement.TryGetInt64(out var size))
            throw new InvalidDataException($"Asset {expectedName} has no valid size.");
        if (element.TryGetProperty("state", out var stateElement)
            && (stateElement.ValueKind != JsonValueKind.String || stateElement.GetString() != "uploaded"))
            throw new InvalidDataException($"Asset {expectedName} is not uploaded.");

        var urlText = RequireJsonString(element, "browser_download_url", 2048);
        if (!Uri.TryCreate(urlText, UriKind.Absolute, out var uri)
            || !IsExpectedGitHubAssetUri(
                uri,
                configuration.Owner,
                configuration.Repository,
                tagName,
                expectedName))
            throw new InvalidDataException($"Asset {expectedName} has an untrusted URL.");
        return new GitHubReleaseAsset(expectedName, uri, size);
    }

    private static string RequireJsonString(JsonElement element, string propertyName, int maximumLength)
    {
        if (!element.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.String)
            throw new InvalidDataException($"Release field {propertyName} is missing.");
        var text = value.GetString() ?? string.Empty;
        if (text.Length is < 1 || text.Length > maximumLength || text.Any(char.IsControl))
            throw new InvalidDataException($"Release field {propertyName} is invalid.");
        return text;
    }

    private static bool TryParseTag(string tagName, out UpdateVersion version)
    {
        version = default;
        if (tagName.Length is < 6 or > 32 || tagName[0] != 'v') return false;
        var parts = tagName[1..].Split('.');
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

    private static Uri BuildReleasePageUri(UpdateConfiguration configuration, string tagName) => new(
        $"https://github.com/{Uri.EscapeDataString(configuration.Owner)}/" +
        $"{Uri.EscapeDataString(configuration.Repository)}/releases/tag/{Uri.EscapeDataString(tagName)}",
        UriKind.Absolute);

    private static void ValidateUpdateForDownload(AvailableUpdate update, UpdateConfiguration configuration)
    {
        if (!string.Equals(update.Owner, configuration.Owner, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(update.Repository, configuration.Repository, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Release does not belong to the configured repository.");
        if (!TryParseTag(update.TagName, out var version) || version != update.Version)
            throw new InvalidDataException("Release tag and version do not match.");

        var installerName = $"{InstallerNamePrefix}{version}.exe";
        if (update.Installer.Name != installerName
            || update.Installer.Size is <= 0 or > MaximumInstallerBytes
            || !IsExpectedGitHubAssetUri(update.Installer.DownloadUri, update.Owner, update.Repository, update.TagName, installerName))
            throw new InvalidDataException("Installer asset is invalid.");
        if (update.Checksums.Name != ChecksumsFileName
            || update.Checksums.Size is <= 0 or > MaximumChecksumsBytes
            || !IsExpectedGitHubAssetUri(update.Checksums.DownloadUri, update.Owner, update.Repository, update.TagName, ChecksumsFileName))
            throw new InvalidDataException("Checksum asset is invalid.");
    }

    private static bool IsExpectedGitHubAssetUri(
        Uri? uri,
        string owner,
        string repository,
        string tagName,
        string assetName)
    {
        if (uri is null || !IsCleanHttpsUri(uri, "github.com", allowQuery: false)) return false;
        var segments = uri.AbsolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Length != 6) return false;
        try
        {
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

    private static bool IsCleanHttpsUri(Uri uri, string host, bool allowQuery) => uri.IsAbsoluteUri
        && uri.Scheme == Uri.UriSchemeHttps
        && string.Equals(uri.Host, host, StringComparison.OrdinalIgnoreCase)
        && uri.IsDefaultPort
        && string.IsNullOrEmpty(uri.UserInfo)
        && string.IsNullOrEmpty(uri.Fragment)
        && (allowQuery || string.IsNullOrEmpty(uri.Query));
}
