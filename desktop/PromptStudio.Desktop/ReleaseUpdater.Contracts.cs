namespace KA.PromptStudio.Desktop;

/// <summary>
/// The result of reading update-config.json. Reading this configuration never
/// performs a network request.
/// </summary>
internal enum UpdateConfigurationStatus
{
    Ready,
    Disabled,
    Missing,
    Invalid
}

internal sealed record UpdateConfiguration(
    int SchemaVersion,
    bool Enabled,
    string Provider,
    Uri BaseUri,
    string Owner,
    string Repository);

internal sealed record UpdateConfigurationResult(
    UpdateConfigurationStatus Status,
    string Message,
    string ConfigurationPath,
    UpdateConfiguration? Configuration = null)
{
    public bool CanCheckForUpdates => Status == UpdateConfigurationStatus.Ready;
}

internal enum UpdateCheckStatus
{
    Disabled,
    UpToDate,
    UpdateAvailable,
    Cancelled,
    ConfigurationError,
    StorageError,
    NetworkError,
    InvalidRelease
}

internal readonly record struct UpdateVersion(int Major, int Minor, int Patch) : IComparable<UpdateVersion>
{
    public int CompareTo(UpdateVersion other)
    {
        var major = Major.CompareTo(other.Major);
        if (major != 0) return major;
        var minor = Minor.CompareTo(other.Minor);
        return minor != 0 ? minor : Patch.CompareTo(other.Patch);
    }

    public override string ToString() => $"{Major}.{Minor}.{Patch}";

    public static bool operator <(UpdateVersion left, UpdateVersion right) => left.CompareTo(right) < 0;
    public static bool operator >(UpdateVersion left, UpdateVersion right) => left.CompareTo(right) > 0;
    public static bool operator <=(UpdateVersion left, UpdateVersion right) => left.CompareTo(right) <= 0;
    public static bool operator >=(UpdateVersion left, UpdateVersion right) => left.CompareTo(right) >= 0;
}

internal sealed record ReleaseAsset(
    string Name,
    Uri DownloadUri,
    long Size,
    string ProviderAssetId);

internal sealed record AvailableUpdate(
    Uri InstanceBaseUri,
    string Owner,
    string Repository,
    string TagName,
    UpdateVersion Version,
    Uri ReleasePageUri,
    DateTimeOffset? PublishedAt,
    ReleaseAsset Installer,
    string ExpectedSha256);

internal sealed record UpdateCheckResult(
    UpdateCheckStatus Status,
    string Message,
    UpdateVersion CurrentVersion,
    AvailableUpdate? Update = null)
{
    public bool IsSuccess => Status is UpdateCheckStatus.UpToDate or UpdateCheckStatus.UpdateAvailable;
}

internal enum UpdateDownloadStage
{
    DownloadingChecksums,
    DownloadingInstaller,
    VerifyingInstaller,
    Completed
}

internal sealed record UpdateDownloadProgress(
    UpdateDownloadStage Stage,
    long BytesReceived,
    long? TotalBytes)
{
    public double? Fraction => TotalBytes is > 0
        ? Math.Clamp((double)BytesReceived / TotalBytes.Value, 0d, 1d)
        : null;
}

internal enum UpdateDownloadStatus
{
    Downloaded,
    Cancelled,
    Disabled,
    ConfigurationError,
    InvalidRelease,
    NetworkError,
    IntegrityError,
    StorageError
}

internal sealed record UpdateDownloadResult(
    UpdateDownloadStatus Status,
    string Message,
    UpdateVersion Version,
    string? InstallerPath = null,
    long BytesDownloaded = 0,
    string? Sha256 = null)
{
    public bool IsSuccess => Status == UpdateDownloadStatus.Downloaded;
}
