using System.Windows;

namespace KA.PromptStudio.Desktop;

internal static class Program
{
    private const string SingleInstanceMutexName = @"Local\KA.PromptStudio.Desktop.SingleInstance.v1";

    [STAThread]
    private static void Main(string[] args)
    {
        if (CodexVersionProbeHost.IsInvocation(args))
        {
            Environment.ExitCode = CodexVersionProbeHost.RunAsync().GetAwaiter().GetResult();
            return;
        }

        using var singleInstance = new Mutex(
            initiallyOwned: true,
            name: SingleInstanceMutexName,
            createdNew: out var createdNew);
        if (!createdNew)
        {
            MessageBox.Show(
                "KA Asset Batch 已在运行。",
                "KA Asset Batch",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            return;
        }

        try
        {
            var application = new Application
            {
                ShutdownMode = ShutdownMode.OnMainWindowClose
            };
            application.Run(new MainWindow());
        }
        finally
        {
            singleInstance.ReleaseMutex();
        }
    }
}
