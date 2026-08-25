using System.Windows;

namespace KA.PromptStudio.Desktop;

internal static class GalleryManualHandoff
{
    internal static async Task CopyAsync(string handoffText)
    {
        if (Application.Current?.Dispatcher is null)
            throw new InvalidOperationException("桌面调度器不可用，无法保存图库任务手动交接内容。");
        await Application.Current.Dispatcher.InvokeAsync(() =>
            Clipboard.SetText(handoffText, TextDataFormat.UnicodeText));
    }
}
