
import Big from 'big.js';
import mongoose from 'mongoose';

/**
 * Convierte un valor decimal desconocido a Big.
 * Acepta Decimal128, string, number y bigint.
 * Rechaza valores nulos y tipos no compatibles.
 */
export function toBigDecimal(value: unknown, fieldName: string): Big {
  if (value == null) {
    throw new Error(`El campo decimal "${fieldName}" no tiene valor.`);
  }

  const decimalString =
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
      ? String(value)
      : value instanceof mongoose.Types.Decimal128
        ? value.toString()
        : null;

  if (decimalString === null) {
    throw new Error(`El campo "${fieldName}" no contiene un decimal válido.`);
  }

  try {
    return new Big(decimalString);
  } catch {
    throw new Error(`El campo "${fieldName}" contiene un decimal inválido.`);
  }
}
