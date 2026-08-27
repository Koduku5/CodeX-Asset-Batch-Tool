namespace KA.PromptStudio.Desktop;

internal static class Program
{
    private static void Main()
    {
        foreach (var accepted in new[]
        {
            "https://auth.openai.com/oauth/authorize?client_id=test",
            "https://openai.com/",
            "https://accounts.chatgpt.com/login",
            "https://chatgpt.com/",
            "http://127.0.0.1:1455/auth/callback",
            "http://localhost:1455/auth/callback",
            "http://[::1]:1455/auth/callback"
        })
        {
            if (!CodexLoginUriPolicy.TryNormalize(accepted, out var normalized)
                || !Uri.TryCreate(normalized, UriKind.Absolute, out _))
                throw new InvalidOperationException($"expected accepted login URI: {accepted}");
        }

        foreach (var rejected in new string?[]
        {
            null,
            string.Empty,
            " https://auth.openai.com/",
            "https://auth.openai.com/\r\nfile:///etc/passwd",
            "https://user:secret@auth.openai.com/",
            "http://auth.openai.com/",
            "https://openai.com.example.invalid/",
            "https://evilopenai.com/",
            "https://chatgpt.com.example.invalid/",
            "javascript:alert(1)",
            "file:///C:/Windows/System32/calc.exe",
            "http://example.invalid/"
        })
        {
            if (CodexLoginUriPolicy.TryNormalize(rejected, out _))
                throw new InvalidOperationException($"expected rejected login URI: {rejected}");
        }

        Console.WriteLine("DESKTOP_CODEX_LOGIN_POLICY_OK");
    }
}
