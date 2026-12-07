/**
 * Error raised when a path, command, or repository safety check fails.
 */
export class SecurityError extends Error {
  override readonly name = "SecurityError";

  constructor(message: string) {
    super(message);
  }
}
