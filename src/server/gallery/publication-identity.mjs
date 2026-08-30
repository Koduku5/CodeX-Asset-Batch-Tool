const milliseconds = (info, name) => {
  const nanoseconds = info[`${name.slice(0, -2)}Ns`];
  return typeof nanoseconds === 'bigint'
    ? Number(nanoseconds) / 1_000_000
    : Number(info[name]);
};

export const fileIdentity = (info) => Object.freeze({
  dev: Number(info.dev),
  ino: Number(info.ino),
  ...(typeof info.ino === 'bigint' ? { inoExact: info.ino.toString() } : {}),
  size: Number(info.size),
  birthtimeMs: milliseconds(info, 'birthtimeMs'),
  ctimeMs: milliseconds(info, 'ctimeMs'),
  mtimeMs: milliseconds(info, 'mtimeMs')
});

const sameFileId = (left, right) => left?.dev === right?.dev
  && (left?.inoExact !== undefined && right?.inoExact !== undefined
    ? left.inoExact === right.inoExact
    : left?.ino === right?.ino);

export const sameFileIdentity = (left, right) => sameFileId(left, right)
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs;

export const sameFileObject = (left, right) => sameFileId(left, right)
  && left?.birthtimeMs === right?.birthtimeMs;

export const preparedIdentitySurvivesHardLink = (prepared, linked) => sameFileId(prepared, linked)
  && prepared?.size === linked?.size
  && prepared?.birthtimeMs === linked?.birthtimeMs
  && prepared?.mtimeMs === linked?.mtimeMs;

export const sameFileAcrossRename = (before, after) => sameFileId(before, after)
  && before?.size === after?.size
  && before?.birthtimeMs === after?.birthtimeMs
  && before?.mtimeMs === after?.mtimeMs;

// Windows may tunnel a previous target name's creation time across File.Move.
// The volume file id (dev + ino) remains the exact object token; size and mtime
// additionally prove that the prepared immutable bytes survived the move.
export const sameFileAcrossPublicationRename = (
  before,
  after,
  platform = process.platform
) => sameFileId(before, after)
  && before?.size === after?.size
  && before?.mtimeMs === after?.mtimeMs
  && (platform === 'win32' || before?.birthtimeMs === after?.birthtimeMs);

export const validFileIdentity = (value) => value && typeof value === 'object'
  && ['dev', 'ino', 'size', 'birthtimeMs', 'ctimeMs', 'mtimeMs']
    .every((key) => Number.isFinite(value[key]))
  && (value.inoExact === undefined
    || (typeof value.inoExact === 'string'
      && /^\d+$/u.test(value.inoExact)
      && Number(value.inoExact) === value.ino));

export const pngSnapshotsMatch = (left, right) => left?.sha256 === right?.sha256
  && left?.size === right?.size
  && left?.width === right?.width
  && left?.height === right?.height;
