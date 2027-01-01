export class TrustError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'TrustError';
    this.code = code;
    this.details = details ?? null;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, details: this.details };
  }
}

export function fail(code, message, details) {
  throw new TrustError(code, message, details);
}
