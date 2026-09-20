using System.Text.Json;
using KA.PromptStudio.Desktop;

internal static class Program
{
    private static DesktopRpcBridge CreateBridge(Action<string> send, Func<Task<object>>? check = null) => new(
        null!,
        send,
        (_, _) => new { opened = true },
        (_, _) => Task.FromResult<object>(new { saved = true, fileName = "safe.json" }),
        check ?? (() => Task.FromResult<object>(new { state = "none" })),
        _ => Task.FromResult<object>(new { state = "ready" }),
        () => Task.FromResult<object>(new { started = true }));

    private static string Request(string method, object parameters) =>
        JsonSerializer.Serialize(new { jsonrpc = "2.0", id = 1, method, @params = parameters });

    private static async Task<JsonElement> SendAsync(DesktopRpcBridge bridge, List<string> sent, string request)
    {
        sent.Clear();
        await bridge.HandleAsync(request);
        Check(sent.Count == 1, "exactly one response");
        using var document = JsonDocument.Parse(sent[0]);
        return document.RootElement.Clone();
    }

    private static void Check(bool condition, string label)
    {
        if (!condition) throw new Exception(label);
    }

    private static void ErrorCode(JsonElement response, int expected) =>
        Check(response.GetProperty("error").GetProperty("code").GetInt32() == expected, $"error {expected}");

    private static async Task Main()
    {
        var sent = new List<string>();
        using var bridge = CreateBridge(sent.Add);

        ErrorCode(await SendAsync(bridge, sent, Request("unknownCommand", new { })), -32601);
        ErrorCode(await SendAsync(bridge, sent,
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"checkForUpdate\",\"params\":{},\"extra\":true}"), -32600);
        ErrorCode(await SendAsync(bridge, sent, Request("checkForUpdate", new { padding = new string('x', 17_000) })), -32600);
        ErrorCode(await SendAsync(bridge, sent, Request("unknownCommand", new { padding = new string('x', 17_000) })), -32600);

        var success = await SendAsync(bridge, sent, Request("checkForUpdate", new { }));
        Check(success.GetProperty("result").GetProperty("state").GetString() == "none", "native result");

        const string secret = "SENSITIVE_MARKER";
        var jsonText = JsonSerializer.Serialize(new { secret, content = new string('x', 17_000) });
        success = await SendAsync(bridge, sent, Request("saveJsonFile", new { suggestedName = "safe.json", jsonText }));
        Check(success.GetProperty("result").GetProperty("saved").GetBoolean(), "extended request succeeds");
        Check(!sent[0].Contains(secret, StringComparison.Ordinal), "sensitive request is not echoed");
        ErrorCode(await SendAsync(bridge, sent, Request("saveJsonFile", new
        {
            suggestedName = "safe.json", jsonText = "{}", unexpected = true
        })), -32602);
        ErrorCode(await SendAsync(bridge, sent, Request("startApiBatch", new
        {
            unexpected = new string('x', 17_000)
        })), -32602);

        var completion = new TaskCompletionSource<object>(TaskCreationOptions.RunContinuationsAsynchronously);
        var pendingResponses = new List<string>();
        using var closing = CreateBridge(pendingResponses.Add, () => completion.Task);
        var inFlight = closing.HandleAsync(Request("checkForUpdate", new { }));
        closing.Dispose();
        completion.SetResult(new { state = "none" });
        await inFlight;
        await closing.HandleAsync(Request("checkForUpdate", new { }));
        Check(pendingResponses.Count == 0, "disposed bridge emits nothing");

        Console.WriteLine("DESKTOP_COMMAND_TRANSPORT_BEHAVIOR_OK");
    }
}
