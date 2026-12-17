export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500,
    readonly code: string,
    message: string,
    readonly details?: { field: string; issue: string }[],
    readonly headers: Record<string, string> = {},
  ) {
    super(message)
  }

  body(correlationId: string) {
    return {
      error_code: this.code,
      message: this.message,
      correlation_id: correlationId,
      ...(this.details && { details: this.details }),
    }
  }
}
