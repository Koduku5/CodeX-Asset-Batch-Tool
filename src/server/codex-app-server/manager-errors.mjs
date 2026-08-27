import { CodexAppServerStatusError } from '../codex-app-server-status.mjs';

export class AppServerManagerError extends CodexAppServerStatusError {
  constructor(code, message, { status = 503, cause = null, appServerStatus = null } = {}) {
    super(code, message, { status, cause });
    this.name = 'AppServerManagerError';
    this.appServerStatus = appServerStatus;
  }
}
