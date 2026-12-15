import mongoose from "mongoose";
import Big from "big.js";
import { Sale } from "../models/Sale.js";
import { SaleDetail } from "../models/SaleDetail.js";
import { Product } from "../models/Product.js";
import { Inventory } from "../models/Inventory.js";
import { StockMovement, StockMovementType } from "../models/StockMovement.js";
import { Branch } from "../models/Branch.js";
import { Customer } from "../models/Customer.js";
import { CustomerPayment } from "../models/CustomerPayment.js";
import { User, ROLES } from "../models/User.js";
import { CommissionMovement, CommissionMovementType, CommissionSourceType } from "../models/CommissionMovement.js";
import {
  BusinessOwnerId,
  ActorId,
  ProductId,
  BranchId,
  CustomerId,
} from "../types/brands.js";
import type { PaymentMethod } from "@inventory/shared";
import { bumpBranchCacheVersion } from "../lib/redis.js";
import { InsufficientStockError, InvalidCustomerError } from "../lib/error.js";
import { toBigDecimal } from '../utils/decimal.js';
// ─── DTOs ────────────────────────────────────────────────────────────────────

export interface SaleItemInput {
  product_id: ProductId;
  quantity: string;
  unit_price: string;
}

// PaymentMethod importado de @inventory/shared

// ─── Crear Venta ─────────────────────────────────────────────────────────────

/**
 * Servicio transaccional para crear ventas.
 *
 * Garantías ACID:
 *   - Verifica que la sucursal destino existe y se encuentra activa (is_active: true)
 *   - Verifica ownership del producto (filtro tenant: user === businessOwnerId)
 *   - Decrementa BranchInventory.stock de forma atómica y condicionada a stock suficiente ($gte)
 *   - Si cualquier paso falla, MongoDB revierte todos los cambios
 *
 * @param businessOwnerId  ID del dueño del negocio (tenant)
 * @param soldBy           ID del operador que registra la venta
 * @param branchId         ID de la sucursal desde la que se vende (OBLIGATORIO)
 * @param items            Líneas de la venta
 * @param payment_method   Método de pago
 * @param exchange_rate    Tasa de cambio opcional
 * @param shiftId          ID del turno de caja activo (inyectado por ensureCashShiftOpen)
 */
export const createSaleProcess = async (
  businessOwnerId: BusinessOwnerId,
  soldBy: ActorId,
  branchId: BranchId,
  items: SaleItemInput[],
  payment_method: PaymentMethod,
  exchange_rate: string | null,
  shiftId: mongoose.Types.ObjectId | undefined,
  customerId: CustomerId | null,
  session: mongoose.ClientSession,
  status: "completed" | "pending" = "completed",
) => {
  // 0. Validar que la sucursal existe y está activa
  const branch = await Branch.findOne({
    _id: branchId,
    owner_id: businessOwnerId,
    is_active: true,
  }).session(session);

  if (!branch) {
    throw new Error("La sucursal de venta no existe o se encuentra inactiva.");
  }

  // 0.1 Validar al operador y congelar su porcentaje de comisión.
  // El propietario no genera comisión. Solo se permiten propietarios y empleados.
  let commissionPercentageSnapshot = "0.00";
  let employeeNameSnapshot: string | null = null;

  if (String(soldBy) === String(businessOwnerId)) {
    const owner = await User.findOne({
      _id: businessOwnerId,
      role: ROLES.TENANT_OWNER,
    })
      .select("_id")
      .session(session);

    if (!owner) {
      throw new Error("El propietario que registra la venta no es válido.");
    }
  } else {
    const employee = await User.findOne({
      _id: soldBy,
      role: ROLES.EMPLOYEE,
      owner_id: businessOwnerId,
    })
      .select("_id commission_percentage name")
      .session(session);

    if (!employee) {
      throw new Error(
        "El operador no es un empleado autorizado de este negocio.",
      );
    }

    employeeNameSnapshot = employee.name.trim();
    if (!employeeNameSnapshot) throw new Error("El nombre del empleado no es válido.");

    const percentageValue = employee.commission_percentage?.toString();

    if (!percentageValue) {
      throw new Error("El porcentaje de comisión del empleado no es válido.");
    }

    let percentage: Big;

    try {
      percentage = Big(percentageValue);
    } catch {
      throw new Error("El porcentaje de comisión del empleado no es válido.");
    }

    if (
      percentage.lt(0) ||
      percentage.gt(100) ||
      !percentage.eq(percentage.round(2))
    ) {
      throw new Error("El porcentaje de comisión del empleado no es válido.");
    }

    commissionPercentageSnapshot = percentage.toString();
  }

  // 0.5 Validar que el cliente pertenece al negocio y está activo (si se provee)
  if (customerId) {
    const customer = await Customer.findOne({
      _id: customerId,
      businessOwnerId: businessOwnerId,
      isActive: true,
    }).session(session);

    if (!customer) {
      throw new InvalidCustomerError(String(customerId));
    }
  }

  // 0.6 Validar que si la venta es a crédito / pendiente, requiera un cliente
  if (status === "pending" && !customerId) {
    throw new Error(
      "Una venta pendiente o a crédito requiere asociar un cliente.",
    );
  }

  let total_amount = "0";

  // OPTIMIZACIÓN: una sola consulta trae todos los productos (evita N+1).
  // El filtro de tenant (user === businessOwnerId) garantiza aislamiento multi-tenant.
  const productIds = items.map((i) => i.product_id);
  const products = await Product.find({
    _id: { $in: productIds },
    user: businessOwnerId,
  })
    .populate("category", "max_debt_limit")
    .session(session);
  const productsMap = new Map(products.map((p) => [p._id.toString(), p]));

  // Validar existencia/dueño de productos y computar total antes de modificar
  for (const item of items) {
    const product = productsMap.get(item.product_id.toString());
    if (!product) {
      throw new Error(
        `Producto con ID ${item.product_id} no encontrado o no te pertenece.`,
      );
    }

    // Fase 8: Backend Domain Validation
    const qty = Big(item.quantity);

    if (qty.lte(0)) {
      throw new Error(
        `La cantidad para el producto ${product.name} debe ser mayor a cero.`,
      );
    }
    if (product.unit_type === "unidad") {
      if (!qty.eq(qty.round(0, 0))) {
        // round mode 0 is ROUND_DOWN
        throw new Error(
          `El producto ${product.name} se vende por unidades y no acepta decimales.`,
        );
      }
    }

    const unitPrice = Big(item.unit_price);

    if (unitPrice.lt(0)) {
      throw new Error(
        `El precio del producto ${product.name} no puede ser negativo.`,
      );
    }

    const lineTotal = qty.times(unitPrice);
    total_amount = Big(total_amount).plus(lineTotal).toString();
  }

  // Decrementar stock en BranchInventory — mutación atómica.
  // El filtro $gte integra la validación de stock suficiente directamente en
  // la consulta de escritura, eliminando la ventana de race condition del
  // patrón Read-Modify-Write.
  for (const item of items) {
    const product = productsMap.get(item.product_id.toString())!;
    const qtyDecimal = mongoose.Types.Decimal128.fromString(item.quantity);
    const negQtyDecimal = mongoose.Types.Decimal128.fromString(
      Big(item.quantity).times(-1).toString(),
    );

    // TODO: Ajustar según tu regla de dominio real
    const allowNegativeStock = false;

    const preInventory = await Inventory.findOne({
      branch_id: branchId,
      product_id: item.product_id,
      owner_id: businessOwnerId,
    }).session(session);
    const previousQuantity =
      preInventory?.quantity ?? mongoose.Types.Decimal128.fromString("0");

    let result = await Inventory.findOneAndUpdate(
      {
        branch_id: branchId,
        product_id: item.product_id,
        owner_id: businessOwnerId,
        quantity: { $gte: qtyDecimal },
      },
      { $inc: { quantity: negQtyDecimal } },
      { session, new: true },
    );

    if (!result) {
      if (!allowNegativeStock) {
        throw new InsufficientStockError(
          product.name,
          item.product_id.toString(),
        );
      }

      result = await Inventory.findOneAndUpdate(
        {
          branch_id: branchId,
          product_id: item.product_id,
          owner_id: businessOwnerId,
        },
        {
          $inc: { quantity: negQtyDecimal },
          $setOnInsert: {
            min_stock_alert: mongoose.Types.Decimal128.fromString("0"),
          },
        },
        { session, new: true, upsert: true },
      );
    }

    if (!result) throw new Error("Error al actualizar inventario en la venta");
    // Registrar movimiento de stock (event sourcing)
    await StockMovement.create(
      [
        {
          inventory_id: result._id,
          product_id: item.product_id,
          branch_id: branchId,
          owner_id: businessOwnerId,
          type: StockMovementType.SALE,
          quantity_change: negQtyDecimal,
          previous_quantity: previousQuantity,
          new_quantity: result.quantity,
          reference_id: undefined, // se enlazará a la venta después de crearla
          created_by: soldBy,
        },
      ],
      { session },
    );
  }

  // Crear el documento de Venta (shift_id proviene del middleware de turno activo)
  const sale = new Sale({
    shift_id: shiftId,
    business_owner_id: businessOwnerId,
    customer_id: customerId ?? null,
    sold_by: soldBy,
    commission_percentage_snapshot: commissionPercentageSnapshot,
    employee_name_snapshot: employeeNameSnapshot,
    branch_id: branchId,
    total_amount,
    payment_method: (payment_method === "Pago Móvil"
      ? "Pago Movil"
      : payment_method) as any,
    exchange_rate,
    status: status || "completed",
    is_credit_sale: status === "pending",
  });
  await sale.save({ session });

  for (const item of items) {
    const detail = new SaleDetail({
      sale_id: sale._id,
      product_id: item.product_id,
      quantity: item.quantity,
      unit_price: item.unit_price,
    });

    await detail.save({ session });
  }

  // Comisión de ventas de contado: misma transacción que la venta.
  if (status === "completed" && employeeNameSnapshot !== null) {
    const percentage = toBigDecimal(
      commissionPercentageSnapshot,
      'commission_percentage_snapshot'
    );
    
    const baseAmount = toBigDecimal(
      sale.total_amount,
      'total_amount'
    ).round(2, Big.roundHalfUp);

    const commissionAmount = baseAmount.times(percentage).div(100).round(2, Big.roundHalfUp);

    if (percentage.gt(0) && baseAmount.gt(0) && commissionAmount.gt(0)) {
      await CommissionMovement.create([{
        business_owner_id: businessOwnerId,
        employee_id: soldBy,
        employee_name_snapshot: employeeNameSnapshot,
        sale_id: sale._id,
        source_type: CommissionSourceType.SALE,
        source_id: sale._id,
        type: CommissionMovementType.CASH_SALE,
        base_amount_usd: mongoose.Types.Decimal128.fromString(baseAmount.toString()),
        commission_percentage: mongoose.Types.Decimal128.fromString(percentage.toString()),
        amount_usd: mongoose.Types.Decimal128.fromString(commissionAmount.toString()),
        created_by: soldBy,
      }], { session });
    }
  }

  await bumpBranchCacheVersion(
    "products",
    String(businessOwnerId),
    String(branchId),
  );

  return sale;
};

// ─── Listar Ventas ────────────────────────────────────────────────────────────

export const fetchSales = async (
  businessOwnerId: BusinessOwnerId,
  sellerId: ActorId | null = null,
) => {
  const filter: Record<string, unknown> = {
    business_owner_id: businessOwnerId,
  };
  if (sellerId) filter.sold_by = sellerId;

  return Sale.find(filter)
    .populate("customer_id", "name email")
    .populate("sold_by", "name email")
    .sort({ createdAt: -1 })
    .lean();
};

// ─── Detalle de una Venta ─────────────────────────────────────────────────────

export const fetchSaleById = async (
  id: string,
  businessOwnerId: BusinessOwnerId,
  isEmployee = false,
) => {
  const filter = isEmployee
    ? { _id: id, sold_by: businessOwnerId }
    : { _id: id, business_owner_id: businessOwnerId };

  const sale = await Sale.findOne(filter)
    .populate("customer_id", "name email phone document_id address")
    .populate("sold_by", "name email")
    .populate("branch_id", "name address phone")
    .populate("business_owner_id", "name email")
    .lean();

  if (!sale) return null;

  const items = await SaleDetail.find({ sale_id: id })
    .populate("product_id", "name price unit_type")
    .lean();

  return { ...sale, items };
};

// ─── Editar Venta ─────────────────────────────────────────────────────────────

export interface UpdateSaleInput {
  items?: SaleItemInput[];
  payment_method?: PaymentMethod;
}

/**
 * Edita una venta dentro de una transacción.
 *
 * - Bloquea la venta por tenant antes de consultar abonos.
 * - No permite cambios financieros si existen abonos.
 * - No permite modificar el estado desde este proceso.
 * - Una solicitud sin cambios reales no modifica detalles ni inventario.
 */
export const updateSaleProcess = async (
  saleId: string,
  ownerId: BusinessOwnerId,
  { items, payment_method }: UpdateSaleInput,
  session: mongoose.ClientSession,
) => {
  // 1. Bloquear la venta dentro de la transacción y verificar tenant.
  const lockResult = await Sale.updateOne(
    {
      _id: saleId,
      business_owner_id: ownerId,
    },
    { $inc: { __v: 1 } },
    { session },
  );

  if (lockResult.matchedCount !== 1) {
    throw new Error("Venta no encontrada o no pertenece a tu negocio.");
  }

  // Leer la venta después de adquirir el bloqueo.
  const sale = await Sale.findOne({
    _id: saleId,
    business_owner_id: ownerId,
  }).session(session);

  if (!sale) {
    throw new Error("Venta no encontrada o no pertenece a tu negocio.");
  }

  if (sale.status === "cancelled") {
    throw new Error("No se puede editar una venta anulada.");
  }

  // 2. Comparar los artículos actuales con los recibidos.
  const originalDetails = await SaleDetail.find({
    sale_id: sale._id,
  }).session(session);

  const normalizeItems = (
    values: Array<{
      product_id: unknown;
      quantity: string | { toString(): string };
      unit_price: string | { toString(): string };
    }>,
  ) =>
    values
      .map((item) => ({
        product_id: String(item.product_id),
        quantity: Big(item.quantity.toString()).toString(),
        unit_price: Big(item.unit_price.toString()).toString(),
      }))
      .sort((a, b) =>
        `${a.product_id}:${a.quantity}:${a.unit_price}`.localeCompare(
          `${b.product_id}:${b.quantity}:${b.unit_price}`,
        ),
      );

  const itemsChanged =
    items !== undefined &&
    JSON.stringify(normalizeItems(items)) !==
    JSON.stringify(normalizeItems(originalDetails));

  const normalizedPaymentMethod =
    payment_method === "Pago Móvil" ? "Pago Movil" : payment_method;

  const paymentMethodChanged =
    normalizedPaymentMethod !== undefined &&
    normalizedPaymentMethod !== sale.payment_method;

  // 3. Consultar abonos después del bloqueo y dentro de la transacción.
  const existingPayment = await CustomerPayment.exists({
    sale_id: sale._id,
    business_owner_id: ownerId,
  }).session(session);

  if (existingPayment && (itemsChanged || paymentMethodChanged)) {
    throw new Error(
      "No se pueden modificar los productos, cantidades, precios ni método de pago de una venta que tiene abonos registrados.",
    );
  }

  // 4. Idempotencia: no guardar ni modificar inventario si nada cambió.
  if (!itemsChanged && !paymentMethodChanged) {
    return sale;
  }

  // 5. Si cambiaron los artículos, actualizar inventario y detalles.
  if (itemsChanged && items) {
    const effectiveBranchId = sale.branch_id as BranchId;

    const branch = await Branch.findOne({
      _id: effectiveBranchId,
      owner_id: ownerId,
    }).session(session);

    if (!branch) {
      throw new Error(
        "La sucursal de destino no existe o no pertenece a tu negocio.",
      );
    }

    // Restaurar las cantidades originales.
    for (const detail of originalDetails) {
      await Inventory.findOneAndUpdate(
        {
          branch_id: effectiveBranchId,
          product_id: detail.product_id,
          owner_id: ownerId,
        },
        { $inc: { quantity: detail.quantity } },
        { session, upsert: true },
      );
    }

    // Validar productos y calcular el nuevo total.
    const newProductIds = items.map((item) => item.product_id);

    const products = await Product.find({
      _id: { $in: newProductIds },
      user: ownerId,
    })
      .populate("category", "max_debt_limit")
      .session(session);

    const productsMap = new Map(
      products.map((product) => [product._id.toString(), product]),
    );

    let newTotal = Big("0");

    for (const item of items) {
      const product = productsMap.get(item.product_id.toString());

      if (!product) {
        throw new Error(
          `Producto con ID ${item.product_id} no encontrado o no te pertenece.`,
        );
      }

      const quantity = Big(item.quantity);

      if (quantity.lte(0)) {
        throw new Error(
          `La cantidad para el producto ${product.name} debe ser mayor a cero.`,
        );
      }

      if (
        product.unit_type === "unidad" &&
        !quantity.eq(quantity.round(0, 0))
      ) {
        throw new Error(
          `El producto ${product.name} se vende por unidades y no acepta decimales.`,
        );
      }

      const unitPrice = Big(item.unit_price);

      if (unitPrice.lt(0)) {
        throw new Error(
          `El precio del producto ${product.name} no puede ser negativo.`,
        );
      }

      newTotal = newTotal.plus(quantity.times(unitPrice));
    }

    // Mantener la regla existente: se permite inventario negativo.
    const allowNegativeStock = true;

    for (const item of items) {
      const product = productsMap.get(item.product_id.toString())!;

      const quantityDecimal =
        mongoose.Types.Decimal128.fromString(item.quantity);

      const negativeQuantity =
        mongoose.Types.Decimal128.fromString(
          Big(item.quantity).times(-1).toString(),
        );

      const previousInventory = await Inventory.findOne({
        branch_id: effectiveBranchId,
        product_id: item.product_id,
        owner_id: ownerId,
      }).session(session);

      const previousQuantity =
        previousInventory?.quantity ??
        mongoose.Types.Decimal128.fromString("0");

      let result = await Inventory.findOneAndUpdate(
        {
          branch_id: effectiveBranchId,
          product_id: item.product_id,
          owner_id: ownerId,
          quantity: { $gte: quantityDecimal },
        },
        { $inc: { quantity: negativeQuantity } },
        { session, returnDocument: "after" },
      );

      if (!result) {
        if (!allowNegativeStock) {
          throw new InsufficientStockError(
            product.name,
            item.product_id.toString(),
          );
        }

        result = await Inventory.findOneAndUpdate(
          {
            branch_id: effectiveBranchId,
            product_id: item.product_id,
            owner_id: ownerId,
          },
          { $inc: { quantity: negativeQuantity } },
          { session, returnDocument: "after" },
        );

        if (!result) {
          throw new InsufficientStockError(
            product.name,
            item.product_id.toString(),
          );
        }
      }

      await StockMovement.create(
        [
          {
            inventory_id: result._id,
            product_id: item.product_id,
            branch_id: effectiveBranchId,
            owner_id: ownerId,
            type: StockMovementType.SALE,
            quantity_change: negativeQuantity,
            previous_quantity: previousQuantity,
            new_quantity: result.quantity,
            reference_id: undefined,
            created_by: ownerId,
          },
        ],
        { session },
      );
    }

    // Reemplazar detalles únicamente cuando cambiaron realmente.
    await SaleDetail.deleteMany(
      { sale_id: sale._id },
      { session },
    );

    for (const item of items) {
      await SaleDetail.create(
        [
          {
            sale_id: sale._id,
            product_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.unit_price,
          },
        ],
        { session },
      );
    }

    sale.total_amount = newTotal.toString() as any;
  }

  if (paymentMethodChanged && normalizedPaymentMethod) {
    sale.payment_method = normalizedPaymentMethod as any;
  }

  await sale.save({ session });

  return sale;
};


// ─── Anular Venta ─────────────────────────────────────────────────────────────

/**
 * Servicio Transaccional para Anular Ventas.
 * Restaura el stock en BranchInventory de la sucursal donde se realizó la venta.
 */
export const cancelSaleProcess = async (
  saleId: string,
  ownerId: BusinessOwnerId,
  actorId: ActorId,
  session: mongoose.ClientSession,
) => {
  const sale = await Sale.findOne({
    _id: saleId,
    business_owner_id: ownerId,
  }).session(session);

  if (!sale) {
    throw new Error("Venta no encontrada o no pertenece a tu negocio.");
  }

  if (sale.status === "cancelled") {
    throw new Error("La venta ya ha sido anulada anteriormente.");
  }

  // Serializar la anulación frente al registro concurrente de abonos.
  const lockResult = await Sale.updateOne(
    {
      _id: sale._id,
      business_owner_id: ownerId,
    },
    { $inc: { __v: 1 } },
    { session },
  );

  if (lockResult.matchedCount !== 1) {
    throw new Error("No se pudo bloquear la venta para su anulación.");
  }

  // No se permite anular ventas con abonos registrados.
  const existingPayment = await CustomerPayment.exists({
    sale_id: sale._id,
    business_owner_id: ownerId,
  }).session(session);

  if (existingPayment) {
    throw new Error(
      "No se puede anular una venta que tiene abonos registrados.",
    );
  }

  const effectiveBranchId = sale.branch_id as BranchId;

  const branch = await Branch.findOne({
    _id: effectiveBranchId,
    owner_id: ownerId,
  }).session(session);

  if (!branch) {
    throw new Error(
      "La sucursal de la venta original no existe o no pertenece a tu negocio.",
    );
  }

  const details = await SaleDetail.find({
    sale_id: saleId,
  }).session(session);

  for (const detail of details) {
    const restoredInventory = await Inventory.findOneAndUpdate(
      {
        branch_id: effectiveBranchId,
        product_id: detail.product_id,
        owner_id: ownerId,
      },
      { $inc: { quantity: detail.quantity } },
      { session, returnDocument: "after" },
    );

    if (!restoredInventory) {
      throw new Error(
        `No existe el inventario del producto ${detail.product_id} en la sucursal.`,
      );
    }

    const previousQuantity = Big(restoredInventory.quantity.toString())
      .minus(detail.quantity.toString());

    await StockMovement.create(
      [
        {
          inventory_id: restoredInventory._id,
          product_id: detail.product_id,
          branch_id: effectiveBranchId,
          owner_id: ownerId,
          type: StockMovementType.RETURN,
          quantity_change: detail.quantity,
          previous_quantity: mongoose.Types.Decimal128.fromString(
            previousQuantity.toString(),
          ),
          new_quantity: restoredInventory.quantity,
          reference_id: sale._id,
          created_by: actorId,
        },
      ],
      { session },
    );
  }

  sale.status = "cancelled";
  await sale.save({ session });

  return sale;
};

