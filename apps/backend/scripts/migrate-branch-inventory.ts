import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: ".env" });

const TARGET_DATABASE = "test";
const TARGET_OWNER_ID = "6ae36448ed62a606d49ca04a";
const TARGET_BRANCH_ID = "6ae36b8e09e5ccc9b5ce652b";

const EXPECTED_PRODUCTS = 342;
const APPLY = process.argv.includes("--apply");

const ZERO = mongoose.Types.Decimal128.fromString("0");

interface MigrationPlan {
  productIds: mongoose.Types.ObjectId[];
  existingCount: number;
  documents: Array<{
    product_id: mongoose.Types.ObjectId;
    branch_id: mongoose.Types.ObjectId;
    owner_id: mongoose.Types.ObjectId;
    quantity: mongoose.Types.Decimal128;
    min_stock_alert: mongoose.Types.Decimal128;
    createdAt: Date;
    updatedAt: Date;
  }>;
}

async function buildPlan(
  db: mongoose.mongo.Db,
  session?: mongoose.ClientSession,
): Promise<MigrationPlan> {
  const ownerId = new mongoose.Types.ObjectId(TARGET_OWNER_ID);
  const branchId = new mongoose.Types.ObjectId(TARGET_BRANCH_ID);

  const branches = db.collection("branches");
  const products = db.collection("products");
  const inventories = db.collection("inventories");

  const branch = await branches.findOne(
    {
      _id: branchId,
      owner_id: ownerId,
      is_active: true,
    },
    { session },
  );

  if (!branch) {
    throw new Error(
      "La sucursal destino no existe, no pertenece al propietario o está inactiva.",
    );
  }

  const productDocuments = await products
    .find(
      { user: ownerId },
      {
        projection: { _id: 1 },
        session,
      },
    )
    .toArray();

  if (productDocuments.length !== EXPECTED_PRODUCTS) {
    throw new Error(
      `Se esperaban ${EXPECTED_PRODUCTS} productos, pero se encontraron ${productDocuments.length}.`,
    );
  }

  const productIds = productDocuments.map((product) => {
    if (!(product._id instanceof mongoose.Types.ObjectId)) {
      throw new Error("Se encontró un producto con un ID inválido.");
    }

    return product._id;
  });

  const existingInventories = await inventories
    .find(
      {
        branch_id: branchId,
        product_id: { $in: productIds },
      },
      { session },
    )
    .toArray();

  const existingPairs = new Set<string>();

  for (const inventory of existingInventories) {
    const productId = inventory.product_id.toString();

    if (existingPairs.has(productId)) {
      throw new Error(
        `Inventario duplicado para el producto ${productId}.`,
      );
    }

    existingPairs.add(productId);

    if (inventory.owner_id?.toString() !== TARGET_OWNER_ID) {
      throw new Error(
        `El inventario del producto ${productId} pertenece a otro propietario.`,
      );
    }
  }

  const now = new Date();

  const documents = productIds
    .filter((productId) => !existingPairs.has(productId.toString()))
    .map((productId) => ({
      product_id: productId,
      branch_id: branchId,
      owner_id: ownerId,
      quantity: ZERO,
      min_stock_alert: ZERO,
      createdAt: now,
      updatedAt: now,
    }));

  return {
    productIds,
    existingCount: existingInventories.length,
    documents,
  };
}

async function run(): Promise<void> {
  const uri = process.env.MONGO_TARGET_URI;

  if (!uri) {
    throw new Error("Falta la variable MONGO_TARGET_URI.");
  }

  const connection = await mongoose.createConnection(uri, {
    dbName: TARGET_DATABASE,
    serverSelectionTimeoutMS: 10000,
  }).asPromise();

  let session: mongoose.ClientSession | undefined;

  try {
    const db = connection.db;

    if (!db || db.databaseName !== TARGET_DATABASE) {
      throw new Error("La conexión no apunta a la base destino esperada.");
    }

    const plan = await buildPlan(db);

    console.log(
      JSON.stringify(
        {
          mode: APPLY ? "APPLY_TRANSACTIONAL" : "DRY_RUN_READ_ONLY",
          database: TARGET_DATABASE,
          ownerId: TARGET_OWNER_ID,
          branchId: TARGET_BRANCH_ID,
          expectedProducts: EXPECTED_PRODUCTS,
          existingInventories: plan.existingCount,
          inventoriesToCreate: plan.documents.length,
          finalInventoryCount:
            plan.existingCount + plan.documents.length,
          quantity: "Decimal128(0)",
          stockMovementsCreated: 0,
          salesModified: false,
          catalogModified: false,
          sample: plan.documents.slice(0, 5).map((document) => ({
            product_id: document.product_id.toString(),
            branch_id: document.branch_id.toString(),
            quantity: document.quantity.toString(),
          })),
        },
        null,
        2,
      ),
    );

    if (!APPLY) {
      console.log("\nMIGRATION_STATUS=DRY_RUN_OK");
      console.log("No se escribió ningún documento.");
      console.log("Para aplicar, ejecuta el script con --apply.");
      return;
    }

    session = connection.getClient().startSession();

    let insertedCount = 0;

    await session.withTransaction(
      async () => {
        // Revalidar todo dentro de la transacción.
        const transactionalPlan = await buildPlan(db, session);

        if (transactionalPlan.documents.length === 0) {
          insertedCount = 0;
          return;
        }

        await db.collection("inventories").insertMany(
          transactionalPlan.documents,
          {
            session,
            ordered: true,
          },
        );

        insertedCount = transactionalPlan.documents.length;

        const verifiedCount = await db
          .collection("inventories")
          .countDocuments(
            {
              owner_id: new mongoose.Types.ObjectId(TARGET_OWNER_ID),
              branch_id: new mongoose.Types.ObjectId(TARGET_BRANCH_ID),
              product_id: { $in: transactionalPlan.productIds },
            },
            { session },
          );

        if (verifiedCount !== EXPECTED_PRODUCTS) {
          throw new Error(
            `Verificación fallida: se esperaban ${EXPECTED_PRODUCTS} inventarios y se encontraron ${verifiedCount}.`,
          );
        }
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
          insertedInventories: insertedCount,
          branchId: TARGET_BRANCH_ID,
          database: TARGET_DATABASE,
        },
        null,
        2,
      ),
    );
  } finally {
    await session?.endSession();
    await connection.close();
  }
}

run().catch((error: unknown) => {
  console.error("\nMIGRATION_STATUS=FAILED");
  console.error(error);
  process.exitCode = 1;
});
