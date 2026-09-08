const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_NAME_LENGTH = 120;

export const cloneValue = (value, label) => {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new TypeError(`${label} must be structured-cloneable`, { cause: error });
  }
};

export const controlSafeString = (value, label, maxLength) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength
    || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty control-safe string`);
  }
  return value;
};

export const controlSafeName = (value, label) => {
  if (typeof value !== 'string' || value.length === 0
    || Array.from(value).length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty control-safe string`);
  }
  return value;
};

