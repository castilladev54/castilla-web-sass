
import mongoose from 'mongoose';

type MongoTransactionError = {
  name?: string;
  message?: string;
  code?: number;
  codeName?: string;
  errorLabels?: string[];
  hasErrorLabel?: (label: string) => boolean;
  stack?: string;
};

const isTransientTransactionError = (
  error: unknown
): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const mongoError = error as MongoTransactionError;

  if (
    typeof mongoError.hasErrorLabel === 'function' &&
    mongoError.hasErrorLabel('TransientTransactionError')
  ) {
    return true;
  }

  return mongoError.code === 112 || mongoError.code === 251;
};

export const withTransactionRetry = async <T>(
  operation: (session: mongoose.ClientSession) => Promise<T>,
  maxRetries = 3
): Promise<T> => {
  let attempt = 1;

  while (true) {
    const session = await mongoose.startSession();

    let phase: 'operation' | 'commit' = 'operation';

    try {
      session.startTransaction();

      const result = await operation(session);

      phase = 'commit';
      await session.commitTransaction();

      return result;
    } catch (error: unknown) {
      if (session.inTransaction()) {
        try {
          await session.abortTransaction();
        } catch (abortError) {
          console.error(
            '[Transaction Retry] Error al abortar la transacción:',
            abortError
          );
        }
      }

      const mongoError = error as MongoTransactionError;

      if (isTransientTransactionError(error)) {
        console.error('[Transaction Retry] Diagnóstico:', {
          phase,
          name: mongoError.name,
          message: mongoError.message,
          code: mongoError.code,
          codeName: mongoError.codeName,
          errorLabels: mongoError.errorLabels,
          transientTransactionError:
            mongoError.hasErrorLabel?.(
              'TransientTransactionError'
            ) ?? false,
          unknownTransactionCommitResult:
            mongoError.hasErrorLabel?.(
              'UnknownTransactionCommitResult'
            ) ?? false,
          stack: mongoError.stack,
        });
      }

      // Nunca reintentar errores que no sean transitorios.
      // Tampoco superar el número máximo de intentos.
      if (
        !isTransientTransactionError(error) ||
        attempt >= maxRetries
      ) {
        throw error;
      }

      console.warn(
        `[Transaction Retry] Conflicto de concurrencia detectado ` +
        `(intento ${attempt}/${maxRetries}). Reintentando...`
      );

      attempt++;

      const backoffMs =
        Math.floor(Math.random() * 80 + 20) * attempt;

      await new Promise<void>((resolve) => {
        setTimeout(resolve, backoffMs);
      });
    } finally {
      await session.endSession();
    }
  }
};
