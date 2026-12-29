/**
 * Standard error codes defined by schemas/README.md for Curated Market v2.
 */
export class CatalogError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: unknown, subject?: string, details?: Record<string, unknown> }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'CatalogError';
    this.code = code;
    if (options.subject) this.subject = options.subject;
    if (options.details) this.details = options.details;
  }
}

export const ERROR_CODES = Object.freeze({
  WHITELIST_INVALID_URL: 'WHITELIST_INVALID_URL',
  SOURCE_UNREACHABLE: 'SOURCE_UNREACHABLE',
  INSPECTION_FAILED: 'INSPECTION_FAILED',
  DB_UNREACHABLE: 'DB_UNREACHABLE',
  DRIFT_DETECTED: 'DRIFT_DETECTED',
  READINESS_FAILED: 'READINESS_FAILED',
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  SECRET_DETECTED: 'SECRET_DETECTED',
  READ_ONLY_VIOLATION: 'READ_ONLY_VIOLATION',
});
