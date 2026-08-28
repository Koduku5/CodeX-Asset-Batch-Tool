import { AppServerManagerError } from './manager-errors.mjs';
import { createManagerClientAdmission } from './manager-admission.mjs';
import { hasRuntimeActivity } from './manager-policy.mjs';

export const createManagerAdmissionFacade = ({
  getStatus,
  getSession,
  isManagerClosed,
  onIdle,
  activityOracle
}) => {
  const clientAdmission = createManagerClientAdmission({
    getStatus,
    getSession,
    isManagerClosed,
    onIdle
  });
  const runtimeHasActivity = async () => (
    clientAdmission.hasActivity() || await hasRuntimeActivity(activityOracle)
  );
  const withAccountScopedClientAdmission = (operation) => {
    if (typeof operation !== 'function') {
      return Promise.reject(new TypeError('account-scoped client admission operation must be a function'));
    }
    return clientAdmission.withClient((client, status) => {
      const accountIdentityHash = getSession()?.accountIdentityHash ?? null;
      if (accountIdentityHash === null) {
        throw new AppServerManagerError(
          'CODEX_ACCOUNT_IDENTITY_UNAVAILABLE',
          '无法证明当前 Codex 账户身份，不能领取账号级 ImageGen 容量',
          { appServerStatus: status }
        );
      }
      return operation(client, Object.freeze({
        runtimeGeneration: status.runtimeGeneration,
        accountIdentityHash,
        cliVersion: status.cli.version,
        cliSha256: status.cli.sha256,
        // Capacity admission and generated-image verification must use the
        // exact CODEX_HOME bound to this same live App Server session. Reading
        // it through a second status call would leave a runtime-switch race.
        codexHome: status.codexHome
      }));
    });
  };

  return Object.freeze({
    clientAdmission,
    runtimeHasActivity,
    withAccountScopedClientAdmission
  });
};
