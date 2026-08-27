namespace KA.PromptStudio.Desktop;

internal sealed partial class MainWindow
{
    private static async Task<DesktopSidecar> StartSidecarAsync(
        DesktopPaths paths,
        CancellationToken cancellationToken)
    {
        var discovery = await CodexDesktopCliDiscovery.DiscoverAsync(cancellationToken).ConfigureAwait(false);
        return await DesktopSidecar.StartAsync(paths, discovery, cancellationToken).ConfigureAwait(false);
    }
}
