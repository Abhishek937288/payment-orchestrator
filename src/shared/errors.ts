export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>, // extra fields merged into the error body
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const httpError = (statusCode: number, code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(statusCode, code, message, details)