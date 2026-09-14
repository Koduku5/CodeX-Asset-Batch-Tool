using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal sealed partial class DesktopSidecar : IDisposable
{
    private readonly Process _process;
    private readonly WindowsJobObject? _job;
    private readonly HttpClient _http;
    private readonly HttpClient _longRunningHttp;
    private int _disposed;

    private DesktopSidecar(
        Process process,
        WindowsJobObject? job,
        Uri origin,
        string token,
        string nativeToken)
    {
        _process = process;
        _job = job;
        Origin = origin;
        Token = token;
        NativeToken = nativeToken;
        _http = new HttpClient { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(5) };
        _longRunningHttp = new HttpClient { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(65) };
    }

    public Uri Origin { get; }
    public string Token { get; }
    private string NativeToken { get; }
    public HttpClient HttpClient => _http;

    public static async Task<DesktopSidecar> StartAsync(
        DesktopPaths paths,
        CodexDesktopCliDiscoveryManifest codexDiscovery,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(codexDiscovery);
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var nativeToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var jobActivationToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var start = new ProcessStartInfo
        {
            FileName = paths.NodeExecutable,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(paths.SidecarEntry) ?? AppContext.BaseDirectory
        };
        start.ArgumentList.Add(paths.SidecarEntry);
        var localApplicationData = Environment.GetFolderPath(
            Environment.SpecialFolder.LocalApplicationData,
            Environment.SpecialFolderOption.DoNotVerify);
        if (string.IsNullOrWhiteSpace(localApplicationData)
            || !Path.IsPathFullyQualified(localApplicationData))
        {
            throw new DirectoryNotFoundException("Windows 未返回可信的 LocalAppData，无法建立 Codex 托管工作区。");
        }
        var applicationStateRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(
            Path.Combine(localApplicationData, "KA Asset Batch")));
        Directory.CreateDirectory(applicationStateRoot);
        start.Environment["KA_DESKTOP_SOFTWARE_ROOT"] = paths.SoftwareRoot;
        start.Environment["KA_DESKTOP_APP_STATE_ROOT"] = applicationStateRoot;
        start.Environment["KA_DESKTOP_ENGINE_ROOT"] = paths.EngineRoot;
        start.Environment["KA_DESKTOP_TOKEN"] = token;
        start.Environment["KA_DESKTOP_NATIVE_TOKEN"] = nativeToken;
        start.Environment["KA_DESKTOP_JOB_ACTIVATION"] = jobActivationToken;
        start.Environment["KA_NODE_RUNTIME"] = paths.NodeExecutable;
        start.Environment["KA_PYTHON_RUNTIME"] = paths.PythonExecutable;
        start.Environment["KA_NODE_MODULES"] = paths.NodeModulesRoot;
        start.Environment["CODEX_HOME"] = codexDiscovery.CodexHome;
        start.Environment[CodexDesktopCliDiscoveryContract.EnvironmentVariableName] =
            codexDiscovery.ToEnvironmentPayload();
        start.Environment["KA_DESKTOP_LOG_PATH"] = Path.Combine(
            applicationStateRoot,
            "logs",
            "sidecar-errors.jsonl");

        var process = new Process { StartInfo = start, EnableRaisingEvents = true };
        var errors = new StringBuilder();
        process.ErrorDataReceived += (_, eventArgs) =>
        {
            if (eventArgs.Data is null || errors.Length >= 4096) return;
            errors.AppendLine(eventArgs.Data.Length > 512 ? eventArgs.Data[..512] : eventArgs.Data);
        };

        WindowsJobObject? job = null;
        DesktopSidecar? sidecar = null;
        try
        {
            if (!process.Start()) throw new InvalidOperationException("Node sidecar 没有启动。");
            var attachment = WindowsJobObject.TryAttach(process);
            if (!attachment.Attached || attachment.Job is null)
            {
                throw new InvalidOperationException(
                    $"Node sidecar 无法加入 Windows Job（{attachment.Stage}"
                    + (attachment.NativeErrorCode is { } nativeError ? $"/{nativeError}" : string.Empty)
                    + "）。无法保证 App Server 子进程随桌面程序退出。");
            }
            job = attachment.Job;
            process.BeginErrorReadLine();
            await process.StandardInput.WriteLineAsync(jobActivationToken.AsMemory(), cancellationToken)
                .ConfigureAwait(false);
            await process.StandardInput.FlushAsync(cancellationToken).ConfigureAwait(false);
            process.StandardInput.Close();

            var readyLine = await process.StandardOutput.ReadLineAsync()
                .WaitAsync(TimeSpan.FromSeconds(20), cancellationToken)
                .ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(readyLine) || Encoding.UTF8.GetByteCount(readyLine) > 512)
            {
                throw new InvalidOperationException("Node sidecar 没有返回有效的 ready 消息。");
            }
            using var document = JsonDocument.Parse(readyLine, new JsonDocumentOptions { MaxDepth = 4 });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("type", out var type)
                || type.GetString() != "ka-prompt-studio-ready"
                || !root.TryGetProperty("protocolVersion", out var protocol)
                || protocol.GetInt32() != 1
                || !root.TryGetProperty("pid", out var pid)
                || pid.GetInt32() != process.Id
                || !root.TryGetProperty("origin", out var originValue))
            {
                throw new InvalidOperationException("Node sidecar ready 协议不匹配。");
            }
            if (!Uri.TryCreate(originValue.GetString(), UriKind.Absolute, out var origin)
                || origin.Scheme != Uri.UriSchemeHttp
                || origin.Host != IPAddress.Loopback.ToString()
                || origin.Port is < 1 or > 65535
                || origin.AbsolutePath != "/")
            {
                throw new InvalidOperationException("Node sidecar 返回了无效的本地来源。");
            }

            // stdout carries one ready record, then optional diagnostics.
            // Keep draining it: a full redirected pipe can block Node's event
            // loop even though the application no longer needs these bytes.
            _ = DrainOutputAsync(process.StandardOutput);

            sidecar = new DesktopSidecar(process, job, origin, token, nativeToken);
            job = null;
            await sidecar.VerifyHealthAsync(cancellationToken).ConfigureAwait(false);
            var healthySidecar = sidecar;
            sidecar = null;
            return healthySidecar;
        }
        catch
        {
            if (sidecar is not null)
            {
                sidecar.Dispose();
            }
            else
            {
                job?.Dispose();
                TryKill(process);
                process.Dispose();
            }
            var diagnostic = errors.ToString().Trim();
            if (diagnostic.Length > 0) Debug.WriteLine(diagnostic);
            throw;
        }
    }

    private static async Task DrainOutputAsync(StreamReader output)
    {
        try
        {
            var buffer = new char[4096];
            while (await output.ReadAsync(buffer.AsMemory()).ConfigureAwait(false) != 0) { }
        }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
    }

    public HttpRequestMessage CreateRequest(HttpMethod method, string relativePath)
    {
        var request = new HttpRequestMessage(method, relativePath);
        request.Headers.TryAddWithoutValidation("X-KA-Desktop-Token", Token);
        request.Headers.TryAddWithoutValidation("Origin", Origin.GetLeftPart(UriPartial.Authority));
        return request;
    }

    public HttpRequestMessage CreateNativeRequest(HttpMethod method, string relativePath)
    {
        var request = CreateRequest(method, relativePath);
        request.Headers.TryAddWithoutValidation("X-KA-Native-Token", NativeToken);
        return request;
    }

    private async Task VerifyHealthAsync(CancellationToken cancellationToken)
    {
        using var request = CreateRequest(HttpMethod.Get, "/health");
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken)
            .ConfigureAwait(false);
        if (response.StatusCode != HttpStatusCode.OK) throw new InvalidOperationException("Node sidecar 健康检查失败。");
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        try
        {
            if (!_process.HasExited)
            {
                try
                {
                    using var request = CreateRequest(HttpMethod.Post, "/shutdown");
                    using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(750));
                    _http.SendAsync(request, cancellation.Token).GetAwaiter().GetResult().Dispose();
                    _process.WaitForExit(5000);
                }
                catch
                {
                    // The process-tree fallback below is authoritative during application exit.
                }
            }
            if (!_process.HasExited) TryKill(_process);
        }
        finally
        {
            _http.Dispose();
            _longRunningHttp.Dispose();
            _job?.Dispose();
            _process.Dispose();
        }
    }

    private static void TryKill(Process process)
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch
        {
            // Closing an attached Job Object remains the primary process-tree cleanup path.
        }
    }
}
