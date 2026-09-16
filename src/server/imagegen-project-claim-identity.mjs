import { CLAIM_FENCE_FIELDS } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';

export const IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS = Object.freeze([
  'projectId',
  'projectRootIdentity',
  ...CLAIM_FENCE_FIELDS.filter((field) => field !== 'projectId')
]);

export const imagegenProjectClaimIdentityFrom = (value) => Object.freeze(
  Object.fromEntries(IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS.map(
    (field) => [field, value[field]]
  ))
);
