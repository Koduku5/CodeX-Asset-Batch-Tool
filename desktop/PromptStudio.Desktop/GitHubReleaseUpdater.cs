using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

/// <summary>
/// User-initiated GitHub Releases updater. Construction and configuration reads
/// are local-only; only CheckAsync and DownloadAsync perform network I/O.
/// </summary>
internal sealed partial class GitHubReleaseUpdater : IDisposable
{
    private const int ConfigurationSchemaVersion = 1;
    private const int MaximumConfigurationBytes = 16 * 1024;
    private const int MaximumReleaseResponseBytes = 1024 * 1024;
    private const int MaximumChecksumsBytes = 256 * 1024;
    private const long MaximumInstallerBytes = 2L * 1024 * 1024 * 1024;
    private const int CopyBufferBytes = 128 * 1024;
    private const int MaximumRedirects = 5;
    private const string ConfigurationFileName = "update-config.json";
    private const string ChecksumsFileName = "SHA256SUMS.txt";
    private const string InstallerNamePrefix = "KA-Asset-Batch-Setup-";
    private static readonly TimeSpan CheckTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan DownloadTimeout = TimeSpan.FromMinutes(110);
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    private readonly HttpClient _httpClient;
    private readonly SemaphoreSlim _operationGate = new(1, 1);
    private readonly string _configurationPath;
    private readonly string _updatesDirectory;
    private bool _disposed;

    public GitHubReleaseUpdater()
        : this(
            CreateDefaultHandler(),
            ConfigurationPath,
            UpdatesDirectory,
            clearStaleCacheOnConstruction: true)
    {
    }

    internal GitHubReleaseUpdater(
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
            var value = typeof(GitHubReleaseUpdater).Assembly.GetName().Version;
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
                if (property.Name is not ("schemaVersion" or "enabled" or "owner" or "repository"))
                    return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, $"Unknown update field: {property.Name}.");
            }

            if (names.Count != 4
                || !root.TryGetProperty("schemaVersion", out var schemaElement)
                || !schemaElement.TryGetInt32(out var schemaVersion)
                || !root.TryGetProperty("enabled", out var enabledElement)
                || enabledElement.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
                || !root.TryGetProperty("owner", out var ownerElement)
                || ownerElement.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("repository", out var repositoryElement)
                || repositoryElement.ValueKind != JsonValueKind.String)
            {
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "Update configuration requires exactly four typed fields.");
            }
            if (schemaVersion != ConfigurationSchemaVersion)
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, $"Unsupported update schema: {schemaVersion}.");

            var owner = ownerElement.GetString() ?? string.Empty;
            var repository = repositoryElement.GetString() ?? string.Empty;
            if (!IsValidOwner(owner) || !IsValidRepository(repository))
                return ConfigurationFailure(UpdateConfigurationStatus.Invalid, path, "GitHub owner or repository is invalid.");

            var configuration = new UpdateConfiguration(schemaVersion, enabledElement.GetBoolean(), owner, repository);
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

    /// <summary>Contacts GitHub only when explicitly invoked by the caller.</summary>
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
            return new UpdateCheckResult(UpdateCheckStatus.NetworkError, "GitHub update check timed out.", current);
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
            var endpoint = BuildLatestReleaseEndpoint(configuration);
            using var request = CreateGitHubRequest(endpoint);
            using var response = await _httpClient.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                operationToken).ConfigureAwait(false);

            if (response.StatusCode != HttpStatusCode.OK)
                return new UpdateCheckResult(UpdateCheckStatus.NetworkError, DescribeGitHubStatus(response.StatusCode), current);
            if (!IsExactApiUri(response.RequestMessage?.RequestUri, endpoint))
                return new UpdateCheckResult(UpdateCheckStatus.InvalidRelease, "Untrusted GitHub API response URI.", current);

            byte[] bytes;
            try
            {
                bytes = await ReadLimitedBytesAsync(
                    response.Content,
                    MaximumReleaseResponseBytes,
                    operationToken).ConfigureAwait(false);
            }
            catch (InvalidDataException error)
            {
                return new UpdateCheckResult(UpdateCheckStatus.InvalidRelease, error.Message, current);
            }

            AvailableUpdate release;
            try
            {
                release = ParseLatestRelease(bytes, configuration);
            }
            catch (Exception error) when (error is JsonException or InvalidDataException or FormatException or OverflowException)
            {
                return new UpdateCheckResult(UpdateCheckStatus.InvalidRelease, $"Invalid GitHub Release: {SafeMessage(error)}", current);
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
            return new UpdateCheckResult(UpdateCheckStatus.NetworkError, "GitHub update check timed out.", current);
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            return new UpdateCheckResult(UpdateCheckStatus.NetworkError, $"Cannot check GitHub: {SafeMessage(error)}", current);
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

    private static bool IsValidOwner(string value)
    {
        if (value.Length is < 1 or > 39 || value[0] == '-' || value[^1] == '-' || value.Contains("--", StringComparison.Ordinal))
            return false;
        return value.All(character => IsAsciiLetterOrDigit(character) || character == '-');
    }

    private static bool IsValidRepository(string value)
    {
        if (value.Length is < 1 or > 100 || value is "." or "..") return false;
        return value.All(character => IsAsciiLetterOrDigit(character) || character is '-' or '_' or '.');
    }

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
