import mongoose, { Schema, Types, Document } from "mongoose";
import Big from "big.js";
import { DecimalConfig } from "../utils/decimalConfig.js";

export enum CommissionMovementType {
  CASH_SALE = "CASH_SALE",
  CREDIT_PAYMENT = "CREDIT_PAYMENT",
  CANCELLATION = "CANCELLATION",
}

export enum CommissionSourceType {
  SALE = "SALE",
  PAYMENT = "PAYMENT",
}

export interface ICommissionMovement extends Document {
  _id: Types.ObjectId;
  business_owner_id: Types.ObjectId;
  employee_id: Types.ObjectId;
  employee_name_snapshot: string;
  sale_id: Types.ObjectId;
  source_type: CommissionSourceType;
  source_id: Types.ObjectId;
  type: CommissionMovementType;
  base_amount_usd: mongoose.Types.Decimal128;
  commission_percentage: mongoose.Types.Decimal128;
  amount_usd: mongoose.Types.Decimal128;
  reference_movement_id?: Types.ObjectId | null;
  created_by: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const commissionMovementSchema = new Schema<ICommissionMovement>(
  {
    business_owner_id: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    employee_id: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    employee_name_snapshot: {
      type: String,
      required: true,
      trim: true,
      maxlength: 150,
    },

    sale_id: {
      type: Schema.Types.ObjectId,
      ref: "Sale",
      required: true,
    },

    source_type: {
      type: String,
      enum: Object.values(CommissionSourceType),
      required: true,
    },

    source_id: {
      type: Schema.Types.ObjectId,
      required: true,
    },

    type: {
      type: String,
      enum: Object.values(CommissionMovementType),
      required: true,
    },

    base_amount_usd: {
      ...DecimalConfig,
      required: true,
    },

    commission_percentage: {
      ...DecimalConfig,
      required: true,
    },

    amount_usd: {
      ...DecimalConfig,
      required: true,
    },

    reference_movement_id: {
      type: Schema.Types.ObjectId,
      ref: "CommissionMovement",
      default: null,
    },

    created_by: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: { getters: true },
    toObject: { getters: true },
    id: false,
  },
);

// Validaciones financieras y coherencia entre origen y tipo.
commissionMovementSchema.pre("validate", function () {
  // Los required de Mongoose gestionan los campos ausentes.
  if (this.base_amount_usd == null || this.commission_percentage == null || this.amount_usd == null) {
    return;
  }

  const base = Big(this.base_amount_usd.toString());
  const percentage = Big(this.commission_percentage.toString());
  const amount = Big(this.amount_usd.toString());

  // Los importes monetarios y el porcentaje admiten máximo dos decimales.
  const decimalFields = [
    ["base_amount_usd", base],
    ["commission_percentage", percentage],
    ["amount_usd", amount],
  ] as const;

  for (const [field, value] of decimalFields) {
    if (!value.eq(value.round(2))) {
      this.invalidate(field, "El valor no puede tener más de dos decimales.");
    }
  }

  // La comisión debe coincidir exactamente con la base y el porcentaje.
  const expectedAmount = base
    .times(percentage)
    .div(100)
    .round(2, Big.roundHalfUp);

  if (!amount.abs().eq(expectedAmount)) {
    this.invalidate(
      "amount_usd",
      "El importe no coincide con la comisión calculada.",
    );
  }

  if (base.lte(0)) {
    this.invalidate("base_amount_usd", "La base de cálculo debe ser positiva.");
  }

  if (percentage.lt(0) || percentage.gt(100)) {
    this.invalidate(
      "commission_percentage",
      "El porcentaje debe estar entre 0 y 100.",
    );
  }

  if (percentage.eq(0) || amount.eq(0)) {
    this.invalidate(
      "amount_usd",
      "No se deben registrar movimientos de comisión con importe cero.",
    );
  }

  if (
    (this.type === CommissionMovementType.CANCELLATION ||
      this.type === CommissionMovementType.CASH_SALE) &&
    (!this.source_id || !this.sale_id || !this.source_id.equals(this.sale_id))
  ) {
    this.invalidate(
      "source_id",
      "El origen debe coincidir con la venta.",
    );
  }

  if (this.type === CommissionMovementType.CANCELLATION) {
    if (amount.gte(0)) {
      this.invalidate(
        "amount_usd",
        "Una compensación por anulación debe tener importe negativo.",
      );
    }

    if (!this.reference_movement_id) {
      this.invalidate(
        "reference_movement_id",
        "La compensación debe referenciar el movimiento original.",
      );
    }

    if (this.source_type !== CommissionSourceType.SALE) {
      this.invalidate(
        "source_type",
        "La compensación por anulación debe tener origen en una venta.",
      );
    }
  } else {
    if (amount.lte(0)) {
      this.invalidate(
        "amount_usd",
        "Una comisión generada debe tener importe positivo.",
      );
    }

    if (this.reference_movement_id) {
      this.invalidate(
        "reference_movement_id",
        "Solo las compensaciones pueden referenciar otro movimiento.",
      );
    }

    const expectedSource =
      this.type === CommissionMovementType.CASH_SALE
        ? CommissionSourceType.SALE
        : CommissionSourceType.PAYMENT;

    if (this.source_type !== expectedSource) {
      this.invalidate(
        "source_type",
        "El origen del movimiento no corresponde con su tipo.",
      );
    }
  }
});

// Una fuente solo puede generar un movimiento del mismo tipo por negocio.
commissionMovementSchema.index(
  {
    business_owner_id: 1,
    type: 1,
    source_id: 1,
  },
  { unique: true },
);

// Consultas del historial de comisiones.
commissionMovementSchema.index({
  business_owner_id: 1,
  employee_id: 1,
  createdAt: -1,
});

commissionMovementSchema.index({
  business_owner_id: 1,
  sale_id: 1,
  createdAt: -1,
});

commissionMovementSchema.index({
  business_owner_id: 1,
  createdAt: -1,
});

export const CommissionMovement = mongoose.model<ICommissionMovement>(
  "CommissionMovement",
  commissionMovementSchema,
);
