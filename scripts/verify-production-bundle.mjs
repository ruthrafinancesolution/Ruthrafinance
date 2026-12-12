import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const forbiddenMarkers = [
  "LocalDemoTools",
  "seedAllTestData",
  "seedDemoLoanFlowData",
  "seedDummySubcenterCustomers",
  "seedNamedTestCustomers",
  "seedDefaultAccounts",
  "resetFinanceAndAccountsTestData",
  "restore-deleted-customers",
  "dry-run-center-migration",
  "audit-legacy-password",
];
const forbiddenPathMarkers = ["crifEligibilityDemo"];

if (!fs.existsSync(path.join(dist, "index.html"))) {
  throw new Error("Production bundle check requires dist/index.html; run npm run build first.");
}

function filesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(entryPath) : [entryPath];
  });
}

const matches = [];
for (const file of filesUnder(dist)) {
  const source = fs.readFileSync(file, "utf8");
  for (const marker of forbiddenPathMarkers) {
    if (file.includes(marker)) matches.push(`${path.relative(root, file)} contains ${marker}`);
  }
  for (const marker of forbiddenMarkers) {
    if (source.includes(marker)) matches.push(`${path.relative(root, file)} contains ${marker}`);
  }
}

if (matches.length > 0) {
  throw new Error(`Production bundle contains local-only code:\n${matches.join("\n")}`);
}

console.log("Production bundle isolation check passed: no local seed, restore, or migration markers found.");
