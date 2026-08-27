using System.IO;
using System.Net.Http;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopRpcBridge
{
    private async Task<object> RefreshCodexRuntimeAsync(JsonElement root)
    {
        var parameters = ReadParameters(root);
        if (parameters.EnumerateObject().Any())
            throw new RpcException(-32602, "refreshCodexRuntime params 必须为空。");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        try
        {
            var manifest = await CodexDesktopCliDiscovery.DiscoverAsync(timeout.Token).ConfigureAwait(false);
            var result = await _sidecar.RefreshCodexRuntimeAsync(manifest, timeout.Token).ConfigureAwait(false);
            return new { refreshed = result.Refreshed, state = result.State };
        }
        catch (OperationCanceledException) when (!_lifetime.IsCancellationRequested)
        {
            throw new RpcException(-32008, "Codex Desktop CLI 重新检测超时。");
        }
        catch (Exception error) when (error is IOException or HttpRequestException or InvalidOperationException)
        {
            throw new RpcException(-32008, "Codex Desktop CLI 重新检测失败。");
        }
    }
}
