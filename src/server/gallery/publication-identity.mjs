export const fileIdentity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs
});

export const sameFileIdentity = (left, right) => left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs;

export const sameFileObject = (left, right) => left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.birthtimeMs === right?.birthtimeMs;

export const preparedIdentitySurvivesHardLink = (prepared, linked) => prepared?.dev === linked?.dev
  && prepared?.ino === linked?.ino
  && prepared?.size === linked?.size
  && prepared?.birthtimeMs === linked?.birthtimeMs
  && prepared?.mtimeMs === linked?.mtimeMs;

export const sameFileAcrossRename = (before, after) => before?.dev === after?.dev
  && before?.ino === after?.ino
  && before?.size === after?.size
  && before?.birthtimeMs === after?.birthtimeMs
  && before?.mtimeMs === after?.mtimeMs;

// Windows may tunnel a previous target name's creation time across File.Move.
// The volume file id (dev + ino) remains the exact object token; size and mtime
// additionally prove that the prepared immutable bytes survived the move.
export const sameFileAcrossPublicationRename = (before, after) => before?.dev === after?.dev
  && before?.ino === after?.ino
  && before?.size === after?.size
  && before?.mtimeMs === after?.mtimeMs;

export const validFileIdentity = (value) => value && typeof value === 'object'
  && ['dev', 'ino', 'size', 'birthtimeMs', 'ctimeMs', 'mtimeMs']
    .every((key) => Number.isFinite(value[key]));

export const pngSnapshotsMatch = (left, right) => left?.sha256 === right?.sha256
  && left?.size === right?.size
  && left?.width === right?.width
  && left?.height === right?.height;
