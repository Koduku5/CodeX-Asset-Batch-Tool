using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;

namespace KA.PromptStudio.Desktop;

internal sealed record CodexTaskDispatchResult(
    bool CodexOpened,
    bool SessionDispatched,
    string DispatchMode);

internal static class CodexDesktopTaskDispatcher
{
    internal const string AutomaticDispatchMode = "codex-desktop-task";
    internal const string ManagedControllerMailboxDispatchMode = "managed-controller-mailbox";
    internal const string ClipboardFallbackMode = "clipboard-fallback";

    private const int MaximumDeepLinkCharacters = 28 * 1024;
    private static readonly TimeSpan ComposerTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan ComposerRetryDelay = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan SubmissionTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan SubmissionRetryDelay = TimeSpan.FromMilliseconds(100);
    private static readonly string[] CodexProcessNames = ["ChatGPT", "Codex"];
    private static readonly HashSet<string> SendButtonNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Send",
        "发送",
        "Send message",
        "发送消息"
    };

    internal static async Task<CodexTaskDispatchResult> DispatchAsync(
        string handoffText,
        string workingDirectory,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(handoffText);
        ArgumentException.ThrowIfNullOrEmpty(workingDirectory);
        if (!Path.IsPathFullyQualified(workingDirectory))
            throw new ArgumentException("Codex task working directory must be absolute.", nameof(workingDirectory));

        return await CodexAutomationThread.RunAsync(
            token => DispatchOnAutomationThread(handoffText, workingDirectory, token),
            cancellationToken).ConfigureAwait(false);
    }

    internal static async Task<CodexTaskDispatchResult> DispatchAsync(
        string handoffText,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(handoffText);
        return await CodexAutomationThread.RunAsync(
            token => DispatchOnAutomationThread(handoffText, null, token),
            cancellationToken).ConfigureAwait(false);
    }

    private static CodexTaskDispatchResult DispatchOnAutomationThread(
        string handoffText,
        string? workingDirectory,
        CancellationToken cancellationToken)
    {
        string deepLink;
        try
        {
            deepLink = $"codex://threads/new?prompt={Uri.EscapeDataString(handoffText)}";
            if (workingDirectory is not null)
                deepLink += $"&path={Uri.EscapeDataString(workingDirectory)}";
        }
        catch (UriFormatException)
        {
            return ClipboardFallback(TryOpenApp());
        }

        if (deepLink.Length > MaximumDeepLinkCharacters)
            return ClipboardFallback(TryOpenApp());
        if (!TryLaunch(deepLink))
            return ClipboardFallback(false);

        var dispatched = TrySubmitExactPrompt(handoffText, cancellationToken);
        return dispatched
            ? new CodexTaskDispatchResult(true, true, AutomaticDispatchMode)
            : ClipboardFallback(true);
    }

    internal static bool TryOpenApp() => TryLaunch("codex:");

    private static CodexTaskDispatchResult ClipboardFallback(bool codexOpened) =>
        new(codexOpened, false, ClipboardFallbackMode);

    private static bool TryLaunch(string target)
    {
        try
        {
            _ = Process.Start(new ProcessStartInfo
            {
                FileName = target,
                UseShellExecute = true
            });
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static bool TrySubmitExactPrompt(
        string handoffText,
        CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow + ComposerTimeout;
        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var target = FindExactComposer(handoffText);
            if (target is not null && TryInvokeSend(target))
                return WaitForSubmission(target.Composer, handoffText, cancellationToken);
            WaitForRetry(ComposerRetryDelay, cancellationToken);
        }
        return false;
    }

    private static ComposerTarget? FindExactComposer(string handoffText)
    {
        foreach (var window in FindCodexWindows())
        {
            try
            {
                var edits = window.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
                foreach (AutomationElement edit in edits)
                {
                    if (ComposerMatches(edit, handoffText))
                        return new ComposerTarget(window, edit);
                }
            }
            catch (Exception error) when (IsAutomationFailure(error))
            {
                // Codex can replace its renderer while the deep link is opening; retry until timeout.
            }
        }
        return null;
    }

    private static IReadOnlyList<AutomationElement> FindCodexWindows()
    {
        var processIds = new HashSet<int>();
        var nativeHandles = new HashSet<int>();
        var windows = new List<AutomationElement>();
        foreach (var processName in CodexProcessNames)
        {
            foreach (var process in Process.GetProcessesByName(processName))
            {
                using (process)
                {
                    try
                    {
                        processIds.Add(process.Id);
                        if (process.MainWindowHandle == IntPtr.Zero) continue;
                        AddWindow(AutomationElement.FromHandle(process.MainWindowHandle), nativeHandles, windows);
                    }
                    catch (Exception error) when (IsAutomationFailure(error))
                    {
                        // A renderer process can exit while Codex is opening the new task.
                    }
                }
            }
        }

        if (processIds.Count == 0) return windows;
        try
        {
            var topLevelWindows = AutomationElement.RootElement.FindAll(
                TreeScope.Children,
                Condition.TrueCondition);
            foreach (AutomationElement window in topLevelWindows)
            {
                if (processIds.Contains(window.Current.ProcessId))
                    AddWindow(window, nativeHandles, windows);
            }
        }
        catch (Exception error) when (IsAutomationFailure(error))
        {
            // MainWindowHandle results above remain usable when root enumeration is unavailable.
        }
        return windows;
    }

    private static void AddWindow(
        AutomationElement window,
        ISet<int> nativeHandles,
        ICollection<AutomationElement> windows)
    {
        var handle = window.Current.NativeWindowHandle;
        if (handle != 0 && nativeHandles.Add(handle)) windows.Add(window);
    }

    private static bool TryInvokeSend(ComposerTarget target)
    {
        try
        {
            var composerBounds = target.Composer.Current.BoundingRectangle;
            var buttons = target.Window.FindAll(
                TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
            foreach (AutomationElement button in buttons)
            {
                if (!button.Current.IsEnabled || !SendButtonNames.Contains(button.Current.Name)) continue;
                var buttonBounds = button.Current.BoundingRectangle;
                if (!IsSendButtonNearComposer(composerBounds, buttonBounds)) continue;
                if (button.TryGetCurrentPattern(InvokePattern.Pattern, out var pattern)
                    && pattern is InvokePattern invokePattern)
                {
                    invokePattern.Invoke();
                    return true;
                }
            }
        }
        catch (Exception error) when (IsAutomationFailure(error))
        {
            return false;
        }
        return false;
    }

    private static bool IsSendButtonNearComposer(System.Windows.Rect composer, System.Windows.Rect button)
    {
        if (composer.IsEmpty || button.IsEmpty) return false;
        return button.Right >= composer.Right - 96
            && button.Left <= composer.Right + 32
            && button.Top >= composer.Top - 16
            && button.Top <= composer.Bottom + 64;
    }

    private static bool WaitForSubmission(
        AutomationElement composer,
        string handoffText,
        CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow + SubmissionTimeout;
        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                if (!ComposerMatches(composer, handoffText)) return true;
            }
            catch (Exception error) when (IsAutomationFailure(error))
            {
                return true;
            }
            WaitForRetry(SubmissionRetryDelay, cancellationToken);
        }
        return false;
    }

    private static void WaitForRetry(TimeSpan delay, CancellationToken cancellationToken)
    {
        if (cancellationToken.WaitHandle.WaitOne(delay))
            cancellationToken.ThrowIfCancellationRequested();
    }

    private static string? ReadValue(AutomationElement element) =>
        element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern)
            && pattern is ValuePattern valuePattern
            ? valuePattern.Current.Value
            : null;

    private static string? ReadText(AutomationElement element) =>
        element.TryGetCurrentPattern(TextPattern.Pattern, out var pattern)
            && pattern is TextPattern textPattern
            ? textPattern.DocumentRange.GetText(-1)
            : null;

    private static bool ComposerMatches(AutomationElement element, string handoffText) =>
        PromptMatches(ReadValue(element), handoffText)
            || PromptMatches(ReadText(element), handoffText);

    private static bool PromptMatches(string? actual, string expected) =>
        actual is not null
            && string.Equals(
                NormalizeAutomationText(actual),
                NormalizeAutomationText(expected),
                StringComparison.Ordinal);

    private static string NormalizeAutomationText(string value) =>
        value.Replace("\r\n", "\n", StringComparison.Ordinal)
            .Replace('\r', '\n')
            .TrimEnd('\n');

    private static bool IsAutomationFailure(Exception error) =>
        error is ElementNotAvailableException
            or COMException
            or InvalidOperationException
            or UnauthorizedAccessException;

    private sealed record ComposerTarget(AutomationElement Window, AutomationElement Composer);
}
