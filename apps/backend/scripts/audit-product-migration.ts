import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { basename, dirname, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';

const cwd = process.cwd();

const backendDir =
  basename(cwd) === 'backend' && basename(dirname(cwd)) === 'apps'
    ? cwd
    : resolve(cwd, 'apps', 'backend');

const repoRoot =
  backendDir === cwd ? resolve(backendDir, '..', '..') : cwd;

dotenv.config({ path: resolve(backendDir, '.env') });

const SOURCE_OWNER_ID = '69ef7ec37a8d5dfa58d3b6ca';
const TARGET_OWNER_ID = '6ae36448ed62a606d49ca04a';

const EXPECTED_PRODUCTS = 343;

// Umbral operativo para detectar cantidades manifiestamente anómalas.
// No significa que una cantidad inferior sea físicamente correcta.
const MAX_REASONABLE_STOCK = 100_000;

const TOLERANCE = 0.000001;

const sourceUri = process.env.MONGO_SOURCE_URI;
const targetUri = process.env.MONGO_TARGET_URI;

if (!sourceUri || !targetUri) {
  throw new Error(
    'Faltan MONGO_SOURCE_URI o MONGO_TARGET_URI en apps/backend/.env',
  );
}

const sourceConnection = mongoose.createConnection(sourceUri, {
  dbName: 'inventarioCrud',
  serverSelectionTimeoutMS: 10_000,
  connectTimeoutMS: 10_000,
  readPreference: 'primary',
});

const targetConnection = mongoose.createConnection(targetUri, {
  dbName: 'test',
  serverSelectionTimeoutMS: 10_000,
  connectTimeoutMS: 10_000,
  readPreference: 'primary',
});

const sourceOwnerId = new mongoose.Types.ObjectId(SOURCE_OWNER_ID);
const targetOwnerId = new mongoose.Types.ObjectId(TARGET_OWNER_ID);

type MongoDoc = Record<string, unknown>;

type Classification =
  | 'historical_consistent'
  | 'physical_count_required'
  | 'data_corrupted';

interface AdjustmentRecord {
  id: string;
  createdAt: Date | null;
  previousStock: number | null;
  newStock: number | null;
  reason: string;
  notes: string;
}

interface ProductAudit {
  productId: string;
  name: string;
  unitType: string;
  currentStock: number | null;
  adjustmentCount: number;
  lastAdjustmentDate: Date | null;
  previousStock: number | null;
  lastAdjustmentStock: number | null;
  salesCountAfterLastAdjustment: number;
  salesLinesAfterLastAdjustment: number;
  salesQuantityAfterLastAdjustment: number;
  calculatedStockAfterSales: number | null;
  stockDifference: number | null;
  classification: Classification;
  flags: string[];
  reason: string;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;

  const parsed = Number(String(value));

  return Number.isFinite(parsed) ? parsed : null;
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value;
  }

  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);

    if (Number.isFinite(date.getTime())) {
      return date;
    }
  }

  return null;
}

function toText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function isAnomalousQuantity(value: number | null): boolean {
  return (
    value === null ||
    value < 0 ||
    Math.abs(value) > MAX_REASONABLE_STOCK
  );
}

function approximatelyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= TOLERANCE;
}

function escapeCsv(value: unknown): string {
  const text =
    value instanceof Date
      ? value.toISOString()
      : value === null || value === undefined
        ? ''
        : String(value);

  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsv(rows: ProductAudit[]): string {
  const headers = [
    'productId',
    'name',
    'unitType',
    'currentStock',
    'adjustmentCount',
    'lastAdjustmentDate',
    'previousStock',
    'lastAdjustmentStock',
    'salesCountAfterLastAdjustment',
    'salesLinesAfterLastAdjustment',
    'salesQuantityAfterLastAdjustment',
    'calculatedStockAfterSales',
    'stockDifference',
    'classification',
    'flags',
    'reason',
  ];

  const lines = rows.map((row) =>
    [
      row.productId,
      row.name,
      row.unitType,
      row.currentStock,
      row.adjustmentCount,
      row.lastAdjustmentDate,
      row.previousStock,
      row.lastAdjustmentStock,
      row.salesCountAfterLastAdjustment,
      row.salesLinesAfterLastAdjustment,
      row.salesQuantityAfterLastAdjustment,
      row.calculatedStockAfterSales,
      row.stockDifference,
      row.classification,
      row.flags.join('; '),
      row.reason,
    ]
      .map(escapeCsv)
      .join(','),
  );

  return '\uFEFF' + [headers.map(escapeCsv).join(','), ...lines].join('\n');
}

function classifyProduct(input: {
  product: MongoDoc;
  adjustments: AdjustmentRecord[];
  salesCount: number;
  salesLines: number;
  salesQuantity: number;
}): ProductAudit {
  const {
    product,
    adjustments,
    salesCount,
    salesLines,
    salesQuantity,
  } = input;

  const productId = toText(product._id);
  const name = toText(product.name);
  const unitType = toText(product.unit_type);

  const currentStock = toNumber(product.stock);

  const orderedAdjustments = [...adjustments].sort((a, b) => {
    const dateA = a.createdAt?.getTime() ?? 0;
    const dateB = b.createdAt?.getTime() ?? 0;

    return dateB - dateA;
  });

  const latest = orderedAdjustments[0];

  const flags: string[] = [];

  if (!latest) {
    flags.push('NO_ADJUSTMENTS');
  }

  if (currentStock === null) {
    flags.push('INVALID_CURRENT_STOCK');
  }

  if (currentStock !== null && isAnomalousQuantity(currentStock)) {
    flags.push('ANOMALOUS_CURRENT_STOCK');
  }

  for (const adjustment of orderedAdjustments) {
    if (!adjustment.createdAt) {
      flags.push('INVALID_ADJUSTMENT_DATE');
    }

    if (isAnomalousQuantity(adjustment.previousStock)) {
      flags.push('ANOMALOUS_PREVIOUS_STOCK');
    }

    if (isAnomalousQuantity(adjustment.newStock)) {
      flags.push('ANOMALOUS_ADJUSTMENT_STOCK');
    }
  }

  const hasCorruption = flags.some((flag) =>
    [
      'INVALID_CURRENT_STOCK',
      'ANOMALOUS_CURRENT_STOCK',
      'INVALID_ADJUSTMENT_DATE',
      'ANOMALOUS_PREVIOUS_STOCK',
      'ANOMALOUS_ADJUSTMENT_STOCK',
    ].includes(flag),
  );

  const fractionalUnit =
    unitType === 'unidad' &&
    [
      currentStock,
      latest?.previousStock ?? null,
      latest?.newStock ?? null,
      salesQuantity,
    ].some(
      (value) =>
        value !== null &&
        !approximatelyEqual(value, Math.round(value)),
    );

  if (fractionalUnit) {
    flags.push('FRACTIONAL_UNIT_QUANTITY');
  }

  const calculatedStockAfterSales =
    latest?.newStock !== null && latest?.newStock !== undefined
      ? latest.newStock - salesQuantity
      : null;

  const stockDifference =
    calculatedStockAfterSales !== null && currentStock !== null
      ? currentStock - calculatedStockAfterSales
      : null;

  let classification: Classification;
  let reason: string;

  if (hasCorruption) {
    classification = 'data_corrupted';
    reason =
      'Existen cantidades o fechas inválidas/anómalas en el historial. No importar automáticamente.';
  } else if (!latest) {
    classification = 'physical_count_required';
    reason = 'No existe un ajuste que permita establecer una referencia documental.';
  } else if (fractionalUnit) {
    classification = 'physical_count_required';
    reason =
      'El producto está expresado en unidades, pero existen cantidades fraccionarias.';
  } else if (
    calculatedStockAfterSales !== null &&
    currentStock !== null &&
    approximatelyEqual(currentStock, calculatedStockAfterSales)
  ) {
    classification = 'historical_consistent';
    reason =
      'El stock actual coincide aritméticamente con el último ajuste menos las ventas completadas posteriores. No demuestra existencia física ni descarta entradas no registradas.';
  } else {
    classification = 'physical_count_required';
    reason =
      'El stock actual no coincide con el cálculo documental disponible. Se requiere conteo físico.';
  }

  if (
    stockDifference !== null &&
    !approximatelyEqual(stockDifference, 0)
  ) {
    flags.push('CURRENT_STOCK_MISMATCH');
  }

  if (salesCount > 0) {
    flags.push('SALES_AFTER_LAST_ADJUSTMENT');
  }

  return {
    productId,
    name,
    unitType,
    currentStock,
    adjustmentCount: orderedAdjustments.length,
    lastAdjustmentDate: latest?.createdAt ?? null,
    previousStock: latest?.previousStock ?? null,
    lastAdjustmentStock: latest?.newStock ?? null,
    salesCountAfterLastAdjustment: salesCount,
    salesLinesAfterLastAdjustment: salesLines,
    salesQuantityAfterLastAdjustment: salesQuantity,
    calculatedStockAfterSales,
    stockDifference,
    classification,
    flags,
    reason,
  };
}

async function audit(): Promise<void> {
  try {
    await Promise.all([
      sourceConnection.asPromise(),
      targetConnection.asPromise(),
    ]);

    const sourceDb = sourceConnection.db;
    const targetDb = targetConnection.db;

    if (!sourceDb || !targetDb) {
      throw new Error('No se pudo resolver alguna base de datos.');
    }

    const productsCollection =
      sourceDb.collection<MongoDoc>('products');

    const adjustmentsCollection =
      sourceDb.collection<MongoDoc>('inventoryadjustments');

    const salesCollection =
      sourceDb.collection<MongoDoc>('sales');

    const saleDetailsCollection =
      sourceDb.collection<MongoDoc>('saledetails');

    const targetProductsCollection =
      targetDb.collection<MongoDoc>('products');

    console.log('Obteniendo productos del propietario de origen...');

    const products = await productsCollection
      .find({ user: sourceOwnerId })
      .toArray();

    const productIds = products.map((product) => product._id);

    const productIdSet = new Set(productIds.map(String));

    console.log(`Productos encontrados: ${products.length}`);

    console.log('Obteniendo ajustes históricos...');

    const adjustmentDocuments = await adjustmentsCollection
      .find({ user_id: sourceOwnerId })
      .sort({ createdAt: 1 })
      .toArray();

    const adjustmentsByProduct = new Map<
      string,
      AdjustmentRecord[]
    >();

    let orphanAdjustmentCount = 0;

    for (const document of adjustmentDocuments) {
      const productId = toText(document.product_id);

      if (!productIdSet.has(productId)) {
        orphanAdjustmentCount++;
        continue;
      }

      const adjustment: AdjustmentRecord = {
        id: toText(document._id),
        createdAt: toDate(document.createdAt),
        previousStock: toNumber(document.previous_stock),
        newStock: toNumber(document.new_stock),
        reason: toText(document.reason),
        notes: toText(document.notes),
      };

      const list = adjustmentsByProduct.get(productId) ?? [];

      list.push(adjustment);

      adjustmentsByProduct.set(productId, list);
    }

    console.log(
      `Ajustes encontrados: ${adjustmentDocuments.length}`,
    );

    console.log('Obteniendo ventas completadas...');

    const completedSales = await salesCollection
      .find(
        {
          customer_id: sourceOwnerId,
          status: 'completed',
        },
        {
          projection: {
            _id: 1,
            createdAt: 1,
          },
        },
      )
      .toArray();

    const saleDateById = new Map<string, Date>();

    for (const sale of completedSales) {
      const date = toDate(sale.createdAt);

      if (date) {
        saleDateById.set(toText(sale._id), date);
      }
    }

    const saleIds = completedSales.map((sale) => sale._id);

    console.log(
      `Ventas completadas encontradas: ${completedSales.length}`,
    );

    console.log('Obteniendo detalles de ventas...');

    const saleDetails = saleIds.length
      ? await saleDetailsCollection
          .find(
            {
              sale_id: { $in: saleIds },
              product_id: { $in: productIds },
            },
            {
              projection: {
                sale_id: 1,
                product_id: 1,
                quantity: 1,
              },
            },
          )
          .toArray()
      : [];

    const salesByProduct = new Map<
      string,
      {
        sales: Set<string>;
        lines: number;
        quantity: number;
      }
    >();

    for (const detail of saleDetails) {
      const productId = toText(detail.product_id);
      const saleId = toText(detail.sale_id);

      const quantity = toNumber(detail.quantity);
      const saleDate = saleDateById.get(saleId);

      if (quantity === null || !saleDate) {
        continue;
      }

      const current = salesByProduct.get(productId) ?? {
        sales: new Set<string>(),
        lines: 0,
        quantity: 0,
      };

      current.sales.add(saleId);
      current.lines++;
      current.quantity += quantity;

      salesByProduct.set(productId, current);
    }

    console.log('Calculando auditoría por producto...');

    const report: ProductAudit[] = [];

    for (const product of products) {
      const productId = toText(product._id);

      const adjustments =
        adjustmentsByProduct.get(productId) ?? [];

      const latestAdjustment = [...adjustments].sort(
        (a, b) =>
          (b.createdAt?.getTime() ?? 0) -
          (a.createdAt?.getTime() ?? 0),
      )[0];

      const allSales = salesByProduct.get(productId);

      const salesAfter = {
        sales: new Set<string>(),
        lines: 0,
        quantity: 0,
      };

      if (latestAdjustment?.createdAt && allSales) {
        for (const detail of saleDetails) {
          if (toText(detail.product_id) !== productId) continue;

          const saleId = toText(detail.sale_id);
          const saleDate = saleDateById.get(saleId);
          const quantity = toNumber(detail.quantity);

          if (
            !saleDate ||
            saleDate <= latestAdjustment.createdAt ||
            quantity === null
          ) {
            continue;
          }

          salesAfter.sales.add(saleId);
          salesAfter.lines++;
          salesAfter.quantity += quantity;
        }
      }

      report.push(
        classifyProduct({
          product,
          adjustments,
          salesCount: salesAfter.sales.size,
          salesLines: salesAfter.lines,
          salesQuantity: salesAfter.quantity,
        }),
      );
    }

    report.sort((a, b) => a.name.localeCompare(b.name));

    const historicalConsistent = report.filter(
      (item) => item.classification === 'historical_consistent',
    );

    const physicalCountRequired = report.filter(
      (item) => item.classification === 'physical_count_required',
    );

    const dataCorrupted = report.filter(
      (item) => item.classification === 'data_corrupted',
    );

    console.log('Verificando catálogo de destino...');

    const targetProducts = await targetProductsCollection
      .find(
        { user: targetOwnerId },
        { projection: { _id: 1, name: 1 } },
      )
      .toArray();

    const targetProductIds = new Set(
      targetProducts.map((product) => toText(product._id)),
    );

    const missingProducts = products
      .filter((product) => !targetProductIds.has(toText(product._id)))
      .map((product) => ({
        productId: toText(product._id),
        name: toText(product.name),
      }));

    const csvPath = resolve(repoRoot, 'product-stock-audit.csv');

    await writeFile(csvPath, buildCsv(report), 'utf8');

    const summary = {
      mode: 'READ_ONLY_INVENTORY_AUDIT',
      source: {
        database: 'inventarioCrud',
        ownerId: SOURCE_OWNER_ID,
        products: products.length,
        adjustments: adjustmentDocuments.length,
        completedSales: completedSales.length,
        saleDetails: saleDetails.length,
        orphanAdjustments: orphanAdjustmentCount,
      },
      target: {
        database: 'test',
        ownerId: TARGET_OWNER_ID,
        products: targetProducts.length,
        missingProducts,
      },
      classification: {
        historical_consistent: historicalConsistent.length,
        physical_count_required: physicalCountRequired.length,
        data_corrupted: dataCorrupted.length,
      },
      expectedProducts: {
        expected: EXPECTED_PRODUCTS,
        actual: products.length,
        match: products.length === EXPECTED_PRODUCTS,
      },
      output: csvPath,
      note: [
        'Auditoría exclusivamente de lectura.',
        'No se modificó ninguna colección.',
        'historical_consistent representa coherencia aritmética documental, no verificación física.',
        'El módulo histórico de compras estaba incompleto: no se puede asumir que la ausencia de compras registradas significa ausencia de entradas.',
        'No se autoriza la migración automática de cantidades mediante este informe.',
      ],
    };

    console.log('\n========== RESUMEN DE AUDITORÍA ==========\n');
    console.log(JSON.stringify(summary, null, 2));

    console.log('\n========== ESTADO ==========');

    console.log(
      `AUDIT_STATUS=${
        products.length === EXPECTED_PRODUCTS
          ? 'READY_FOR_STOCK_REVIEW'
          : 'PRODUCT_COUNT_MISMATCH'
      }`,
    );

    console.log(`\nCSV generado: ${csvPath}`);
  } catch (error) {
    console.error(
      'Falló la auditoría:',
      error instanceof Error ? error.message : error,
    );

    process.exitCode = 1;
  } finally {
    await Promise.allSettled([
      sourceConnection.close(),
      targetConnection.close(),
    ]);
  }
}

audit().catch((error: unknown) => {
  console.error('Error inesperado:', error);
  process.exitCode = 1;
});
