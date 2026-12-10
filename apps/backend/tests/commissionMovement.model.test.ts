import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import {
  CommissionMovement,
  CommissionMovementType,
  CommissionSourceType,
} from "../models/CommissionMovement.js";

const objectId = () => new mongoose.Types.ObjectId();

const validMovement = (overrides: Record<string, unknown> = {}) => {
  const saleId = objectId();

  return {
    business_owner_id: objectId(),
    employee_id: objectId(),
    employee_name_snapshot: "Empleado de prueba",
    sale_id: saleId,
    source_type: CommissionSourceType.SALE,
    source_id: saleId,
    type: CommissionMovementType.CASH_SALE,
    base_amount_usd: "100.00",
    commission_percentage: "5.00",
    amount_usd: "5.00",
    reference_movement_id: null,
    created_by: objectId(),
    ...overrides,
  };
};

async function expectFieldError(
  data: Record<string, unknown>,
  field: string,
) {
  const error = await new CommissionMovement(data)
    .validate()
    .then(() => null)
    .catch((validationError: unknown) => validationError);

  expect(error).toBeInstanceOf(mongoose.Error.ValidationError);

  const validationError = error as mongoose.Error.ValidationError;
  expect(validationError.errors[field]).toBeDefined();
}

describe("CommissionMovement — validación del modelo", () => {
  it("acepta una comisión por venta de contado", async () => {
    const movement = new CommissionMovement(validMovement());

    await expect(movement.validate()).resolves.toBeUndefined();
  });

  it("acepta una comisión por abono de venta a crédito", async () => {
    const movement = new CommissionMovement(
      validMovement({
        type: CommissionMovementType.CREDIT_PAYMENT,
        source_type: CommissionSourceType.PAYMENT,
        source_id: objectId(),
        base_amount_usd: "40.00",
        amount_usd: "2.00",
      }),
    );

    await expect(movement.validate()).resolves.toBeUndefined();
  });

  it("acepta una compensación negativa por anulación", async () => {
    const movement = new CommissionMovement(
      validMovement({
        type: CommissionMovementType.CANCELLATION,
        amount_usd: "-5.00",
        reference_movement_id: objectId(),
      }),
    );

    await expect(movement.validate()).resolves.toBeUndefined();
  });

  it("rechaza un importe distinto de la comisión calculada", async () => {
    await expectFieldError(
      validMovement({ amount_usd: "4.99" }),
      "amount_usd",
    );
  });

  it("aplica redondeo ROUND_HALF_UP al medio centavo", async () => {
    const movement = new CommissionMovement(
      validMovement({
        base_amount_usd: "1.00",
        commission_percentage: "0.50",
        amount_usd: "0.01",
      }),
    );

    await expect(movement.validate()).resolves.toBeUndefined();
  });

  it("rechaza una base con más de dos decimales", async () => {
    await expectFieldError(
      validMovement({
        base_amount_usd: "100.001",
        amount_usd: "5.00",
      }),
      "base_amount_usd",
    );
  });

  it("rechaza un porcentaje con más de dos decimales", async () => {
    await expectFieldError(
      validMovement({
        commission_percentage: "5.001",
        amount_usd: "5.00",
      }),
      "commission_percentage",
    );
  });

  it("rechaza un importe con más de dos decimales", async () => {
    await expectFieldError(
      validMovement({ amount_usd: "5.001" }),
      "amount_usd",
    );
  });

  it("rechaza una comisión con porcentaje cero", async () => {
    await expectFieldError(
      validMovement({
        commission_percentage: "0",
        amount_usd: "0.01",
      }),
      "amount_usd",
    );
  });

  it("rechaza una comisión con porcentaje superior a 100", async () => {
    await expectFieldError(
      validMovement({
        commission_percentage: "100.01",
        amount_usd: "100.01",
      }),
      "commission_percentage",
    );
  });

  it("rechaza una compensación con importe positivo", async () => {
    await expectFieldError(
      validMovement({
        type: CommissionMovementType.CANCELLATION,
        amount_usd: "5.00",
        reference_movement_id: objectId(),
      }),
      "amount_usd",
    );
  });

  it("rechaza una comisión normal con importe negativo", async () => {
    await expectFieldError(
      validMovement({ amount_usd: "-5.00" }),
      "amount_usd",
    );
  });

  it("rechaza una venta de contado cuyo source_id no coincide con sale_id", async () => {
    await expectFieldError(
      validMovement({ source_id: objectId() }),
      "source_id",
    );
  });

  it("rechaza una compensación sin movimiento original", async () => {
    await expectFieldError(
      validMovement({
        type: CommissionMovementType.CANCELLATION,
        amount_usd: "-5.00",
      }),
      "reference_movement_id",
    );
  });

  it("rechaza un documento sin base de cálculo", async () => {
    await expectFieldError(
      validMovement({ base_amount_usd: undefined }),
      "base_amount_usd",
    );
  });

  it("declara un índice único por negocio, tipo y origen", () => {
    const indexes = CommissionMovement.schema.indexes();

    expect(
      indexes.some(([keys, options]) =>
        keys.business_owner_id === 1 &&
        keys.type === 1 &&
        keys.source_id === 1 &&
        options.unique === true
      ),
    ).toBe(true);
  });
});
