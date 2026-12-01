import dotenv from "dotenv";
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import { basename, dirname, resolve } from "node:path";

const cwd = process.cwd();

const backendDir =
  basename(cwd) === "backend" && basename(dirname(cwd)) === "apps"
    ? cwd
    : resolve(cwd, "apps", "backend");

const repoRoot = backendDir === cwd ? resolve(backendDir, "..", "..") : cwd;

dotenv.config({ path: resolve(backendDir, ".env") });

const SOURCE_OWNER_ID = "69ef7ec37a8d5dfa58d3b6ca";
const TARGET_OWNER_ID = "6ae36448ed62a606d49ca04a";

const APPLY_EXPORT = process.argv.includes("--apply");

const sourceUri = process.env.MONGO_SOURCE_URI;
const targetUri = process.env.MONGO_TARGET_URI;

if (!sourceUri || !targetUri) {
  throw new Error(
    "Faltan MONGO_SOURCE_URI o MONGO_TARGET_URI en apps/backend/.env",
  );
}

const sourceOwnerId = new mongoose.Types.ObjectId(SOURCE_OWNER_ID);
const targetOwnerId = new mongoose.Types.ObjectId(TARGET_OWNER_ID);

const sourceConnection = mongoose.createConnection(sourceUri, {
  dbName: "inventarioCrud",
  serverSelectionTimeoutMS: 10_000,
  connectTimeoutMS: 10_000,
  readPreference: "primary",
  promoteValues: false,
  promoteLongs: false,
});

const targetConnection = mongoose.createConnection(targetUri, {
  dbName: "test",
  serverSelectionTimeoutMS: 10_000,
  connectTimeoutMS: 10_000,
  readPreference: "primary",
  promoteValues: false,
  promoteLongs: false,
});

type MongoDocument = Record<string, unknown>;

function auditBsonTypes(collections: Array<[string, MongoDocument[]]>): void {
  const counts = new Map<string, number>();

  function inspect(value: unknown): void {
    if (value === null || value === undefined) return;

    if (Array.isArray(value)) {
      for (const item of value) inspect(item);
      return;
    }

    if (typeof value !== "object" || value instanceof Date) return;

    const objectValue = value as Record<string, unknown>;
    const bsonType = objectValue._bsontype;

    if (typeof bsonType === "string") {
      counts.set(bsonType, (counts.get(bsonType) ?? 0) + 1);
      return;
    }

    for (const nestedValue of Object.values(objectValue)) {
      inspect(nestedValue);
    }
  }

  console.log("\n========== AUDITORÍA DE TIPOS BSON ==========");

  for (const [collectionName, documents] of collections) {
    counts.clear();

    for (const document of documents) {
      inspect(document);
    }

    console.log(collectionName, {
      documents: documents.length,
      bsonTypes: Object.fromEntries(counts),
    });
  }
}

function toText(value: unknown): string {
  if (value === null || value === undefined) return "";

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }

  if (typeof value === "string") return value;

  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }

  if (typeof value === "boolean") return String(value);

  if (Array.isArray(value)) {
    return JSON.stringify(value.map(normalizeValue));
  }

  if (typeof value === "object") {
    const objectValue = value as Record<string, unknown>;

    if (
      objectValue._bsontype === "ObjectId" ||
      value.constructor?.name === "ObjectId"
    ) {
      return String(value);
    }

    if (
      ["Decimal128", "Long", "Int32", "Double", "Timestamp"].includes(
        String(objectValue._bsontype ?? value.constructor?.name),
      )
    ) {
      return String(value);
    }

    if (objectValue._bsontype === "Binary") {
      return Buffer.from(objectValue.buffer as Uint8Array).toString("base64");
    }

    return JSON.stringify(normalizeValue(value));
  }

  return String(value);
}

function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return typeof value === "number" ? String(value) : value;
  }

  if (typeof value === "bigint") return String(value);

  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }

  if (typeof value === "object") {
    const objectValue = value as Record<string, unknown>;

    if (
      objectValue._bsontype === "ObjectId" ||
      value.constructor?.name === "ObjectId"
    ) {
      return String(value);
    }

    if (
      ["Decimal128", "Long", "Int32", "Double", "Timestamp"].includes(
        String(objectValue._bsontype ?? value.constructor?.name),
      )
    ) {
      return String(value);
    }

    if (objectValue._bsontype === "Binary") {
      return toText(value);
    }

    const normalized: Record<string, unknown> = {};

    for (const [key, nestedValue] of Object.entries(objectValue)) {
      normalized[key] = normalizeValue(nestedValue);
    }

    return normalized;
  }

  return String(value);
}

function documentToRow(document: MongoDocument, headers: string[]): string[] {
  return headers.map((header) => {
    const value = document[header];

    if (value === null || value === undefined) return "";

    if (typeof value === "object" && !(value instanceof Date)) {
      return toText(value);
    }

    return toText(value);
  });
}

function getHeaders(documents: MongoDocument[]): string[] {
  const keys = new Set<string>();

  for (const document of documents) {
    for (const key of Object.keys(document)) {
      keys.add(key);
    }
  }

  return [...keys];
}

function addDocumentsSheet(
  workbook: ExcelJS.Workbook,
  name: string,
  documents: MongoDocument[],
): void {
  const worksheet = workbook.addWorksheet(name);
  const headers = getHeaders(documents);

  if (headers.length === 0) {
    worksheet.addRow(["Sin registros"]);
    return;
  }

  worksheet.addRow(headers);

  for (const document of documents) {
    worksheet.addRow(documentToRow(document, headers));
  }

  worksheet.views = [{ state: "frozen", ySplit: 1 }];
  worksheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  };

  const header = worksheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF1F4E78" },
  };

  worksheet.columns.forEach((column) => {
    column.width = 22;
  });

  for (const column of worksheet.columns) {
    if (column) {
      column.alignment = { vertical: "top" };
    }
  }
}

function addKeyValueSheet(
  workbook: ExcelJS.Workbook,
  name: string,
  rows: Array<[string, string]>,
): void {
  const worksheet = workbook.addWorksheet(name);

  worksheet.addRow(["Campo", "Valor"]);

  for (const row of rows) {
    worksheet.addRow(row);
  }

  worksheet.views = [{ state: "frozen", ySplit: 1 }];
  worksheet.getRow(1).font = { bold: true };
  worksheet.columns = [{ width: 35 }, { width: 110 }];
}

async function exportBackup(): Promise<void> {
  try {
    console.log("Conectando a las bases de datos...");

    await Promise.all([
      sourceConnection.asPromise(),
      targetConnection.asPromise(),
    ]);

    const sourceDb = sourceConnection.db;
    const targetDb = targetConnection.db;

    if (!sourceDb || !targetDb) {
      throw new Error("No se pudieron resolver las bases de datos.");
    }

    console.log("Origen: inventarioCrud");
    console.log("Destino: test");
    console.log("Modo: SOLO LECTURA");

    const products = await sourceDb
      .collection<MongoDocument>("products")
      .find({ user: sourceOwnerId })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();

    const categories = await sourceDb
      .collection<MongoDocument>("categories")
      .find({ user: sourceOwnerId })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();

    const adjustments = await sourceDb
      .collection<MongoDocument>("inventoryadjustments")
      .find({ user_id: sourceOwnerId })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();

    const sales = await sourceDb
      .collection<MongoDocument>("sales")
      .find({ customer_id: sourceOwnerId })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();

    const saleIds = sales.map((sale) => sale._id);

    const saleDetails = saleIds.length
      ? await sourceDb
          .collection<MongoDocument>("saledetails")
          .find({ sale_id: { $in: saleIds } })
          .sort({ createdAt: 1, _id: 1 })
          .toArray()
      : [];

    const targetProducts = await targetDb
      .collection<MongoDocument>("products")
      .find({ user: targetOwnerId }, { projection: { _id: 1, name: 1 } })
      .toArray();

    auditBsonTypes([
      ["products", products],
      ["categories", categories],
      ["inventoryadjustments", adjustments],
      ["sales", sales],
      ["saledetails", saleDetails],
    ]);

    const sourceProductIds = new Set(products.map((item) => toText(item._id)));
    const targetProductIds = new Set(
      targetProducts.map((item) => toText(item._id)),
    );

    const orphanAdjustments = adjustments.filter(
      (item) => !sourceProductIds.has(toText(item.product_id)),
    );

    const detailsWithoutCatalogProduct = saleDetails.filter(
      (item) => !sourceProductIds.has(toText(item.product_id)),
    );

    const saleIdsWithDetails = new Set(
      saleDetails.map((item) => toText(item.sale_id)),
    );

    const salesWithoutDetails = sales.filter(
      (item) => !saleIdsWithDetails.has(toText(item._id)),
    );

    const sourceMissingInTarget = products.filter(
      (item) => !targetProductIds.has(toText(item._id)),
    );

    const targetMissingInSource = targetProducts.filter(
      (item) => !sourceProductIds.has(toText(item._id)),
    );

    const salesByStatus = new Map<string, number>();

    for (const sale of sales) {
      const status = toText(sale.status) || "(sin estado)";
      salesByStatus.set(status, (salesByStatus.get(status) ?? 0) + 1);
    }

    const extractedAt = new Date();
    const timestamp = extractedAt.toISOString().replace(/[:.]/g, "-");

    const outputPath = resolve(
      repoRoot,
      `JYN118_Respaldo_Historico_InventarioCRUD_${timestamp}.xlsx`,
    );

    const workbook = new ExcelJS.Workbook();

    workbook.creator = "Castillaweb - PostVentasCw";
    workbook.subject = "Respaldo histórico de J&N 118";
    workbook.title = "Respaldo histórico de Inventario CRUD";
    workbook.created = extractedAt;
    workbook.modified = extractedAt;

    addKeyValueSheet(workbook, "LEEME", [
      ["Negocio", "J&N 118"],
      ["Fecha de extracción UTC", extractedAt.toISOString()],
      ["Base de datos origen", "inventarioCrud"],
      ["Propietario origen", SOURCE_OWNER_ID],
      ["Base de datos destino comparada", "test"],
      ["Propietario destino", TARGET_OWNER_ID],
      [
        "Modo de extracción",
        "Solo lectura. No se modificaron documentos MongoDB.",
      ],
      ["Productos", String(products.length)],
      ["Categorías", String(categories.length)],
      ["Ajustes históricos", String(adjustments.length)],
      ["Ventas", String(sales.length)],
      ["Detalles de ventas", String(saleDetails.length)],
      [
        "Alcance de ventas",
        "Incluye todos los estados registrados, tanto completados como cancelados.",
      ],
      [
        "Precisión",
        "Los valores numéricos se exportan como texto para evitar conversiones de precisión de Excel o JavaScript.",
      ],
      ["Fechas", "Se exportan como texto ISO 8601 en UTC."],
      [
        "Inventario físico",
        "Las cantidades históricas no representan un conteo físico verificado.",
      ],
      [
        "Compras",
        "No se incluyen compras ni detalles de compras en este respaldo. El registro histórico de compras no permite asumir que todas las entradas fueron documentadas.",
      ],
      [
        "Anomalías",
        "Los documentos originales se conservan sin corregir. Las diferencias se describen en OBSERVACIONES.",
      ],
      [
        "Limitación temporal",
        "Las colecciones se leyeron secuencialmente; la extracción no constituye una transacción snapshot de toda la base.",
      ],
    ]);

    addDocumentsSheet(workbook, "PRODUCTOS", products);
    addDocumentsSheet(workbook, "CATEGORIAS", categories);
    addDocumentsSheet(workbook, "AJUSTES_HISTORICOS", adjustments);
    addDocumentsSheet(workbook, "VENTAS", sales);
    addDocumentsSheet(workbook, "DETALLES_VENTAS", saleDetails);

    const observations: Array<[string, string, string]> = [
      [
        "CONTEO",
        String(products.length),
        "Productos del propietario encontrados en el origen.",
      ],
      [
        "CONTEO",
        String(categories.length),
        "Categorías del propietario encontradas en el origen.",
      ],
      [
        "CONTEO",
        String(adjustments.length),
        "Ajustes históricos del propietario encontrados en el origen.",
      ],
      [
        "CONTEO",
        String(sales.length),
        "Ventas del propietario encontradas en el origen, incluyendo todos los estados.",
      ],
      [
        "CONTEO",
        String(saleDetails.length),
        "Detalles vinculados a las ventas del propietario.",
      ],
      [
        "INTEGRIDAD",
        String(orphanAdjustments.length),
        "Ajustes cuyo product_id no existe en el catálogo actual del origen.",
      ],
      [
        "INTEGRIDAD",
        String(detailsWithoutCatalogProduct.length),
        "Detalles de venta cuyo product_id no existe en el catálogo actual del origen. Se conservan en el respaldo.",
      ],
      [
        "INTEGRIDAD",
        String(salesWithoutDetails.length),
        "Ventas del propietario sin detalles vinculados.",
      ],
      [
        "COMPARACION",
        String(sourceMissingInTarget.length),
        "Productos actuales del origen cuyos IDs no aparecen en el catálogo destino.",
      ],
      [
        "COMPARACION",
        String(targetMissingInSource.length),
        "Productos actuales del destino cuyos IDs no aparecen en el catálogo origen.",
      ],
    ];

    for (const [status, count] of salesByStatus.entries()) {
      observations.push([
        "VENTAS_POR_ESTADO",
        String(count),
        `Ventas con estado: ${status}`,
      ]);
    }

    const orphanAdjustmentsByProduct = new Map<string, number>();

    for (const adjustment of orphanAdjustments) {
      const id = toText(adjustment.product_id);
      orphanAdjustmentsByProduct.set(
        id,
        (orphanAdjustmentsByProduct.get(id) ?? 0) + 1,
      );
    }

    const missingCatalogDetailsByProduct = new Map<string, number>();

    for (const detail of detailsWithoutCatalogProduct) {
      const id = toText(detail.product_id);
      missingCatalogDetailsByProduct.set(
        id,
        (missingCatalogDetailsByProduct.get(id) ?? 0) + 1,
      );
    }

    console.log("\n========== DIFERENCIAS DETALLADAS ==========");

    console.log(
      "Ajustes asociados a productos ausentes:",
      [...orphanAdjustmentsByProduct.entries()].map(([productId, count]) => ({
        productId,
        adjustments: count,
      })),
    );

    console.log(
      "Detalles de ventas asociados a productos ausentes:",
      [...missingCatalogDetailsByProduct.entries()].map(
        ([productId, count]) => ({ productId, saleDetails: count }),
      ),
    );

    console.log(
      "Productos del origen ausentes en destino:",
      sourceMissingInTarget.map((product) => ({
        id: toText(product._id),
        name: toText(product.name),
      })),
    );

    console.log(
      "Productos del destino ausentes en origen:",
      targetMissingInSource.map((product) => ({
        id: toText(product._id),
        name: toText(product.name),
      })),
    );

    if (!APPLY_EXPORT) {
      console.log("\n========== AUDITORÍA PREVIA ==========");
      console.log(
        JSON.stringify(
          {
            mode: "READ_ONLY_AUDIT",
            sourceDatabase: "inventarioCrud",
            targetDatabaseCompared: "test",
            counts: {
              products: products.length,
              categories: categories.length,
              adjustments: adjustments.length,
              sales: sales.length,
              saleDetails: saleDetails.length,
            },
            salesByStatus: Object.fromEntries(salesByStatus),
            integrity: {
              orphanAdjustments: orphanAdjustments.length,
              detailsWithoutCatalogProduct: detailsWithoutCatalogProduct.length,
              salesWithoutDetails: salesWithoutDetails.length,
            },
            catalogComparison: {
              sourceMissingInTarget: sourceMissingInTarget.length,
              targetMissingInSource: targetMissingInSource.length,
            },
            note: "No se generó ningún archivo Excel. No se modificó MongoDB.",
          },
          null,
          2,
        ),
      );

      return;
    }

    const observationsSheet = workbook.addWorksheet("OBSERVACIONES");
    observationsSheet.addRow(["Tipo", "Cantidad", "Detalle"]);

    for (const row of observations) {
      observationsSheet.addRow(row);
    }

    observationsSheet.views = [{ state: "frozen", ySplit: 1 }];
    observationsSheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: 3 },
    };
    observationsSheet.getRow(1).font = { bold: true };
    observationsSheet.columns = [{ width: 25 }, { width: 16 }, { width: 110 }];

    console.log("Escribiendo archivo Excel...");

    await workbook.xlsx.writeFile(outputPath);

    console.log("\n========== RESPALDO GENERADO ==========");
    console.log(
      JSON.stringify(
        {
          mode: "READ_ONLY_HISTORICAL_EXPORT",
          sourceDatabase: "inventarioCrud",
          targetDatabaseCompared: "test",
          extractedAt: extractedAt.toISOString(),
          counts: {
            products: products.length,
            categories: categories.length,
            adjustments: adjustments.length,
            sales: sales.length,
            saleDetails: saleDetails.length,
          },
          observations: {
            orphanAdjustments: orphanAdjustments.length,
            detailsWithoutCatalogProduct: detailsWithoutCatalogProduct.length,
            salesWithoutDetails: salesWithoutDetails.length,
            sourceMissingInTarget: sourceMissingInTarget.length,
            targetMissingInSource: targetMissingInSource.length,
          },
          output: outputPath,
        },
        null,
        2,
      ),
    );
  } finally {
    await Promise.allSettled([
      sourceConnection.close(),
      targetConnection.close(),
    ]);
  }
}

exportBackup().catch((error: unknown) => {
  console.error(
    "Falló la exportación histórica:",
    error instanceof Error ? error.message : error,
  );
  process.exitCode = 1;
});
