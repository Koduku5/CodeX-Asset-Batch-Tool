using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace KA.PromptStudio.Desktop;

internal sealed partial class GalleryDispatchReceiptOutbox
{
    private const int StoreVersion = 1;
    private const int MaxReceipts = 256;
    private const long MaxStoreBytes = 1024 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(false);
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly string _path;

    internal GalleryDispatchReceiptOutbox()
    {
        _path = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "KA Asset Batch",
            "state",
            "gallery-dispatch-receipts.v1.json");
    }

    internal async Task<IReadOnlyList<PendingGalleryDispatchReceipt>> ReadAsync(
        CancellationToken cancellationToken)
    {
        if (!File.Exists(_path)) return [];
        var file = new FileInfo(_path);
        if (file.Length is < 1 or > MaxStoreBytes)
            throw new InvalidDataException("图库派发回执 outbox 大小无效。");
        var json = await File.ReadAllTextAsync(_path, Utf8NoBom, cancellationToken)
            .ConfigureAwait(false);
        var store = JsonSerializer.Deserialize<ReceiptStore>(json, JsonOptions)
            ?? throw new InvalidDataException("图库派发回执 outbox 无效。");
        if (store.Version != StoreVersion
            || store.Receipts is null
            || store.Receipts.Count > MaxReceipts
            || store.Receipts.Any(receipt => !IsValid(receipt))
            || store.Receipts.Select(receipt => receipt.DispatchAttemptId).Distinct().Count()
                != store.Receipts.Count)
            throw new InvalidDataException("图库派发回执 outbox 结构无效。");
        return store.Receipts;
    }

    internal async Task AddAsync(
        PendingGalleryDispatchReceipt receipt,
        CancellationToken cancellationToken)
    {
        if (!IsValid(receipt)) throw new InvalidDataException("待登记图库派发回执无效。");
        var receipts = (await ReadAsync(cancellationToken).ConfigureAwait(false)).ToList();
        var existing = receipts.Find(item => item.DispatchAttemptId == receipt.DispatchAttemptId);
        if (existing == receipt) return;
        if (existing is not null) throw new InvalidDataException("图库派发回执 identity 冲突。");
        if (receipts.Count >= MaxReceipts)
            throw new InvalidOperationException("图库派发回执 outbox 已满。");
        receipts.Add(receipt);
        await WriteAsync(receipts, cancellationToken).ConfigureAwait(false);
    }

    internal async Task RemoveAsync(string dispatchAttemptId, CancellationToken cancellationToken)
    {
        var receipts = (await ReadAsync(cancellationToken).ConfigureAwait(false))
            .Where(receipt => receipt.DispatchAttemptId != dispatchAttemptId)
            .ToList();
        await WriteAsync(receipts, cancellationToken).ConfigureAwait(false);
    }

    private async Task WriteAsync(
        IReadOnlyList<PendingGalleryDispatchReceipt> receipts,
        CancellationToken cancellationToken)
    {
        var directory = Path.GetDirectoryName(_path)
            ?? throw new InvalidOperationException("图库派发回执 outbox 路径无效。");
        Directory.CreateDirectory(directory);
        var json = JsonSerializer.Serialize(new ReceiptStore(StoreVersion, receipts.ToList()), JsonOptions);
        await DesktopAtomicFile.WriteTextAsync(
            _path,
            $"{json}\n",
            Utf8NoBom,
            cancellationToken).ConfigureAwait(false);
    }

    private static bool IsValid(PendingGalleryDispatchReceipt receipt) =>
        ProjectIdPattern().IsMatch(receipt.ProjectId)
        && BatchIdPattern().IsMatch(receipt.BatchId)
        && DispatchAttemptIdPattern().IsMatch(receipt.DispatchAttemptId)
        && receipt.Lane is "gallery-revision" or "gallery-derivation"
        && receipt.DispatchMode is "codex-desktop-task"
            or "managed-controller-mailbox"
            or "clipboard-fallback";

    private sealed record ReceiptStore(int Version, List<PendingGalleryDispatchReceipt> Receipts);

    [GeneratedRegex("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex ProjectIdPattern();

    [GeneratedRegex("^rev-batch-[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex BatchIdPattern();

    [GeneratedRegex("^[a-f0-9]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex DispatchAttemptIdPattern();
}

internal sealed record PendingGalleryDispatchReceipt(
    string ProjectId,
    string BatchId,
    string Lane,
    string DispatchAttemptId,
    bool SessionDispatched,
    string DispatchMode);
