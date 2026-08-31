import { WINDOWS_PRIVATE_NAMESPACE_SOURCE } from './exact-private-namespace-windows.mjs';
import { runWindowsNativeHandoff } from './windows-native-handoff.mjs';

const WINDOWS_PRIVATE_FILE_SCRIPT = String.raw`
Add-Type -TypeDefinition $env:KA_PRIVATE_NAMESPACE_SOURCE_CODE | Out-Null
try {
  [ExactPrivateNamespace]::ReplaceChildContents(
    $env:KA_PRIVATE_FILE_PARENT,
    $env:KA_PRIVATE_FILE_NAME,
    $env:KA_PRIVATE_FILE_SOURCE,
    $env:KA_PRIVATE_FILE_ROOT,
    ($env:KA_PRIVATE_FILE_HAS_PARENT_IDENTITY -eq '1'),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_PARENT_DEVICE),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_PARENT_INODE),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_DEVICE),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_INODE),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_SIZE),
    [Double]::Parse($env:KA_PRIVATE_FILE_MTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
    [Double]::Parse($env:KA_PRIVATE_FILE_CTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_SOURCE_DEVICE),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_SOURCE_INODE),
    [UInt64]::Parse($env:KA_PRIVATE_FILE_SOURCE_SIZE),
    [Double]::Parse($env:KA_PRIVATE_FILE_SOURCE_MTIME_MS, [Globalization.CultureInfo]::InvariantCulture),
    [Double]::Parse($env:KA_PRIVATE_FILE_SOURCE_CTIME_MS, [Globalization.CultureInfo]::InvariantCulture)
  )
  exit 0
} catch {
  $failure = $_.Exception
  while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
  if ($failure.GetType().Name -eq 'ExactPrivateFileIdentityException') { exit 18 }
  if ($failure.GetType().Name -eq 'ExactParentIdentityException') { exit 24 }
  if ($failure.GetType().Name -eq 'ExactPrivatePathException') { exit 23 }
  if ($failure -is [System.ComponentModel.Win32Exception]) {
    if ($failure.NativeErrorCode -eq 2 -or $failure.NativeErrorCode -eq 3) { exit 19 }
    if ($failure.NativeErrorCode -eq 32 -or $failure.NativeErrorCode -eq 33) { exit 22 }
    if ($failure.NativeErrorCode -eq 5) { exit 13 }
  }
  exit 20
}
`;

const exactInode = (identity) => identity?.inoExact
  ?? (Number.isSafeInteger(identity?.ino) ? String(identity.ino) : null);

const identityEnvironment = (prefix, identity) => {
  const inode = exactInode(identity);
  if (inode === null || !Number.isFinite(identity?.size)
    || !Number.isFinite(identity?.mtimeMs) || !Number.isFinite(identity?.ctimeMs)) {
    const error = new Error('Windows exact private write requires a lossless file identity');
    error.code = 'ESOURCEIDENTITYUNSAFE';
    throw error;
  }
  return {
    [`${prefix}_DEVICE`]: identity.devExact ?? String(identity.dev),
    [`${prefix}_INODE`]: inode,
    [`${prefix}_SIZE`]: identity.sizeExact ?? String(identity.size),
    [`${prefix}_MTIME_MS`]: String(identity.mtimeMs),
    [`${prefix}_CTIME_MS`]: String(identity.ctimeMs)
  };
};

export const replacePrivateFileContentsWithWindowsFileApi = async ({
  root,
  parentPath,
  entryName,
  expectedParentIdentity = null,
  expectedIdentity,
  sourcePath,
  expectedSourceIdentity
}) => {
  const parentInode = expectedParentIdentity === null ? '0' : exactInode(expectedParentIdentity);
  if (expectedParentIdentity !== null && parentInode === null) {
    const error = new Error('Windows exact private write requires a lossless parent identity');
    error.code = 'ETARGETIDENTITYUNSAFE';
    throw error;
  }
  const encoded = Buffer.from(WINDOWS_PRIVATE_FILE_SCRIPT, 'utf16le').toString('base64');
  const result = await runWindowsNativeHandoff({
    encodedCommand: encoded,
    expectsIdentity: true,
    env: {
      ...process.env,
      KA_PRIVATE_NAMESPACE_SOURCE_CODE: WINDOWS_PRIVATE_NAMESPACE_SOURCE,
      KA_PRIVATE_FILE_ROOT: root,
      KA_PRIVATE_FILE_PARENT: parentPath,
      KA_PRIVATE_FILE_NAME: entryName,
      KA_PRIVATE_FILE_SOURCE: sourcePath,
      KA_PRIVATE_FILE_HAS_PARENT_IDENTITY: expectedParentIdentity === null ? '0' : '1',
      KA_PRIVATE_FILE_PARENT_DEVICE: expectedParentIdentity?.devExact
        ?? String(expectedParentIdentity?.dev ?? 0),
      KA_PRIVATE_FILE_PARENT_INODE: parentInode,
      ...identityEnvironment('KA_PRIVATE_FILE', expectedIdentity),
      ...identityEnvironment('KA_PRIVATE_FILE_SOURCE', expectedSourceIdentity)
    }
  });
  if (result.exitCode !== 0) {
    const code = new Map([
      [13, 'EACCES'], [18, 'ESOURCECHANGED'], [19, 'ENOENT'],
      [22, 'EBUSY'], [23, 'ESAFEPATH'], [24, 'ETARGETCHANGED']
    ]).get(result.exitCode) ?? 'EIO';
    throw Object.assign(new Error('Windows exact private file replacement failed'), {
      code,
      detail: result.stderr.trim()
    });
  }
  if (result.identity === null) {
    throw Object.assign(new Error('Windows exact private file replacement returned no identity'), {
      code: 'EIO'
    });
  }
  return result.identity;
};
