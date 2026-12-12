import { createRequire } from "node:module";
import { initializeApp as initializeClientApp, deleteApp as deleteClientApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithCustomToken } from "firebase/auth";
import {
  connectFirestoreEmulator,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { assertLocalFirestoreOnly, LOCAL_PROJECT_ID } from "./localEmulatorGuard.mjs";

const env = assertLocalFirestoreOnly("Firestore rules regression harness");
const authEndpoint = String(process.env.FIREBASE_AUTH_EMULATOR_HOST || "").trim();
if (!/^127\.0\.0\.1:9100$|^localhost:9100$/.test(authEndpoint)) {
  throw new Error("Firestore rules regression harness requires the loopback Auth Emulator at 127.0.0.1:9100.");
}

const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp: initializeAdminApp } = require("firebase-admin/app");
const { getAuth: getAdminAuth } = require("firebase-admin/auth");
const { getFirestore: getAdminFirestore } = require("firebase-admin/firestore");

initializeAdminApp({ projectId: LOCAL_PROJECT_ID });
const adminAuth = getAdminAuth();
const adminDb = getAdminFirestore();
const namespace = `SEC-RULES-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
const centerA = `${namespace}-A`;
const centerB = `${namespace}-B`;
const subCenterA = `${namespace}-SA`;
const subCenterB = `${namespace}-SB`;

const identities = {};
const clients = {};
const results = [];

function record(name, passed, detail = "") {
  results.push({ name, passed, detail });
}

async function createIdentity(label, role, assignedCenterIds = [], assignedSubCenterIds = []) {
  const email = `${label.toLowerCase()}-${namespace.toLowerCase()}@example.invalid`;
  const user = await adminAuth.createUser({ email, password: "LocalOnly-RuleTest-2026!" });
  await adminDb.doc(`users/${user.uid}`).set({
    uid: user.uid,
    role,
    displayName: label,
    assignedCenterIds,
    assignedSubCenterIds,
  });
  identities[label] = user.uid;
}

async function createClient(label) {
  const app = initializeClientApp({ apiKey: "local-emulator-only", projectId: LOCAL_PROJECT_ID }, `${namespace}-${label}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${authEndpoint}`, { disableWarnings: true });
  const token = await adminAuth.createCustomToken(identities[label]);
  await signInWithCustomToken(auth, token);
  const firestore = getFirestore(app);
  connectFirestoreEmulator(firestore, env.host, env.port);
  clients[label] = { app, auth, db: firestore };
  return clients[label];
}

function pathFor(collectionName, suffix) {
  if (collectionName === "centers" && suffix === "center-a") return `${collectionName}/${centerA}`;
  if (collectionName === "centers" && suffix === "center-b") return `${collectionName}/${centerB}`;
  if (collectionName === "subCenters" && suffix === "subcenter-a") return `${collectionName}/${subCenterA}`;
  if (collectionName === "subCenters" && suffix === "subcenter-b") return `${collectionName}/${subCenterB}`;
  if (collectionName === "employee_centers" && suffix === "employee-a") return `${collectionName}/${identities.EmployeeA}`;
  if (collectionName === "employee_centers" && suffix === "employee-b") return `${collectionName}/${identities.EmployeeB}`;
  return `${collectionName}/${namespace}-${suffix}`;
}

async function seed() {
  await Promise.all([
    createIdentity("Admin", "admin", [centerA, centerB], [subCenterA, subCenterB]),
    createIdentity("EmployeeA", "employee", [centerA], [subCenterA]),
    createIdentity("EmployeeB", "employee", [centerB], [subCenterB]),
  ]);

  const records = [
    [pathFor("customers", "customer-a"), { customerId: `${namespace}-customer-a`, centerId: centerA, subCenterId: subCenterA, approvalStatus: "pending", createdByUid: identities.EmployeeA }],
    [pathFor("customers", "customer-b"), { customerId: `${namespace}-customer-b`, centerId: centerB, subCenterId: subCenterB, approvalStatus: "pending", createdByUid: identities.EmployeeB }],
    [pathFor("customers", "customer-missing"), { customerId: `${namespace}-customer-missing`, approvalStatus: "pending", createdByUid: identities.EmployeeA }],
    [pathFor("customerAmounts", "amount-a"), { entryId: `${namespace}-amount-a`, customerId: `${namespace}-customer-a`, centerId: centerA, subCenterId: subCenterA, approvalStatus: "pending" }],
    [pathFor("customerAmounts", "amount-b"), { entryId: `${namespace}-amount-b`, customerId: `${namespace}-customer-b`, centerId: centerB, subCenterId: subCenterB, approvalStatus: "pending" }],
    [pathFor("customerAmounts", "amount-missing"), { entryId: `${namespace}-amount-missing`, approvalStatus: "pending" }],
    [pathFor("loanApplications", "loan-a"), { applicationId: `${namespace}-loan-a`, customerId: `${namespace}-customer-a`, centerId: centerA, subCenterId: subCenterA, approvalStatus: "pending" }],
    [pathFor("loanApplications", "loan-b"), { applicationId: `${namespace}-loan-b`, customerId: `${namespace}-customer-b`, centerId: centerB, subCenterId: subCenterB, approvalStatus: "pending" }],
    [pathFor("loanApplications", "loan-missing"), { applicationId: `${namespace}-loan-missing`, approvalStatus: "pending" }],
    [pathFor("loanRequests", "request-a"), { requestId: `${namespace}-request-a`, requestedByUid: identities.EmployeeA, centerId: centerA, subCenterId: subCenterA, status: "pending" }],
    [pathFor("loanRequests", "request-b"), { requestId: `${namespace}-request-b`, requestedByUid: identities.EmployeeA, centerId: centerB, subCenterId: subCenterB, status: "pending" }],
    [pathFor("loanRequests", "request-missing"), { requestId: `${namespace}-request-missing`, requestedByUid: identities.EmployeeA, status: "pending" }],
    [pathFor("walletTransactions", "wallet-a"), { transactionId: `${namespace}-wallet-a`, centerId: centerA, subCenterId: subCenterA, credit: 1 }],
    [pathFor("walletTransactions", "wallet-b"), { transactionId: `${namespace}-wallet-b`, centerId: centerB, subCenterId: subCenterB, credit: 1 }],
    [pathFor("walletTransactions", "wallet-missing"), { transactionId: `${namespace}-wallet-missing`, credit: 1 }],
    [pathFor("notifications", "notification-a"), { notificationId: `${namespace}-notification-a`, audienceUid: identities.EmployeeA, centerId: centerA, subCenterId: subCenterA, status: "unread" }],
    [pathFor("notifications", "notification-b"), { notificationId: `${namespace}-notification-b`, audienceUid: identities.EmployeeB, centerId: centerB, subCenterId: subCenterB, status: "unread" }],
    [pathFor("notifications", "notification-missing"), { notificationId: `${namespace}-notification-missing`, audienceUid: identities.EmployeeA, status: "unread" }],
    [pathFor("auditLogs", "audit-a"), { auditId: `${namespace}-audit-a`, actorUid: identities.EmployeeA, centerId: centerA }],
    [pathFor("employee_centers", "employee-a"), { employeeDocId: identities.EmployeeA, centerIds: [centerA], subCenterIds: [subCenterA] }],
    [pathFor("employee_centers", "employee-b"), { employeeDocId: identities.EmployeeB, centerIds: [centerB], subCenterIds: [subCenterB] }],
    [pathFor("centers", "center-a"), { centerId: centerA, label: "Security Test Center A" }],
    [pathFor("centers", "center-b"), { centerId: centerB, label: "Security Test Center B" }],
    [pathFor("subCenters", "subcenter-a"), { centerId: centerA, subCenterId: subCenterA, label: "Security Test Subcenter A" }],
    [pathFor("subCenters", "subcenter-b"), { centerId: centerB, subCenterId: subCenterB, label: "Security Test Subcenter B" }],
  ];
  await Promise.all(records.map(([path, data]) => adminDb.doc(path).set(data)));
  await adminDb.doc("walletState/current").get();
}

async function expectAllowed(name, callback) {
  try {
    await callback();
    record(name, true);
  } catch (error) {
    record(name, false, String(error?.code || error?.message || error));
  }
}

async function expectDenied(name, callback) {
  try {
    await callback();
    record(name, false, "operation unexpectedly allowed");
  } catch (error) {
    const message = String(error?.code || error?.message || error).toLowerCase();
    record(name, message.includes("permission-denied") || message.includes("permission_denied") || message.includes("missing or insufficient permissions"), message);
  }
}

async function readDoc(client, collectionName, suffix) {
  const path = collectionName === "walletState" ? `${collectionName}/current` : pathFor(collectionName, suffix);
  return getDoc(doc(client.db, path));
}

async function readQuery(client, collectionName, ...constraints) {
  return getDocs(query(collection(client.db, collectionName), ...constraints));
}

async function runMatrix() {
  const admin = clients.Admin;
  const employeeA = clients.EmployeeA;
  const employeeB = clients.EmployeeB;
  const unauthApp = initializeClientApp({ apiKey: "local-emulator-only", projectId: LOCAL_PROJECT_ID }, `${namespace}-Unauth`);
  const unauthDb = getFirestore(unauthApp);
  connectFirestoreEmulator(unauthDb, env.host, env.port);
  const unauth = { app: unauthApp, db: unauthDb };
  const readTargets = [
    ["customers", "customer-a"], ["customerAmounts", "amount-a"], ["loanApplications", "loan-a"],
    ["loanRequests", "request-a"], ["walletTransactions", "wallet-a"], ["walletState", "current"],
    ["notifications", "notification-a"], ["auditLogs", "audit-a"], ["employee_centers", "employee-a"],
    ["centers", "center-a"], ["subCenters", "subcenter-a"],
  ];

  for (const [collectionName, suffix] of readTargets) {
    await expectDenied(`unauthenticated read ${collectionName}`, () => readDoc(unauth, collectionName, suffix));
  }
  for (const [collectionName, suffix] of readTargets) {
    await expectAllowed(`admin read ${collectionName}`, () => readDoc(admin, collectionName, suffix));
  }

  const centerScoped = ["customers", "customerAmounts", "loanApplications", "walletTransactions"];
  for (const collectionName of centerScoped) {
    await expectAllowed(`employee assigned read ${collectionName}`, () => readDoc(employeeA, collectionName, collectionName === "customers" ? "customer-a" : collectionName === "customerAmounts" ? "amount-a" : collectionName === "loanApplications" ? "loan-a" : "wallet-a"));
    await expectDenied(`employee cross-center read ${collectionName}`, () => readDoc(employeeA, collectionName, collectionName === "customers" ? "customer-b" : collectionName === "customerAmounts" ? "amount-b" : collectionName === "loanApplications" ? "loan-b" : "wallet-b"));
    await expectDenied(`employee missing-center read ${collectionName}`, () => readDoc(employeeA, collectionName, collectionName === "customers" ? "customer-missing" : collectionName === "customerAmounts" ? "amount-missing" : collectionName === "loanApplications" ? "loan-missing" : "wallet-missing"));
    await expectDenied(`employee unconstrained query ${collectionName}`, () => getDocs(query(collection(employeeA.db, collectionName))));
  }

  await expectAllowed("employee assigned read loanRequests", () => readDoc(employeeA, "loanRequests", "request-a"));
  await expectDenied("employee cross-center loanRequests", () => readDoc(employeeA, "loanRequests", "request-b"));
  await expectDenied("employee missing-center loanRequests", () => readDoc(employeeA, "loanRequests", "request-missing"));
  await expectDenied("employee unconstrained query loanRequests", () => getDocs(query(collection(employeeA.db, "loanRequests"), where("requestedByUid", "==", identities.EmployeeA))));

  await expectAllowed("employee own notification read", () => readDoc(employeeA, "notifications", "notification-a"));
  await expectDenied("employee other notification read", () => readDoc(employeeA, "notifications", "notification-b"));
  await expectDenied("employee missing-center notification read", () => readDoc(employeeA, "notifications", "notification-missing"));
  await expectDenied("employee walletState read", () => readDoc(employeeA, "walletState", "current"));
  await expectDenied("employee auditLogs read", () => readDoc(employeeA, "auditLogs", "audit-a"));
  await expectAllowed("employee own employee_centers read", () => readDoc(employeeA, "employee_centers", "employee-a"));
  await expectDenied("employee other employee_centers read", () => readDoc(employeeA, "employee_centers", "employee-b"));
  await expectAllowed("employee assigned centers read", () => readDoc(employeeA, "centers", "center-a"));
  await expectDenied("employee other centers read", () => readDoc(employeeA, "centers", "center-b"));
  await expectAllowed("employee assigned subCenters read", () => readDoc(employeeA, "subCenters", "subcenter-a"));
  await expectDenied("employee other subCenters read", () => readDoc(employeeA, "subCenters", "subcenter-b"));

  const protectedWrites = [
    ["customers", "direct create", { approvalStatus: "pending" }],
    ["customerAmounts", "direct create", { approvalStatus: "pending" }],
    ["loanApplications", "direct create", { approvalStatus: "pending" }],
    ["loanRequests", "direct create", { status: "pending" }],
    ["walletTransactions", "direct create", { credit: 1 }],
    ["walletState", "direct update", { availableBalance: 1 }],
    ["notifications", "direct create", { status: "unread" }],
    ["auditLogs", "direct create", { message: "test" }],
    ["employee_centers", "direct update", { centerIds: [centerB] }],
  ];
  for (const [collectionName, action, payload] of protectedWrites) {
    const clientsToTest = collectionName === "employee_centers"
      ? [["employee", employeeA]]
      : [["employee", employeeA], ["admin", admin]];
    for (const [label, client] of clientsToTest) {
      const suffix = `${collectionName}-${label}-${action.replaceAll(" ", "-")}`;
      await expectDenied(`${label} ${action} ${collectionName}`, () => {
        const reference = doc(client.db, pathFor(collectionName, collectionName === "walletState" ? "current" : suffix));
        return action.includes("update") ? updateDoc(reference, payload) : setDoc(reference, payload);
      });
    }
    await expectDenied(`unauthenticated direct write ${collectionName}`, () => {
      const suffix = `${collectionName}-unauthenticated-direct-write`;
      const reference = doc(unauth.db, pathFor(collectionName, collectionName === "walletState" ? "current" : suffix));
      return setDoc(reference, payload);
    });
  }
  await expectAllowed("admin update employee_centers", () => updateDoc(
    doc(admin.db, pathFor("employee_centers", "employee-a")),
    { centerIds: [centerB] }
  ));

  await expectDenied("unauthenticated write centers", () => setDoc(doc(unauth.db, pathFor("centers", "unauth-write")), { centerId: centerA }));
  await expectAllowed("admin create center", () => setDoc(doc(admin.db, pathFor("centers", "admin-write")), { centerId: centerA }));
  await expectAllowed("admin create subCenter", () => setDoc(doc(admin.db, pathFor("subCenters", "admin-write")), { centerId: centerA, subCenterId: subCenterA }));
  await expectAllowed("admin create employee_centers", () => setDoc(doc(admin.db, pathFor("employee_centers", "admin-write")), { employeeDocId: identities.EmployeeA, centerIds: [centerA] }));
  await expectDenied("employee create center", () => setDoc(doc(employeeA.db, pathFor("centers", "employee-write")), { centerId: centerA }));
  await expectDenied("employee create subCenter", () => setDoc(doc(employeeA.db, pathFor("subCenters", "employee-write")), { centerId: centerA, subCenterId: subCenterA }));
  await expectDenied("employee change own employee_centers", () => updateDoc(
    doc(employeeA.db, pathFor("employee_centers", "employee-a")),
    { centerIds: [centerB] }
  ));
  await expectDenied("employee change assigned customer center", () => updateDoc(doc(employeeA.db, pathFor("customers", "customer-a")), { centerId: centerB }));

  await deleteClientApp(unauthApp);
}

await seed();
await Promise.all([createClient("Admin"), createClient("EmployeeA"), createClient("EmployeeB")]);
await runMatrix();

const failed = results.filter((item) => !item.passed);
console.log(JSON.stringify({
  projectId: LOCAL_PROJECT_ID,
  namespace,
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  failures: failed.map(({ name, detail }) => ({ name, detail })),
}, null, 2));

for (const client of Object.values(clients)) await deleteClientApp(client.app);
if (failed.length) process.exitCode = 1;
