import { z } from 'zod';
import { idParamSchema } from '@inventory/shared/validations';

const commissionPercentageSchema = z
  .string()
  .regex(
    /^(?:100(?:\.0{1,2})?|(?:0|[1-9]\d?)(?:\.\d{1,2})?)$/,
    'La comisión debe estar entre 0 y 100, con máximo dos decimales.'
  );

export const updateEmployeeCommissionSchema = z.object({
  params: idParamSchema,
  body: z.object({
    commission_percentage: commissionPercentageSchema,
  }).strict(),
});
