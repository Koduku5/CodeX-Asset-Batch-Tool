export class HttpError extends Error {
  constructor(status, code, message, { allow = null, details = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.allow = allow;
    this.details = details;
  }
}
