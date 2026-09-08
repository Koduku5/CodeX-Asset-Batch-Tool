using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopRpcBridge
{
    private async Task<object> ExportGalleryAsync(JsonElement root)
    {
        var parameters = ReadParameters(root);
        foreach (var property in parameters.EnumerateObject())
            if (property.Name != "projectId") throw new RpcException(-32602, "exportGallery params 包含未知字段。");
        var projectId = ReadProjectId(parameters);
        await EnsureProjectExistsAsync(projectId).ConfigureAwait(true);
        var picker = new Microsoft.Win32.OpenFolderDialog
        {
            Title = "选择图库交付位置（将在其中建立项目文件夹）",
            Multiselect = false
        };
        if (picker.ShowDialog() != true || string.IsNullOrWhiteSpace(picker.FolderName))
            return new { canceled = true };
        // The browser supplies only projectId. The native picker owns the destination.
        using var request = _sidecar.CreateNativeRequest(HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(projectId)}/export-gallery");
        request.Content = new StringContent(JsonSerializer.Serialize(new
        {
            destinationRoot = Path.GetFullPath(picker.FolderName)
        }, JsonOptions), Encoding.UTF8, "application/json");
        using var client = new HttpClient { BaseAddress = _sidecar.HttpClient.BaseAddress, Timeout = TimeSpan.FromMinutes(30) };
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, _lifetime.Token).ConfigureAwait(false);
        var bytes = await ReadLimitedResponseBytesAsync(response.Content,
            new RpcException(-32006, "图库交付响应无效。")).ConfigureAwait(false);
        using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 8 });
        if (!response.IsSuccessStatusCode || !document.RootElement.TryGetProperty("ok", out var ok)
            || ok.ValueKind != JsonValueKind.True || !document.RootElement.TryGetProperty("data", out var data))
        {
            var message = document.RootElement.TryGetProperty("error", out var error)
                && error.TryGetProperty("message", out var value) ? value.GetString() : null;
            throw new RpcException(-32006, message ?? "图库交付导出失败。");
        }
        return data.Clone();
    }
}
