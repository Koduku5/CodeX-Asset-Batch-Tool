import { spawn } from "node:child_process";

const WINDOWS_PRIVATE_NAMESPACE_SOURCE = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class ExactParentIdentityException : Exception {}
public sealed class ExactPrivatePathException : Exception {}

public static class ExactPrivateNamespace {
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

  [StructLayout(LayoutKind.Sequential)]
  private struct UnicodeString {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct ObjectAttributes {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IoStatusBlock {
    public IntPtr Status;
    public UIntPtr Information;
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

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandle(
    SafeFileHandle handle, StringBuilder path, uint pathLength, uint flags
  );

  [DllImport("ntdll.dll")]
  private static extern int NtCreateFile(
    out SafeFileHandle fileHandle,
    uint desiredAccess,
    ref ObjectAttributes objectAttributes,
    out IoStatusBlock ioStatusBlock,
    IntPtr allocationSize,
    uint fileAttributes,
    uint shareAccess,
    uint createDisposition,
    uint createOptions,
    IntPtr eaBuffer,
    uint eaLength
  );

  [DllImport("ntdll.dll")]
  private static extern uint RtlNtStatusToDosError(int status);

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
  private const uint NormalFileAttribute = 0x00000080;
  private const uint ObjectCaseInsensitive = 0x00000040;
  private const uint FileCreate = 2;
  private const uint DirectoryFile = 0x00000001;
  private const uint SynchronousIoNonAlert = 0x00000020;
  private const uint NonDirectoryFile = 0x00000040;

  private static SafeFileHandle OpenDirectory(string directory) {
    SafeFileHandle handle = CreateFile(
      directory, ReadAttributes | ListDirectory | Synchronize,
      ShareRead | ShareWrite | ShareDelete,
      IntPtr.Zero, OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero
    );
    if (handle.IsInvalid) {
      int failure = Marshal.GetLastWin32Error();
      handle.Dispose();
      throw new Win32Exception(failure);
    }
    return handle;
  }

  private static ByHandleFileInformation FileInformation(SafeFileHandle handle) {
    ByHandleFileInformation information;
    if (!GetFileInformationByHandle(handle, out information)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    return information;
  }

  private static FileBasicInformation BasicInformation(SafeFileHandle handle) {
    FileBasicInformation information;
    if (!GetFileInformationByHandleEx(
      handle, 0, out information, (uint)Marshal.SizeOf(typeof(FileBasicInformation))
    )) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    return information;
  }

  private static void AssertNotReparsePoint(SafeFileHandle handle) {
    if ((FileInformation(handle).FileAttributes & ReparsePointAttribute) != 0) {
      throw new ExactPrivatePathException();
    }
  }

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

  private static void AssertHandleAtExpectedRootPath(
    SafeFileHandle handle,
    string root,
    string lexicalPath
  ) {
    string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
    string fullPath = Path.GetFullPath(lexicalPath).TrimEnd(Path.DirectorySeparatorChar);
    string prefix = fullRoot + Path.DirectorySeparatorChar;
    bool isRoot = String.Equals(fullPath, fullRoot, StringComparison.OrdinalIgnoreCase);
    if (!isRoot && !fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
      throw new ExactPrivatePathException();
    }
    using (SafeFileHandle rootHandle = OpenDirectory(fullRoot)) {
      AssertNotReparsePoint(rootHandle);
      string relative = isRoot ? String.Empty : fullPath.Substring(prefix.Length);
      string expected = isRoot ? FinalPath(rootHandle) : Path.Combine(FinalPath(rootHandle), relative);
      if (!String.Equals(
        Path.GetFullPath(FinalPath(handle)).TrimEnd(Path.DirectorySeparatorChar),
        Path.GetFullPath(expected).TrimEnd(Path.DirectorySeparatorChar),
        StringComparison.OrdinalIgnoreCase
      )) {
        throw new ExactPrivatePathException();
      }
    }
  }

  private static ulong FileId(ByHandleFileInformation information) {
    return ((ulong)information.FileIndexHigh << 32) | information.FileIndexLow;
  }

  private static void AssertParentIdentity(
    SafeFileHandle handle,
    bool hasExpectedIdentity,
    ulong expectedDevice,
    ulong expectedInode
  ) {
    if (!hasExpectedIdentity) return;
    ByHandleFileInformation information = FileInformation(handle);
    if ((ulong)information.VolumeSerialNumber != expectedDevice
      || FileId(information) != expectedInode) {
      throw new ExactParentIdentityException();
    }
  }

  private static double UnixMilliseconds(long fileTime) {
    const long UnixEpochFileTime = 116444736000000000L;
    // Match Node's bigint stat conversion: FILETIME -> integer nanoseconds,
    // then one floating-point division. Dividing FILETIME ticks directly can
    // round a few tenths of a microsecond differently and falsely change an
    // otherwise identical creator object.
    return ((double)((fileTime - UnixEpochFileTime) * 100L)) / 1000000.0;
  }

  private static string Identity(SafeFileHandle handle) {
    ByHandleFileInformation file = FileInformation(handle);
    FileBasicInformation basic = BasicInformation(handle);
    ulong size = ((ulong)file.FileSizeHigh << 32) | file.FileSizeLow;
    return String.Join("|", new string[] {
      ((ulong)file.VolumeSerialNumber).ToString(),
      FileId(file).ToString(),
      size.ToString(),
      UnixMilliseconds(basic.CreationTime).ToString("R", System.Globalization.CultureInfo.InvariantCulture),
      UnixMilliseconds(basic.ChangeTime).ToString("R", System.Globalization.CultureInfo.InvariantCulture),
      UnixMilliseconds(basic.LastWriteTime).ToString("R", System.Globalization.CultureInfo.InvariantCulture)
    });
  }

  public static string CreateChild(
    string parent,
    string childName,
    string root,
    bool directory,
    bool hasExpectedParentIdentity,
    ulong expectedParentDevice,
    ulong expectedParentInode
  ) {
    if (String.IsNullOrWhiteSpace(childName)
      || childName == "." || childName == ".."
      || childName.IndexOf(Path.DirectorySeparatorChar) >= 0
      || childName.IndexOf(Path.AltDirectorySeparatorChar) >= 0) {
      throw new ExactPrivatePathException();
    }
    using (SafeFileHandle parentHandle = OpenDirectory(parent)) {
      AssertNotReparsePoint(parentHandle);
      AssertHandleAtExpectedRootPath(parentHandle, root, parent);
      AssertParentIdentity(
        parentHandle,
        hasExpectedParentIdentity,
        expectedParentDevice,
        expectedParentInode
      );
      IntPtr nameBuffer = Marshal.StringToHGlobalUni(childName);
      IntPtr unicodePointer = IntPtr.Zero;
      try {
        UnicodeString unicode = new UnicodeString {
          Length = (ushort)(childName.Length * sizeof(char)),
          MaximumLength = (ushort)((childName.Length + 1) * sizeof(char)),
          Buffer = nameBuffer
        };
        unicodePointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
        Marshal.StructureToPtr(unicode, unicodePointer, false);
        ObjectAttributes attributes = new ObjectAttributes {
          Length = Marshal.SizeOf(typeof(ObjectAttributes)),
          RootDirectory = parentHandle.DangerousGetHandle(),
          ObjectName = unicodePointer,
          Attributes = ObjectCaseInsensitive,
          SecurityDescriptor = IntPtr.Zero,
          SecurityQualityOfService = IntPtr.Zero
        };
        IoStatusBlock statusBlock;
        SafeFileHandle childHandle;
        uint options = SynchronousIoNonAlert | (directory ? DirectoryFile : NonDirectoryFile);
        int status = NtCreateFile(
          out childHandle,
          ReadAttributes | Synchronize,
          ref attributes,
          out statusBlock,
          IntPtr.Zero,
          directory ? 0u : NormalFileAttribute,
          ShareRead | ShareWrite | ShareDelete,
          FileCreate,
          options,
          IntPtr.Zero,
          0
        );
        if (status < 0) {
          if (childHandle != null) childHandle.Dispose();
          throw new Win32Exception((int)RtlNtStatusToDosError(status));
        }
        using (childHandle) {
          AssertNotReparsePoint(childHandle);
          AssertHandleAtExpectedRootPath(
            childHandle,
            root,
            Path.Combine(parent, childName)
          );
          return Identity(childHandle);
        }
      } finally {
        if (unicodePointer != IntPtr.Zero) Marshal.FreeHGlobal(unicodePointer);
        Marshal.FreeHGlobal(nameBuffer);
      }
    }
  }
}
`;

const WINDOWS_PRIVATE_NAMESPACE_SCRIPT = String.raw`
Add-Type -TypeDefinition $env:KA_PRIVATE_NAMESPACE_SOURCE_CODE | Out-Null
try {
  $identity = [ExactPrivateNamespace]::CreateChild(
    $env:KA_PRIVATE_NAMESPACE_PARENT,
    $env:KA_PRIVATE_NAMESPACE_NAME,
    $env:KA_PRIVATE_NAMESPACE_ROOT,
    ($env:KA_PRIVATE_NAMESPACE_DIRECTORY -eq '1'),
    ($env:KA_PRIVATE_NAMESPACE_HAS_PARENT_IDENTITY -eq '1'),
    [UInt64]::Parse($env:KA_PRIVATE_NAMESPACE_PARENT_DEVICE),
    [UInt64]::Parse($env:KA_PRIVATE_NAMESPACE_PARENT_INODE)
  )
  [Console]::Out.Write($identity)
  exit 0
} catch {
  $failure = $_.Exception
  while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
  if ($failure.GetType().Name -eq 'ExactParentIdentityException') { exit 18 }
  if ($failure.GetType().Name -eq 'ExactPrivatePathException') { exit 23 }
  if ($failure -is [System.ComponentModel.Win32Exception]) {
    if ($failure.NativeErrorCode -eq 80 -or $failure.NativeErrorCode -eq 183) { exit 17 }
    if ($failure.NativeErrorCode -eq 2 -or $failure.NativeErrorCode -eq 3) { exit 19 }
    if ($failure.NativeErrorCode -eq 32 -or $failure.NativeErrorCode -eq 33) { exit 22 }
    if ($failure.NativeErrorCode -eq 5) { exit 13 }
  }
  exit 20
}
`;

const exactInode = (identity) => identity?.inoExact
  ?? (Number.isSafeInteger(identity?.ino) ? String(identity.ino) : null);

const codedError = (message, code, detail = "") => Object.assign(
  new Error(detail.length > 0 ? `${message}: ${detail}` : message),
  { code },
);

export const createPrivateNamespaceEntryWithWindowsFileApi = async ({
  root,
  parentPath,
  entryName,
  directory,
  expectedParentIdentity = null,
} = {}) => {
  const parentInode = expectedParentIdentity === null ? "0" : exactInode(expectedParentIdentity);
  if (expectedParentIdentity !== null && parentInode === null) {
    throw codedError("Windows private namespace requires a lossless parent file id", "ESOURCEIDENTITYUNSAFE");
  }
  const encoded = Buffer.from(WINDOWS_PRIVATE_NAMESPACE_SCRIPT, "utf16le").toString("base64");
  const result = await new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded,
    ], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        KA_PRIVATE_NAMESPACE_SOURCE_CODE: WINDOWS_PRIVATE_NAMESPACE_SOURCE,
        KA_PRIVATE_NAMESPACE_PARENT: parentPath,
        KA_PRIVATE_NAMESPACE_NAME: entryName,
        KA_PRIVATE_NAMESPACE_ROOT: root,
        KA_PRIVATE_NAMESPACE_DIRECTORY: directory ? "1" : "0",
        KA_PRIVATE_NAMESPACE_HAS_PARENT_IDENTITY: expectedParentIdentity === null ? "0" : "1",
        KA_PRIVATE_NAMESPACE_PARENT_DEVICE: expectedParentIdentity?.devExact
          ?? String(expectedParentIdentity?.dev ?? 0),
        KA_PRIVATE_NAMESPACE_PARENT_INODE: parentInode,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
  if (result.exitCode !== 0) {
    const code = new Map([
      [13, "EACCES"],
      [17, "EEXIST"],
      [18, "ESOURCECHANGED"],
      [19, "ENOENT"],
      [22, "EBUSY"],
      [23, "ESAFEPATH"],
    ]).get(result.exitCode) ?? "EIO";
    throw codedError(
      "Windows parent-bound private namespace creation failed",
      code,
      result.stderr.trim(),
    );
  }
  const [devExact, inoExact, sizeExact, birthtimeMs, ctimeMs, mtimeMs] = result.stdout.split("|");
  if (![devExact, inoExact, sizeExact, birthtimeMs, ctimeMs, mtimeMs]
    .every((value) => typeof value === "string" && value.length > 0)) {
    throw codedError("Windows private namespace returned an invalid identity", "EIO");
  }
  return Object.freeze({
    dev: Number(devExact),
    devExact,
    ino: Number(inoExact),
    inoExact,
    size: Number(sizeExact),
    sizeExact,
    birthtimeMs: Number(birthtimeMs),
    ctimeMs: Number(ctimeMs),
    mtimeMs: Number(mtimeMs),
  });
};
