const OPERATION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/u;

export const episodeOperationIdIsValid = (value) => (
  typeof value === 'string' && OPERATION_ID.test(value)
);
