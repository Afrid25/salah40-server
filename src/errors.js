/** Errors carry codes only; the client shows Bangla or English text. */
export class AppError extends Error {
  constructor(status, code, details) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const badRequest = (code, details) => new AppError(400, code, details);
export const unauthorized = (code = 'SIGN_IN_REQUIRED') => new AppError(401, code);
export const forbidden = (code = 'FORBIDDEN') => new AppError(403, code);
export const notFound = () => new AppError(404, 'NOT_FOUND');
export const conflict = (code, details) => new AppError(409, code, details);
export const unavailable = (code) => new AppError(503, code);
export const unprocessable = (code, details) => new AppError(422, code, details);
