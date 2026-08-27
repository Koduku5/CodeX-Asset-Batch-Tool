using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopSidecar
{
    public async Task<CodexRuntimeRefreshResult> RefreshCodexRuntimeAsync(
        CodexDesktopCliDiscoveryManifest manifest,
        CancellationToken cancellationToken)
    {
        var requestBody = CodexRuntimeRefreshContract.CreateRequestBody(manifest);
        using var request = CreateNativeRequest(HttpMethod.Post, CodexRuntimeRefreshContract.Route);
        request.Content = new ByteArrayContent(requestBody);
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json")
        {
            CharSet = "utf-8"
        };
        using var response = await _longRunningHttp.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException("Node sidecar 拒绝刷新 Codex Desktop CLI 候选。");
        var bytes = await ReadBoundedRuntimeRefreshResponseAsync(response.Content, cancellationToken)
            .ConfigureAwait(false);
        return CodexRuntimeRefreshContract.ParseResponse(bytes);
    }

    private static async Task<byte[]> ReadBoundedRuntimeRefreshResponseAsync(
        HttpContent content,
        CancellationToken cancellationToken)
    {
        if (content.Headers.ContentLength > CodexRuntimeRefreshContract.MaximumResponseBytes)
            throw new InvalidDataException("Codex 运行时候选刷新响应过大。");
        await using var input = await content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var output = new MemoryStream();
        var buffer = new byte[4096];
        while (true)
        {
            var remaining = (CodexRuntimeRefreshContract.MaximumResponseBytes + 1)
                - checked((int)output.Length);
            var read = await input.ReadAsync(
                buffer.AsMemory(0, Math.Min(buffer.Length, remaining)),
                cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            if (output.Length + read > CodexRuntimeRefreshContract.MaximumResponseBytes)
                throw new InvalidDataException("Codex 运行时候选刷新响应过大。");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }
}
