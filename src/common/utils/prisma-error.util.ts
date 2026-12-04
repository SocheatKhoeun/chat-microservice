import { Prisma } from '../../../generated/prisma/client';

export function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/**
 * chat-direct-conv-tx-timeout: errors a short write may meet under load and clear on a new try. P2034 is a
 * write conflict or deadlock (MySQL 1213/1205), P2028 a transaction that expired or could not start in time.
 */
export function isRetryableTxError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === 'P2034' || error.code === 'P2028')
  );
}

/**
 * Runs `run` again after a retryable error, up to `attempts` times in all, with a short jittered pause.
 * `run` must build its writes afresh each time (a batch transaction rolls back as a whole, so a retry
 * never writes twice). Any other error is thrown at once.
 */
export async function withTxRetry<T>(
  run: () => Promise<T>,
  attempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || !isRetryableTxError(error)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 25)),
      );
    }
  }
}
