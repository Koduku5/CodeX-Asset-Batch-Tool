import { lstat } from 'node:fs/promises';

import { runWindowsNativeHandoff } from './windows-native-handoff.mjs';

const pathExists = (path) => lstat(path).then(() => true, (error) => {
  if (error?.code === 'ENOENT') return false;
  throw error;
});

const WINDOWS_EXACT_NAMESPACE_SOURCE = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class ExactSourceIdentityException : Exception {}
public sealed class ExactTargetParentIdentityException : Exception {}
public sealed class ExactNamespacePathException : Exception {}

public static class ExactNamespaceMove {
  [StructLayout(LayoutKind.Sequential)]
  private struct ByHandleFileInformation {
    public uint FileAttributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FileBasicInformation {
    public long CreationTime;
    public long LastAccessTime;
    public long LastWriteTime;
    public long ChangeTime;
    public uint FileAttributes;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFile(
    string name, uint access, uint share, IntPtr security,
    uint creation, uint flags, IntPtr template
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(
    SafeFileHandle handle, out ByHandleFileInformation information
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandleEx(
    SafeFileHandle handle, int informationClass,
    out FileBasicInformation information, uint size
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(
    SafeFileHandle handle, int informationClass, IntPtr information, uint size
  );

  [StructLayout(LayoutKind.Sequential)]
  private struct IoStatusBlock {
    public IntPtr Status;
    public UIntPtr Information;
  }

  [DllImport("ntdll.dll")]
  private static extern int NtSetInformationFile(
    SafeFileHandle handle,
    out IoStatusBlock status,
    IntPtr information,
    uint size,
    int informationClass
  );

  [DllImport("ntdll.dll")]
  private static extern uint RtlNtStatusToDosError(int status);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandle(
    SafeFileHandle handle, StringBuilder path, uint pathLength, uint flags
  );

  private const uint ReadAttributes = 0x00000080;
  private const uint ListDirectory = 0x00000001;
  private const uint Synchronize = 0x00100000;
  private const uint ShareRead = 0x00000001;
  private const uint ShareWrite = 0x00000002;
  private const uint ShareDelete = 0x00000004;
  private const uint OpenExisting = 3;
  private const uint BackupSemantics = 0x02000000;
  private const uint OpenReparsePoint = 0x00200000;
  private const uint ReparsePointAttribute = 0x00000400;

  private static string FinalPath(SafeFileHandle handle) {
    StringBuilder value = new StringBuilder(512);
    uint length = GetFinalPathNameByHandle(handle, value, (uint)value.Capacity, 0);
    if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
    if (length >= value.Capacity) {
      value = new StringBuilder((int)length + 1);
      length = GetFinalPathNameByHandle(handle, value, (uint)value.Capacity, 0);
      if (length == 0 || length >= value.Capacity) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }
    }
    string result = value.ToString();
    if (result.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) {
      return @"\\" + result.Substring(8);
    }
    return result.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase)
      ? result.Substring(4)
      : result;
  }

  private static SafeFileHandle OpenDirectory(string directory, bool openReparsePoint) {
    uint flags = BackupSemantics | (openReparsePoint ? OpenReparsePoint : 0);
    SafeFileHandle handle = CreateFile(
      directory, ReadAttributes | ListDirectory | Synchronize,
      ShareRead | ShareWrite,
      IntPtr.Zero, OpenExisting, flags, IntPtr.Zero
    );
    if (handle.IsInvalid) {
      int failure = Marshal.GetLastWin32Error();
      handle.Dispose();
      throw new Win32Exception(failure);
    }
    return handle;
  }

  private static void AssertNotReparsePoint(SafeFileHandle handle) {
    ByHandleFileInformation information;
    if (!GetFileInformationByHandle(handle, out information)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    if ((information.FileAttributes & ReparsePointAttribute) != 0) {
      throw new ExactNamespacePathException();
    }
  }

  private static void AssertHandleAtExpectedRootPath(
    SafeFileHandle handle,
    string root,
    string lexicalPath,
    SafeFileHandle rootHandle
  ) {
    if (String.IsNullOrWhiteSpace(root)) return;
    if (rootHandle == null || rootHandle.IsInvalid) {
      throw new ExactNamespacePathException();
    }
    string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
    string fullPath = Path.GetFullPath(lexicalPath).TrimEnd(Path.DirectorySeparatorChar);
    string prefix = fullRoot + Path.DirectorySeparatorChar;
    bool isRoot = String.Equals(fullPath, fullRoot, StringComparison.OrdinalIgnoreCase);
    if (!isRoot && !fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
      throw new ExactNamespacePathException();
    }
    string relative = isRoot ? String.Empty : fullPath.Substring(prefix.Length);
    string expected = isRoot ? FinalPath(rootHandle) : Path.Combine(FinalPath(rootHandle), relative);
    if (!String.Equals(
      Path.GetFullPath(FinalPath(handle)).TrimEnd(Path.DirectorySeparatorChar),
      Path.GetFullPath(expected).TrimEnd(Path.DirectorySeparatorChar),
      StringComparison.OrdinalIgnoreCase
    )) {
      throw new ExactNamespacePathException();
    }
  }

  private static void AssertIdentity(
    SafeFileHandle handle,
    bool directory,
    ulong expectedDevice,
    ulong expectedInode,
    ulong expectedSize,
    double expectedLastWriteMs,
    double expectedChangeMs
  ) {
    ByHandleFileInformation file;
    if (!GetFileInformationByHandle(handle, out file)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    FileBasicInformation basic;
    if (!GetFileInformationByHandleEx(
      handle, 0, out basic, (uint)Marshal.SizeOf(typeof(FileBasicInformation))
    )) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    ulong inode = ((ulong)file.FileIndexHigh << 32) | file.FileIndexLow;
    ulong size = ((ulong)file.FileSizeHigh << 32) | file.FileSizeLow;
    const long UnixEpochFileTime = 116444736000000000L;
    double lastWriteMs = (basic.LastWriteTime - UnixEpochFileTime) / 10000.0;
    double changeMs = (basic.ChangeTime - UnixEpochFileTime) / 10000.0;
    const double FileTimeToleranceMs = 0.0005;
    // CreationTime is deliberately excluded: Windows name tunneling may
    // rewrite it during a proven handle-bound rename. Volume/file id, size,
    // last-write time, and change time remain stable ownership evidence.
    if ((ulong)file.VolumeSerialNumber != expectedDevice
      || inode != expectedInode
      || (!directory && size != expectedSize)
      || (!directory && Math.Abs(lastWriteMs - expectedLastWriteMs) > FileTimeToleranceMs)
      || (!directory && Math.Abs(changeMs - expectedChangeMs) > FileTimeToleranceMs)) {
      throw new ExactSourceIdentityException();
    }
  }

  private static double UnixMilliseconds(long fileTime) {
    const long UnixEpochFileTime = 116444736000000000L;
    return ((double)((fileTime - UnixEpochFileTime) * 100L)) / 1000000.0;
  }

  private static string Identity(SafeFileHandle handle) {
    ByHandleFileInformation file;
    if (!GetFileInformationByHandle(handle, out file)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    FileBasicInformation basic;
    if (!GetFileInformationByHandleEx(
      handle, 0, out basic, (uint)Marshal.SizeOf(typeof(FileBasicInformation))
    )) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    ulong inode = ((ulong)file.FileIndexHigh << 32) | file.FileIndexLow;
    ulong size = ((ulong)file.FileSizeHigh << 32) | file.FileSizeLow;
    return String.Join("|", new string[] {
      ((ulong)file.VolumeSerialNumber).ToString(),
      inode.ToString(),
      size.ToString(),
      UnixMilliseconds(basic.CreationTime).ToString("R", System.Globalization.CultureInfo.InvariantCulture),
      UnixMilliseconds(basic.ChangeTime).ToString("R", System.Globalization.CultureInfo.InvariantCulture),
      UnixMilliseconds(basic.LastWriteTime).ToString("R", System.Globalization.CultureInfo.InvariantCulture)
    });
  }

  private static void CompleteIdentityHandoff(SafeFileHandle handle) {
    Console.Out.WriteLine("KA_IDENTITY|" + Identity(handle));
    Console.Out.Flush();
    Console.In.ReadLine();
  }

  private static void AssertTargetParentIdentity(
    SafeFileHandle handle,
    bool hasExpectedIdentity,
    ulong expectedDevice,
    ulong expectedInode
  ) {
    if (!hasExpectedIdentity) return;
    ByHandleFileInformation file;
    if (!GetFileInformationByHandle(handle, out file)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    ulong inode = ((ulong)file.FileIndexHigh << 32) | file.FileIndexLow;
    if ((ulong)file.VolumeSerialNumber != expectedDevice || inode != expectedInode) {
      throw new ExactTargetParentIdentityException();
    }
  }

  public static void Move(
    string source,
    string target,
    string root,
    bool directory,
    ulong expectedDevice,
    ulong expectedInode,
    ulong expectedSize,
    double expectedLastWriteMs,
    double expectedChangeMs,
    bool hasExpectedTargetParentIdentity,
    ulong expectedTargetParentDevice,
    ulong expectedTargetParentInode
  ) {
    const uint DeleteAccess = 0x00010000;
    using (SafeFileHandle rootHandle = String.IsNullOrWhiteSpace(root)
      ? null
      : OpenDirectory(Path.GetFullPath(root), true)) {
      if (rootHandle != null) AssertNotReparsePoint(rootHandle);
      // Keep reads available while this handle is open, but deny new writes and
      // namespace mutations between AssertIdentity and the handle-bound rename.
      using (SafeFileHandle handle = CreateFile(
        source, DeleteAccess | ReadAttributes, ShareRead, IntPtr.Zero,
        OpenExisting, directory ? BackupSemantics : 0, IntPtr.Zero
      )) {
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        AssertIdentity(
          handle, directory, expectedDevice, expectedInode, expectedSize,
          expectedLastWriteMs, expectedChangeMs
        );
        AssertHandleAtExpectedRootPath(handle, root, source, rootHandle);
        string targetParent = Path.GetDirectoryName(Path.GetFullPath(target));
        string targetName = Path.GetFileName(target);
        using (SafeFileHandle parentHandle = OpenDirectory(targetParent, false)) {
          AssertNotReparsePoint(parentHandle);
          AssertHandleAtExpectedRootPath(parentHandle, root, targetParent, rootHandle);
          AssertTargetParentIdentity(
            parentHandle,
            hasExpectedTargetParentIdentity,
            expectedTargetParentDevice,
            expectedTargetParentInode
          );
          byte[] name = Encoding.Unicode.GetBytes(targetName);
          int rootOffset = IntPtr.Size;
          int lengthOffset = rootOffset + IntPtr.Size;
          int nameOffset = lengthOffset + sizeof(uint);
          int bufferSize = nameOffset + name.Length + sizeof(char);
          IntPtr buffer = Marshal.AllocHGlobal(bufferSize);
          try {
            for (int index = 0; index < bufferSize; index += 1) Marshal.WriteByte(buffer, index, 0);
            Marshal.WriteIntPtr(buffer, rootOffset, parentHandle.DangerousGetHandle());
            Marshal.WriteInt32(buffer, lengthOffset, name.Length);
            Marshal.Copy(name, 0, IntPtr.Add(buffer, nameOffset), name.Length);
            IoStatusBlock status;
            int result = NtSetInformationFile(
              handle, out status, buffer, (uint)bufferSize, 10
            );
            if (result < 0) {
              throw new Win32Exception((int)RtlNtStatusToDosError(result));
            }
          } finally {
            Marshal.FreeHGlobal(buffer);
          }
          CompleteIdentityHandoff(handle);
        }
      }
    }
  }

  public static void Delete(
    string source,
    string root,
    bool directory,
    ulong expectedDevice,
    ulong expectedInode,
    ulong expectedSize,
    double expectedLastWriteMs,
    double expectedChangeMs
  ) {
    const uint DeleteAccess = 0x00010000;
    using (SafeFileHandle rootHandle = String.IsNullOrWhiteSpace(root)
      ? null
      : OpenDirectory(Path.GetFullPath(root), true)) {
      if (rootHandle != null) AssertNotReparsePoint(rootHandle);
      // The identity assertion and disposition update are one ownership window:
      // no writer or competing delete handle may enter between them.
      using (SafeFileHandle handle = CreateFile(
        source, DeleteAccess | ReadAttributes, ShareRead, IntPtr.Zero,
        OpenExisting, directory ? BackupSemantics : 0, IntPtr.Zero
      )) {
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        AssertIdentity(
          handle, directory, expectedDevice, expectedInode, expectedSize,
          expectedLastWriteMs, expectedChangeMs
        );
        AssertHandleAtExpectedRootPath(handle, root, source, rootHandle);
        // A watcher may keep a delete-sharing directory handle open indefinitely.
        // Legacy disposition leaves an inaccessible, delete-pending name until that
        // observer closes. Retire the verified directory name when OUR handle closes.
        // Keep ordinary file deletion semantics, access rights and identity checks.
        uint dispositionSize = directory ? 4u : 1u;
        IntPtr disposition = Marshal.AllocHGlobal((int)dispositionSize);
        try {
          if (directory) Marshal.WriteInt32(disposition, 0, 0x1 | 0x2); // DELETE | POSIX_SEMANTICS
          else Marshal.WriteByte(disposition, 0, 1);
          if (!SetFileInformationByHandle(handle, directory ? 21 : 4, disposition, dispositionSize)) {
            // No legacy fallback: it could report success with the directory still
            // present and inaccessible. Unsupported filesystems must fail safely.
            throw new Win32Exception(Marshal.GetLastWin32Error());
          }
        } finally {
          Marshal.FreeHGlobal(disposition);
        }
      }
    }
  }
}
`;

const WINDOWS_EXACT_NAMESPACE_SCRIPT = String.raw`
Add-Type -TypeDefinition $env:KA_EXACT_NAMESPACE_SOURCE_CODE | Out-Null
try {
  if ($env:KA_EXACT_NAMESPACE_ACTION.StartsWith('delete')) {
    [ExactNamespaceMove]::Delete(
      $env:KA_EXACT_NAMESPACE_SOURCE,
      $env:KA_EXACT_NAMESPACE_ROOT,
      ($env:KA_EXACT_NAMESPACE_ACTION -eq 'delete-directory'),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_DEVICE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_INODE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_SIZE),
      [Double]::Parse($env:KA_EXACT_NAMESPACE_MTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
      [Double]::Parse($env:KA_EXACT_NAMESPACE_CTIME_MS, [Globalization.CultureInfo]::InvariantCulture)
    )
  } else {
    [ExactNamespaceMove]::Move(
      $env:KA_EXACT_NAMESPACE_SOURCE,
      $env:KA_EXACT_NAMESPACE_TARGET,
      $env:KA_EXACT_NAMESPACE_ROOT,
      ($env:KA_EXACT_NAMESPACE_ACTION -eq 'move-directory'),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_DEVICE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_INODE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_SIZE),
      [Double]::Parse($env:KA_EXACT_NAMESPACE_MTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
      [Double]::Parse($env:KA_EXACT_NAMESPACE_CTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
      ($env:KA_EXACT_NAMESPACE_HAS_TARGET_PARENT_IDENTITY -eq '1'),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_TARGET_PARENT_DEVICE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_TARGET_PARENT_INODE)
    )
  }
  exit 0
} catch {
  $failure = $_.Exception
  while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
  if ($failure.GetType().Name -eq 'ExactSourceIdentityException') { exit 18 }
  if ($failure.GetType().Name -eq 'ExactTargetParentIdentityException') { exit 24 }
  if ($failure.GetType().Name -eq 'ExactNamespacePathException') { exit 23 }
  if ($failure -is [System.ComponentModel.Win32Exception]) {
    if ($env:KA_EXACT_NAMESPACE_ACTION -eq 'delete-directory' -and ($failure.NativeErrorCode -eq 1 -or $failure.NativeErrorCode -eq 50 -or $failure.NativeErrorCode -eq 87 -or $failure.NativeErrorCode -eq 120)) { exit 25 }
    if ($failure.NativeErrorCode -eq 80 -or $failure.NativeErrorCode -eq 183) { exit 17 }
    if ($failure.NativeErrorCode -eq 2 -or $failure.NativeErrorCode -eq 3) { exit 19 }
    if ($failure.NativeErrorCode -eq 32 -or $failure.NativeErrorCode -eq 33) { exit 22 }
    if ($failure.NativeErrorCode -eq 5) { exit 13 }
  }
  exit 20
}
`;

const runWindowsExactFileOperation = async ({
  action,
  source,
  target = '',
  root = '',
  expectedIdentity,
  expectedTargetParentIdentity = null,
}) => {
  if (!expectedIdentity) throw new TypeError('Windows exact move requires an expected source identity');
  const exactInode = expectedIdentity.inoExact
    ?? (Number.isSafeInteger(expectedIdentity.ino) ? String(expectedIdentity.ino) : null);
  if (exactInode === null) {
    const error = new Error('Windows exact move requires a lossless source file id');
    error.code = 'ESOURCEIDENTITYUNSAFE';
    throw error;
  }
  if (!Number.isFinite(expectedIdentity.size)
    || !Number.isFinite(expectedIdentity.mtimeMs)
    || !Number.isFinite(expectedIdentity.ctimeMs)) {
    throw new TypeError('Windows exact namespace mutation requires size and write-time identity');
  }
  const targetParentInode = expectedTargetParentIdentity?.inoExact
    ?? (Number.isSafeInteger(expectedTargetParentIdentity?.ino)
      ? String(expectedTargetParentIdentity.ino)
      : null);
  if (expectedTargetParentIdentity !== null && targetParentInode === null) {
    const error = new Error('Windows exact move requires a lossless target-parent file id');
    error.code = 'ETARGETIDENTITYUNSAFE';
    throw error;
  }
  const encoded = Buffer.from(WINDOWS_EXACT_NAMESPACE_SCRIPT, 'utf16le').toString('base64');
  const result = await runWindowsNativeHandoff({
    encodedCommand: encoded,
    expectsIdentity: action.startsWith('move'),
    env: {
      ...process.env,
      KA_EXACT_NAMESPACE_SOURCE: source,
      KA_EXACT_NAMESPACE_TARGET: target,
      KA_EXACT_NAMESPACE_ROOT: root,
      KA_EXACT_NAMESPACE_ACTION: action,
      KA_EXACT_NAMESPACE_SOURCE_CODE: WINDOWS_EXACT_NAMESPACE_SOURCE,
      KA_EXACT_NAMESPACE_DEVICE: expectedIdentity.devExact ?? String(expectedIdentity.dev),
      KA_EXACT_NAMESPACE_INODE: exactInode,
      KA_EXACT_NAMESPACE_SIZE: expectedIdentity.sizeExact ?? String(expectedIdentity.size),
      KA_EXACT_NAMESPACE_MTIME_MS: String(expectedIdentity.mtimeMs),
      KA_EXACT_NAMESPACE_CTIME_MS: String(expectedIdentity.ctimeMs),
      KA_EXACT_NAMESPACE_HAS_TARGET_PARENT_IDENTITY: expectedTargetParentIdentity === null ? '0' : '1',
      KA_EXACT_NAMESPACE_TARGET_PARENT_DEVICE: expectedTargetParentIdentity?.devExact
        ?? String(expectedTargetParentIdentity?.dev ?? 0),
      KA_EXACT_NAMESPACE_TARGET_PARENT_INODE: targetParentInode ?? '0'
    }
  });
  const { exitCode } = result;
  if (exitCode === 0 && action.startsWith('move') && result.identity === null) {
    const error = new Error('Windows exact move did not return its handle identity');
    error.code = 'EIO';
    throw error;
  }
  if (exitCode === 0) return result.identity;
  const error = new Error(action.startsWith('delete')
    ? 'Windows 精确文件删除失败'
    : 'Windows 无覆盖文件移动失败');
  if (exitCode === 17 || (action.startsWith('move') && await pathExists(target))) error.code = 'EEXIST';
  else if (exitCode === 18) error.code = 'ESOURCECHANGED';
  else if (exitCode === 19 || !await pathExists(source)) error.code = 'ENOENT';
  else if (exitCode === 22) error.code = 'EBUSY';
  else if (exitCode === 23) error.code = 'ESAFEPATH';
  else if (exitCode === 24) error.code = 'ETARGETCHANGED';
  else if (exitCode === 25) error.code = 'ENOTSUP';
  else if (exitCode === 13) error.code = 'EACCES';
  else error.code = 'EBUSY';
  throw error;
};

export const moveWithWindowsFileApi = async (
  source,
  target,
  expectedIdentity,
  root = '',
  directory = false,
  expectedTargetParentIdentity = null,
) => (
  runWindowsExactFileOperation({
    action: directory ? 'move-directory' : 'move',
    source,
    target,
    root,
    expectedIdentity,
    expectedTargetParentIdentity,
  })
);

export const unlinkWithWindowsFileApi = async (
  source,
  expectedIdentity,
  root = '',
  directory = false
) => (
  runWindowsExactFileOperation({
    action: directory ? 'delete-directory' : 'delete',
    source,
    root,
    expectedIdentity
  })
);
