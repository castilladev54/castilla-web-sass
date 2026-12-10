import { describe, it, expect } from "vitest";
import { Sale } from "../models/Sale.js";

describe("Sale - commission_percentage_snapshot", () => {
  it("debe registrar el snapshot como Decimal128", () => {
    expect(
      Sale.schema.path("commission_percentage_snapshot")?.instance,
    ).toBe("Decimal128");
  });

  it("debe mantener sold_by como ObjectId", () => {
    expect(Sale.schema.path("sold_by")?.instance).toBe("ObjectId");
  });

  it("debe permitir ventas históricas sin snapshot", () => {
    const sale = new Sale({
      business_owner_id: "507f1f77bcf86cd799439011",
      sold_by: "507f1f77bcf86cd799439011",
      total_amount: "100.00",
      payment_method: "Efectivo",
    });

    expect(sale.commission_percentage_snapshot).toBeNull();
  });

  it("debe aceptar un porcentaje congelado con precisión decimal", () => {
    const sale = new Sale({
      business_owner_id: "507f1f77bcf86cd799439011",
      sold_by: "507f1f77bcf86cd799439012",
      total_amount: "100.00",
      payment_method: "Efectivo",
      commission_percentage_snapshot: "2.50",
    });

    expect(
      sale.commission_percentage_snapshot?.toString(),
    ).toBe("2.5");
  });
});
