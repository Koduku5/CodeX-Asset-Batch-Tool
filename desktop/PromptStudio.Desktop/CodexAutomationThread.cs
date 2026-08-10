namespace KA.PromptStudio.Desktop;

internal static class CodexAutomationThread
{
    internal static Task<TResult> RunAsync<TResult>(
        Func<CancellationToken, TResult> operation,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(operation);

        var completion = new TaskCompletionSource<TResult>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() => Execute(operation, cancellationToken, completion))
        {
            IsBackground = true,
            Name = "Codex UI Automation"
        };

        try
        {
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }
        catch (Exception error)
        {
            completion.TrySetException(error);
        }

        return completion.Task;
    }

    private static void Execute<TResult>(
        Func<CancellationToken, TResult> operation,
        CancellationToken cancellationToken,
        TaskCompletionSource<TResult> completion)
    {
        try
        {
            completion.TrySetResult(operation(cancellationToken));
        }
        catch (OperationCanceledException error)
        {
            completion.TrySetCanceled(error.CancellationToken);
        }
        catch (Exception error)
        {
            completion.TrySetException(error);
        }
    }
}
