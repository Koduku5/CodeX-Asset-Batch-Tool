using System.IO;
using System.Net.Http;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopRpcBridge
{
    private const int MaxResponseBytes = 1024 * 1024;

    private static async Task<byte[]> ReadLimitedResponseBytesAsync(
        HttpContent content,
        RpcException responseTooLarge)
    {
        if (content.Headers.ContentLength > MaxResponseBytes) throw responseTooLarge;

        await using var input = await content.ReadAsStreamAsync().ConfigureAwait(false);
        using var output = new MemoryStream();
        var buffer = new byte[32 * 1024];
        while (true)
        {
            var remaining = (MaxResponseBytes + 1) - checked((int)output.Length);
            var read = await input.ReadAsync(
                buffer.AsMemory(0, Math.Min(buffer.Length, remaining))).ConfigureAwait(false);
            if (read == 0) break;
            if (output.Length + read > MaxResponseBytes) throw responseTooLarge;
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }
}
