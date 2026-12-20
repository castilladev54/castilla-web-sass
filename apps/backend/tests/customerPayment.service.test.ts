import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import Big from 'big.js';

import { User } from '../models/User.js';
import { Branch } from '../models/Branch.js';
import { Customer } from '../models/Customer.js';
import { CashShift } from '../models/CashShift.model.js';
import { Sale } from '../models/Sale.js';
import { CustomerPayment } from '../models/CustomerPayment.js';
import { Product } from '../models/Product.js';
import { Inventory } from '../models/Inventory.js';
import { StockMovement, StockMovementType } from '../models/StockMovement.js';
import { Category } from '../models/Category.js';
import { ExchangeRate } from '../models/ExchangeRate.js';
import {
  CommissionMovement,
  CommissionMovementType,
  CommissionSourceType,
} from '../models/CommissionMovement.js';

import {
  registerCustomerPayment,
  SaleNotFoundError,
  SaleNotCreditError,
  InvalidSaleStatusError,
  SaleMissingCustomerError,
  OverpaymentError,
  InvalidPaymentError,
  CashShiftNotFoundError,
  roundToTwoDecimals,
} from '../services/customerPayment.service.js';

let mongoReplSet: MongoMemoryReplSet;

beforeAll(async () => {
  mongoReplSet = await MongoMemoryReplSet.create({
    binary: {
      version: '7.0.14',
    },
    replSet: { count: 1 },
    instanceOpts: [
      {
        launchTimeout: 60000,
      },
    ],
  });
  const mongoUri = mongoReplSet.getUri();

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await mongoose.connect(mongoUri);
  await new Promise((r) => setTimeout(r, 1500));

  // Sincronizar índices requeridos
  await CustomerPayment.syncIndexes();
  await Sale.syncIndexes();
  await CashShift.syncIndexes();
  await CommissionMovement.syncIndexes();
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoReplSet) {
    await mongoReplSet.stop();
  }
});

afterEach(async () => {
  await CustomerPayment.deleteMany({});
  await Sale.deleteMany({});
  await CashShift.deleteMany({});
  await Customer.deleteMany({});
  await Branch.deleteMany({});
  await User.deleteMany({});
  await Product.deleteMany({});
  await Inventory.deleteMany({});
  await StockMovement.deleteMany({});
  await Category.deleteMany({});
  vi.clearAllMocks();
  await ExchangeRate.deleteMany({});
  await CommissionMovement.deleteMany({});
});

// ─── HELPERS PARA GENERACIÓN DE CONTEXTO DE PRUEBA ──────────────────────────

const createTestContext = async () => {
  const businessOwner = await User.create({
    name: 'Owner Test',
    email: `owner_${Date.now()}_${Math.random()}@example.com`,
    password: 'password123',
    role: 'admin',
  });

  const actor = await User.create({
    name: 'Cashier Test',
    email: `cashier_${Date.now()}_${Math.random()}@example.com`,
    password: 'password123',
    role: 'employee',
  });

  const branch = await Branch.create({
    name: 'Sucursal Central',
    address: 'Av. Libertador 100',
    owner_id: businessOwner._id,
    is_active: true,
  });

  const shift = await CashShift.create({
    branch_id: branch._id,
    cashier_id: actor._id,
    user_id: actor._id,
    status: 'OPEN',
    opening_balance: 100,
  });

  const customer = await Customer.create({
    name: 'Cliente Frecuente',
    email: 'cliente@example.com',
    document_id: `V-${Date.now()}`,
    businessOwnerId: businessOwner._id,
    isActive: true,
  });

  return {
    businessOwnerId: businessOwner._id.toString(),
    actorId: actor._id.toString(),
    branchId: branch._id.toString(),
    shiftId: shift._id.toString(),
    customerId: customer._id.toString(),
  };
};
const createCommercialRate = async (
  businessOwnerId: string,
  rate: string,
) => {
  const VE_OFFSET_MS = 4 * 60 * 60 * 1000;
  const nowVE = new Date(Date.now() - VE_OFFSET_MS);

  const date = new Date(
    Date.UTC(
      nowVE.getUTCFullYear(),
      nowVE.getUTCMonth(),
      nowVE.getUTCDate(),
      0,
      0,
      0,
      0,
    ) + VE_OFFSET_MS,
  );

  return ExchangeRate.create({
    customer_id: new mongoose.Types.ObjectId(businessOwnerId),
    rate,
    date,
    is_manual_override: true,
  });
};
const createSale = async (
  ctx: {
    businessOwnerId: string;
    branchId: string;
    shiftId: string;
    customerId?: string | null;
  },
  overrides: Record<string, any> = {}
) => {
  return Sale.create({
    business_owner_id: ctx.businessOwnerId,
    branch_id: ctx.branchId,
    shift_id: ctx.shiftId,
    customer_id: ctx.customerId ?? null,
    total_amount: '100.00',
    payment_method: 'Efectivo',
    status: 'pending',
    is_credit_sale: true,
    ...overrides,
  });
};

describe('CustomerPayment Service — Pruebas del Servicio', () => {
  // ─── 1. Abono parcial ─────────────────────────────────────────────────────
  it('Abono parcial: Se crea un CustomerPayment y la venta sigue pendiente', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '40.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-${Date.now()}`,
    });

    expect(result.payment).toBeDefined();
    expect(result.payment.amount_received.toString()).toBe('40');
    expect(result.payment.amount_applied_usd.toString()).toBe('40');
    expect(result.payment.currency).toBe('USD');
    expect(result.payment.received_by.toString()).toBe(ctx.actorId);
    expect(result.payment.shift_id.toString()).toBe(ctx.shiftId);
    expect(result.remainingBalance).toBe('60.00');

    const saleInDb = await Sale.findById(sale._id);
    expect(saleInDb).not.toBeNull();
    expect(saleInDb!.status).toBe('pending');
    expect(saleInDb!.total_amount.toString()).toBe('100');

    const paymentsCount = await CustomerPayment.countDocuments({
      sale_id: sale._id,
    });
    expect(paymentsCount).toBe(1);
  });


  // ─── 2. Pago total ────────────────────────────────────────────────────────
  it('Pago total en una exhibición: La venta pasa a completed', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '100.00',
      currency: 'USD',
      paymentMethod: 'Transferencia',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-full-${Date.now()}`,
    });

    expect(result.remainingBalance).toBe('0.00');

    // La venta debe pasar a completed
    const saleInDb = await Sale.findById(sale._id);
    expect(saleInDb!.status).toBe('completed');
    expect(saleInDb!.total_amount.toString()).toBe('100');
  });

  it('Pago total en abonos acumulados: La venta pasa a completed al liquidar el saldo', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    // Primer abono: $40.00
    const res1 = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '40.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-p1-${Date.now()}`,
    });
    expect(res1.remainingBalance).toBe('60.00');

    const saleMid = await Sale.findById(sale._id);
    expect(saleMid!.status).toBe('pending');

    // Segundo abono: $60.00 (liquida el total)
    const res2 = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '60.00',
      currency: 'USD',
      paymentMethod: 'Tarjeta',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-p2-${Date.now()}`,
    });
    expect(res2.remainingBalance).toBe('0.00');

    const saleFinal = await Sale.findById(sale._id);
    expect(saleFinal!.status).toBe('completed');
    expect(saleFinal!.total_amount.toString()).toBe('100');

    const totalPayments = await CustomerPayment.countDocuments({ sale_id: sale._id });
    expect(totalPayments).toBe(2);
  });

  // ─── 3. Sobrepago ─────────────────────────────────────────────────────────
  it('Sobrepago inicial: Se rechaza y no se registra ningún pago', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '100.01',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-over-${Date.now()}`,
      })
    ).rejects.toThrow(OverpaymentError);

    // No se registra ningún pago
    const count = await CustomerPayment.countDocuments({ sale_id: sale._id });
    expect(count).toBe(0);

    // Venta sigue intacta
    const saleInDb = await Sale.findById(sale._id);
    expect(saleInDb!.status).toBe('pending');
    expect(saleInDb!.total_amount.toString()).toBe('100');
  });

  it('Sobrepago parcial: Se rechaza si el abono supera el saldo remanente', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    // Abono de $70.00 (saldo restante: $30.00)
    await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '70.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-70-${Date.now()}`,
    });

    // Intento de abono de $30.01
    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '30.01',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-over2-${Date.now()}`,
      })
    ).rejects.toThrow(OverpaymentError);

    // En BD solo permanece el primer pago
    const count = await CustomerPayment.countDocuments({ sale_id: sale._id });
    expect(count).toBe(1);

    const saleInDb = await Sale.findById(sale._id);
    expect(saleInDb!.status).toBe('pending');
  });

  // ─── 4. Venta ajena ───────────────────────────────────────────────────────
  it('Venta ajena: No se revela ni modifica una venta de otro negocio', async () => {
    const ctxA = await createTestContext();
    const ctxB = await createTestContext();

    const saleA = await createSale(ctxA, { total_amount: '100.00' });

    // Operador de Negocio B intenta registrar un abono sobre la venta de Negocio A
    await expect(
      registerCustomerPayment({
        saleId: saleA._id.toString(),
        businessOwnerId: ctxB.businessOwnerId, // Tenant diferente
        actorId: ctxB.actorId,
        shiftId: ctxB.shiftId,
        amountReceived: '50.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-foreign-${Date.now()}`,
      })
    ).rejects.toThrow(SaleNotFoundError);

    // No se crea abono y la venta ajena no se altera
    const paymentsCount = await CustomerPayment.countDocuments();
    expect(paymentsCount).toBe(0);

    const saleAAfter = await Sale.findById(saleA._id);
    expect(saleAAfter!.status).toBe('pending');
  });

  // ─── 5. Sin cliente ───────────────────────────────────────────────────────
  it('Sin cliente: Se rechaza la operación', async () => {
    const ctx = await createTestContext();
    const saleWithoutCustomer = await createSale(ctx, {
      total_amount: '100.00',
      customer_id: null,
    });

    await expect(
      registerCustomerPayment({
        saleId: saleWithoutCustomer._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '50.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-nocust-${Date.now()}`,
      })
    ).rejects.toThrow(SaleMissingCustomerError);

    const paymentsCount = await CustomerPayment.countDocuments();
    expect(paymentsCount).toBe(0);
  });

  // ─── 6. Venta anulada o completada ────────────────────────────────────────
  it('Venta completada: Se rechaza el abono', async () => {
    const ctx = await createTestContext();
    const completedSale = await createSale(ctx, {
      total_amount: '100.00',
      status: 'completed',
    });

    await expect(
      registerCustomerPayment({
        saleId: completedSale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '10.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-comp-${Date.now()}`,
      })
    ).rejects.toThrow(InvalidSaleStatusError);

    const paymentsCount = await CustomerPayment.countDocuments();
    expect(paymentsCount).toBe(0);
  });

  it('Venta anulada: Se rechaza el abono', async () => {
    const ctx = await createTestContext();
    const cancelledSale = await createSale(ctx, {
      total_amount: '100.00',
      status: 'cancelled',
    });

    await expect(
      registerCustomerPayment({
        saleId: cancelledSale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '10.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-canc-${Date.now()}`,
      })
    ).rejects.toThrow(InvalidSaleStatusError);

    const paymentsCount = await CustomerPayment.countDocuments();
    expect(paymentsCount).toBe(0);
  });

  it('Venta que no es a crédito: Se rechaza con SaleNotCreditError y no se crea ningún pago', async () => {
    const ctx = await createTestContext();
    const nonCreditSale = await createSale(ctx, {
      total_amount: '100.00',
      status: 'pending',
      is_credit_sale: false,
    });

    await expect(
      registerCustomerPayment({
        saleId: nonCreditSale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '10.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-noncredit-${Date.now()}`,
      })
    ).rejects.toThrow(SaleNotCreditError);

    // No se crea ningún CustomerPayment
    const paymentsCount = await CustomerPayment.countDocuments({ sale_id: nonCreditSale._id });
    expect(paymentsCount).toBe(0);

    // La venta conserva su estado original
    const saleInDb = await Sale.findById(nonCreditSale._id);
    expect(saleInDb).not.toBeNull();
    expect(saleInDb!.status).toBe('pending');
    expect(saleInDb!.is_credit_sale).toBe(false);
    expect(saleInDb!.total_amount.toString()).toBe('100');
  });

  // ─── 7. Pago en VES ───────────────────────────────────────────────────────
  it('Pago en VES: Se calcula correctamente el importe aplicado en USD con tasa COMERCIAL', async () => {
    const ctx = await createTestContext();
    await createCommercialRate(ctx.businessOwnerId, '50.00');

    const seller = await User.create({
      name: 'Vendedor VES',
      email: `seller_ves_${Date.now()}@example.com`,
      password: 'password123',
      role: 'employee',
      owner_id: new mongoose.Types.ObjectId(ctx.businessOwnerId),
      commission_percentage: mongoose.Types.Decimal128.fromString('10.00'),
    });

    const sale = await createSale(ctx, {
      total_amount: '100.00',
      sold_by: seller._id,
      commission_percentage_snapshot: '10.00',
      employee_name_snapshot: 'Vendedor VES',
    });

    // 1000.00 VES / 50.00 (tasa) = 20.00 USD aplicados
    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '1000.00',
      currency: 'VES',
      exchangeRate: '50.00',
      exchangeRateType: 'COMERCIAL',
      paymentMethod: 'Pago Movil',
      paymentReference: 'REF-PAGO-MOVIL-001',
      idempotencyKey: `idem-ves-${Date.now()}`,
    });

    expect(result.payment.currency).toBe('VES');
    expect(result.payment.amount_received.toString()).toBe('1000');
    expect(result.payment.exchange_rate.toString()).toBe('50');
    expect(result.payment.exchange_rate_type).toBe('COMERCIAL');
    expect(result.payment.amount_applied_usd.toString()).toBe('20');
    expect(result.remainingBalance).toBe('80.00');
    expect(result.commission).toEqual({
      percentage: '10.00',
      amountUSD: '2.00',
    });
    expect(result.payment.payment_reference).toBe(
      'REF-PAGO-MOVIL-001',
    );

    expect(result.payment.commission_exchange_rate.toString()).toBe('50');

    const paymentInDb = await CustomerPayment.findById(result.payment._id);
    expect(paymentInDb!.amount_applied_usd.toString()).toBe('20');

    const movement = await CommissionMovement.findOne({
      sale_id: sale._id,
      type: CommissionMovementType.CREDIT_PAYMENT,
    });

    expect(movement).not.toBeNull();
    expect(movement!.base_amount_usd.toString()).toBe('20');
    expect(movement!.amount_usd.toString()).toBe('2');
    expect(movement!.employee_id.toString()).toBe(seller._id.toString());
    expect(movement!.source_id.toString()).toBe(result.payment._id.toString());

    expect(movement!.employee_name_snapshot).toBe('Vendedor VES');
    expect(movement!.commission_percentage.toString()).toBe('10');
  });


  it('Pago en VES con redondeo financiero: aplica regla ROUND_HALF_UP a dos decimales', async () => {
    const ctx = await createTestContext();
    await createCommercialRate(ctx.businessOwnerId, '51.25');
    const sale = await createSale(ctx, { total_amount: '100.00' });

    // 100.00 VES / 51.25 = 1.95121951219512195122 -> redondeo half-up = 1.95 USD
    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '100.00',
      currency: 'VES',
      exchangeRate: '51.25',
      exchangeRateType: 'COMERCIAL',
      paymentMethod: 'Transferencia',
      paymentReference: 'REF-TRANSFERENCIA-001',
      idempotencyKey: `idem-ves-round-${Date.now()}`,
    });

    expect(result.payment.amount_applied_usd.toString()).toBe('1.95');
    // Saldo restante: 100 - 1.95 = 98.05
    expect(result.remainingBalance).toBe('98.05');
  });


  it('Pago en VES sin tasa o con NO_APLICA se rechaza', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '100.00',
        currency: 'VES',
        exchangeRate: undefined,
        exchangeRateType: 'NO_APLICA',
        paymentMethod: 'Pago Movil',
        idempotencyKey: `idem-invalid-ves-${Date.now()}`,
      }),
    ).rejects.toThrow(InvalidPaymentError);
  });

  // ─── 8. Clave repetida ────────────────────────────────────────────────────
  it('Clave repetida: No se duplica el pago ni la comisión', async () => {
    const ctx = await createTestContext();

    const seller = await User.create({
      name: 'Vendedor Idempotencia',
      email: `seller_idem_${Date.now()}@example.com`,
      password: 'password123',
      role: 'employee',
      owner_id: new mongoose.Types.ObjectId(ctx.businessOwnerId),
    });

    const sale = await createSale(ctx, {
      total_amount: '100.00',
      sold_by: seller._id,
      commission_percentage_snapshot: '10.00',
      employee_name_snapshot: 'Vendedor Idempotencia',
    });

    const sharedKey = `shared-idempotency-key-${Date.now()}`;

    const paymentInput = {
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '30.00',
      currency: 'USD' as const,
      paymentMethod: 'Efectivo' as const,
      exchangeRateType: 'NO_APLICA' as const,
      idempotencyKey: sharedKey,
    };

    const res1 = await registerCustomerPayment(paymentInput);

    expect(res1.payment).toBeDefined();
    expect(res1.remainingBalance).toBe('70.00');

    expect(res1.commission).toEqual({
      percentage: '10.00',
      amountUSD: '3.00',
    });

    const res2 = await registerCustomerPayment(paymentInput);

    expect(res2.payment._id.toString()).toBe(res1.payment._id.toString());
    expect(res2.isDuplicate).toBe(true);
    expect(res2.remainingBalance).toBe('70.00');
    expect(res2.commission).toEqual({
      percentage: '10.00',
      amountUSD: '3.00',
    });

    const count = await CustomerPayment.countDocuments({
      idempotency_key: sharedKey,
    });

    expect(count).toBe(1);

    const allPayments = await CustomerPayment.find({
      sale_id: sale._id,
    });

    expect(allPayments).toHaveLength(1);

    const movements = await CommissionMovement.find({
      sale_id: sale._id,
      type: CommissionMovementType.CREDIT_PAYMENT,
    });

    expect(movements).toHaveLength(1);
    expect(movements[0].source_id.toString()).toBe(
      res1.payment._id.toString(),
    );
    expect(movements[0].amount_usd.toString()).toBe('3');
  });


  it('Clave repetida con datos incompatibles: Se rechaza con InvalidPaymentError', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });
    const sharedKey = `shared-incompatible-key-${Date.now()}`;

    // Primer abono con $30.00 en Efectivo
    await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '30.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: sharedKey,
    });

    // Reutilizar la misma clave con importe diferente ($40.00)
    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '40.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: sharedKey,
      })
    ).rejects.toThrow(InvalidPaymentError);

    // Reutilizar la misma clave con método de pago diferente
    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '30.00',
        currency: 'USD',
        paymentMethod: 'Tarjeta',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: sharedKey,
      })
    ).rejects.toThrow(InvalidPaymentError);
  });


  it('Pago en USD con tasa comercial disponible: guarda la tasa histórica para la comisión en VES', async () => {
    const ctx = await createTestContext();

    await createCommercialRate(ctx.businessOwnerId, '50.00');

    const sale = await createSale(ctx, {
      total_amount: '100.00',
    });

    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '25.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-usd-rate-${Date.now()}`,
    });

    expect(result.payment.currency).toBe('USD');
    expect(result.payment.amount_received.toString()).toBe('25');
    expect(result.payment.amount_applied_usd.toString()).toBe('25');

    // USD no debe guardar exchange_rate.
    expect(result.payment.exchange_rate).toBeNull();

    // La tasa comercial se conserva para expresar la comisión en VES.
    expect(
      result.payment.commission_exchange_rate?.toString(),
    ).toBe('50');

    expect(result.remainingBalance).toBe('75.00');
  });


  it('Pago en USD sin tasa comercial disponible: permite el pago y guarda comisión sin tasa VES', async () => {
    const ctx = await createTestContext();

    const sale = await createSale(ctx, {
      total_amount: '100.00',
    });

    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '25.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-usd-no-rate-${Date.now()}`,
    });

    expect(result.payment.currency).toBe('USD');
    expect(result.payment.amount_received.toString()).toBe('25');
    expect(result.payment.amount_applied_usd.toString()).toBe('25');

    // El pago USD sigue sin utilizar exchange_rate.
    expect(result.payment.exchange_rate).toBeNull();

    // No se inventa ni se utiliza una tasa actual posteriormente.
    expect(result.payment.commission_exchange_rate).toBeNull();

    expect(result.remainingBalance).toBe('75.00');
  });

  it('Clave repetida con referencia bancaria diferente: rechaza el reintento y conserva la referencia original', async () => {
    const ctx = await createTestContext();

    await createCommercialRate(ctx.businessOwnerId, '50.00');

    const sale = await createSale(ctx, {
      total_amount: '100.00',
    });

    const sharedKey = `shared-reference-key-${Date.now()}`;

    const paymentInput = {
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '1000.00',
      currency: 'VES' as const,
      paymentMethod: 'Transferencia' as const,
      exchangeRate: '50.00',
      exchangeRateType: 'COMERCIAL' as const,
      paymentReference: 'REF-ORIGINAL-001',
      idempotencyKey: sharedKey,
    };

    const original = await registerCustomerPayment(paymentInput);

    expect(original.payment.payment_reference).toBe('REF-ORIGINAL-001');

    await expect(
      registerCustomerPayment({
        ...paymentInput,
        paymentReference: 'REF-ALTERADA-002',
      }),
    ).rejects.toThrow(InvalidPaymentError);

    const payments = await CustomerPayment.find({
      idempotency_key: sharedKey,
    });

    expect(payments).toHaveLength(1);
    expect(payments[0].payment_reference).toBe('REF-ORIGINAL-001');
  });

  // ─── 9. Fallo transaccional ───────────────────────────────────────────────
  it('Fallo transaccional: No queda el pago guardado con el estado de la venta desactualizado', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '50.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `idem-fail-${Date.now()}`,
        _testSimulateFailureAfterPayment: true,
      }),
    ).rejects.toThrow('Simulated transaction failure after payment creation');

    const paymentsCount = await CustomerPayment.countDocuments({
      sale_id: sale._id,
    });

    expect(paymentsCount).toBe(0);

    const saleInDb = await Sale.findById(sale._id);

    expect(saleInDb).not.toBeNull();
    expect(saleInDb!.status).toBe('pending');
    expect(saleInDb!.total_amount.toString()).toBe('100');
  });

  it('CREDIT_PAYMENT: revierte el abono si falla la creación de la comisión', async () => {
    const ctx = await createTestContext();

    const seller = await User.create({
      name: 'Vendedor Rollback',
      email: `seller_rollback_${Date.now()}@example.com`,
      password: 'password123',
      role: 'employee',
      owner_id: new mongoose.Types.ObjectId(ctx.businessOwnerId),
    });

    const sale = await createSale(ctx, {
      total_amount: '100.00',
      sold_by: seller._id,
      commission_percentage_snapshot: '10.00',
      employee_name_snapshot: 'Vendedor Rollback',
    });

    const createSpy = vi
      .spyOn(CommissionMovement, 'create')
      .mockRejectedValueOnce(new Error('Commission ledger failure'));

    try {
      await expect(
        registerCustomerPayment({
          saleId: sale._id.toString(),
          businessOwnerId: ctx.businessOwnerId,
          actorId: ctx.actorId,
          shiftId: ctx.shiftId,
          amountReceived: '50.00',
          currency: 'USD',
          paymentMethod: 'Efectivo',
          exchangeRateType: 'NO_APLICA',
          idempotencyKey: `idem-commission-rollback-${Date.now()}`,
        }),
      ).rejects.toThrow('Commission ledger failure');
    } finally {
      createSpy.mockRestore();
    }

    expect(
      await CustomerPayment.countDocuments({ sale_id: sale._id }),
    ).toBe(0);

    expect(
      await CommissionMovement.countDocuments({ sale_id: sale._id }),
    ).toBe(0);

    const saleInDb = await Sale.findById(sale._id);

    expect(saleInDb).not.toBeNull();
    expect(saleInDb!.status).toBe('pending');
    expect(saleInDb!.total_amount.toString()).toBe('100');
  });

  // ─── 10. Dos pagos concurrentes ───────────────────────────────────────────
  it('Dos pagos concurrentes: El saldo nunca queda negativo ni se acepta un sobrepago', async () => {
    const ctx = await createTestContext();
    // Venta con deuda total de $50.00
    const sale = await createSale(ctx, { total_amount: '50.00' });

    // Dos operadores intentan cobrar simultáneamente $30.00 cada uno ($60.00 total > $50.00 de deuda)
    const p1 = registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '30.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `concurrent-A-${Date.now()}`,
    });

    const p2 = registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '30.00',
      currency: 'USD',
      paymentMethod: 'Transferencia',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `concurrent-B-${Date.now()}`,
    });

    const results = await Promise.allSettled([p1, p2]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    // Exactamente 1 debe ganar y 1 debe ser rechazado por sobrepago
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    const rejectionReason = (rejected[0] as PromiseRejectedResult).reason;
    expect(rejectionReason).toBeInstanceOf(OverpaymentError);

    // El saldo en BD nunca queda negativo: exactamente 1 pago de $30.00
    const payments = await CustomerPayment.find({ sale_id: sale._id });
    expect(payments.length).toBe(1);
    expect(payments[0].amount_applied_usd.toString()).toBe('30');

    // La venta permanece en 'pending' con saldo remanente de $20.00
    const saleInDb = await Sale.findById(sale._id);
    expect(saleInDb!.status).toBe('pending');
  });

  it('Dos pagos concurrentes complementarios: se serializan y la venta pasa a completed', async () => {
    const ctx = await createTestContext();
    // Venta de $50.00
    const sale = await createSale(ctx, { total_amount: '50.00' });

    // Dos pagos que juntos liquidan exactamente la deuda ($30.00 + $20.00 = $50.00)
    const p1 = registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '30.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `comp-A-${Date.now()}`,
    });

    const p2 = registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '20.00',
      currency: 'USD',
      paymentMethod: 'Zelle',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `comp-B-${Date.now()}`,
    });

    const results = await Promise.allSettled([p1, p2]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBe(2);

    // Ambos pagos guardados
    const payments = await CustomerPayment.find({ sale_id: sale._id });
    expect(payments.length).toBe(2);

    // Venta pasa a completed
    const saleInDb = await Sale.findById(sale._id);
    expect(saleInDb!.status).toBe('completed');
  });

  // ─── 11. Inventario ───────────────────────────────────────────────────────
  it('Inventario: El stock y los movimientos de inventario permanecen intactos', async () => {
    const ctx = await createTestContext();

    const category = await Category.create({
      name: 'Cat Test',
      user: ctx.businessOwnerId,
    });

    const product = await Product.create({
      name: 'Producto Intacto',
      price: '50.00',
      barcode: `BC-${Date.now()}`,
      unit_type: 'unidad',
      category: category._id,
      user: ctx.businessOwnerId,
    });

    const inventory = await Inventory.create({
      product_id: product._id,
      branch_id: ctx.branchId,
      owner_id: ctx.businessOwnerId,
      quantity: '45',
      min_stock_alert: '5',
    });

    const initialMovement = await StockMovement.create({
      inventory_id: inventory._id,
      product_id: product._id,
      branch_id: ctx.branchId,
      owner_id: ctx.businessOwnerId,
      type: StockMovementType.INITIAL_INVENTORY,
      quantity_change: '45',
      previous_quantity: '0',
      new_quantity: '45',
      created_by: ctx.actorId,
      reason: 'Conteo inicial',
    });

    const sale = await createSale(ctx, { total_amount: '100.00' });

    // Capturar métricas previas al abono
    const stockBefore = await Inventory.findById(inventory._id);
    const movementsCountBefore = await StockMovement.countDocuments();

    // Registrar abono
    await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '50.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `idem-inv-${Date.now()}`,
    });

    // Capturar métricas posteriores
    const stockAfter = await Inventory.findById(inventory._id);
    const movementsCountAfter = await StockMovement.countDocuments();

    // Comprobar que el inventario no se modificó
    expect(stockAfter!.quantity.toString()).toBe(stockBefore!.quantity.toString());
    expect(movementsCountAfter).toBe(movementsCountBefore);
  });

  it('Reintento sin turno: devuelve el abono original y conserva su turno', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });
    const idempotencyKey = `retry-closed-shift-${Date.now()}`;

    const paymentInput = {
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '30.00',
      currency: 'USD' as const,
      paymentMethod: 'Efectivo' as const,
      exchangeRateType: 'NO_APLICA' as const,
      idempotencyKey,
    };

    const original = await registerCustomerPayment(paymentInput);

    await CashShift.updateOne(
      { _id: ctx.shiftId },
      { $set: { status: 'CLOSED' } },
    );

    const retry = await registerCustomerPayment({
      ...paymentInput,
      shiftId: undefined,
    });

    expect(retry.isDuplicate).toBe(true);
    expect(retry.payment._id.toString()).toBe(original.payment._id.toString());
    expect(retry.payment.shift_id.toString()).toBe(ctx.shiftId);

    expect(
      await CustomerPayment.countDocuments({
        business_owner_id: ctx.businessOwnerId,
        idempotency_key: idempotencyKey,
      }),
    ).toBe(1);
  });

  it('Abono nuevo sin turno: se rechaza y no crea ningún pago', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: undefined,
        amountReceived: '30.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `new-payment-no-shift-${Date.now()}`,
      }),
    ).rejects.toThrow();

    expect(
      await CustomerPayment.countDocuments({ sale_id: sale._id }),
    ).toBe(0);
  });

  it('Política de precisión: Rechaza importes con más de dos decimales', async () => {
    const ctx = await createTestContext();
    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: ctx.shiftId,
        amountReceived: '10.005',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `decimal-overflow-${Date.now()}`,
      }),
    ).rejects.toThrow('El importe recibido no puede tener más de dos decimales.');
  });

  it('Garantía de contexto: Rechaza abono si el turno no pertenece a la sucursal de la venta', async () => {
    const ctx = await createTestContext();
    const otherBranch = await Branch.create({
      name: 'Otra Sucursal',
      address: 'Calle 2',
      owner_id: ctx.businessOwnerId,
      is_active: true,
    });
    const foreignShift = await CashShift.create({
      branch_id: otherBranch._id,
      cashier_id: ctx.actorId,
      user_id: ctx.actorId,
      status: 'OPEN',
      opening_balance: 100,
    });

    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: foreignShift._id.toString(),
        amountReceived: '10.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `branch-mismatch-${Date.now()}`,
      }),
    ).rejects.toThrow('El turno de caja no pertenece a la sucursal de la venta.');
  });

  it('Garantía de contexto: Rechaza abono si el turno no corresponde al operador autenticado', async () => {
    const ctx = await createTestContext();
    const otherCashier = await User.create({
      name: 'Otro Cajero',
      email: `other-${Date.now()}@example.com`,
      password: 'password123',
      role: 'employee',
    });
    const otherCashierShift = await CashShift.create({
      branch_id: ctx.branchId,
      cashier_id: otherCashier._id,
      user_id: otherCashier._id,
      status: 'OPEN',
      opening_balance: 100,
    });

    const sale = await createSale(ctx, { total_amount: '100.00' });

    await expect(
      registerCustomerPayment({
        saleId: sale._id.toString(),
        businessOwnerId: ctx.businessOwnerId,
        actorId: ctx.actorId,
        shiftId: otherCashierShift._id.toString(),
        amountReceived: '10.00',
        currency: 'USD',
        paymentMethod: 'Efectivo',
        exchangeRateType: 'NO_APLICA',
        idempotencyKey: `cashier-mismatch-${Date.now()}`,
      }),
    ).rejects.toThrow('El turno de caja no corresponde al operador autenticado.');
  });

  it('CREDIT_PAYMENT: atribuye la comisión al vendedor original, no al receptor del abono', async () => {
    const ctx = await createTestContext();

    // El vendedor es distinto del usuario que recibe el abono.
    const seller = await User.create({
      name: 'Vendedor Original',
      email: `seller_${Date.now()}@example.com`,
      password: 'password123',
      role: 'employee',
      owner_id: new mongoose.Types.ObjectId(ctx.businessOwnerId),
      commission_percentage: mongoose.Types.Decimal128.fromString('10.00'),
    });

    const sale = await createSale(ctx, {
      total_amount: '100.00',
      sold_by: seller._id,
      commission_percentage_snapshot: '10.00',
      employee_name_snapshot: 'Vendedor Original',
    });

    const result = await registerCustomerPayment({
      saleId: sale._id.toString(),
      businessOwnerId: ctx.businessOwnerId,
      actorId: ctx.actorId,
      shiftId: ctx.shiftId,
      amountReceived: '50.00',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: `commission-payment-${Date.now()}`,
    });

    expect(result.payment).toBeDefined();
    expect(result.commission).toEqual({
      percentage: '10.00',
      amountUSD: '5.00',
    });

    const movements = await CommissionMovement.find({
      sale_id: sale._id,
      type: CommissionMovementType.CREDIT_PAYMENT,
    });

    expect(movements).toHaveLength(1);

    const movement = movements[0];

    expect(movement.employee_id.toString()).toBe(seller._id.toString());
    expect(movement.employee_name_snapshot).toBe('Vendedor Original');
    expect(movement.created_by.toString()).toBe(ctx.actorId);
    expect(movement.source_type).toBe(CommissionSourceType.PAYMENT);
    expect(movement.source_id.toString()).toBe(result.payment._id.toString());
    expect(movement.base_amount_usd.toString()).toBe('50');
    expect(movement.commission_percentage.toString()).toBe('10');
    expect(movement.amount_usd.toString()).toBe('5');
  });


});

