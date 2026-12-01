import dotenv from "dotenv";
import mongoose from "mongoose";
import Big from "big.js";
import { basename, dirname, resolve } from "node:path";

const cwd = process.cwd();
const backendDir =
  basename(cwd) === "backend" && basename(dirname(cwd)) === "apps"
    ? cwd
    : resolve(cwd, "apps", "backend");

dotenv.config({ path: resolve(backendDir, ".env") });

const SOURCE_OWNER_ID = "69ef7ec37a8d5dfa58d3b6ca";
const TARGET_OWNER_ID = "6ae36448ed62a606d49ca04a";

const SOURCE_DATABASE = "inventarioCrud";
const TARGET_DATABASE = "test";

const EXPECTED_PRODUCTS = 342;
const EXPECTED_CATEGORIES = 10;

const APPLY = process.argv.includes("--apply");
const UNKNOWN_ARGS = process.argv.slice(2).filter((arg) => arg !== "--apply");

if (UNKNOWN_ARGS.length > 0) {
  throw new Error(`Argumentos no reconocidos: ${UNKNOWN_ARGS.join(", ")}`);
}

const sourceUri = process.env.MONGO_SOURCE_URI;
const targetUri = process.env.MONGO_TARGET_URI;

if (!sourceUri || !targetUri) {
  throw new Error(
    `Faltan MONGO_SOURCE_URI o MONGO_TARGET_URI en ${resolve(backendDir, ".env")}`,
  );
}

const sourceOwnerId = new mongoose.Types.ObjectId(SOURCE_OWNER_ID);
const targetOwnerId = new mongoose.Types.ObjectId(TARGET_OWNER_ID);

const sourceConnection = mongoose.createConnection(sourceUri, {
  dbName: SOURCE_DATABASE,
  serverSelectionTimeoutMS: 15_000,
  connectTimeoutMS: 15_000,
  readPreference: "primary",
});

const targetConnection = mongoose.createConnection(targetUri, {
  dbName: TARGET_DATABASE,
  serverSelectionTimeoutMS: 15_000,
  connectTimeoutMS: 15_000,
  readPreference: "primary",
});

type RawDocument = Record<string, unknown> & {
  _id: mongoose.Types.ObjectId;
};

type AuditData = {
  products: RawDocument[];
  categories: RawDocument[];
  targetProductIds: RawDocument[];
  targetCategoryIds: RawDocument[];
  targetProductsForOwner: RawDocument[];
  targetCategoriesForOwner: RawDocument[];
  errors: string[];
};

const normalizeName = (value: unknown): string =>
  typeof value === "string" ? value.trim().toLocaleLowerCase() : "";

const normalizeBarcode = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

function toDecimal128(
  value: unknown,
  productId: string,
): mongoose.Types.Decimal128 {
  if (
    typeof value !== "number" &&
    typeof value !== "string" &&
    !(value instanceof mongoose.Types.Decimal128)
  ) {
    throw new Error(`Precio con tipo no admitido en producto ${productId}`);
  }

  const raw = value.toString();

  let decimal: Big;
  try {
    decimal = new Big(raw);
  } catch {
    throw new Error(`Precio inválido en producto ${productId}: ${raw}`);
  }

  if (!decimal.c || decimal.lt(0)) {
    throw new Error(
      `Precio negativo o inválido en producto ${productId}: ${raw}`,
    );
  }

  try {
    return mongoose.Types.Decimal128.fromString(decimal.toString());
  } catch {
    throw new Error(
      `No se pudo convertir el precio del producto ${productId}: ${raw}`,
    );
  }
}

function assertObjectId(
  value: unknown,
  field: string,
  documentId: string,
): void {
  if (!(value instanceof mongoose.Types.ObjectId)) {
    throw new Error(`${field} no es ObjectId en documento ${documentId}`);
  }
}

function assertDate(value: unknown, field: string, documentId: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(
      `${field} no es una fecha válida en documento ${documentId}`,
    );
  }
}

function buildCategoryDocument(category: RawDocument): RawDocument {
  const name = category.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`Categoría ${String(category._id)} tiene nombre vacío`);
  }

  const categoryId = String(category._id);

  assertDate(category.createdAt, "createdAt", categoryId);
  assertDate(category.updatedAt, "updatedAt", categoryId);

  const document: RawDocument = {
    _id: category._id,
    name, // Se conserva literalmente, incluido cualquier espacio heredado.
    user: targetOwnerId,
    createdAt: category.createdAt,
    updatedAt: category.updatedAt,
  };

  if (typeof category.description === "string") {
    document.description = category.description;
  }

  // No existe max_debt_limit en los documentos de origen auditados.
  // No se agrega ningún valor por defecto ni se inventan límites.
  return document;
}

function buildProductDocument(product: RawDocument): RawDocument {
  const productId = String(product._id);

  if (typeof product.name !== "string" || product.name.trim() === "") {
    throw new Error(`Producto ${productId} tiene nombre vacío`);
  }

  if (typeof product.barcode !== "string" || product.barcode.trim() === "") {
    throw new Error(`Producto ${productId} tiene código de barras vacío`);
  }

  const unitType = product.unit_type;
  if (!["unidad", "kg", "litro", "metro"].includes(String(unitType))) {
    throw new Error(
      `unit_type no admitido en producto ${productId}: ${String(unitType)}`,
    );
  }

  assertObjectId(product.category, "category", productId);
  assertDate(product.createdAt, "createdAt", productId);
  assertDate(product.updatedAt, "updatedAt", productId);

  const document: RawDocument = {
    _id: product._id,
    name: product.name,
    barcode: product.barcode.trim(),
    price: toDecimal128(product.price, productId),
    category: product.category,
    unit_type: unitType,
    user: targetOwnerId,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };

  if (typeof product.description === "string") {
    document.description = product.description;
  }

  // Excluidos intencionalmente: stock, __v y cualquier campo no incluido
  // en la lista blanca de arriba.
  return document;
}

function collectDuplicates<T>(
  values: T[],
  getKey: (value: T) => string,
): string[] {
  const groups = new Map<string, number>();

  for (const value of values) {
    const key = getKey(value);
    if (!key) continue;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }

  return [...groups.entries()]
    .filter(([, count]) => count > 1)
    .map(([key]) => key);
}

async function loadAndValidate(
  session?: mongoose.mongo.ClientSession,
): Promise<AuditData> {
  const sourceDb = sourceConnection.db;
  const targetDb = targetConnection.db;

  if (!sourceDb || !targetDb) {
    throw new Error(
      "No se pudo resolver la base de datos de origen o destino.",
    );
  }

  const sourceProductsCollection = sourceDb.collection<RawDocument>("products");
  const sourceCategoriesCollection =
    sourceDb.collection<RawDocument>("categories");
  const targetProductsCollection = targetDb.collection<RawDocument>("products");
  const targetCategoriesCollection =
    targetDb.collection<RawDocument>("categories");

  const [products, categories] = await Promise.all([
    sourceProductsCollection.find({ user: sourceOwnerId }).toArray(),
    sourceCategoriesCollection.find({ user: sourceOwnerId }).toArray(),
  ]);

  const productIds = products.map((product) => product._id);
  const categoryIds = categories.map((category) => category._id);

  const targetProductIds = await targetProductsCollection
    .find(
      { _id: { $in: productIds } },
      { projection: { _id: 1, name: 1, user: 1 }, session },
    )
    .toArray();

  const targetCategoryIds = await targetCategoriesCollection
    .find(
      { _id: { $in: categoryIds } },
      { projection: { _id: 1, name: 1, user: 1 }, session },
    )
    .toArray();

  const targetProductsForOwner = await targetProductsCollection
    .find(
      { user: targetOwnerId },
      { projection: { _id: 1, name: 1, barcode: 1 }, session },
    )
    .toArray();

  const targetCategoriesForOwner = await targetCategoriesCollection
    .find({ user: targetOwnerId }, { projection: { _id: 1, name: 1 }, session })
    .toArray();

  const errors: string[] = [];

  if (products.length !== EXPECTED_PRODUCTS) {
    errors.push(
      `Se esperaban ${EXPECTED_PRODUCTS} productos y se encontraron ${products.length}.`,
    );
  }
  if (categories.length !== EXPECTED_CATEGORIES) {
    errors.push(
      `Se esperaban ${EXPECTED_CATEGORIES} categorías y se encontraron ${categories.length}.`,
    );
  }

  if (targetProductIds.length > 0) {
    errors.push(
      `Hay ${targetProductIds.length} colisiones de _id en products.`,
    );
  }
  if (targetCategoryIds.length > 0) {
    errors.push(
      `Hay ${targetCategoryIds.length} colisiones de _id en categories.`,
    );
  }

  const categoryIdSet = new Set(categoryIds.map(String));
  for (const product of products) {
    const productId = String(product._id);

    if (String(product.user) !== SOURCE_OWNER_ID) {
      errors.push(`Propietario inesperado en producto ${productId}.`);
    }
    if (!categoryIdSet.has(String(product.category))) {
      errors.push(
        `Categoría inexistente en origen para producto ${productId}.`,
      );
    }

    try {
      buildProductDocument(product);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  for (const category of categories) {
    if (String(category.user) !== SOURCE_OWNER_ID) {
      errors.push(
        `Propietario inesperado en categoría ${String(category._id)}.`,
      );
    }
    try {
      buildCategoryDocument(category);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const duplicateSourceBarcodes = collectDuplicates(products, (product) =>
    normalizeBarcode(product.barcode),
  );
  if (duplicateSourceBarcodes.length > 0) {
    errors.push(
      `Códigos de barras duplicados en origen: ${duplicateSourceBarcodes.join(", ")}`,
    );
  }

  const duplicateSourceCategoryNames = collectDuplicates(
    categories,
    (category) => normalizeName(category.name),
  );
  if (duplicateSourceCategoryNames.length > 0) {
    errors.push(
      `Nombres de categorías duplicados tras normalizar: ${duplicateSourceCategoryNames.join(", ")}`,
    );
  }

  const targetBarcodeSet = new Set(
    targetProductsForOwner
      .map((product) => normalizeBarcode(product.barcode))
      .filter(Boolean),
  );
  const collidingBarcodes = products
    .map((product) => normalizeBarcode(product.barcode))
    .filter((barcode) => barcode && targetBarcodeSet.has(barcode));

  if (collidingBarcodes.length > 0) {
    errors.push(
      `Códigos de barras ya existentes en el tenant destino: ${[...new Set(collidingBarcodes)].join(", ")}`,
    );
  }

  const targetCategoryNameSet = new Set(
    targetCategoriesForOwner
      .map((category) => normalizeName(category.name))
      .filter(Boolean),
  );
  const collidingCategoryNames = categories
    .map((category) => normalizeName(category.name))
    .filter((name) => name && targetCategoryNameSet.has(name));

  if (collidingCategoryNames.length > 0) {
    errors.push(
      `Nombres de categorías ya existentes en el tenant destino: ${[...new Set(collidingCategoryNames)].join(", ")}`,
    );
  }

  return {
    products,
    categories,
    targetProductIds,
    targetCategoryIds,
    targetProductsForOwner,
    targetCategoriesForOwner,
    errors,
  };
}

function sameBsonValue(expected: unknown, actual: unknown): boolean {
  if (expected instanceof Date) {
    return actual instanceof Date && expected.getTime() === actual.getTime();
  }

  if (expected instanceof mongoose.Types.ObjectId) {
    return actual instanceof mongoose.Types.ObjectId && expected.equals(actual);
  }

  if (expected instanceof mongoose.Types.Decimal128) {
    return (
      actual instanceof mongoose.Types.Decimal128 &&
      expected.toString() === actual.toString()
    );
  }

  return expected === actual;
}

function verifyCollectionDocuments(
  collectionName: string,
  actualDocuments: RawDocument[],
  expectedDocuments: RawDocument[],
): void {
  const actualById = new Map(
    actualDocuments.map((document) => [String(document._id), document]),
  );

  for (const expected of expectedDocuments) {
    const id = String(expected._id);
    const actual = actualById.get(id);

    if (!actual) {
      throw new Error(`Verificación fallida: falta ${collectionName} ${id}.`);
    }

    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();

    if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
      throw new Error(
        `Verificación fallida: campos distintos en ${collectionName} ${id}. ` +
          `Esperados: ${expectedKeys.join(", ")}. ` +
          `Encontrados: ${actualKeys.join(", ")}.`,
      );
    }

    for (const key of expectedKeys) {
      if (!sameBsonValue(expected[key], actual[key])) {
        throw new Error(
          `Verificación fallida: campo ${key} diferente en ${collectionName} ${id}.`,
        );
      }
    }
  }
}

async function verifyInsertedDocuments(
  session: mongoose.mongo.ClientSession,
  expectedProducts: RawDocument[],
  expectedCategories: RawDocument[],
): Promise<void> {
  const targetDb = targetConnection.db;
  if (!targetDb) {
    throw new Error("No se pudo resolver la base destino.");
  }

  const products = await targetDb
    .collection<RawDocument>("products")
    .find(
      { _id: { $in: expectedProducts.map((product) => product._id) } },
      { session },
    )
    .toArray();

  const categories = await targetDb
    .collection<RawDocument>("categories")
    .find(
      { _id: { $in: expectedCategories.map((category) => category._id) } },
      { session },
    )
    .toArray();

  if (products.length !== expectedProducts.length) {
    throw new Error(
      `Verificación fallida: ${products.length}/${expectedProducts.length} productos.`,
    );
  }

  if (categories.length !== expectedCategories.length) {
    throw new Error(
      `Verificación fallida: ${categories.length}/${expectedCategories.length} categorías.`,
    );
  }

  verifyCollectionDocuments("products", products, expectedProducts);
  verifyCollectionDocuments("categories", categories, expectedCategories);

  for (const product of products) {
    if ("stock" in product || "__v" in product) {
      throw new Error(
        `Verificación fallida: campo excluido presente en producto ${String(product._id)}.`,
      );
    }
  }
}

async function run(): Promise<void> {
  let session: mongoose.mongo.ClientSession | undefined;

  try {
    await Promise.all([
      sourceConnection.asPromise(),
      targetConnection.asPromise(),
    ]);

    const targetHello = await targetConnection.db?.admin().command({
      hello: 1,
    });

    console.log("TARGET_CONNECTION_DIAGNOSTIC", {
      database: targetConnection.db?.databaseName,
      setName: targetHello?.setName,
      isWritablePrimary: targetHello?.isWritablePrimary,
      primary: targetHello?.primary,
      hosts: targetHello?.hosts,
      msg: targetHello?.msg,
    });

    const sourceDb = sourceConnection.db;
    const targetDb = targetConnection.db;

    if (!sourceDb || !targetDb) {
      throw new Error(
        "No se pudo establecer alguna conexión de base de datos.",
      );
    }

    if (
      sourceDb.databaseName !== SOURCE_DATABASE ||
      targetDb.databaseName !== TARGET_DATABASE
    ) {
      throw new Error(
        "Las conexiones no apuntan a las bases de datos esperadas.",
      );
    }

    const audit = await loadAndValidate();

    const report = {
      mode: APPLY ? "APPLY_TRANSACTIONAL" : "DRY_RUN_READ_ONLY",
      source: {
        database: SOURCE_DATABASE,
        ownerId: SOURCE_OWNER_ID,
        products: audit.products.length,
        categories: audit.categories.length,
      },
      target: {
        database: TARGET_DATABASE,
        ownerId: TARGET_OWNER_ID,
      },
      excludedFields: ["stock", "__v"],
      transformations: [
        "user: propietario antiguo -> propietario destino",
        "price: number/string -> Decimal128",
        "barcode: trim",
        "category._id y product._id: conservados",
        "createdAt y updatedAt: conservados",
        "category.name: conservado literalmente",
      ],
      preflightErrors: audit.errors,
    };

    console.log(JSON.stringify(report, null, 2));

    if (audit.errors.length > 0) {
      throw new Error("Preflight bloqueado. No se insertó ningún documento.");
    }

    if (!APPLY) {
      console.log("\nMIGRATION_STATUS=DRY_RUN_OK");
      console.log(
        "No se escribió ningún documento. Para aplicar, ejecuta con --apply.",
      );
      return;
    }

    const expectedProductDocuments = audit.products.map(buildProductDocument);
    const expectedCategoryDocuments = audit.categories.map(
      buildCategoryDocument,
    );

    const migrationSession = targetConnection.getClient().startSession();
    session = migrationSession;

    await migrationSession.withTransaction(
      async () => {
        // Revalidación dentro de la transacción para reducir la ventana de carrera.
        const transactionalAudit = await loadAndValidate(session);
        if (transactionalAudit.errors.length > 0) {
          throw new Error(
            `Preflight transaccional bloqueado: ${transactionalAudit.errors.join(" | ")}`,
          );
        }

        const targetDbInTransaction = targetConnection.db;
        if (!targetDbInTransaction) {
          throw new Error(
            "No se pudo resolver la base destino dentro de la transacción.",
          );
        }

        await targetDbInTransaction
          .collection("categories")
          .insertMany(expectedCategoryDocuments, { session, ordered: true });

        await targetDbInTransaction
          .collection("products")
          .insertMany(expectedProductDocuments, { session, ordered: true });

        await verifyInsertedDocuments(
          migrationSession,
          expectedProductDocuments,
          expectedCategoryDocuments,
        );
      },
      {
        readPreference: "primary",
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
      },
    );

    console.log("\nMIGRATION_STATUS=COMMITTED");
    console.log(
      JSON.stringify(
        {
          insertedCategories: expectedCategoryDocuments.length,
          insertedProducts: expectedProductDocuments.length,
          targetOwnerId: TARGET_OWNER_ID,
          stockMigrated: false,
          inventoriesCreated: false,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error("\nMIGRATION_STATUS=FAILED");

    console.dir(error, {
      depth: 8,
      colors: true,
    });

    process.exitCode = 1;
    process.exitCode = 1;
  } finally {
    await session?.endSession();
    await Promise.allSettled([
      sourceConnection.close(),
      targetConnection.close(),
    ]);
  }
}

run().catch((error: unknown) => {
  console.error("Error inesperado:", error);
  process.exitCode = 1;
});
