using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace KA.PromptStudio.Desktop;

internal static class CodexDesktopCliDiscoveryContract
{
    public const int ManifestVersion = 1;
    public const int MaximumCandidates = 16;
    public const int MaximumPathUtf8Bytes = 1024;
    public const int MaximumVersionUtf8Bytes = 128;
    public const int MaximumManifestUtf8Bytes = 24 * 1024;
    public const int MaximumEnvironmentPayloadCharacters = 32_000;
    public const string EnvironmentVariableName = "KA_CODEX_DESKTOP_DISCOVERY_B64";

    public const string RunningDesktopSource = "running-desktop";
    public const string HashDirectorySource = "hash-directory";
    public const string TopLevelSource = "top-level";
}

internal sealed record CodexDesktopCliCandidate
{
    [JsonPropertyName("path")]
    [JsonPropertyOrder(0)]
    public required string Path { get; init; }

    [JsonPropertyName("source")]
    [JsonPropertyOrder(1)]
    public required string Source { get; init; }

    [JsonPropertyName("running")]
    [JsonPropertyOrder(2)]
    public required bool Running { get; init; }

    [JsonPropertyName("version")]
    [JsonPropertyOrder(3)]
    public required string Version { get; init; }

    [JsonPropertyName("sha256")]
    [JsonPropertyOrder(4)]
    public required string Sha256 { get; init; }
}

internal sealed record CodexDesktopCliDiscoveryManifest
{
    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        PropertyNamingPolicy = null,
        WriteIndented = false
    };

    [JsonPropertyName("version")]
    [JsonPropertyOrder(0)]
    public int Version { get; init; } = CodexDesktopCliDiscoveryContract.ManifestVersion;

    [JsonPropertyName("allowedRoot")]
    [JsonPropertyOrder(1)]
    public required string AllowedRoot { get; init; }

    [JsonPropertyName("codexHome")]
    [JsonPropertyOrder(2)]
    public required string CodexHome { get; init; }

    [JsonPropertyName("candidates")]
    [JsonPropertyOrder(3)]
    public required IReadOnlyList<CodexDesktopCliCandidate> Candidates { get; init; }

    public string ToEnvironmentPayload()
    {
        Validate();
        var json = JsonSerializer.SerializeToUtf8Bytes(this, SerializerOptions);
        if (json.Length > CodexDesktopCliDiscoveryContract.MaximumManifestUtf8Bytes)
        {
            throw new InvalidDataException("Codex Desktop CLI 发现清单超过安全大小上限。");
        }

        var payload = Convert.ToBase64String(json);
        if (payload.Length > CodexDesktopCliDiscoveryContract.MaximumEnvironmentPayloadCharacters)
        {
            throw new InvalidDataException("Codex Desktop CLI 发现载荷超过 Windows 环境变量安全上限。");
        }
        return payload;
    }

    private void Validate()
    {
        if (Version != CodexDesktopCliDiscoveryContract.ManifestVersion)
            throw new InvalidDataException("Codex Desktop CLI 发现清单版本无效。");
        ValidateBoundedPath(AllowedRoot, "allowedRoot");
        ValidateBoundedPath(CodexHome, "codexHome");
        if (Candidates.Count > CodexDesktopCliDiscoveryContract.MaximumCandidates)
            throw new InvalidDataException("Codex Desktop CLI 候选数量超过安全上限。");

        var seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var candidate in Candidates)
        {
            ValidateBoundedPath(candidate.Path, "candidate.path");
            if (!seenPaths.Add(candidate.Path))
                throw new InvalidDataException("Codex Desktop CLI 发现清单包含重复路径。");
            if (candidate.Source is not (
                CodexDesktopCliDiscoveryContract.RunningDesktopSource
                or CodexDesktopCliDiscoveryContract.HashDirectorySource
                or CodexDesktopCliDiscoveryContract.TopLevelSource))
            {
                throw new InvalidDataException("Codex Desktop CLI 候选来源无效。");
            }
            if (candidate.Running != (candidate.Source == CodexDesktopCliDiscoveryContract.RunningDesktopSource))
                throw new InvalidDataException("Codex Desktop CLI 运行证据标记与来源不一致。");
            if (string.IsNullOrWhiteSpace(candidate.Version)
                || Encoding.UTF8.GetByteCount(candidate.Version) > CodexDesktopCliDiscoveryContract.MaximumVersionUtf8Bytes)
            {
                throw new InvalidDataException("Codex Desktop CLI 版本字段无效。");
            }
            if (candidate.Sha256.Length != 64
                || candidate.Sha256.Any(value => value is not (>= '0' and <= '9') and not (>= 'a' and <= 'f')))
                throw new InvalidDataException("Codex Desktop CLI SHA-256 字段无效。");
        }
    }

    private static void ValidateBoundedPath(string value, string field)
    {
        if (string.IsNullOrWhiteSpace(value)
            || !Path.IsPathFullyQualified(value)
            || Encoding.UTF8.GetByteCount(value) > CodexDesktopCliDiscoveryContract.MaximumPathUtf8Bytes)
        {
            throw new InvalidDataException($"Codex Desktop CLI 发现字段 {field} 不是有界绝对路径。");
        }
    }
}
