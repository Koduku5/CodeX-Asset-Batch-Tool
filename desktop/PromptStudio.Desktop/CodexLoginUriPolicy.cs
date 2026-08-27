namespace KA.PromptStudio.Desktop;

internal static class CodexLoginUriPolicy
{
    internal static bool TryNormalize(string? value, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrEmpty(value)
            || value.Length > 4096
            || !string.Equals(value, value.Trim(), StringComparison.Ordinal)
            || value.IndexOfAny(['\0', '\r', '\n']) >= 0
            || !Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || !string.IsNullOrEmpty(uri.UserInfo))
            return false;

        var host = uri.IdnHost.TrimEnd('.');
        var allowed = uri.Scheme == Uri.UriSchemeHttp
            ? uri.IsLoopback
            : uri.Scheme == Uri.UriSchemeHttps && (
                string.Equals(host, "openai.com", StringComparison.OrdinalIgnoreCase)
                || host.EndsWith(".openai.com", StringComparison.OrdinalIgnoreCase)
                || string.Equals(host, "chatgpt.com", StringComparison.OrdinalIgnoreCase)
                || host.EndsWith(".chatgpt.com", StringComparison.OrdinalIgnoreCase));
        if (!allowed) return false;
        normalized = uri.AbsoluteUri;
        return true;
    }
}
