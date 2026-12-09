#!/usr/bin/env bash
set -e

FILE="tests/sale.test.js"

if [ ! -f "$FILE" ]; then
  echo "No encuentro $FILE. Asegúrate de ejecutar este script desde la carpeta correcta."
  exit 1
fi

cp "$FILE" "$FILE.bak"

node -e '
const fs = require("fs");
const file = process.argv[1];
let text = fs.readFileSync(file, "utf8");

if (!text.includes("models/Customer")) {
  text = text.replace(
    "import { Sale } from '\''../models/Sale.js'\'';",
    "import { Sale } from '\''../models/Sale.js'\'';\nimport { Customer } from '\''../models/Customer.js'\'';"
  );
}

if (!text.includes("let customerId;")) {
  text = text.replace(
    "let branchId;",
    "let branchId;\n  let customerId;"
  );
}

if (!text.includes("Customer.create(")) {
  text = text.replace(
    "branchId = branchRes.branchId.toString();",
    "branchId = branchRes.branchId.toString();\n\n    const customer = await Customer.create({\n      name: '\''Cliente de Prueba'\'',\n      businessOwnerId: userId,\n      isActive: true,\n    });\n    customerId = customer._id.toString();"
  );
}

if (!text.includes("await Customer.deleteMany")) {
  text = text.replace(
    "await SaleDetail.deleteMany({});",
    "await SaleDetail.deleteMany({});\n  await Customer.deleteMany({});"
  );
}

text = text.replace(/customer_id:\s*userId/g, "customer_id: customerId");

fs.writeFileSync(file, text, "utf8");
console.log("Listo: se actualizó " + file + " (respaldo guardado en " + file + ".bak)");
' "$FILE"
