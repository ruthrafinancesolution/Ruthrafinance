import { createRequire } from "node:module";
import { initializeApp as initializeClientApp, deleteApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithCustomToken } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore, collection, query, where } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";

const TEST_PROFILES = {
  primary: { projectId: "demo-ruthra-financial-test", auth: 19100, firestore: 18081, functions: 15002 },
  secondary: { projectId: "demo-ruthra-financial-test-secondary", auth: 19101, firestore: 18082, functions: 15003 },
  validation: { projectId: "demo-ruthra-financial-test-validation", auth: 19102, firestore: 18083, functions: 15004 },
  final: { projectId: "demo-ruthra-financial-test-final", auth: 19103, firestore: 18084, functions: 15005 },
};
const profileName = String(process.env.FINANCIAL_TEST_PROFILE || "primary").trim();
const profile = TEST_PROFILES[profileName];
if (!profile) throw new Error(`Unknown financial emulator profile: ${profileName}`);
const PROJECT_ID = profile.projectId;
const HOST = "127.0.0.1";
const PORTS = profile;

if (String(process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "").trim() !== PROJECT_ID) {
  throw new Error(`Financial regression requires ${PROJECT_ID}.`);
}
if (process.env.FIRESTORE_EMULATOR_HOST !== `${HOST}:${PORTS.firestore}` || process.env.FIREBASE_AUTH_EMULATOR_HOST !== `${HOST}:${PORTS.auth}`) {
  throw new Error("Financial regression requires loopback Auth and Firestore emulators on the dedicated ports.");
}

const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp: initializeAdminApp } = require("firebase-admin/app");
const { getAuth: getAdminAuth } = require("firebase-admin/auth");
const { getFirestore: getAdminFirestore } = require("firebase-admin/firestore");

initializeAdminApp({ projectId: PROJECT_ID });
const adminAuth = getAdminAuth();
const adminDb = getAdminFirestore();
const namespace = `SEC-FIN-${Date.now()}`;
const identities = {};
const clients = {};

// The authoritative wallet document is intentionally global within one
// emulator instance. Never reset it or append another run to the same data;
// require a fresh disposable profile instead.
if ((await adminDb.doc("walletState/current").get()).exists) {
  console.log(JSON.stringify({
    projectId: PROJECT_ID,
    isolated: true,
    passed: 0,
    failed: 0,
    blocked: 1,
    reason: "walletState/current already exists; start a fresh disposable emulator profile without importing data.",
    results: [],
  }, null, 2));
  process.exit(2);
}

async function createIdentity(label, role, centerId = "FIN-CENTER-A", subCenterId = "FIN-SUB-A") {
  const user = await adminAuth.createUser({
    email: `${label.toLowerCase()}-${namespace}@example.invalid`,
    password: "LocalOnly-Financial-Test-2026!",
  });
  await adminDb.doc(`users/${user.uid}`).set({
    uid: user.uid,
    role,
    displayName: label,
    assignedCenterIds: role === "admin" ? ["FIN-CENTER-A", "FIN-CENTER-B"] : [centerId],
    assignedSubCenterIds: role === "admin" ? ["FIN-SUB-A", "FIN-SUB-B"] : [subCenterId],
  });
  identities[label] = user.uid;
}

async function createClient(label) {
  const app = initializeClientApp({ apiKey: "local-financial-test-only", projectId: PROJECT_ID }, `${namespace}-${label}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${HOST}:${PORTS.auth}`, { disableWarnings: true });
  await signInWithCustomToken(auth, await adminAuth.createCustomToken(identities[label]));
  const firestore = getFirestore(app);
  connectFirestoreEmulator(firestore, HOST, PORTS.firestore);
  const functions = getFunctions(app, "asia-south1");
  connectFunctionsEmulator(functions, HOST, PORTS.functions);
  clients[label] = { app, db: firestore, mutation: httpsCallable(functions, "financialMutation") };
}

async function call(label, payload) {
  const response = await clients[label].mutation(payload);
  return response.data;
}

async function read(path) {
  return (await adminDb.doc(path).get()).data() || null;
}

async function countWhere(collectionName, field, value) {
  return (await adminDb.collection(collectionName).where(field, "==", value).get()).size;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

await Promise.all([
  createIdentity("Admin", "admin"),
  createIdentity("EmployeeA", "employee"),
  createIdentity("EmployeeB", "employee", "FIN-CENTER-B", "FIN-SUB-B"),
]);
await Promise.all([createClient("Admin"), createClient("EmployeeA"), createClient("EmployeeB")]);

const test = { passed: 0, blocked: 0, failed: 0, results: [] };
async function run(name, callback) {
  try {
    await callback();
    test.passed += 1;
    test.results.push({ name, status: "passed" });
  } catch (error) {
    test.failed += 1;
    test.results.push({ name, status: "failed", detail: String(error?.message || error).slice(0, 160) });
  }
}

await run("initialize isolated wallet", async () => {
  const result = await call("Admin", { operation: "initializeWalletState", openingBalance: 10000, reconciliationReference: `${namespace}-opening` });
  assert(result.initialized === true, "wallet initialization did not complete");
});

const customers = ["FIN-CUSTOMER-A", "FIN-CUSTOMER-B"];
for (const [index, customerId] of customers.entries()) {
  await adminDb.doc(`customers/${customerId}`).set({
    customerId,
    customerName: `Synthetic Customer ${index + 1}`,
    centerId: index === 0 ? "FIN-CENTER-A" : "FIN-CENTER-B",
    subCenterId: index === 0 ? "FIN-SUB-A" : "FIN-SUB-B",
    approvalStatus: "approved",
    loanStatus: "completed",
  });
  await adminDb.doc(`loanApplications/RFS${9001 + index}`).set({
    applicationId: `RFS${9001 + index}`,
    customerId,
    customerName: `Synthetic Customer ${index + 1}`,
    centerId: index === 0 ? "FIN-CENTER-A" : "FIN-CENTER-B",
    subCenterId: index === 0 ? "FIN-SUB-A" : "FIN-SUB-B",
    loanAmount: 8000,
    loanWeeks: 10,
    approvalStatus: "pending",
    loanStatus: "active",
  });
}

let approvalWinner = "";
await run("concurrent loan approvals serialize wallet debit", async () => {
  const outcomes = await Promise.allSettled([
    call("Admin", { operation: "approveLoan", applicationId: "RFS9001" }),
    call("Admin", { operation: "approveLoan", applicationId: "RFS9002" }),
  ]);
  const successes = outcomes.filter((item) => item.status === "fulfilled");
  assert(successes.length === 1, "expected exactly one approval success");
  approvalWinner = successes[0].value.applicationId;
  const wallet = await read("walletState/current");
  assert(Number(wallet.availableBalance) === 2000, "unexpected isolated wallet balance");
  assert((await countWhere("walletTransactions", "type", "loan_disbursement")) === 1, "expected one disbursement ledger entry");
});

await run("duplicate loan approval is idempotent", async () => {
  assert(approvalWinner, "concurrency test did not produce a winner");
  const retry = await call("Admin", { operation: "approveLoan", applicationId: approvalWinner });
  assert(retry.idempotent === true, "duplicate approval was not idempotent");
  assert((await countWhere("walletTransactions", "type", "loan_disbursement")) === 1, "duplicate disbursement ledger created");
});

await run("investor deposit retry is idempotent", async () => {
  const payload = { operation: "investorDeposit", idempotencyKey: `${namespace}-DEP`, amount: 5000, investorName: "Synthetic Investor" };
  const first = await call("Admin", payload);
  const retry = await call("Admin", payload);
  assert(first.idempotent === false && retry.idempotent === true, "deposit retry result mismatch");
  assert((await countWhere("walletTransactions", "transactionId", `invdep-${payload.idempotencyKey}`)) === 1, "duplicate deposit ledger created");
});

await run("accounts transaction retry is idempotent", async () => {
  const payload = { operation: "accountsTransaction", action: "create", id: `${namespace}-TXN`, record: { status: "completed", amount: 500, transaction_type: "expense", description: "Synthetic expense" } };
  const first = await call("Admin", payload);
  const retry = await call("Admin", payload);
  assert(first.idempotent !== true && retry.idempotent === true, "accounts retry result mismatch");
});

await run("salary retry is idempotent", async () => {
  const payload = { operation: "salaryPayment", action: "create", id: `${namespace}-SAL`, record: { payment_status: "paid", final_salary: 500, employee_name: "Synthetic Employee" } };
  const first = await call("Admin", payload);
  const retry = await call("Admin", payload);
  assert(first.idempotent !== true && retry.idempotent === true, "salary retry result mismatch");
});

await run("insufficient wallet transaction rolls back", async () => {
  const id = `${namespace}-TOO-LARGE`;
  let rejected = false;
  try {
    await call("Admin", { operation: "accountsTransaction", action: "create", id, record: { status: "completed", amount: 100000, transaction_type: "expense" } });
  } catch {
    rejected = true;
  }
  assert(rejected, "insufficient debit was accepted");
  assert(!(await adminDb.doc(`accounts_transactions/${id}`).get()).exists, "failed transaction left a source record");
});

await run("collection approval and retry are idempotent", async () => {
  const entryId = `${namespace}-COLLECTION`;
  await call("EmployeeA", { operation: "submitCollection", entryId, customerId: "FIN-CUSTOMER-A", applicationId: approvalWinner, amount: 250, note: "Synthetic collection", paymentMethod: "Cash", collectionStatus: "Collected" });
  const first = await call("Admin", { operation: "approveCollection", entryId });
  const retry = await call("Admin", { operation: "approveCollection", entryId });
  assert(first.idempotent === false && retry.idempotent === true, "collection retry result mismatch");
  assert((await countWhere("walletTransactions", "transactionId", `emi-${entryId}`)) === 1, "duplicate collection ledger created");
});

await run("cross-center collection is denied", async () => {
  let rejected = false;
  try {
    await call("EmployeeB", { operation: "submitCollection", entryId: `${namespace}-CROSS`, customerId: "FIN-CUSTOMER-A", applicationId: approvalWinner, amount: 10, collectionStatus: "Collected" });
  } catch {
    rejected = true;
  }
  assert(rejected, "cross-center collection was accepted");
});

await adminDb.doc("customers/FIN-CUSTOMER-C").set({ customerId: "FIN-CUSTOMER-C", customerName: "Synthetic Customer 3", centerId: "FIN-CENTER-A", subCenterId: "FIN-SUB-A", approvalStatus: "approved", loanStatus: "completed" });
const requestId = `${namespace}-REQUEST`;
await run("loan request authorization and atomic approval", async () => {
  await call("EmployeeA", { operation: "loanRequestMutation", action: "create", requestId, record: { requestId, customerId: "FIN-CUSTOMER-C", customerName: "Synthetic Customer 3", loanAmount: 1000, loanWeeks: 10, collectionFrequency: "Weekly", requestedByUid: identities.EmployeeA, centerId: "FIN-CENTER-A", subCenterId: "FIN-SUB-A" } });
  const approved = await call("Admin", { operation: "loanRequestMutation", action: "approve", requestId });
  const retry = await call("Admin", { operation: "loanRequestMutation", action: "approve", requestId });
  assert(approved.idempotent === false && retry.idempotent === true, "loan request approval retry mismatch");
});

await run("employee financial authorization is enforced", async () => {
  let rejected = false;
  try {
    await call("EmployeeA", { operation: "investorDeposit", idempotencyKey: `${namespace}-UNAUTH`, amount: 10 });
  } catch {
    rejected = true;
  }
  assert(rejected, "employee investor deposit was accepted");
});

await run("financial balance and audit reconciliation", async () => {
  const wallet = await read("walletState/current");
  const ledger = await adminDb.collection("walletTransactions").get();
  const delta = ledger.docs.reduce((total, item) => total + Number(item.data()?.credit || 0) - Number(item.data()?.debit || 0), 0);
  assert(Number(wallet.availableBalance) === 10000 + delta, "wallet state does not reconcile with ledger");
  const auditCount = await adminDb.collection("auditLogs").get();
  assert(auditCount.size >= 8, "expected financial audit records are missing");
  const sample = auditCount.docs.find((item) => item.data()?.actorUid === identities.Admin && item.data()?.actorRole === "admin" && item.data()?.createdAt);
  assert(Boolean(sample), "server-stamped audit actor/timestamp missing");
});

console.log(JSON.stringify({ projectId: PROJECT_ID, isolated: true, passed: test.passed, failed: test.failed, blocked: test.blocked, results: test.results }, null, 2));
for (const client of Object.values(clients)) await deleteApp(client.app);
if (test.failed) process.exitCode = 1;
