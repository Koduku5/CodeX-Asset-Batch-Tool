using System.IO;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal static class CodexRuntimeRefreshContract
{
    public const string Route = "/desktop/codex-agent/runtime-candidates";
    public const int MaximumResponseBytes = 16 * 1024;

    private static readonly HashSet<string> PublicStates = new(StringComparer.Ordinal)
    {
        "unavailable",
        "starting",
        "login_required",
        "ready",
        "restarting",
        "runtime_switch_pending",
        "blocked"
    };

    public static byte[] CreateRequestBody(CodexDesktopCliDiscoveryManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            manifestBase64 = manifest.ToEnvironmentPayload()
        });
    }

    public static CodexRuntimeRefreshResult ParseResponse(ReadOnlySpan<byte> responseBytes)
    {
        if (responseBytes.Length is < 1 or > MaximumResponseBytes)
            throw new InvalidDataException("Codex 运行时候选刷新响应大小无效。");
        using var document = JsonDocument.Parse(responseBytes.ToArray(), new JsonDocumentOptions
        {
            AllowTrailingCommas = false,
            CommentHandling = JsonCommentHandling.Disallow,
            MaxDepth = 5
        });
        var root = document.RootElement;
        RequireExactProperties(root, "ok", "data");
        if (!root.TryGetProperty("ok", out var ok) || ok.ValueKind != JsonValueKind.True)
            throw new InvalidDataException("Codex 运行时候选刷新被 sidecar 拒绝。");
        if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("Codex 运行时候选刷新响应缺少 data。");
        RequireExactProperties(data, "refreshed", "state");
        if (!data.TryGetProperty("refreshed", out var refreshed) || refreshed.ValueKind != JsonValueKind.True)
            throw new InvalidDataException("Codex 运行时候选刷新没有完成。");
        if (!data.TryGetProperty("state", out var stateValue) || stateValue.ValueKind != JsonValueKind.String)
            throw new InvalidDataException("Codex 运行时候选刷新响应缺少公开状态。");
        var state = stateValue.GetString();
        if (state is null || !PublicStates.Contains(state))
            throw new InvalidDataException("Codex 运行时候选刷新返回未知状态。");
        return new CodexRuntimeRefreshResult(true, state);
    }

    private static void RequireExactProperties(JsonElement value, params string[] expected)
    {
        if (value.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("Codex 运行时候选刷新响应结构无效。");
        var count = 0;
        foreach (var property in value.EnumerateObject())
        {
            count += 1;
            if (!expected.Contains(property.Name))
                throw new InvalidDataException("Codex 运行时候选刷新响应包含未知字段。");
        }
        if (count != expected.Length)
            throw new InvalidDataException("Codex 运行时候选刷新响应字段不完整。");
    }
}

internal sealed record CodexRuntimeRefreshResult(bool Refreshed, string State);
