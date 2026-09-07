import { runWindowsNativeHandoff } from '../../engine/scripts/lib/windows-native-handoff.mjs';

// Reproduce the metadata effect of name tunneling even on Windows volumes
// where tunneling is disabled. The real file, contents and file ID are retained.
export const setWindowsCreationTime = async (path, timestamp = '2001-01-01T00:00:00.000Z') => {
  const script = "$ErrorActionPreference='Stop'; [System.IO.File]::SetCreationTimeUtc($env:KA_TEST_CREATION_PATH, [DateTime]::Parse($env:KA_TEST_CREATION_TIME).ToUniversalTime())";
  const result = await runWindowsNativeHandoff({
    encodedCommand: Buffer.from(script, 'utf16le').toString('base64'),
    expectsIdentity: false,
    env: { ...process.env, KA_TEST_CREATION_PATH: path, KA_TEST_CREATION_TIME: timestamp }
  });
  if (result.exitCode !== 0) throw new Error(`Cannot prepare Windows creation time: ${result.stderr}`);
};
