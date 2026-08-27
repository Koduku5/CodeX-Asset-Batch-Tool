using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace KA.PromptStudio.Desktop;

internal static class CodexDesktopProcessEvidence
{
    private const int MaximumParentDepth = 12;
    private const int MaximumProcessSnapshots = 4096;

    public static IReadOnlyCollection<string> FindProvenRunningCliPaths()
    {
        if (!OperatingSystem.IsWindows()) return [];
        var snapshots = NativeMethods.ReadProcessSnapshots();
        return FindProvenRunningCliPaths(snapshots, ResolveWindowsAppsRoot());
    }

    internal static IReadOnlyCollection<string> FindProvenRunningCliPaths(
        IReadOnlyCollection<CodexDesktopProcessSnapshot> snapshots,
        string windowsAppsRoot)
    {
        var byId = snapshots
            .Where(snapshot => snapshot.ProcessId > 0)
            .GroupBy(snapshot => snapshot.ProcessId)
            .ToDictionary(group => group.Key, group => group.First());
        var proven = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var candidate in snapshots)
        {
            if (!string.Equals(Path.GetFileName(candidate.ExecutablePath), "codex.exe", StringComparison.OrdinalIgnoreCase))
                continue;
            var visited = new HashSet<int> { candidate.ProcessId };
            var parentId = candidate.ParentProcessId;
            for (var depth = 0; depth < MaximumParentDepth && parentId > 0 && visited.Add(parentId); depth += 1)
            {
                if (!byId.TryGetValue(parentId, out var parent)) break;
                if (IsOfficialDesktopExecutable(parent.ExecutablePath, windowsAppsRoot))
                {
                    proven.Add(candidate.ExecutablePath);
                    break;
                }
                parentId = parent.ParentProcessId;
            }
        }
        return proven;
    }

    private static string ResolveWindowsAppsRoot()
    {
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        return Path.Combine(programFiles, "WindowsApps");
    }

    private static bool IsOfficialDesktopExecutable(string path, string windowsAppsRoot)
    {
        try
        {
            var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(windowsAppsRoot));
            var full = Path.GetFullPath(path);
            if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return false;
            var relative = Path.GetRelativePath(root, full);
            var segments = relative.Split(
                [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                StringSplitOptions.RemoveEmptyEntries);
            return segments.Length >= 3
                && segments[0].StartsWith("OpenAI.Codex_", StringComparison.OrdinalIgnoreCase)
                && string.Equals(segments[1], "app", StringComparison.OrdinalIgnoreCase)
                && (string.Equals(segments[^1], "ChatGPT.exe", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(segments[^1], "Codex.exe", StringComparison.OrdinalIgnoreCase));
        }
        catch (Exception error) when (error is ArgumentException or IOException or NotSupportedException)
        {
            return false;
        }
    }

    private static class NativeMethods
    {
        private const uint SnapshotProcesses = 0x00000002;
        private const uint QueryLimitedInformation = 0x1000;

        public static IReadOnlyCollection<CodexDesktopProcessSnapshot> ReadProcessSnapshots()
        {
            var result = new List<CodexDesktopProcessSnapshot>();
            using var snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
            if (snapshot.IsInvalid) return result;
            var entry = new ProcessEntry32 { Size = (uint)Marshal.SizeOf<ProcessEntry32>() };
            if (!Process32First(snapshot, ref entry)) return result;
            do
            {
                if (result.Count >= MaximumProcessSnapshots) break;
                var executablePath = QueryExecutablePath(entry.ProcessId);
                if (!string.IsNullOrWhiteSpace(executablePath))
                {
                    result.Add(new CodexDesktopProcessSnapshot(
                        checked((int)entry.ProcessId),
                        checked((int)entry.ParentProcessId),
                        executablePath));
                }
                entry.Size = (uint)Marshal.SizeOf<ProcessEntry32>();
            }
            while (Process32Next(snapshot, ref entry));
            return result;
        }

        private static string? QueryExecutablePath(uint processId)
        {
            using var process = OpenProcess(QueryLimitedInformation, false, processId);
            if (process.IsInvalid) return null;
            var capacity = 32768;
            var buffer = new StringBuilder(capacity);
            return QueryFullProcessImageName(process, 0, buffer, ref capacity)
                ? buffer.ToString()
                : null;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry32
        {
            public uint Size;
            public uint Usage;
            public uint ProcessId;
            public IntPtr DefaultHeapId;
            public uint ModuleId;
            public uint Threads;
            public uint ParentProcessId;
            public int BasePriority;
            public uint Flags;

            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string ExecutableFile;
        }

        private sealed class SafeSnapshotHandle : SafeHandleZeroOrMinusOneIsInvalid
        {
            private SafeSnapshotHandle() : base(true) { }
            protected override bool ReleaseHandle() => CloseHandle(handle);
        }

        private sealed class SafeProcessHandle : SafeHandleZeroOrMinusOneIsInvalid
        {
            private SafeProcessHandle() : base(true) { }
            protected override bool ReleaseHandle() => CloseHandle(handle);
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeSnapshotHandle CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool Process32First(SafeSnapshotHandle snapshot, ref ProcessEntry32 entry);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool Process32Next(SafeSnapshotHandle snapshot, ref ProcessEntry32 entry);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeProcessHandle OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool QueryFullProcessImageName(
            SafeProcessHandle process,
            uint flags,
            StringBuilder executableName,
            ref int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr handle);
    }
}

internal sealed record CodexDesktopProcessSnapshot(
    int ProcessId,
    int ParentProcessId,
    string ExecutablePath);
