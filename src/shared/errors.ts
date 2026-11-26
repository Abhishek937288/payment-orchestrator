export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const httpError = (statusCode: number, code: string, message: string) =>
  new AppError(statusCode, code, message)
