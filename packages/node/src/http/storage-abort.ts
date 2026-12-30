/**
 * Cancellation primitives shared by storage transports.
 *
 * Snapshot captures run under an active deadline and HTTP upload routes can
 * lose their client mid-write. Both cases need the same contract: a signal
 * aware upload rejects with an `AbortError` whose `code` is `ABORT_ERR`, and
 * retries never restart an operation the caller already cancelled. Keeping the
 * helpers here lets every backend (file, S3, GCS, Azure) and the multipart
 * upload catalog share one deterministic cancellation shape.
 */
import type { IStorageBackend } from '@agentix-e/db-node/backup';

/** `code` carried by every storage cancellation error. */
export const STORAGE_ABORT_ERROR_CODE = 'ABORT_ERR';

/** Standard cancellation error thrown by storage transports. */
export interface StorageAbortError extends Error {
  readonly name: 'AbortError';
  readonly code: typeof STORAGE_ABORT_ERROR_CODE;
}

/**
 * A storage backend whose upload accepts an optional cancellation signal.
 * Existing `IStorageBackend` implementations stay structurally compatible;
 * backends that ignore the signal simply finish their upload un-cancelled.
 */
export interface SignalAwareStorageBackend extends IStorageBackend {
  upload(sourcePath: string, destKey: string, signal?: AbortSignal): Promise<void>;
}

/** Create the standard cancellation error for one storage operation. */
export function createStorageAbortError(operation: string): StorageAbortError {
  const error = new Error(`${operation} aborted`) as Error & {
    name: string;
    code: string;
  };
  error.name = 'AbortError';
  error.code = STORAGE_ABORT_ERROR_CODE;
  return error as unknown as StorageAbortError;
}

/** Whether `error` is the standard storage cancellation error. */
export function isStorageAbortError(error: unknown): error is StorageAbortError {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'AbortError' &&
    (error as Error & { readonly code?: unknown }).code === STORAGE_ABORT_ERROR_CODE
  );
}

/** Throw the standard cancellation error when `signal` is already aborted. */
export function throwIfStorageAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted === true) throw createStorageAbortError(operation);
}

/**
 * Forward an outer signal to an attempt controller and return the cleanup
 * that detaches the listener. Already-aborted signals abort the controller
 * immediately and return a no-op cleanup.
 */
export function linkStorageAbort(
  signal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (signal === undefined) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = (): void => {
    controller.abort();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', onAbort);
  };
}

/**
 * Sleep for `milliseconds`, rejecting with a cancellation error when `signal`
 * aborts first. Without a signal this is a plain timer promise.
 */
export function sleepWithStorageAbort(
  milliseconds: number,
  signal: AbortSignal | undefined,
  operation: string,
): Promise<void> {
  if (signal === undefined) {
    return new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }
  if (signal.aborted) {
    return Promise.reject(createStorageAbortError(operation));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createStorageAbortError(operation));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Upload one object through a backend, forwarding the optional signal to
 * backends that accept it. Backends still on the two-argument `IStorageBackend`
 * shape ignore the third argument and complete normally.
 */
export function uploadStorageObject(
  backend: IStorageBackend,
  sourcePath: string,
  destKey: string,
  signal?: AbortSignal,
): Promise<void> {
  return (backend as SignalAwareStorageBackend).upload(sourcePath, destKey, signal);
}
