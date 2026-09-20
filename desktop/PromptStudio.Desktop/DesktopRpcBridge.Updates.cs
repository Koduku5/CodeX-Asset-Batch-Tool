using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopRpcBridge
{
    private Task<object> CheckForUpdateAsync(JsonElement root)
    {
        RequireEmptyUpdateParameters(root, "checkForUpdate");
        return _checkForUpdate();
    }

    private async Task<object> DownloadUpdateAsync(JsonElement root)
    {
        RequireEmptyUpdateParameters(root, "downloadUpdate");
        var progress = new Progress<UpdateDownloadProgress>(value =>
        {
            Post(new RpcNotification(
                "2.0",
                UpdateDownloadProgressMethod,
                new
                {
                    stage = StageName(value.Stage),
                    bytesReceived = value.BytesReceived,
                    totalBytes = value.TotalBytes,
                    percent = value.Fraction is null ? null : value.Fraction * 100d
                }));
        });
        return await _downloadUpdate(progress).ConfigureAwait(true);
    }

    private Task<object> InstallUpdateAsync(JsonElement root)
    {
        RequireEmptyUpdateParameters(root, "installUpdate");
        return _installUpdate();
    }

    private static void RequireEmptyUpdateParameters(JsonElement root, string method)
    {
        var parameters = ReadParameters(root);
        if (parameters.EnumerateObject().Any())
            throw new RpcException(-32602, $"{method} params 必须为空。");
    }

    private static string StageName(UpdateDownloadStage stage) => stage switch
    {
        UpdateDownloadStage.DownloadingChecksums => "checksums",
        UpdateDownloadStage.DownloadingInstaller => "installer",
        UpdateDownloadStage.VerifyingInstaller => "verifying",
        UpdateDownloadStage.Completed => "completed",
        _ => "unknown"
    };

    private sealed record RpcNotification(string Jsonrpc, string Method, object Params);
}
