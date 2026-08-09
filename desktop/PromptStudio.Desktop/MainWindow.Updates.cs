using System.Windows;
using System.Windows.Threading;

namespace KA.PromptStudio.Desktop;

internal sealed partial class MainWindow
{
    private readonly DesktopUpdateCoordinator _updateCoordinator = new();

    private async Task<object> CheckForUpdateAsync()
    {
        return await _updateCoordinator.CheckAsync(_lifetime.Token).ConfigureAwait(true);
    }

    private async Task<object> DownloadUpdateAsync(IProgress<UpdateDownloadProgress> progress)
    {
        return await _updateCoordinator.DownloadAsync(progress, _lifetime.Token).ConfigureAwait(true);
    }

    private async Task<object> InstallUpdateAsync()
    {
        var version = _updateCoordinator.ReadyVersion;
        if (version is not null)
        {
            var confirmation = MessageBox.Show(
                this,
                $"将关闭 KA Asset Batch 并安装 v{version}。\n\n正在运行的任务会被中断，是否继续？",
                "重启并安装更新",
                MessageBoxButton.YesNo,
                MessageBoxImage.Question,
                MessageBoxResult.No);
            if (confirmation != MessageBoxResult.Yes)
            {
                return new DesktopUpdateResponse(
                    "ready",
                    "已取消本次安装，更新包会保留在本机。",
                    GitHubReleaseUpdater.CurrentVersion.ToString(),
                    version);
            }
        }

        var result = await _updateCoordinator.StartInstallerAsync(_lifetime.Token).ConfigureAwait(true);
        if (result.Started)
        {
            _ = Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(Close));
        }
        return result;
    }
}
