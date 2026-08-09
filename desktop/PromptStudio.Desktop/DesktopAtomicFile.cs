using System.IO;
using System.Text;

namespace KA.PromptStudio.Desktop;

internal static class DesktopAtomicFile
{
    public static async Task WriteTextAsync(
        string targetPath,
        string content,
        Encoding encoding,
        CancellationToken cancellationToken)
    {
        var fullTargetPath = Path.GetFullPath(targetPath);
        var parentPath = Path.GetDirectoryName(fullTargetPath)
            ?? throw new InvalidOperationException("导出文件缺少有效的父目录。");
        if (!Directory.Exists(parentPath))
            throw new DirectoryNotFoundException($"导出目录不存在：{parentPath}");

        var tempPath = Path.Combine(
            parentPath,
            $".{Path.GetFileName(fullTargetPath)}.{Environment.ProcessId}.{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var stream = new FileStream(tempPath, new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
                BufferSize = 64 * 1024,
                Options = FileOptions.Asynchronous | FileOptions.WriteThrough
            }))
            {
                await using var writer = new StreamWriter(
                    stream,
                    encoding,
                    bufferSize: 64 * 1024,
                    leaveOpen: true);
                await writer.WriteAsync(content.AsMemory(), cancellationToken).ConfigureAwait(false);
                await writer.FlushAsync(cancellationToken).ConfigureAwait(false);
                stream.Flush(flushToDisk: true);
            }
            cancellationToken.ThrowIfCancellationRequested();
            File.Move(tempPath, fullTargetPath, overwrite: true);
        }
        finally
        {
            File.Delete(tempPath);
        }
    }
}
