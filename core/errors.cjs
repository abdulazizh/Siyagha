'use strict'

class AppError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.field = options.field
    this.retryable = Boolean(options.retryable)
    this.details = options.details
    if (options.cause) this.cause = options.cause
  }
}

function fail(code, message, options) {
  throw new AppError(code, message, options)
}

function publicError(error) {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.field ? { field: error.field } : {}),
      retryable: error.retryable,
      ...(error.details !== undefined ? { details: error.details } : {}),
    }
  }
  return { code: 'INTERNAL_ERROR', message: 'حدث خطأ غير متوقع. أعد المحاولة.', retryable: true }
}

module.exports = { AppError, fail, publicError }
