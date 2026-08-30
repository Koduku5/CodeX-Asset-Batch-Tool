import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';

const pathExists = (path) => lstat(path).then(() => true, (error) => {
  if (error?.code === 'ENOENT') return false;
  throw error;
});

const WINDOWS_EXACT_NAMESPACE_SCRIPT = String.raw`
$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public sealed class ExactSourceIdentityException : Exception {}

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

  private static void AssertIdentity(
    SafeFileHandle handle,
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
      || size != expectedSize
      || Math.Abs(lastWriteMs - expectedLastWriteMs) > FileTimeToleranceMs
      || Math.Abs(changeMs - expectedChangeMs) > FileTimeToleranceMs) {
      throw new ExactSourceIdentityException();
    }
  }

  public static void Move(
    string source,
    string target,
    ulong expectedDevice,
    ulong expectedInode,
    ulong expectedSize,
    double expectedLastWriteMs,
    double expectedChangeMs
  ) {
    const uint DeleteAccess = 0x00010000;
    const uint ReadAttributes = 0x00000080;
    // Keep reads available while this handle is open, but deny new writes and
    // namespace mutations between AssertIdentity and the handle-bound rename.
    const uint ShareRead = 0x00000001;
    const uint OpenExisting = 3;
    using (SafeFileHandle handle = CreateFile(
      source, DeleteAccess | ReadAttributes, ShareRead, IntPtr.Zero,
      OpenExisting, 0, IntPtr.Zero
    )) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      AssertIdentity(
        handle, expectedDevice, expectedInode, expectedSize,
        expectedLastWriteMs, expectedChangeMs
      );
      byte[] name = System.Text.Encoding.Unicode.GetBytes(target);
      int rootOffset = IntPtr.Size;
      int lengthOffset = rootOffset + IntPtr.Size;
      int nameOffset = lengthOffset + sizeof(uint);
      int bufferSize = nameOffset + name.Length + sizeof(char);
      IntPtr buffer = Marshal.AllocHGlobal(bufferSize);
      try {
        for (int index = 0; index < bufferSize; index += 1) Marshal.WriteByte(buffer, index, 0);
        Marshal.WriteIntPtr(buffer, rootOffset, IntPtr.Zero);
        Marshal.WriteInt32(buffer, lengthOffset, name.Length);
        Marshal.Copy(name, 0, IntPtr.Add(buffer, nameOffset), name.Length);
        if (!SetFileInformationByHandle(handle, 3, buffer, (uint)bufferSize)) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }
      } finally {
        Marshal.FreeHGlobal(buffer);
      }
    }
  }

  public static void Delete(
    string source,
    ulong expectedDevice,
    ulong expectedInode,
    ulong expectedSize,
    double expectedLastWriteMs,
    double expectedChangeMs
  ) {
    const uint DeleteAccess = 0x00010000;
    const uint ReadAttributes = 0x00000080;
    // The identity assertion and disposition update are one ownership window:
    // no writer or competing delete handle may enter between them.
    const uint ShareRead = 0x00000001;
    const uint OpenExisting = 3;
    using (SafeFileHandle handle = CreateFile(
      source, DeleteAccess | ReadAttributes, ShareRead, IntPtr.Zero,
      OpenExisting, 0, IntPtr.Zero
    )) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      AssertIdentity(
        handle, expectedDevice, expectedInode, expectedSize,
        expectedLastWriteMs, expectedChangeMs
      );
      IntPtr disposition = Marshal.AllocHGlobal(1);
      try {
        Marshal.WriteByte(disposition, 0, 1);
        if (!SetFileInformationByHandle(handle, 4, disposition, 1)) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }
      } finally {
        Marshal.FreeHGlobal(disposition);
      }
    }
  }
}
'@
Add-Type -TypeDefinition $source | Out-Null
try {
  if ($env:KA_EXACT_NAMESPACE_ACTION -eq 'delete') {
    [ExactNamespaceMove]::Delete(
      $env:KA_EXACT_NAMESPACE_SOURCE,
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
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_DEVICE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_INODE),
      [UInt64]::Parse($env:KA_EXACT_NAMESPACE_SIZE),
      [Double]::Parse($env:KA_EXACT_NAMESPACE_MTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
      [Double]::Parse($env:KA_EXACT_NAMESPACE_CTIME_MS, [Globalization.CultureInfo]::InvariantCulture)
    )
  }
  exit 0
} catch {
  $failure = $_.Exception
  while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
  if ($failure.GetType().Name -eq 'ExactSourceIdentityException') { exit 18 }
  if ($failure -is [System.ComponentModel.Win32Exception]) {
    if ($failure.NativeErrorCode -eq 80 -or $failure.NativeErrorCode -eq 183) { exit 17 }
    if ($failure.NativeErrorCode -eq 2 -or $failure.NativeErrorCode -eq 3) { exit 19 }
    if ($failure.NativeErrorCode -eq 32 -or $failure.NativeErrorCode -eq 33) { exit 22 }
    if ($failure.NativeErrorCode -eq 5) { exit 13 }
  }
  exit 20
}
`;

const runWindowsExactFileOperation = async ({ action, source, target = '', expectedIdentity }) => {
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
  const encoded = Buffer.from(WINDOWS_EXACT_NAMESPACE_SCRIPT, 'utf16le').toString('base64');
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded
    ], {
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        KA_EXACT_NAMESPACE_SOURCE: source,
        KA_EXACT_NAMESPACE_TARGET: target,
        KA_EXACT_NAMESPACE_ACTION: action,
        KA_EXACT_NAMESPACE_DEVICE: expectedIdentity.devExact ?? String(expectedIdentity.dev),
        KA_EXACT_NAMESPACE_INODE: exactInode,
        KA_EXACT_NAMESPACE_SIZE: expectedIdentity.sizeExact ?? String(expectedIdentity.size),
        KA_EXACT_NAMESPACE_MTIME_MS: String(expectedIdentity.mtimeMs),
        KA_EXACT_NAMESPACE_CTIME_MS: String(expectedIdentity.ctimeMs)
      }
    });
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (exitCode === 0) return;
  const error = new Error(action === 'delete'
    ? 'Windows 精确文件删除失败'
    : 'Windows 无覆盖文件移动失败');
  if (exitCode === 17 || (action === 'move' && await pathExists(target))) error.code = 'EEXIST';
  else if (exitCode === 18) error.code = 'ESOURCECHANGED';
  else if (exitCode === 19 || !await pathExists(source)) error.code = 'ENOENT';
  else if (exitCode === 22) error.code = 'EBUSY';
  else if (exitCode === 13) error.code = 'EACCES';
  else error.code = 'EBUSY';
  throw error;
};

export const moveWithWindowsFileApi = async (source, target, expectedIdentity) => (
  runWindowsExactFileOperation({ action: 'move', source, target, expectedIdentity })
);

export const unlinkWithWindowsFileApi = async (source, expectedIdentity) => (
  runWindowsExactFileOperation({ action: 'delete', source, expectedIdentity })
);
