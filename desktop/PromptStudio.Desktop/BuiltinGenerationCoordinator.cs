using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace KA.PromptStudio.Desktop;

internal sealed partial class BuiltinGenerationCoordinator : IDisposable
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(2500);
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly DesktopSidecar _sidecar;
    private readonly CancellationTokenSource _lifetime;
    private readonly GalleryDispatchReceiptOutbox _galleryReceiptOutbox = new();
    private Task? _loop;
    private int _disposed;

    internal BuiltinGenerationCoordinator(DesktopSidecar sidecar, CancellationToken applicationLifetime)
    {
        _sidecar = sidecar;
        _lifetime = CancellationTokenSource.CreateLinkedTokenSource(applicationLifetime);
    }

    internal void Start()
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        _loop ??= RunAsync(_lifetime.Token);
    }

    private async Task RunAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                var galleryReceiptsFlushed = await FlushGalleryDispatchReceiptsAsync(cancellationToken)
                    .ConfigureAwait(false);
                foreach (var action in await ReadPendingActionsAsync(cancellationToken).ConfigureAwait(false))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    await DispatchAsync(action, cancellationToken).ConfigureAwait(false);
                }
                if (galleryReceiptsFlushed)
                {
                    foreach (var action in await ReadGalleryPendingActionsAsync(cancellationToken).ConfigureAwait(false))
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        await DispatchGalleryAsync(action, cancellationToken).ConfigureAwait(false);
                    }
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
            catch
            {
                // The durable server-side supervisor owns retries and status.
                // A failed poll must never terminate the desktop coordinator.
            }

            try
            {
                await Task.Delay(PollInterval, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
        }
    }

    private async Task<IReadOnlyList<GalleryPendingAction>> ReadGalleryPendingActionsAsync(
        CancellationToken cancellationToken)
    {
        using var request = _sidecar.CreateNativeRequest(
            HttpMethod.Get,
            "/desktop/gallery-revisions/pending-actions");
        using var response = await _sidecar.HttpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) return [];
        using var document = await JsonDocument.ParseAsync(
            await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false),
            cancellationToken: cancellationToken).ConfigureAwait(false);
        var root = document.RootElement;
        if (!root.TryGetProperty("ok", out var ok)
            || ok.ValueKind != JsonValueKind.True
            || !root.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("actions", out var actions)
            || actions.ValueKind != JsonValueKind.Array)
            return [];
        var result = new List<GalleryPendingAction>();
        foreach (var item in actions.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object
                || !item.TryGetProperty("projectId", out var projectValue)
                || !item.TryGetProperty("batchId", out var batchValue)
                || !item.TryGetProperty("kind", out var kindValue)
                || !item.TryGetProperty("lane", out var laneValue)
                || !item.TryGetProperty("action", out var actionValue))
                continue;
            var projectId = projectValue.GetString() ?? string.Empty;
            var batchId = batchValue.GetString() ?? string.Empty;
            var kind = kindValue.GetString() ?? string.Empty;
            var lane = laneValue.GetString() ?? string.Empty;
            if (!ProjectIdPattern().IsMatch(projectId)
                || !GalleryRevisionBatchIdPattern().IsMatch(batchId)
                || kind is not ("derivation" or "revision" or "prompt_redraw")
                || lane != (kind == "derivation" ? "gallery-derivation" : "gallery-revision")
                || actionValue.GetString() != "dispatch")
                continue;
            result.Add(new GalleryPendingAction(projectId, batchId, lane));
        }
        return result;
    }

    private async Task<IReadOnlyList<PendingAction>> ReadPendingActionsAsync(CancellationToken cancellationToken)
    {
        using var request = _sidecar.CreateNativeRequest(
            HttpMethod.Get,
            "/desktop/builtin-generation/pending-actions");
        using var response = await _sidecar.HttpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) return [];
        using var document = await JsonDocument.ParseAsync(
            await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false),
            cancellationToken: cancellationToken).ConfigureAwait(false);
        var root = document.RootElement;
        if (!root.TryGetProperty("ok", out var ok)
            || ok.ValueKind != JsonValueKind.True
            || !root.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("actions", out var actions)
            || actions.ValueKind != JsonValueKind.Array)
            return [];
        var result = new List<PendingAction>();
        foreach (var item in actions.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object
                || !item.TryGetProperty("projectId", out var projectValue)
                || !item.TryGetProperty("runId", out var runValue)
                || !item.TryGetProperty("action", out var actionValue))
                continue;
            var projectId = projectValue.GetString() ?? string.Empty;
            var runId = runValue.GetString() ?? string.Empty;
            if (!ProjectIdPattern().IsMatch(projectId)
                || !RunIdPattern().IsMatch(runId)
                || actionValue.GetString() != "dispatch")
                continue;
            result.Add(new PendingAction(projectId, runId));
        }
        return result;
    }

    private async Task DispatchAsync(PendingAction action, CancellationToken cancellationToken)
    {
        using var request = _sidecar.CreateNativeRequest(
            HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(action.ProjectId)}/builtin-generation/dispatch");
        request.Content = JsonContent(new { runId = action.RunId });
        using var response = await _sidecar.HttpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) return;
        using var document = await JsonDocument.ParseAsync(
            await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false),
            cancellationToken: cancellationToken).ConfigureAwait(false);
        if (!TryReadDispatch(document.RootElement, action, out var dispatch)) return;

        CodexTaskDispatchResult result;
        try
        {
            result = await CodexDesktopTaskDispatcher.DispatchAsync(
                dispatch.HandoffText,
                dispatch.WorkingDirectory,
                cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            result = new CodexTaskDispatchResult(
                false,
                false,
                CodexDesktopTaskDispatcher.AutomaticDispatchMode);
        }

        using var receipt = _sidecar.CreateNativeRequest(
            HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(action.ProjectId)}/builtin-generation/dispatch-receipt");
        receipt.Content = JsonContent(new
        {
            runId = action.RunId,
            attemptId = dispatch.AttemptId,
            sessionDispatched = result.SessionDispatched,
            codexOpened = result.CodexOpened,
            dispatchMode = CodexDesktopTaskDispatcher.AutomaticDispatchMode
        });
        using var receiptResponse = await _sidecar.HttpClient.SendAsync(
            receipt,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
    }

    private async Task DispatchGalleryAsync(
        GalleryPendingAction action,
        CancellationToken cancellationToken)
    {
        using var request = _sidecar.CreateNativeRequest(
            HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(action.ProjectId)}/gallery-revisions/{Uri.EscapeDataString(action.BatchId)}/prepare-handoff");
        using var response = await _sidecar.HttpClient.SendAsync(
            request,
            HttpCompletionOption.ResponseHeadersRead,
            cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode) return;
        using var document = await JsonDocument.ParseAsync(
            await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false),
            cancellationToken: cancellationToken).ConfigureAwait(false);
        if (!TryReadGalleryDispatch(document.RootElement, action, out var dispatch)) return;

        CodexTaskDispatchResult result;
        if (dispatch.DispatchMode == CodexDesktopTaskDispatcher.ManagedControllerMailboxDispatchMode)
        {
            result = new CodexTaskDispatchResult(
                false,
                true,
                CodexDesktopTaskDispatcher.ManagedControllerMailboxDispatchMode);
        }
        else try
        {
            result = await CodexDesktopTaskDispatcher.DispatchAsync(
                dispatch.HandoffText,
                dispatch.WorkingDirectory,
                cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            result = new CodexTaskDispatchResult(
                false,
                false,
                CodexDesktopTaskDispatcher.AutomaticDispatchMode);
        }

        var dispatchMode = result.SessionDispatched
            ? result.DispatchMode
            : "clipboard-fallback";
        if (!result.SessionDispatched)
            await GalleryManualHandoff.CopyAsync(dispatch.HandoffText).ConfigureAwait(false);
        await _galleryReceiptOutbox.AddAsync(new PendingGalleryDispatchReceipt(
            action.ProjectId,
            action.BatchId,
            action.Lane,
            dispatch.AttemptId,
            result.SessionDispatched,
            dispatchMode), cancellationToken).ConfigureAwait(false);
        if (!await FlushGalleryDispatchReceiptsAsync(cancellationToken).ConfigureAwait(false))
            throw new HttpRequestException("图库派发回执暂时无法登记，已保留等待重试。");
    }

    private async Task<bool> FlushGalleryDispatchReceiptsAsync(CancellationToken cancellationToken)
    {
        var pending = await _galleryReceiptOutbox.ReadAsync(cancellationToken).ConfigureAwait(false);
        foreach (var receipt in pending)
        {
            var result = await TrySendGalleryDispatchReceiptAsync(receipt, cancellationToken)
                .ConfigureAwait(false);
            if (result == ReceiptDeliveryResult.Retry) return false;
            await _galleryReceiptOutbox.RemoveAsync(receipt.DispatchAttemptId, cancellationToken)
                .ConfigureAwait(false);
        }
        return true;
    }

    private async Task<ReceiptDeliveryResult> TrySendGalleryDispatchReceiptAsync(
        PendingGalleryDispatchReceipt pending,
        CancellationToken cancellationToken)
    {
        using var receipt = _sidecar.CreateNativeRequest(
            HttpMethod.Post,
            $"/desktop/projects/{Uri.EscapeDataString(pending.ProjectId)}/gallery-revisions/{Uri.EscapeDataString(pending.BatchId)}/dispatch-receipt");
        receipt.Content = JsonContent(new
        {
            lane = pending.Lane,
            dispatchAttemptId = pending.DispatchAttemptId,
            sessionDispatched = pending.SessionDispatched,
            controllerAccepted = false,
            dispatchMode = pending.DispatchMode
        });
        try
        {
            using var response = await _sidecar.HttpClient.SendAsync(
                receipt,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken).ConfigureAwait(false);
            if (response.IsSuccessStatusCode) return ReceiptDeliveryResult.Accepted;
            if (response.StatusCode is HttpStatusCode.BadRequest
                or HttpStatusCode.NotFound
                or HttpStatusCode.Conflict)
                return ReceiptDeliveryResult.Terminal;
            return ReceiptDeliveryResult.Retry;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return ReceiptDeliveryResult.Retry;
        }
        catch (HttpRequestException)
        {
            return ReceiptDeliveryResult.Retry;
        }
    }

    private static bool TryReadDispatch(
        JsonElement root,
        PendingAction action,
        out PreparedDispatch dispatch)
    {
        dispatch = default!;
        if (!root.TryGetProperty("ok", out var ok)
            || ok.ValueKind != JsonValueKind.True
            || !root.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("projectId", out var projectValue)
            || projectValue.GetString() != action.ProjectId
            || !data.TryGetProperty("runId", out var runValue)
            || runValue.GetString() != action.RunId
            || !data.TryGetProperty("attemptId", out var attemptValue)
            || !data.TryGetProperty("handoffText", out var handoffValue)
            || !data.TryGetProperty("workingDirectory", out var directoryValue))
            return false;
        var attemptId = attemptValue.GetString() ?? string.Empty;
        var handoffText = handoffValue.GetString() ?? string.Empty;
        var workingDirectory = directoryValue.GetString() ?? string.Empty;
        if (!DispatchIdPattern().IsMatch(attemptId)
            || handoffText.Length is < 1 or > 256 * 1024
            || handoffText.IndexOf('\0') >= 0
            || workingDirectory.Length is < 1 or > 32767
            || workingDirectory.IndexOf('\0') >= 0
            || !Path.IsPathFullyQualified(workingDirectory)
            || !Directory.Exists(workingDirectory))
            return false;
        dispatch = new PreparedDispatch(attemptId, handoffText, workingDirectory);
        return true;
    }

    private static bool TryReadGalleryDispatch(
        JsonElement root,
        GalleryPendingAction action,
        out GalleryPreparedDispatch dispatch)
    {
        dispatch = default!;
        if (!root.TryGetProperty("ok", out var ok)
            || ok.ValueKind != JsonValueKind.True
            || !root.TryGetProperty("data", out var data)
            || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("projectId", out var projectValue)
            || projectValue.GetString() != action.ProjectId
            || !data.TryGetProperty("batchId", out var batchValue)
            || batchValue.GetString() != action.BatchId
            || !data.TryGetProperty("lane", out var laneValue)
            || laneValue.GetString() != action.Lane
            || !data.TryGetProperty("dispatchAttemptId", out var attemptValue)
            || !data.TryGetProperty("dispatchMode", out var dispatchModeValue)
            || !data.TryGetProperty("handoffText", out var handoffValue)
            || !data.TryGetProperty("workingDirectory", out var directoryValue))
            return false;
        var attemptId = attemptValue.GetString() ?? string.Empty;
        var dispatchMode = dispatchModeValue.GetString() ?? string.Empty;
        var handoffText = handoffValue.GetString() ?? string.Empty;
        var workingDirectory = directoryValue.GetString() ?? string.Empty;
        if (!GalleryDispatchIdPattern().IsMatch(attemptId)
            || dispatchMode is not (
                CodexDesktopTaskDispatcher.AutomaticDispatchMode
                or CodexDesktopTaskDispatcher.ManagedControllerMailboxDispatchMode)
            || handoffText.Length is < 1 or > 256 * 1024
            || handoffText.IndexOf('\0') >= 0
            || workingDirectory.Length is < 1 or > 32767
            || workingDirectory.IndexOf('\0') >= 0
            || !Path.IsPathFullyQualified(workingDirectory)
            || !Directory.Exists(workingDirectory))
            return false;
        dispatch = new GalleryPreparedDispatch(attemptId, dispatchMode, handoffText, workingDirectory);
        return true;
    }

    private static StringContent JsonContent(object value) => new(
        JsonSerializer.Serialize(value, JsonOptions),
        Encoding.UTF8,
        "application/json");

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _lifetime.Cancel();
        var loop = _loop;
        if (loop is null)
        {
            _lifetime.Dispose();
            return;
        }
        _ = loop.ContinueWith(
            _ => _lifetime.Dispose(),
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    private sealed record PendingAction(string ProjectId, string RunId);
    private sealed record PreparedDispatch(string AttemptId, string HandoffText, string WorkingDirectory);
    private sealed record GalleryPendingAction(string ProjectId, string BatchId, string Lane);
    private sealed record GalleryPreparedDispatch(
        string AttemptId,
        string DispatchMode,
        string HandoffText,
        string WorkingDirectory);
    private enum ReceiptDeliveryResult { Accepted, Retry, Terminal }

    [GeneratedRegex("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex ProjectIdPattern();

    [GeneratedRegex("^builtin-run-[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex RunIdPattern();

    [GeneratedRegex("^builtin-dispatch-[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex DispatchIdPattern();

    [GeneratedRegex("^rev-batch-[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex GalleryRevisionBatchIdPattern();

    [GeneratedRegex("^[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex GalleryDispatchIdPattern();
}
