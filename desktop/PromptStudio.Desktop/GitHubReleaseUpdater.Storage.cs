using System.IO;

namespace KA.PromptStudio.Desktop;

internal sealed partial class GitHubReleaseUpdater
{
    private void ClearStaleUpdateCacheBestEffort()
    {
        try
        {
            ClearStaleUpdateCache();
        }
        catch (Exception error) when (IsUpdateCacheStorageFailure(error))
        {
            // Startup cleanup is local-only housekeeping and must never block launch.
        }
    }

    /// <summary>
    /// Removes only updater-owned files from the cache root. The cleanup is
    /// deliberately top-level and fails closed on reparse points so it cannot
    /// traverse into an attacker-controlled directory tree.
    /// </summary>
    private void ClearStaleUpdateCache()
    {
        var directory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(_updatesDirectory));
        if (File.Exists(directory))
            throw new IOException("Update cache root must be a directory.");
        if (!Directory.Exists(directory)) return;

        EnsureRegularCacheEntry(directory, expectDirectory: true);
        foreach (var entry in Directory.EnumerateFileSystemEntries(
                     directory,
                     $"{InstallerNamePrefix}*",
                     SearchOption.TopDirectoryOnly))
        {
            var fileName = Path.GetFileName(entry);
            if (!IsUpdaterCacheFileName(fileName)) continue;

            var resolved = Path.GetFullPath(entry);
            if (!string.Equals(
                    Path.GetDirectoryName(resolved),
                    directory,
                    StringComparison.OrdinalIgnoreCase))
            {
                throw new IOException("Update cache entry escaped its trusted directory.");
            }

            EnsureRegularCacheEntry(resolved, expectDirectory: false);
            File.Delete(resolved);
        }
    }

    private static bool IsUpdaterCacheFileName(string fileName) =>
        fileName.StartsWith(InstallerNamePrefix, StringComparison.Ordinal)
        && (fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith(".exe.partial", StringComparison.OrdinalIgnoreCase));

    private static void EnsureRegularCacheEntry(string path, bool expectDirectory)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Update cache paths cannot be reparse points.");
        var isDirectory = (attributes & FileAttributes.Directory) != 0;
        if (isDirectory != expectDirectory)
            throw new IOException(expectDirectory
                ? "Update cache root must be a directory."
                : "Update cache files must be regular files.");
    }

    private static bool IsUpdateCacheStorageFailure(Exception error) =>
        error is IOException or UnauthorizedAccessException or NotSupportedException;
}
