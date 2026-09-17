import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpError } from '../src/server/server-http.mjs';
import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { SoftwareWorkspaceError } from '../src/server/software-workspace.mjs';

const deleteFailure = ({ code, syscall, message = 'private operating-system detail' } = {}) => {
  const cause = Object.assign(new Error(message), {
    code,
    syscall,
    path: 'C:\\private\\project',
    dest: 'C:\\private\\deleting-project'
  });
  return new SoftwareWorkspaceError(
    'PROJECT_DELETE_FAILED',
    '项目 project-1 删除失败',
    cause
  );
};

test('workspace delete errors expose only mapped stages and whitelisted OS codes', () => {
  const cases = [
    [{ code: 'EPERM', syscall: 'rename' }, { stage: 'staging', osCode: 'EPERM' }, /目录暂存阶段/u],
    [{ code: 'EBUSY', syscall: 'rmdir' }, { stage: 'cleanup', osCode: 'EBUSY' }, /暂存目录清理阶段/u],
    [{ code: 'EACCES', syscall: 'realpath' }, { stage: 'validation', osCode: 'EACCES' }, /暂存目录校验阶段/u],
    [{ code: 'ENOTEMPTY', syscall: 'unlink' }, { stage: 'cleanup', osCode: 'ENOTEMPTY' }, /暂存目录清理阶段/u],
    [{ code: 'PRIVATE_FAILURE_CODE', syscall: 'private-operation' }, { stage: 'filesystem' }, /文件系统处理阶段/u]
  ];
  for (const [input, details, stageLabel] of cases) {
    const mapped = toPublicHttpError(deleteFailure(input));
    assert.equal(mapped instanceof HttpError, true);
    assert.equal(mapped.status, 503);
    assert.equal(mapped.code, 'PROJECT_DELETE_FAILED');
    assert.deepEqual(mapped.details, details);
    assert.match(mapped.message, stageLabel);
    assert.doesNotMatch(mapped.message, /private|C:\\|PRIVATE_FAILURE_CODE|private-operation/u);
  }
});

test('workspace error mapping remains unchanged for non-delete failures', () => {
  const mapped = toPublicHttpError(new SoftwareWorkspaceError(
    'PROJECT_NOT_FOUND',
    '项目 project-1 不存在',
    Object.assign(new Error('private'), { code: 'EPERM', syscall: 'rename' })
  ));

  assert.equal(mapped.status, 404);
  assert.equal(mapped.code, 'PROJECT_NOT_FOUND');
  assert.equal(mapped.message, '项目 project-1 不存在');
  assert.equal(mapped.details, null);
});
