using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopRpcBridge
{
    private async Task<object> PrepareGalleryImageRevisionAsync(JsonElement root)
    {
        var parameters = ReadParameters(root);
        foreach (var property in parameters.EnumerateObject())
        {
            if (property.Name is not ("projectId" or "batchId"))
                throw new RpcException(-32602, "prepareGalleryImageRevision params 包含未知字段。");
        }

        var projectId = ReadProjectId(parameters);
        if (!parameters.TryGetProperty("batchId", out var batchValue)
            || batchValue.ValueKind != JsonValueKind.String)
            throw new RpcException(-32602, "缺少返修批次编号。");
        var batchId = batchValue.GetString() ?? string.Empty;
        if (!GalleryRevisionBatchIdPattern().IsMatch(batchId))
            throw new RpcException(-32602, "返修批次编号无效。");

        await EnsureProjectExistsAsync(projectId);
        using var request = _sidecar.CreateNativeRequest(
            HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(projectId)}/gallery-revisions/{Uri.EscapeDataString(batchId)}/prepare-handoff");
        using var response = await _sidecar.HttpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead);
        if (!response.IsSuccessStatusCode)
            throw new RpcException(-32007, "当前返修批次尚不能交给 Codex 内置 ImageGen。");

        var bytes = await ReadLimitedResponseBytesAsync(
            response.Content,
            new RpcException(-32007, "图库返修交接响应无效。"));
        if (bytes.Length < 1)
            throw new RpcException(-32007, "图库返修交接响应无效。");
        using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 8 });
        var responseRoot = document.RootElement;
        if (!responseRoot.TryGetProperty("ok", out var ok)
            || ok.ValueKind != JsonValueKind.True
            || !responseRoot.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("projectId", out var responseProjectId)
            || responseProjectId.GetString() != projectId
            || !data.TryGetProperty("batchId", out var responseBatchId)
            || responseBatchId.GetString() != batchId
            || !data.TryGetProperty("lane", out var laneValue)
            || laneValue.ValueKind != JsonValueKind.String
            || !data.TryGetProperty("dispatchAttemptId", out var attemptValue)
            || attemptValue.ValueKind != JsonValueKind.String
            || !data.TryGetProperty("handoffText", out var textValue)
            || textValue.ValueKind != JsonValueKind.String
            || !data.TryGetProperty("workingDirectory", out var workingDirectoryValue)
            || workingDirectoryValue.ValueKind != JsonValueKind.String)
            throw new RpcException(-32007, "图库返修交接响应格式无效。");

        var handoffText = textValue.GetString() ?? string.Empty;
        var lane = laneValue.GetString() ?? string.Empty;
        var dispatchAttemptId = attemptValue.GetString() ?? string.Empty;
        if (lane is not ("gallery-revision" or "gallery-derivation")
            || !GalleryDispatchAttemptIdPattern().IsMatch(dispatchAttemptId))
            throw new RpcException(-32007, "图库返修派发身份无效。");
        if (handoffText.Length is < 1 or > 256 * 1024 || handoffText.IndexOf('\0') >= 0)
            throw new RpcException(-32007, "图库返修交接内容无效。");
        var workingDirectory = workingDirectoryValue.GetString() ?? string.Empty;
        if (workingDirectory.Length is < 1 or > 32767
            || workingDirectory.IndexOf('\0') >= 0
            || !Path.IsPathFullyQualified(workingDirectory)
            || !Directory.Exists(workingDirectory))
            throw new RpcException(-32007, "图库返修调度 Skill 目录无效。");
        Clipboard.SetText(handoffText, TextDataFormat.UnicodeText);
        var dispatch = await CodexDesktopTaskDispatcher.DispatchAsync(
            handoffText,
            workingDirectory).ConfigureAwait(true);
        await ReportGalleryRevisionDispatchReceiptAsync(
            projectId,
            batchId,
            lane,
            dispatchAttemptId,
            dispatch.SessionDispatched,
            dispatch.SessionDispatched ? dispatch.DispatchMode : "clipboard-fallback");
        return new
        {
            projectId,
            batchId,
            copied = true,
            codexOpened = dispatch.CodexOpened,
            sessionDispatched = dispatch.SessionDispatched,
            dispatchMode = dispatch.DispatchMode
        };
    }

    private async Task ReportGalleryRevisionDispatchReceiptAsync(
        string projectId,
        string batchId,
        string lane,
        string dispatchAttemptId,
        bool sessionDispatched,
        string dispatchMode)
    {
        using var request = _sidecar.CreateNativeRequest(
            HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(projectId)}/gallery-revisions/{Uri.EscapeDataString(batchId)}/dispatch-receipt");
        request.Content = new StringContent(
            JsonSerializer.Serialize(new
            {
                lane,
                dispatchAttemptId,
                sessionDispatched,
                controllerAccepted = false,
                dispatchMode
            }),
            System.Text.Encoding.UTF8,
            "application/json");
        using var response = await _sidecar.HttpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead);
        if (!response.IsSuccessStatusCode)
            throw new RpcException(-32007, "图库返修派发结果未能登记，请重试。");
    }

    [GeneratedRegex("^rev-batch-[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex GalleryRevisionBatchIdPattern();

    [GeneratedRegex("^[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex GalleryDispatchAttemptIdPattern();
}
