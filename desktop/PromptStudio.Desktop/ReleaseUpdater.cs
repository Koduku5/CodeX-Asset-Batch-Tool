using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

/// <summary>
/// User-initiated Release updater. Construction and configuration reads are
/// local-only; only CheckAsync and DownloadAsync perform network I/O.
/// </summary>
internal sealed partial class ReleaseUpdater : IDisposable
{
    private const int ConfigurationSchemaVersion = 2;
    private const string ConfigurationProvider = "gitea";
    private const int MaximumConfigurationBytes = 16 * 1024;
    private const int MaximumReleaseMetadataBytes = 256 * 1024;
    private const int MaximumUpdateManifestBytes = 64 * 1024;
    private const long MaximumInstallerBytes = 2L * 1024 * 1024 * 1024;
    private const int CopyBufferBytes = 128 * 1024;
    private const int MaximumRedirects = 5;
    private const string ConfigurationFileName = "update-config.json";
    private const string ChecksumsFileName = "SHA256SUMS.txt";
    private const string InstallerNamePrefix = "KA-Asset-Batch-Setup-";
    private static readonly TimeSpan CheckTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan DownloadTimeout = TimeSpan.FromMinutes(110);

    private readonly HttpClient _httpClient;
    private readonly SemaphoreSlim _operationGate = new(1, 1);
    private readonly string _configurationPath;
    private readonly string _updatesDirectory;
    private bool _disposed;

    public ReleaseUpdater()
        : this(
            CreateDefaultHandler(),
            ConfigurationPath,
            UpdatesDirectory,
            clearStaleCacheOnConstruction: true)
    {
    }

    internal ReleaseUpdater(
        HttpMessageHandler handler,
        string? configurationPath = null,
        string? updatesDirectory = null,
        bool clearStaleCacheOnConstruction = false)
    {
        ArgumentNullException.ThrowIfNull(handler);
        _configurationPath = Path.GetFullPath(configurationPath ?? ConfigurationPath);
        _updatesDirectory = Path.GetFullPath(updatesDirectory ?? UpdatesDirectory);
        _httpClient = new HttpClient(handler, disposeHandler: true)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
        if (clearStaleCacheOnConstruction) ClearStaleUpdateCacheBestEffort();
    }

    public static string ConfigurationPath => Path.Combine(
        AppContext.BaseDirectory,
        ConfigurationFileName);

    public static string UpdatesDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "KA Asset Batch",
        "updates");

    public static UpdateVersion CurrentVersion
    {
        get
        {
            var value = typeof(ReleaseUpdater).Assembly.GetName().Version;
            return new UpdateVersion(
                Math.Max(value?.Major ?? 0, 0),
                Math.Max(value?.Minor ?? 0, 0),
                Math.Max(value?.Build ?? 0, 0));
        }
    }

    /// <summary>Reads update-config.json without any network access.</summary>
    public static UpdateConfigurationResult ReadConfiguration() => ReadConfiguration(ConfigurationPath);

    private static UpdateConfigurationResult ReadConfiguration(string path)
    {
        if (!File.Exists(path))
            return ConfigurationFailure(UpdateConfigurationStatus.Missing, path, "Update configuration was not found.");

        try
        {
            var length = new FileInfo(path).Length;
            if (length is <= 0 or > MaximumConfigurationBytes)
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update configuration size is invalid.");
            var bytes = File.ReadAllBytes(path);
            if (bytes.Length is <= 0 or > MaximumConfigurationBytes)
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update configuration size is invalid.");

            using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow,
                MaxDepth = 4
            });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update configuration must be an object.");

            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var property in root.EnumerateObject())
            {
                if (!names.Add(property.Name))
                    return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update configuration has duplicate fields.");
                if (property.Name is not ("schemaVersion" or "enabled" or "provider" or "baseUrl" or "owner" or "repository"))
                    return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, $"Unknown update field: {property.Name}.");
            }

            if (names.Count != 6
                || !root.TryGetProperty("schemaVersion", out var schemaElement)
                || !schemaElement.TryGetInt32(out var schemaVersion)
                || !root.TryGetProperty("enabled", out var enabledElement)
                || enabledElement.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
                || !root.TryGetProperty("provider", out var providerElement)
                || providerElement.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("baseUrl", out var baseUrlElement)
                || baseUrlElement.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("owner", out var ownerElement)
                || ownerElement.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("repository", out var repositoryElement)
                || repositoryElement.ValueKind != JsonValueKind.String)
            {
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update configuration requires exactly six typed fields.");
            }
            if (schemaVersion != ConfigurationSchemaVersion)
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, $"Unsupported update schema: {schemaVersion}.");

            var provider = providerElement.GetString() ?? string.Empty;
            var baseUrl = baseUrlElement.GetString() ?? string.Empty;
            var owner = ownerElement.GetString() ?? string.Empty;
            var repository = repositoryElement.GetString() ?? string.Empty;
            if (!string.Equals(provider, ConfigurationProvider, StringComparison.Ordinal))
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update provider must be gitea.");
            if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var baseUri) || !IsValidInstanceBaseUri(baseUri))
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Gitea baseUrl must be a clean HTTPS instance root.");
            if (!IsValidOwner(owner) || !IsValidRepository(repository))
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Gitea owner or repository is invalid.");

            var configuration = new UpdateConfiguration(
                schemaVersion,
                enabledElement.GetBoolean(),
                provider,
                baseUri,
                owner,
                repository);
            return new UpdateConfigurationResult(
                configuration.Enabled ? UpdateConfigurationStatus.Ready : UpdateConfigurationStatus.Disabled,
                configuration.Enabled ? "Update checking is enabled." : "Update checking is disabled.",
                path,
                configuration);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, $"Cannot read update configuration: {SafeMessage(error)}");
        }
    }

    /// <summary>Contacts Gitea only when explicitly invoked by the caller.</summary>
    public async Task<UpdateCheckResult> CheckAsync(CancellationToken cancellationToken = default)
    {
        ThrowIfDisposed();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(CheckTimeout);
        var operationToken = timeout.Token;
        var current = CurrentVersion;
        var configurationResult = ReadConfiguration(_configurationPath);
        if (configurationResult.Status == UpdateConfigurationStatus.Disabled)
            return new UpdateCheckResult(UpdateCheckStatus.Disabled, configurationResult.Message, current);
        if (!configurationResult.CanCheckForUpdates || configurationResult.Configuration is null)
            return new UpdateCheckResult(UpdateCheckStatus.ConfigurationError, configurationResult.Message, current);

        try
        {
            await _operationGate.WaitAsync(operationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return new UpdateCheckResult(UpdateCheckStatus.Cancelled, "Update check cancelled.", current);
        }
        catch (OperationCanceledException)
        {
            return new UpdateCheckResult(UpdateCheckStatus.NetworkError, "Gitea update check timed out.", current);
        }

        try
        {
            operationToken.ThrowIfCancellationRequested();
            try
            {
                ClearStaleUpdateCache();
            }
            catch (Exception error) when (IsUpdateCacheStorageFailure(error))
            {
                return new UpdateCheckResult(
                    UpdateCheckStatus.StorageError,
                    $"Cannot clean update cache: {SafeMessage(error)}",
                    current);
            }

            var configuration = configurationResult.Configuration;
            byte[] bytes;
            GiteaRelease latestRelease;
            try
            {
                (bytes, latestRelease) = await FetchLatestUpdateManifestAsync(configuration, operationToken).ConfigureAwait(false);
            }
            catch (InvalidDataException error)
            {
                return new UpdateCheckResult(UpdateCheckStatus.InvalidRelease, error.Message, current);
            }

            AvailableUpdate release;
            try
            {
                release = ParseUpdateManifest(bytes, configuration, latestRelease);
                if (release.Version != latestRelease.Version)
                    throw new InvalidDataException("Update manifest version does not match the latest stable Release tag.");
            }
            catch (Exception error) when (error is JsonException or InvalidDataException or FormatException or OverflowException)
            {
                return new UpdateCheckResult(UpdateCheckStatus.InvalidRelease, $"Invalid update manifest: {SafeMessage(error)}", current);
            }

            return release.Version > current
                ? new UpdateCheckResult(UpdateCheckStatus.UpdateAvailable, $"Version {release.Version} is available.", current, release)
                : new UpdateCheckResult(UpdateCheckStatus.UpToDate, $"Version {current} is current.", current, release);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return new UpdateCheckResult(UpdateCheckStatus.Cancelled, "Update check cancelled.", current);
        }
        catch (OperationCanceledException)
        {
            return new UpdateCheckResult(UpdateCheckStatus.NetworkError, "Gitea update check timed out.", current);
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            return new UpdateCheckResult(UpdateCheckStatus.NetworkError, $"Cannot check Gitea: {SafeMessage(error)}", current);
        }
        finally
        {
            _operationGate.Release();
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _httpClient.Dispose();
        // Do not dispose the gate: an in-flight operation may still execute its
        // finally block after the window cancels and disposes this service.
    }

    private static UpdateConfigurationResult ConfigurationFailure(
        UpdateConfigurationStatus status,
        string path,
        string message) => new(status, message, path);

    private static bool IsValidOwner(string value) => IsValidRepositoryPathSegment(value, 100);

    private static bool IsValidRepository(string value) => IsValidRepositoryPathSegment(value, 100);

    private static bool IsValidRepositoryPathSegment(string value, int maximumLength) =>
        value.Length is >= 1
        && value.Length <= maximumLength
        && value is not ("." or "..")
        && value.All(character => IsAsciiLetterOrDigit(character) || character is '-' or '_' or '.');

    private static bool IsValidInstanceBaseUri(Uri uri) => uri.IsAbsoluteUri
        && uri.Scheme == Uri.UriSchemeHttps
        && uri.IsDefaultPort
        && !string.IsNullOrWhiteSpace(uri.Host)
        && string.IsNullOrEmpty(uri.UserInfo)
        && string.IsNullOrEmpty(uri.Query)
        && string.IsNullOrEmpty(uri.Fragment)
        && uri.AbsolutePath == "/";

    private static bool IsAsciiLetterOrDigit(char character) => character is >= 'A' and <= 'Z'
        or >= 'a' and <= 'z'
        or >= '0' and <= '9';

    private static string SafeMessage(Exception error)
    {
        var message = error.Message.Replace('\r', ' ').Replace('\n', ' ').Trim();
        return message.Length is > 0 and <= 300 ? message : error.GetType().Name;
    }

    private void ThrowIfDisposed() => ObjectDisposedException.ThrowIf(_disposed, this);
}
