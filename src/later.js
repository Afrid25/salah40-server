/**
 * Finishes work after the answer has been sent. A serverless host stops the program once it has
 * answered, unless it is told to wait; on Vercel this is how.
 */
export function runLater(promise) {
  const work = Promise.resolve(promise).catch((error) => console.error('Background work failed', error.code ?? error.name));
  globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(work);
}
