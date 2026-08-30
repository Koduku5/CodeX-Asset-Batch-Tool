/** Exact old -> new quarantine authority replacement on released history. */
export const createQuarantineAuthorityReplacement = ({
  assertExactRecord,
  normalizeReservationToken,
  normalizeIdentity,
  normalizeSha256,
  validPermitId,
  mutate,
  fail,
  sameIdentity,
  quarantinedPublicationPermitId
}) => (input) => {
  assertExactRecord(input, [
    'identity',
    'permitId',
    'pngSha256',
    'previousQuarantineAuthoritySha256',
    'quarantineAuthoritySha256',
    'receiptSha256',
    'reservationToken'
  ], 'quarantined publication authority replacement input');
  const reservationToken = normalizeReservationToken(input.reservationToken);
  const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
  const pngSha256 = normalizeSha256(input.pngSha256, 'pngSha256');
  const receiptSha256 = normalizeSha256(input.receiptSha256, 'receiptSha256');
  const previousQuarantineAuthoritySha256 = normalizeSha256(
    input.previousQuarantineAuthoritySha256,
    'previousQuarantineAuthoritySha256'
  );
  const quarantineAuthoritySha256 = normalizeSha256(
    input.quarantineAuthoritySha256,
    'quarantineAuthoritySha256'
  );
  if (!validPermitId(input.permitId)
    || previousQuarantineAuthoritySha256 === quarantineAuthoritySha256) {
    throw new TypeError('quarantined publication authority replacement is invalid');
  }
  return mutate(async (state) => {
    const released = state.releasedReservations.find(
      (entry) => entry.reservationToken === reservationToken
    ) ?? null;
    if (released === null) {
      fail(
        'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
        'quarantined publication authority replacement is unavailable'
      );
    }
    if (!sameIdentity(released.identity, identity)) {
      fail(
        'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
        'quarantined publication authority replacement identity does not match'
      );
    }
    if (released.outcome !== 'project_failure'
      || released.publicationAcknowledgedAt !== null) {
      fail(
        'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
        'quarantined publication authority replacement crossed terminal history'
      );
    }
    if (released.quarantineAuthoritySha256 === quarantineAuthoritySha256
      && released.publicationPermit === null) {
      return {
        changed: false,
        result: { status: 'already_replaced', grants: [], runtimeSwitch: null }
      };
    }
    if (released.quarantineAuthoritySha256 !== previousQuarantineAuthoritySha256) {
      fail(
        'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
        'quarantined publication authority replacement crossed its old authority'
      );
    }
    const expectedPermitId = quarantinedPublicationPermitId({
      accountIdentityHash: state.accountIdentityHash,
      reservationToken,
      identity,
      pngSha256,
      receiptSha256,
      quarantineAuthoritySha256: previousQuarantineAuthoritySha256
    });
    if (input.permitId !== expectedPermitId
      || released.publicationPermit?.permitId !== expectedPermitId
      || released.publicationPermit.pngSha256 !== pngSha256
      || released.publicationPermit.receiptSha256 !== receiptSha256
      || released.publicationPermit.quarantineAuthoritySha256
        !== previousQuarantineAuthoritySha256) {
      fail(
        'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
        'quarantined publication authority replacement lost its exact special permit'
      );
    }
    released.quarantineAuthoritySha256 = quarantineAuthoritySha256;
    released.publicationPermit = null;
    return {
      changed: true,
      result: { status: 'quarantine_replaced', grants: [], runtimeSwitch: null }
    };
  });
};
