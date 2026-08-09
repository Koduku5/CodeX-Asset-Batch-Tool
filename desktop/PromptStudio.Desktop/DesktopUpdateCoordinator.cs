using System.Diagnostics;
using System.ComponentModel;
using System.IO;
using System.Security.Cryptography;

namespace KA.PromptStudio.Desktop;

internal sealed record DesktopUpdateResponse(
    string State,
    string Message,
    string CurrentVersion,
    string? LatestVersion = null,
    long? InstallerBytes = null,
    DateTimeOffset? PublishedAt = null,
    bool Started = false);

/// <summary>
/// Keeps trusted Release metadata and verified installer paths in the native
/// process. The renderer can request actions, but cannot provide a URL or path.
/// </summary>
internal sealed class DesktopUpdateCoordinator : IDisposable
{
    private readonly GitHubReleaseUpdater _updater = new();
    private readonly SemaphoreSlim _operationGate = new(1, 1);
    private readonly object _stateLock = new();
    private AvailableUpdate? _availableUpdate;
    private VerifiedInstaller? _verifiedInstaller;
    private bool _installStarting;
    private bool _disposed;

    public string? ReadyVersion
    {
        get
        {
            lock (_stateLock)
            {
                return _verifiedInstaller?.Update.Version.ToString();
            }
        }
    }

    public async Task<DesktopUpdateResponse> CheckAsync(CancellationToken cancellationToken)
    {
        ThrowIfDisposed();
        if (!await TryEnterOperationAsync(cancellationToken).ConfigureAwait(false))
        {
            return Response(
                "cancelled",
                "已取消检测更新。",
                GitHubReleaseUpdater.CurrentVersion);
        }
        try
        {
            var result = await _updater.CheckAsync(cancellationToken).ConfigureAwait(false);
            lock (_stateLock)
            {
                _availableUpdate = result.Status == UpdateCheckStatus.UpdateAvailable
                    ? result.Update
                    : null;
                _verifiedInstaller = null;
                _installStarting = false;
            }

            return result.Status switch
            {
                UpdateCheckStatus.UpdateAvailable when result.Update is not null => new DesktopUpdateResponse(
                    "available",
                    $"发现新版本 v{result.Update.Version}，点击下载后再安装。",
                    result.CurrentVersion.ToString(),
                    result.Update.Version.ToString(),
                    result.Update.Installer.Size,
                    result.Update.PublishedAt),
                UpdateCheckStatus.UpToDate => Response(
                    "upToDate",
                    $"当前已是最新版 v{result.CurrentVersion}。",
                    result.CurrentVersion),
                UpdateCheckStatus.Disabled => Response(
                    "disabled",
                    "更新检测已在发行配置中关闭。",
                    result.CurrentVersion),
                UpdateCheckStatus.Cancelled => Response(
                    "cancelled",
                    "已取消检测更新。",
                    result.CurrentVersion),
                UpdateCheckStatus.ConfigurationError => Response(
                    "error",
                    "更新配置缺失或无效，请检查安装目录中的 update-config.json。",
                    result.CurrentVersion),
                UpdateCheckStatus.StorageError => Response(
                    "error",
                    result.Message,
                    result.CurrentVersion),
                UpdateCheckStatus.NetworkError => Response(
                    "error",
                    "无法连接 GitHub 检测更新，请检查网络或稍后重试。",
                    result.CurrentVersion),
                _ => Response(
                    "error",
                    "最新 GitHub Release 缺少正确命名的安装包或 SHA256SUMS.txt。",
                    result.CurrentVersion)
            };
        }
        finally
        {
            _operationGate.Release();
        }
    }

    public async Task<DesktopUpdateResponse> DownloadAsync(
        IProgress<UpdateDownloadProgress>? progress,
        CancellationToken cancellationToken)
    {
        ThrowIfDisposed();
        if (!await TryEnterOperationAsync(cancellationToken).ConfigureAwait(false))
        {
            return Response(
                "cancelled",
                "已取消下载更新。",
                GitHubReleaseUpdater.CurrentVersion);
        }
        try
        {
            AvailableUpdate? update;
            lock (_stateLock)
            {
                update = _availableUpdate;
                if (update is not null) _verifiedInstaller = null;
            }
            if (update is null)
            {
                return Response(
                    "error",
                    "请先点击“检查更新”，确认存在新版本后再下载。",
                    GitHubReleaseUpdater.CurrentVersion);
            }

            var result = await _updater.DownloadAsync(update, progress, cancellationToken).ConfigureAwait(false);
            if (result.IsSuccess
                && result.InstallerPath is not null
                && result.Sha256 is not null
                && IsLowercaseSha256(result.Sha256))
            {
                lock (_stateLock)
                {
                    if (_availableUpdate == update)
                    {
                        _verifiedInstaller = new VerifiedInstaller(
                            update,
                            result.InstallerPath,
                            result.Sha256);
                    }
                }
                return new DesktopUpdateResponse(
                    "ready",
                    $"v{update.Version} 已下载并通过 SHA-256 校验，可以重启安装。",
                    GitHubReleaseUpdater.CurrentVersion.ToString(),
                    update.Version.ToString(),
                    update.Installer.Size,
                    update.PublishedAt);
            }

            return result.Status switch
            {
                UpdateDownloadStatus.Cancelled => UpdateResponse("cancelled", "已取消下载更新。", update),
                UpdateDownloadStatus.IntegrityError => UpdateResponse(
                    "error",
                    "更新包完整性校验失败，未运行该安装包。请重新检查并下载。",
                    update),
                UpdateDownloadStatus.NetworkError => UpdateResponse(
                    "error",
                    "下载更新失败，请检查网络后重试。",
                    update),
                UpdateDownloadStatus.StorageError => UpdateResponse(
                    "error",
                    "更新包无法写入本机更新目录，请检查磁盘空间和目录权限。",
                    update),
                _ => UpdateResponse(
                    "error",
                    "更新信息已失效，请重新点击“检查更新”。",
                    update)
            };
        }
        finally
        {
            _operationGate.Release();
        }
    }

    public async Task<DesktopUpdateResponse> StartInstallerAsync(CancellationToken cancellationToken)
    {
        ThrowIfDisposed();
        if (!await TryEnterOperationAsync(cancellationToken).ConfigureAwait(false))
        {
            return Response(
                "cancelled",
                "已取消启动更新安装程序。",
                GitHubReleaseUpdater.CurrentVersion);
        }
        try
        {
            VerifiedInstaller? verified;
            lock (_stateLock)
            {
                if (_installStarting)
                {
                    return Response(
                        "installing",
                        "更新安装程序已经启动。",
                        GitHubReleaseUpdater.CurrentVersion,
                        _verifiedInstaller?.Update.Version,
                        started: false);
                }
                verified = _verifiedInstaller;
                if (verified is not null) _installStarting = true;
            }
            if (verified is null)
            {
                return Response(
                    "error",
                    "没有已通过校验的更新包，请先检查并下载更新。",
                    GitHubReleaseUpdater.CurrentVersion);
            }

            try
            {
                var installerPath = ValidateInstallerPath(verified);
                await using var installer = new FileStream(installerPath, new FileStreamOptions
                {
                    Mode = FileMode.Open,
                    Access = FileAccess.Read,
                    Share = FileShare.Read,
                    BufferSize = 128 * 1024,
                    Options = FileOptions.Asynchronous | FileOptions.SequentialScan
                });
                if (installer.Length != verified.Update.Installer.Size)
                    throw new InvalidDataException("Installer size changed after verification.");

                var actualHash = await SHA256.HashDataAsync(installer, cancellationToken).ConfigureAwait(false);
                var expectedHash = Convert.FromHexString(verified.Sha256);
                if (!CryptographicOperations.FixedTimeEquals(actualHash, expectedHash))
                    throw new InvalidDataException("Installer hash changed after verification.");

                var start = new ProcessStartInfo
                {
                    FileName = installerPath,
                    WorkingDirectory = Path.GetDirectoryName(installerPath)!,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                foreach (var argument in new[]
                {
                "/VERYSILENT",
                "/SUPPRESSMSGBOXES",
                "/NORESTART",
                "/CLOSEAPPLICATIONS",
                "/KAUPDATE=1",
                "/RESTARTAPP=1"
            })
                {
                    start.ArgumentList.Add(argument);
                }
                using var process = Process.Start(start)
                    ?? throw new InvalidOperationException("Update installer did not start.");

                return Response(
                    "installing",
                    $"正在退出并安装 v{verified.Update.Version}。",
                    GitHubReleaseUpdater.CurrentVersion,
                    verified.Update.Version,
                    started: true);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                ResetInstallStarting();
                return UpdateResponse("ready", "已取消启动更新安装程序。", verified.Update);
            }
            catch (Exception error) when (error is IOException
                or UnauthorizedAccessException
                or InvalidDataException
                or FormatException
                or InvalidOperationException
                or Win32Exception)
            {
                ResetInstallStarting();
                return UpdateResponse(
                    "ready",
                    "无法启动更新安装程序，更新包可能已被移动或修改，请重新下载。",
                    verified.Update);
            }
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
        _updater.Dispose();
    }

    private static DesktopUpdateResponse UpdateResponse(
        string state,
        string message,
        AvailableUpdate update) => new(
            state,
            message,
            GitHubReleaseUpdater.CurrentVersion.ToString(),
            update.Version.ToString(),
            update.Installer.Size,
            update.PublishedAt);

    private static DesktopUpdateResponse Response(
        string state,
        string message,
        UpdateVersion currentVersion,
        UpdateVersion? latestVersion = null,
        bool started = false) => new(
            state,
            message,
            currentVersion.ToString(),
            latestVersion?.ToString(),
            Started: started);

    private static string ValidateInstallerPath(VerifiedInstaller verified)
    {
        var updatesRoot = Path.GetFullPath(GitHubReleaseUpdater.UpdatesDirectory);
        var installerPath = Path.GetFullPath(verified.InstallerPath);
        if (!string.Equals(Path.GetDirectoryName(installerPath), updatesRoot, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(Path.GetFileName(installerPath), verified.Update.Installer.Name, StringComparison.Ordinal)
            || !File.Exists(installerPath))
        {
            throw new InvalidDataException("Verified installer path is invalid.");
        }
        if ((File.GetAttributes(updatesRoot) & FileAttributes.ReparsePoint) != 0
            || (File.GetAttributes(installerPath) & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidDataException("Verified installer path cannot be a reparse point.");
        }
        return installerPath;
    }

    private static bool IsLowercaseSha256(string value) => value.Length == 64
        && value.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    private void ResetInstallStarting()
    {
        lock (_stateLock)
        {
            _installStarting = false;
        }
    }

    private async Task<bool> TryEnterOperationAsync(CancellationToken cancellationToken)
    {
        try
        {
            await _operationGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return false;
        }
    }

    private void ThrowIfDisposed() => ObjectDisposedException.ThrowIf(_disposed, this);

    private sealed record VerifiedInstaller(
        AvailableUpdate Update,
        string InstallerPath,
        string Sha256);
}
