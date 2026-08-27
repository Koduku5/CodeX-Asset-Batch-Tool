using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal static class CodexVersionProbeHost
{
    internal const string InvocationArgument = "--ka-codex-version-probe-host-v1";
    private const int MaximumRequestUtf8Bytes = 4096;
    private const int MaximumStreamBytes = 4096;

    internal static bool IsInvocation(IReadOnlyList<string> arguments) =>
        arguments.Count == 1
        && string.Equals(arguments[0], InvocationArgument, StringComparison.Ordinal);

    internal static async Task<int> RunAsync(CancellationToken cancellationToken = default)
    {
        Process? child = null;
        try
        {
            var requestLine = await Console.In.ReadLineAsync(cancellationToken).ConfigureAwait(false);
            var executable = ParseRequest(requestLine);
            var start = new ProcessStartInfo
            {
                FileName = executable,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetDirectoryName(executable)
                    ?? throw new InvalidDataException("Codex version probe target has no parent directory.")
            };
            start.ArgumentList.Add("--version");
            child = new Process { StartInfo = start };
            if (!child.Start()) throw new InvalidOperationException("Codex version probe target did not start.");
            var stdoutTask = ReadBoundedAsync(child.StandardOutput.BaseStream, cancellationToken);
            var stderrTask = ReadBoundedAsync(child.StandardError.BaseStream, cancellationToken);
            await child.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
            var streams = await Task.WhenAll(stdoutTask, stderrTask).ConfigureAwait(false);
            await Console.OpenStandardOutput().WriteAsync(streams[0], cancellationToken).ConfigureAwait(false);
            await Console.OpenStandardError().WriteAsync(streams[1], cancellationToken).ConfigureAwait(false);
            return child.ExitCode;
        }
        catch
        {
            return 125;
        }
        finally
        {
            if (child is not null)
            {
                try { if (!child.HasExited) child.Kill(entireProcessTree: true); }
                catch { /* The owning Windows Job is authoritative. */ }
                child.Dispose();
            }
        }
    }

    private static string ParseRequest(string? line)
    {
        if (string.IsNullOrWhiteSpace(line)
            || Encoding.UTF8.GetByteCount(line) > MaximumRequestUtf8Bytes)
        {
            throw new InvalidDataException("Codex version probe host request is invalid.");
        }
        using var document = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 3 });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object
            || root.EnumerateObject().Select(property => property.Name).OrderBy(
                name => name,
                StringComparer.Ordinal).SequenceEqual(
                ["executable", "version"], StringComparer.Ordinal) is false
            || !root.TryGetProperty("version", out var version)
            || version.ValueKind != JsonValueKind.Number
            || version.GetInt32() != 1
            || !root.TryGetProperty("executable", out var executableValue)
            || executableValue.ValueKind != JsonValueKind.String)
        {
            throw new InvalidDataException("Codex version probe host request shape is invalid.");
        }
        var executable = executableValue.GetString();
        if (string.IsNullOrWhiteSpace(executable)
            || !Path.IsPathFullyQualified(executable)
            || Encoding.UTF8.GetByteCount(executable) > 2048
            || executable.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new InvalidDataException("Codex version probe executable is invalid.");
        }
        return Path.GetFullPath(executable);
    }

    private static async Task<byte[]> ReadBoundedAsync(
        Stream stream,
        CancellationToken cancellationToken)
    {
        using var output = new MemoryStream(MaximumStreamBytes);
        var buffer = new byte[1024];
        while (true)
        {
            var count = await stream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
            if (count == 0) return output.ToArray();
            if (output.Length + count > MaximumStreamBytes)
                throw new InvalidDataException("Codex version probe output exceeded its limit.");
            output.Write(buffer, 0, count);
        }
    }
}
