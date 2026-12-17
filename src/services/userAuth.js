import { Capacitor } from "@capacitor/core";
import { signInWithEmailAndPassword, signOut } from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import {
  ACCOUNTS_REPORTS_COLLECTION,
  ACCOUNTS_SALARY_COLLECTION,
  ACCOUNTS_TRANSACTIONS_COLLECTION,
} from "./accounts.js";
import { auth, db, identityToolkitUrl } from "../firebase/config";
import { assertLocalFirebaseEnvironment, canRunDemoBootstrap } from "../firebase/environment";
import { calculateLoanValues } from "../utils/loanCalculation";
import { notifyLoanCentersChanged } from "../constants/loanCenterStorage";
import { executeFinancialMutation } from "./financialFunctions.js";
import {
  hasDuplicateIdentity,
  normalizeCustomerId,
  normalizePhoneNumber,
  normalizeText,
  validateCustomerId,
  validatePhoneNumber,
} from "../utils/customerValidation";
import {
  isRecordDeleted,
  isVisibleCustomerRecord,
} from "../utils/recordFlags";
import {
  getEmployeeCollectorAliases,
  normalizeCollectorKey,
} from "../utils/employeeCollectionDetails.js";
import { loadLoanCenters } from "../constants/dayCenters.js";
import { generateLoanRequestId } from "../utils/loanIds.js";
import { normalizeCollectionFrequency } from "../utils/loanTimelineDates.js";
import { isLoanFullyCompleted, paidAmountForLoan } from "../utils/loanCompletion.js";
import {
  employeeLoginEmail,
  normalizeUsername,
  pruneAssignedCenters,
  validateAadhaarNumber,
  validateEmployeePhone,
} from "../utils/employeeManagement.js";
import { assignedCanonicalCenterIds } from "../utils/centerOwnership.js";

const USERS_COLLECTION = "users";
const EMPLOYEE_LOGINS_COLLECTION = "employee_logins";
const ADMIN_EMAIL = "admin@loanweb.com";
const ADMIN_PASSWORD = String(import.meta.env.VITE_LOCAL_ADMIN_PASSWORD || "");
const ADMIN_EMPLOYEE_ID = "ADM-0001";
const EMPLOYEE_AUTH_EMAIL_DOMAIN = "@employees.loanweb";

function makeIdempotencyKey(prefix) {
  const suffix = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().replace(/-/g, "")
    : `${Date.now()}${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${suffix}`.slice(0, 120);
}

async function loadScopedDocuments(collectionName, additionalConstraints = [], { centerScoped = true } = {}) {
  if (!auth.currentUser?.uid) throw new Error("Sign in required to load records.");
  const profileSnap = await getDoc(doc(db, USERS_COLLECTION, auth.currentUser.uid));
  const profile = profileSnap.exists() ? profileSnap.data() : {};
  const isAdmin = String(profile.role || "").toLowerCase() === "admin";
  if (isAdmin) {
    return (await getDocs(query(collection(db, collectionName), ...additionalConstraints))).docs;
  }
  const centerIds = assignedCanonicalCenterIds(profile);
  if (!centerScoped) {
    return (await getDocs(query(collection(db, collectionName), ...additionalConstraints))).docs;
  }
  if (centerIds.length === 0) return [];
  if (centerIds.length > 30) throw new Error("Employee center scope exceeds Firestore query limits.");
  return (await getDocs(query(
    collection(db, collectionName),
    ...additionalConstraints,
    where("centerId", "in", centerIds)
  ))).docs;
}

function getConfiguredAdminEmails() {
  const configured = String(import.meta.env.VITE_ADMIN_EMAIL || import.meta.env.VITE_ADMIN_EMAILS || "")
    .split(",")
    .map((value) => normalizeText(value).toLowerCase())
    .filter(Boolean);
  return new Set([ADMIN_EMAIL.toLowerCase(), ...configured]);
}

function isAdminAuthEmail(email) {
  return getConfiguredAdminEmails().has(normalizeText(email).toLowerCase());
}

function isEmployeeAuthEmail(email) {
  return normalizeText(email).toLowerCase().endsWith(EMPLOYEE_AUTH_EMAIL_DOMAIN);
}

async function hasAnyAdminProfile() {
  const snapshot = await getDocs(query(collection(db, USERS_COLLECTION), where("role", "==", "admin")));
  return !snapshot.empty;
}

async function shouldBootstrapAsAdmin(email, loggedInViaEmail) {
  if (!loggedInViaEmail) return false;

  const normalizedEmail = normalizeText(email).toLowerCase();
  if (!normalizedEmail || isEmployeeAuthEmail(normalizedEmail)) return false;
  if (normalizedEmail === DEMO_EMPLOYEE_EMAIL.toLowerCase()) return false;
  if (isAdminAuthEmail(normalizedEmail)) return true;

  try {
    return !(await hasAnyAdminProfile());
  } catch {
    return false;
  }
}

/** Default collector / employee account (created on first app load when no user is signed in). */
const DEMO_EMPLOYEE_EMAIL = "employee@loanweb.com";
const DEMO_EMPLOYEE_PASSWORD = String(import.meta.env.VITE_LOCAL_EMPLOYEE_PASSWORD || "");
const DEMO_EMPLOYEE_DISPLAY_NAME = "Demo Collector";
const DEMO_EMPLOYEE_ID = "EMP-DEMO01";
/** Fixed demo customer recreated after bootstrap or finance reset. */
const DEMO_CUSTOMER_ID = "CUST-26001";
const DEMO_CUSTOMER_NAME = "Demo Customer";
const DEMO_CUSTOMER_MOBILE = "9000000001";
const DEMO_CUSTOMER_IDENTITY = "123456789012";
const DEMO_CUSTOMER_NOMINEE_CONTACT = "8000000001";
const DEFAULT_LOAN_PRESET = {
  id: "preset-1",
  loanAmount: 20000,
  loanWeeks: 20,
  emiAmount: 1000,
  interestAmount: 0,
  totalPayable: 20000,
};

const EMPLOYEE_SEQUENTIAL_ID_PATTERN = /^EMP(\d{3})$/;

function makeEmployeeId() {
  const randomPart = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `EMP-${randomPart}`;
}

function formatSequentialEmployeeId(sequenceNumber) {
  const next = Number(sequenceNumber);
  if (!Number.isFinite(next) || next < 1 || next > 999) {
    throw new Error("Employee ID limit reached (EMP999).");
  }
  return `EMP${String(next).padStart(3, "0")}`;
}

function maxSequentialEmployeeNumber(employeeIds = []) {
  return employeeIds.reduce((max, employeeId) => {
    const match = String(employeeId || "").toUpperCase().match(EMPLOYEE_SEQUENTIAL_ID_PATTERN);
    if (!match) return max;
    return Math.max(max, Number(match[1]));
  }, 0);
}

/** Returns the next available employee ID in the format EMP001. */
export async function getNextEmployeeId() {
  const snapshot = await getDocs(query(collection(db, USERS_COLLECTION), where("role", "==", "employee")));
  const max = maxSequentialEmployeeNumber(snapshot.docs.map((docSnap) => docSnap.data().employeeId));
  const candidate = formatSequentialEmployeeId(max + 1);
  await assertEmployeeIdAvailable(candidate);
  return candidate;
}

async function assertUsernameAvailable(username, excludeDocId = "") {
  const normalizedUsername = normalizeUsername(username);
  if (!normalizedUsername) {
    throw new Error("Username is required.");
  }
  const usernameQuery = query(collection(db, USERS_COLLECTION), where("username", "==", normalizedUsername));
  const usernameSnap = await getDocs(usernameQuery);
  const conflict = usernameSnap.docs.find((docSnap) => docSnap.id !== excludeDocId);
  if (conflict) {
    throw new Error("This username is already taken. Choose another username.");
  }
  return normalizedUsername;
}

export async function resolveLoginEmail(identifier) {
  const raw = normalizeText(identifier);
  if (!raw) {
    throw new Error("Username or email is required.");
  }

  // Admin sign-in uses the real Firebase Auth email exactly as entered.
  if (raw.includes("@")) {
    return raw.toLowerCase();
  }

  // Employee sign-in uses username only.
  const normalizedUsername = normalizeUsername(raw);
  try {
    const mappingSnap = await getDoc(doc(db, EMPLOYEE_LOGINS_COLLECTION, normalizedUsername));
    if (mappingSnap.exists()) {
      const loginEmail = normalizeText(mappingSnap.data().loginEmail);
      if (loginEmail) return loginEmail.toLowerCase();
    }
  } catch {
    // If employee_logins rules are not deployed yet, fall back to the default login email.
  }

  return employeeLoginEmail(normalizedUsername);
}

async function setEmployeeLoginMapping(username, loginEmail, uid) {
  const normalizedUsername = normalizeUsername(username);
  const normalizedEmail = normalizeText(loginEmail).toLowerCase();
  if (!normalizedUsername || !normalizedEmail || !uid) return;
  try {
    await setDoc(doc(db, EMPLOYEE_LOGINS_COLLECTION, normalizedUsername), {
      username: normalizedUsername,
      loginEmail: normalizedEmail,
      uid,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.warn("[loan-web] Could not save employee login mapping:", error);
  }
}

async function applyEmployeePasswordChange({
  newPassword,
  profileData,
  employeeDocId,
}) {
  return executeFinancialMutation({
    operation: "employeePasswordMutation",
    idempotencyKey: makeIdempotencyKey(`employee-password-${employeeDocId}`),
    employeeId: employeeDocId,
    password: newPassword,
    record: profileData,
  });

}

async function assertEmployeeIdAvailable(employeeId, excludeDocId = "") {
  const normalized = normalizeText(employeeId).toUpperCase();
  if (!normalized) {
    throw new Error("Employee ID is required.");
  }
  if (!EMPLOYEE_SEQUENTIAL_ID_PATTERN.test(normalized)) {
    throw new Error("Employee ID must be in the format EMP001.");
  }
  const idQuery = query(collection(db, USERS_COLLECTION), where("employeeId", "==", normalized));
  const idSnap = await getDocs(idQuery);
  const conflict = idSnap.docs.find((docSnap) => docSnap.id !== excludeDocId);
  if (conflict) {
    throw new Error("This employee ID is already in use. Choose another ID.");
  }
  return normalized;
}

function normalizeAssignedCenters(centers = []) {
  const values = Array.isArray(centers) ? centers : [centers];
  return [...new Set(values.map((value) => normalizeText(value)).filter(Boolean))];
}

function finalizeAssignedCenters(centers = []) {
  return pruneAssignedCenters(normalizeAssignedCenters(centers), loadLoanCenters());
}

const CUSTOMER_SEQUENTIAL_ID_PATTERN = /^CX(\d{4})$/;

function formatSequentialCustomerId(sequenceNumber) {
  const next = Number(sequenceNumber);
  if (!Number.isFinite(next) || next < 1 || next > 9999) {
    throw new Error("Customer ID limit reached (CX9999).");
  }
  return `CX${String(next).padStart(4, "0")}`;
}

function maxSequentialCustomerNumber(customerIds = []) {
  return customerIds.reduce((max, customerId) => {
    const match = String(customerId || "").toUpperCase().match(CUSTOMER_SEQUENTIAL_ID_PATTERN);
    if (!match) return max;
    return Math.max(max, Number(match[1]));
  }, 0);
}

/** Returns the next available customer ID in the format CX0001. */
export async function getNextCustomerId() {
  const docs = await loadScopedDocuments("customers");
  const ids = docs.flatMap((docSnap) => [docSnap.id, docSnap.data()?.customerId].filter(Boolean));
  const max = maxSequentialCustomerNumber(ids);
  const candidate = formatSequentialCustomerId(max + 1);
  await assertCustomerIdAvailable(candidate);
  return candidate;
}

async function makeCustomerId() {
  return getNextCustomerId();
}

/** Validates the manual Customer ID format and ensures it is not already used. */
async function assertCustomerIdAvailable(customerId, excludeId = "") {
  const normalized = normalizeCustomerId(customerId);
  const formatError = validateCustomerId(normalized);
  if (formatError) {
    throw new Error(formatError);
  }
  if (normalized === excludeId) {
    return normalized;
  }
  const existing = await getDoc(doc(db, "customers", normalized));
  if (existing.exists()) {
    throw new Error("This Customer ID is already in use. Choose another ID.");
  }
  return normalized;
}

/** Returns the next available loan ID in the format RFS0001. */
export async function getNextLoanId() {
  const result = await executeFinancialMutation({ operation: "reserveLoanId" });
  return result.applicationId;
}

async function customerHasOutstandingLoan(customerId, excludeApplicationId = "") {
  return Boolean(await getCustomerLoanRestriction(customerId, excludeApplicationId));
}

async function getCustomerLoanRestriction(customerId, excludeApplicationId = "") {
  const normalizedCustomerId = normalizeText(customerId);
  const [customerSnap, applicationDocs, entryDocs] = await Promise.all([
    getDoc(doc(db, "customers", normalizedCustomerId)),
    loadScopedDocuments("loanApplications", [where("customerId", "==", normalizedCustomerId)]),
    loadScopedDocuments("customerAmounts", [where("customerId", "==", normalizedCustomerId)]),
  ]);
  const loans = applicationDocs
    .map((loanDoc) => ({ id: loanDoc.id, ...loanDoc.data() }))
    .filter((loan) => String(loan.applicationId || loan.id || "") !== String(excludeApplicationId || ""));
  const customerLoan = customerSnap.exists() ? customerSnap.data() : null;
  const customerLoanId = String(customerLoan?.applicationId || customerLoan?.loanId || "");
  if (
    customerLoan &&
    customerLoanId &&
    customerLoanId !== String(excludeApplicationId || "") &&
    !loans.some((loan) => String(loan.applicationId || loan.id || "") === customerLoanId)
  ) {
    loans.push(customerLoan);
  }
  const entries = entryDocs.map((entryDoc) => entryDoc.data());
  for (const loan of loans) {
    const status = String(loan.approvalStatus || "").toLowerCase();
    if (status === "pending") return "This customer already has a pending loan application.";
    if (status === "rejected") continue;
    if (!isLoanFullyCompleted(loan, paidAmountForLoan(loan, loans, entries))) {
      return "This customer has an active loan with an outstanding balance.";
    }
  }
  return "";
}

function makeNotificationId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const randomPart = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `NOTI-${datePart}-${randomPart}`;
}

function makeWalletTransactionId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const randomPart = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `WTX-${datePart}-${randomPart}`;
}

function buildDueDate(disbursementDate, loanWeeks, collectionFrequency) {
  const baseDate = disbursementDate ? new Date(disbursementDate) : new Date();
  if (Number.isNaN(baseDate.getTime())) {
    return "";
  }

  const weeks = Number(loanWeeks || 0);
  const frequency = normalizeText(collectionFrequency).toLowerCase();
  const intervalDays =
    frequency === "daily" ? 1 : frequency.startsWith("month") ? 30 : 7;
  baseDate.setDate(baseDate.getDate() + Math.max(weeks * intervalDays, 0));
  return baseDate.toISOString().slice(0, 10);
}

async function validateCustomerUniqueness({ customerId, mobileNumber, alternateNumber, identityNumber }) {
  const docs = await loadScopedDocuments("customers");
  const customers = docs.map((customerDoc) => customerDoc.data());

  const phoneError = validatePhoneNumber(mobileNumber, "Mobile number");
  if (phoneError) {
    throw new Error(phoneError);
  }

  if (alternateNumber) {
    const alternateError = validatePhoneNumber(alternateNumber, "Alternate number");
    if (alternateError) {
      throw new Error(alternateError);
    }
  }

  if (hasDuplicateIdentity(customers, identityNumber, customerId)) {
    throw new Error("This ID number already exists");
  }
}

/** Format check before OTP. The same mobile number may belong to more than one customer. */
export async function assertNewCustomerMobileAvailable(mobileNumber, alternateNumber = "") {
  const phoneError = validatePhoneNumber(mobileNumber, "Mobile number");
  if (phoneError) throw new Error(phoneError);

  if (alternateNumber) {
    const altErr = validatePhoneNumber(alternateNumber, "Alternate number");
    if (altErr) throw new Error(altErr);
  }
}

/** Full uniqueness preflight (same rules as {@link createCustomer}). */
export async function assertNewCustomerProfileAvailable({ mobileNumber, alternateNumber = "", identityNumber }) {
  await validateCustomerUniqueness({
    customerId: undefined,
    mobileNumber,
    alternateNumber,
    identityNumber,
  });
}

async function createNotification({
  type,
  title,
  message,
  audienceRole = "admin",
  customerId = "",
  customerName = "",
  relatedId = "",
  status = "unread",
}) {
  const notificationId = makeNotificationId();
  const now = new Date();
  let centerId = "";
  let subCenterId = "";
  if (customerId) {
    const customerSnap = await getDoc(doc(db, "customers", normalizeText(customerId)));
    if (customerSnap.exists()) {
      centerId = normalizeText(customerSnap.data()?.centerId);
      subCenterId = normalizeText(customerSnap.data()?.subCenterId);
    }
  }
  await executeFinancialMutation({
    operation: "notificationMutation",
    action: "create",
    notificationId,
    type: normalizeText(type),
    title: normalizeText(title),
    message: normalizeText(message),
    audienceRole: normalizeText(audienceRole) || "admin",
    customerId: normalizeText(customerId),
    customerName: normalizeText(customerName),
    relatedId: normalizeText(relatedId),
    ...(centerId ? { centerId } : {}),
    ...(subCenterId ? { subCenterId } : {}),
    status: normalizeText(status) || "unread",
  });

  return {
    notificationId,
    submittedAt: now.toISOString(),
  };
}

async function createAuditLog({
  action,
  entityType,
  entityId,
  message,
  actorName: _actorName = "System",
  actorRole: _actorRole = "admin",
}) {
  // The server derives the caller identity and role from the authenticated
  // profile. Display values supplied here are deliberately not trusted.
  const result = await executeFinancialMutation({
    operation: "recordAudit",
    action: normalizeText(action),
    entityType: normalizeText(entityType),
    entityId: normalizeText(entityId),
    message: normalizeText(message),
  });
  return { auditId: result.auditId };
}

async function buildLoanApplicationRecord({
  customerId,
  applicationId,
  customerName,
  mobileNumber,
  alternateNumber,
  identityType,
  identityNumber,
  address,
  country,
  selectedDay,
  parentCenterLabel = "",
  subCenterLabel = "",
  loanAmount,
  loanWeeks,
  loanPresetId = "",
  loanPresetLabel = "",
  loanPresetLoanAmount = 0,
  loanPresetLoanWeeks = 0,
  loanPresetEmiAmount = 0,
  loanPresetInterestAmount = 0,
  loanPresetTotalPayable = 0,
  disbursementDate,
  dueDate,
  loanIssueDate = "",
  collectionFrequency,
  nomineeName,
  nomineeContact,
  additionalContact,
  idDocumentName,
  idDocumentDataUrl = "",
  addressProofName,
  addressProofDataUrl = "",
  loanAgreementName,
  loanAgreementDataUrl = "",
  supportingDocumentNames = [],
  coApplicantName,
  coApplicantContact,
  coApplicantRelation,
  coApplicantAddress,
  coApplicantIdentityType,
  coApplicantIdentityNumber,
  coApplicantIdProofName,
  coApplicantIdProofDataUrl = "",
  coApplicantPhotoName,
  coApplicantPhotoDocName = "",
  coApplicantPhotoDocDataUrl = "",
  customerPhotoName = "",
  customerPhotoDataUrl = "",
  coApplicantPhotoDataUrl = "",
  isArchived = false,
  archivedAt = null,
  loanStatus = "active",
  closedAt = null,
  rescheduledAt = null,
  rescheduleReason = "",
}) {
  const now = new Date();
  const finalCustomerId = customerId || (await makeCustomerId());
  // Loan IDs are reserved by the trusted loanApplicationMutation Callable.
  // Leave this blank for new applications; the server assigns the next ID in
  // the same transaction that creates the application and customer projection.
  const finalApplicationId = normalizeText(applicationId);
  const preset = {
    id: loanPresetId,
    loanAmount: loanPresetLoanAmount,
    loanWeeks: loanPresetLoanWeeks,
    emiAmount: loanPresetEmiAmount,
    interestAmount: loanPresetInterestAmount,
    totalPayable: loanPresetTotalPayable,
  };
  const calculated = calculateLoanValues({ loanAmount, loanWeeks, preset });
  const normalizedFrequency = normalizeText(collectionFrequency) || "Weekly";
  const finalDisbursementDate = disbursementDate || now.toISOString().slice(0, 10);
  const finalDueDate = dueDate || buildDueDate(finalDisbursementDate, loanWeeks, normalizedFrequency);
  const finalLoanIssueDate = normalizeText(loanIssueDate) || now.toISOString().slice(0, 10);

  return {
    customerId: finalCustomerId,
    applicationId: finalApplicationId,
    customerName: normalizeText(customerName),
    mobileNumber: normalizePhoneNumber(mobileNumber),
    alternateNumber: normalizePhoneNumber(alternateNumber),
    identityType: normalizeText(identityType),
    identityNumber: normalizeText(identityNumber),
    address: normalizeText(address),
    country: normalizeText(country),
    selectedDay: normalizeText(selectedDay),
    parentCenterLabel: normalizeText(parentCenterLabel),
    subCenterLabel: normalizeText(subCenterLabel),
    loanAmount: calculated.loanAmount,
    loanWeeks: calculated.loanWeeks,
    weeklyDue: calculated.emiAmount,
    totalPayable: calculated.totalPayable,
    interestAmount: calculated.interestAmount,
    emiAmount: calculated.emiAmount,
    loanPresetId: normalizeText(loanPresetId),
    loanPresetLabel: normalizeText(loanPresetLabel),
    loanPresetLoanAmount: Number(loanPresetLoanAmount || 0),
    loanPresetLoanWeeks: Number(loanPresetLoanWeeks || 0),
    loanPresetEmiAmount: Number(loanPresetEmiAmount || 0),
    loanPresetInterestAmount: Number(loanPresetInterestAmount || 0),
    loanPresetTotalPayable: Number(loanPresetTotalPayable || 0),
    disbursementDate: finalDisbursementDate,
    dueDate: finalDueDate,
    loanIssueDate: finalLoanIssueDate,
    collectionFrequency: normalizedFrequency,
    nomineeName: normalizeText(nomineeName),
    nomineeContact: normalizeText(nomineeContact),
    additionalContact: normalizeText(additionalContact),
    idDocumentName: normalizeText(idDocumentName),
    idDocumentDataUrl: normalizeText(idDocumentDataUrl),
    addressProofName: normalizeText(addressProofName),
    addressProofDataUrl: normalizeText(addressProofDataUrl),
    loanAgreementName: normalizeText(loanAgreementName),
    loanAgreementDataUrl: normalizeText(loanAgreementDataUrl),
    supportingDocumentNames: Array.isArray(supportingDocumentNames)
      ? supportingDocumentNames.map((name) => normalizeText(name)).filter(Boolean)
      : [],
    coApplicantName: normalizeText(coApplicantName),
    coApplicantContact: normalizeText(coApplicantContact),
    coApplicantRelation: normalizeText(coApplicantRelation),
    coApplicantAddress: normalizeText(coApplicantAddress),
    coApplicantIdentityType: normalizeText(coApplicantIdentityType),
    coApplicantIdentityNumber: normalizeText(coApplicantIdentityNumber),
    coApplicantIdProofName: normalizeText(coApplicantIdProofName),
    coApplicantIdProofDataUrl: normalizeText(coApplicantIdProofDataUrl),
    coApplicantPhotoName: normalizeText(coApplicantPhotoName),
    coApplicantPhotoDocName: normalizeText(coApplicantPhotoDocName),
    coApplicantPhotoDocDataUrl: normalizeText(coApplicantPhotoDocDataUrl),
    customerPhotoName: normalizeText(customerPhotoName),
    customerPhotoDataUrl: normalizeText(customerPhotoDataUrl),
    coApplicantPhotoDataUrl: normalizeText(coApplicantPhotoDataUrl),
    isArchived: Boolean(isArchived),
    archivedAt: archivedAt || null,
    loanStatus: normalizeText(loanStatus) || "active",
    closedAt: closedAt || null,
    rescheduledAt: rescheduledAt || null,
    rescheduleReason: normalizeText(rescheduleReason),
    approvalStatus: "pending",
    amountStatus: "open",
    loanApprovedAt: null,
    loanAppliedAt: now.toISOString(),
    createdAt: serverTimestamp(),
    submittedAt: now.toISOString(),
  };
}

async function createAuthAccount(email, password) {
  const response = await fetch(
    identityToolkitUrl("accounts:signUp"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: true,
      }),
    }
  );

  const payload = await response.json();

  if (!response.ok) {
    const errorMessage = payload?.error?.message || "Unable to create account";
    if (errorMessage === "EMAIL_EXISTS") {
      const error = new Error("This login is already registered.");
      error.code = "EMAIL_EXISTS";
      throw error;
    }
    throw new Error(errorMessage);
  }

  return payload;
}

async function ensureUserProfile({ uid, email, role, displayName, employeeId }) {
  const userRef = doc(db, USERS_COLLECTION, uid);
  const snapshot = await getDoc(userRef);

  if (!snapshot.exists()) {
    await setDoc(userRef, {
      uid,
      email,
      role,
      displayName,
      employeeId,
      createdAt: serverTimestamp(),
    });
  }
}

/** Ensures Firestore profile matches Auth (e.g. role) without wiping other fields. */
async function ensureAdminProfileForUid(uid, email = ADMIN_EMAIL) {
  const userRef = doc(db, USERS_COLLECTION, uid);
  const snapshot = await getDoc(userRef);
  const normalizedEmail = normalizeText(email).toLowerCase() || ADMIN_EMAIL.toLowerCase();
  const displayName =
    snapshot.data()?.displayName ||
    normalizedEmail.split("@")[0]?.replace(/[._-]+/g, " ").trim() ||
    "Loan Web Admin";
  const base = {
    uid,
    email: normalizedEmail,
    role: "admin",
    displayName,
    employeeId: ADMIN_EMPLOYEE_ID,
  };
  try {
    if (!snapshot.exists()) {
      await setDoc(userRef, { ...base, createdAt: serverTimestamp() });
      return;
    }
    await setDoc(
      userRef,
      {
        ...base,
        createdAt: snapshot.data()?.createdAt ?? serverTimestamp(),
      },
      { merge: true }
    );
  } catch (profileError) {
    const message = profileError?.message || "";
    if (message.includes("permission") || message.includes("Permission")) {
      throw new Error(
        "Could not save the admin profile. Deploy Firestore rules: firebase deploy --only firestore:rules"
      , { cause: profileError });
    }
    throw profileError;
  }
}

async function ensureDemoEmployeeProfileForUid(uid) {
  const userRef = doc(db, USERS_COLLECTION, uid);
  const snapshot = await getDoc(userRef);
  const base = {
    uid,
    email: DEMO_EMPLOYEE_EMAIL,
    role: "employee",
    displayName: DEMO_EMPLOYEE_DISPLAY_NAME,
    employeeId: DEMO_EMPLOYEE_ID,
    phone: "",
    employeeStatus: "active",
    username: "demo",
    assignedCenters: ["Monday Centre"],
    location: "Monday Centre",
  };
  if (!snapshot.exists()) {
    await setDoc(userRef, { ...base, createdAt: serverTimestamp() });
    await setEmployeeLoginMapping("demo", DEMO_EMPLOYEE_EMAIL, uid);
    return;
  }
  await setDoc(
    userRef,
    {
      ...base,
      createdAt: snapshot.data()?.createdAt ?? serverTimestamp(),
    },
    { merge: true }
  );
  await setEmployeeLoginMapping("demo", DEMO_EMPLOYEE_EMAIL, uid);
}

async function ensureEmployeeProfileForUid(uid, email) {
  const userRef = doc(db, USERS_COLLECTION, uid);
  const normalizedEmail = normalizeText(email).toLowerCase();
  if (!normalizedEmail) {
    throw new Error("Employee email is required to create a profile.");
  }

  const usernameCandidate = normalizedEmail.split("@")[0] || "employee";
  const username = normalizeUsername(usernameCandidate) || "employee";

  const snapshot = await getDoc(userRef);
  if (!snapshot.exists()) {
    const base = {
      uid,
      email: normalizedEmail,
      role: "employee",
      displayName: normalizeText(usernameCandidate),
      phone: "",
      employeeStatus: "active",
      username,
      employeeId: makeEmployeeId(),
      assignedCenters: ["Monday Centre"],
      location: "Monday Centre",
    };

    await setDoc(userRef, { ...base, createdAt: serverTimestamp() });
  }

  await setEmployeeLoginMapping(username, normalizedEmail, uid);
}

/** Avoids re-running sign-in bootstrap on every refresh (Firebase rate-limits burst sign-ins). */
const SEED_SESSION_STORAGE_KEY = "loan_bootstrap_signins_v1";
const DEMO_CUSTOMER_RESEED_SESSION_KEY = "loan_demo_customer_reseed_v1";

async function releaseBootstrapAuthSession(expectedEmail) {
  try {
    const currentEmail = auth.currentUser?.email?.toLowerCase() || "";
    if (currentEmail === String(expectedEmail || "").toLowerCase()) {
      await signOut(auth);
    }
  } catch {
    // ignore — login page will recover on next attempt
  }
}

/** @returns {Promise<boolean>} true if admin account exists and profile is OK (or was just created). */
async function seedAdminUser() {
  if (!ADMIN_PASSWORD) throw new Error("Local admin bootstrap password is not configured.");
  try {
    const credential = await signInWithEmailAndPassword(auth, ADMIN_EMAIL, ADMIN_PASSWORD);
    await ensureAdminProfileForUid(credential.user.uid);
    return true;
  } catch (signInError) {
    const code = signInError?.code || "";

    if (code === "auth/wrong-password" || code === "auth/invalid-credential") {
      console.warn(
        "[loan-web] Admin password does not match the default in code. In Firebase Console → Authentication, reset the password for",
        ADMIN_EMAIL,
        "or configure VITE_LOCAL_ADMIN_PASSWORD for the emulator session."
      );
      return false;
    }

    if (code === "auth/too-many-requests") {
      console.warn(
        "[loan-web] Admin bootstrap skipped: Firebase rate limit. Wait before retrying or clear sessionStorage key",
        SEED_SESSION_STORAGE_KEY,
        "and reload once."
      );
      return false;
    }

    if (code !== "auth/user-not-found" && code !== "auth/invalid-email") {
      console.warn("[loan-web] Admin bootstrap:", signInError);
      return false;
    }

    try {
      const adminAuth = await createAuthAccount(ADMIN_EMAIL, ADMIN_PASSWORD);
      await ensureUserProfile({
        uid: adminAuth.localId,
        email: ADMIN_EMAIL,
        role: "admin",
        displayName: "Loan Web Admin",
        employeeId: ADMIN_EMPLOYEE_ID,
      });
      return true;
    } catch (createError) {
      const message = createError?.message || String(createError);
      if (message.includes("EMAIL_EXISTS") || message === "EMAIL_EXISTS") {
        console.warn(
          "[loan-web] Admin email exists in Firebase Auth but sign-in failed. Reset the password in Firebase Console for",
          ADMIN_EMAIL
        );
        return false;
      }
      console.warn("[loan-web] Admin create failed:", createError);
      return false;
    }
  } finally {
    await releaseBootstrapAuthSession(ADMIN_EMAIL);
  }
}

/** @returns {Promise<boolean>} true if demo employee exists and profile is OK (or was just created). */
async function seedDemoEmployeeUser() {
  if (!DEMO_EMPLOYEE_PASSWORD) throw new Error("Local employee bootstrap password is not configured.");
  try {
    const credential = await signInWithEmailAndPassword(auth, DEMO_EMPLOYEE_EMAIL, DEMO_EMPLOYEE_PASSWORD);
    await ensureDemoEmployeeProfileForUid(credential.user.uid);
    return true;
  } catch (signInError) {
    const code = signInError?.code || "";

    if (code === "auth/wrong-password" || code === "auth/invalid-credential") {
      console.warn(
        "[loan-web] Demo employee password does not match the default. Reset in Firebase Console for",
        DEMO_EMPLOYEE_EMAIL,
        "or configure VITE_LOCAL_EMPLOYEE_PASSWORD for the emulator session."
      );
      return false;
    }

    if (code === "auth/too-many-requests") {
      console.warn("[loan-web] Employee bootstrap skipped: Firebase rate limit (same as admin).");
      return false;
    }

    if (code !== "auth/user-not-found" && code !== "auth/invalid-email") {
      console.warn("[loan-web] Employee bootstrap:", signInError);
      return false;
    }

    try {
      const authResult = await createAuthAccount(DEMO_EMPLOYEE_EMAIL, DEMO_EMPLOYEE_PASSWORD);
      await setDoc(doc(db, USERS_COLLECTION, authResult.localId), {
        uid: authResult.localId,
        email: DEMO_EMPLOYEE_EMAIL,
        role: "employee",
        displayName: DEMO_EMPLOYEE_DISPLAY_NAME,
        phone: "",
        employeeId: DEMO_EMPLOYEE_ID,
        employeeStatus: "active",
        username: "demo",
        assignedCenters: ["Monday Centre"],
        location: "Monday Centre",
        createdAt: serverTimestamp(),
      });
      await setEmployeeLoginMapping("demo", DEMO_EMPLOYEE_EMAIL, authResult.localId);
      return true;
    } catch (createError) {
      const message = createError?.message || String(createError);
      if (message.includes("EMAIL_EXISTS") || message === "EMAIL_EXISTS") {
        console.warn(
          "[loan-web] Employee email exists in Firebase Auth but sign-in failed. Reset the password in Firebase Console for",
          DEMO_EMPLOYEE_EMAIL
        );
        return false;
      }
      console.warn("[loan-web] Employee create failed:", createError);
      return false;
    }
  } finally {
    await releaseBootstrapAuthSession(DEMO_EMPLOYEE_EMAIL);
  }
}

let defaultAccountsSeedAttempted = false;

function shouldSkipSeedThisBrowserSession() {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    return window.sessionStorage.getItem(SEED_SESSION_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function markSeedFinishedThisBrowserSession() {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.setItem(SEED_SESSION_STORAGE_KEY, "1");
  } catch {
    // ignore (private mode, etc.)
  }
}

function shouldSkipDemoCustomerReseedThisSession() {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    return window.sessionStorage.getItem(DEMO_CUSTOMER_RESEED_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

function markDemoCustomerReseededThisSession() {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.setItem(DEMO_CUSTOMER_RESEED_SESSION_KEY, "1");
  } catch {
    // ignore
  }
}

/**
 * Creates default admin + demo employee Auth users and Firestore profiles on first use.
 * Safe when nobody is signed in (e.g. login screen). Does nothing if a session exists.
 * Runs at most once per browser tab session to reduce Firebase "too many attempts" rate limits.
 */
export async function seedDefaultAccounts() {
  if (!canRunDemoBootstrap()) {
    throw new Error("Demo account bootstrap is available only on the local Firebase Emulator.");
  }
  if (Capacitor.isNativePlatform()) {
    return;
  }
  if (auth.currentUser) {
    return;
  }
  if (shouldSkipSeedThisBrowserSession()) {
    if (!shouldSkipDemoCustomerReseedThisSession()) {
      await seedDemoCustomerIfMissing();
      markDemoCustomerReseededThisSession();
    }
    return;
  }
  if (defaultAccountsSeedAttempted) {
    return;
  }
  defaultAccountsSeedAttempted = true;

  try {
    const adminOk = await withBootstrapTimeout(seedAdminUser(), "Admin account setup");
    const employeeOk = await withBootstrapTimeout(seedDemoEmployeeUser(), "Employee account setup");
    // Only skip future bootstrap attempts when both demo accounts are ready — avoids poisoning
    // the tab with sessionStorage after a failed create (e.g. sign-up disabled in Firebase).
    if (adminOk && employeeOk) {
      await withBootstrapTimeout(seedDemoCustomerIfMissing(), "Demo customer setup");
      markSeedFinishedThisBrowserSession();
    }
  } catch (e) {
    console.warn("[loan-web] Default accounts bootstrap:", e);
  }
}

/** @deprecated Use seedDefaultAccounts — kept for existing imports. */
export const seedAdminAccount = seedDefaultAccounts;

export async function loginWithRole({ email, password }) {
  const rawIdentifier = normalizeText(email);
  const loggedInViaEmail = rawIdentifier.includes("@");
  const normalizedEmail = await resolveLoginEmail(email);
  const loginPassword = String(password ?? "").trim();
  if (!loginPassword) {
    throw new Error("Password is required.");
  }
  let credential;
  try {
    credential = await signInWithEmailAndPassword(auth, normalizedEmail, loginPassword);
    await credential.user.getIdToken();
  } catch (authError) {
    const code = authError?.code || "";
    if (code === "auth/wrong-password" || code === "auth/invalid-credential") {
      const identifier = normalizeText(email);
      const loginHint = loggedInViaEmail
        ? "Check your admin email and password."
        : `Sign in with your username "${normalizeUsername(identifier)}" and the password set by your admin (case-sensitive).`;
      throw new Error(`Invalid username or password. ${loginHint}`, { cause: authError });
    }
    if (code === "auth/user-not-found") {
      const identifier = normalizeText(email);
      const loginTarget = identifier.includes("@")
        ? identifier.toLowerCase()
        : normalizeUsername(identifier);
      throw new Error(
        loggedInViaEmail
          ? `No admin account found for ${loginTarget}. Check the email or create the admin user in Firebase Authentication.`
          : `No login account found for username "${loginTarget}". Ask your admin to create your employee login from the Employee page.`
      , { cause: authError });
    }
    if (code === "auth/too-many-requests") {
      throw new Error(
        "Firebase has temporarily limited sign-ins from this device or network (often 15–60 minutes). " +
          "Wait before trying again, use another network or device, or reset the password in Firebase Console → Authentication. " +
          "Refreshing the login page repeatedly can also trigger this limit."
      , { cause: authError });
    }
    throw new Error(authError?.message || "Login failed", { cause: authError });
  }

  const profileRef = doc(db, USERS_COLLECTION, credential.user.uid);
  let profileSnap;
  try {
    profileSnap = await getDoc(profileRef);
  } catch (profileError) {
    await signOut(auth);
    const message = profileError?.message || "";
    if (message.includes("permission") || message.includes("Permission")) {
      throw new Error(
        loggedInViaEmail
          ? "Could not load your admin profile. Sign in with your configured admin email (e.g. ruthra@loanweb.com), then deploy Firestore rules: firebase deploy --only firestore:rules"
          : "Could not load your employee profile. Ask an admin to open the Employee page, edit your account, set your password again, and save."
      , { cause: profileError });
    }
    throw profileError;
  }

  const signedInEmail = (credential.user.email || "").toLowerCase();

  if (!profileSnap.exists()) {
    if (await shouldBootstrapAsAdmin(signedInEmail, loggedInViaEmail)) {
      await ensureAdminProfileForUid(credential.user.uid, signedInEmail);
      const created = await getDoc(profileRef);
      if (created.exists()) {
        return { credential, profile: created.data() };
      }
    }
    if (signedInEmail === DEMO_EMPLOYEE_EMAIL.toLowerCase()) {
      await ensureDemoEmployeeProfileForUid(credential.user.uid);
      const created = await getDoc(profileRef);
      if (created.exists()) {
        return { credential, profile: created.data() };
      }
    }
    if (!loggedInViaEmail) {
      try {
        await ensureEmployeeProfileForUid(credential.user.uid, signedInEmail);
        const created = await getDoc(profileRef);
        if (created.exists()) {
          return { credential, profile: created.data() };
        }
      } catch {
        await signOut(auth);
        throw new Error(
          "Login succeeded, but your employee profile is missing. Ask an admin to edit this employee on the Employee page, set the password, and save again."
        );
      }
    }

    await signOut(auth);
    const identifier = normalizeText(signedInEmail);
    const usernameLabel = identifier.includes("@") ? identifier : normalizeUsername(identifier);
    throw new Error(
      loggedInViaEmail
        ? `Admin sign-in succeeded for "${usernameLabel}" but the admin profile could not be saved. Deploy Firestore rules (firebase deploy --only firestore:rules) and try again.`
        : `Login account exists for "${usernameLabel}" but the employee profile is still missing. Ask an admin to edit this employee on the Employee page and save again.`
    );
  }

  let profile = profileSnap.data();

  if (profile.role === "admin" || (loggedInViaEmail && isAdminAuthEmail(signedInEmail))) {
    await ensureAdminProfileForUid(credential.user.uid, signedInEmail);
    const refreshed = await getDoc(profileRef);
    if (refreshed.exists()) {
      profile = refreshed.data();
    }
  }

  if (signedInEmail === DEMO_EMPLOYEE_EMAIL.toLowerCase()) {
    await ensureDemoEmployeeProfileForUid(credential.user.uid);
    const refreshed = await getDoc(profileRef);
    if (refreshed.exists()) {
      profile = refreshed.data();
    }
  }

  if (profile.role === "employee" && normalizeEmployeeStatus(profile.employeeStatus) === "inactive") {
    await signOut(auth);
    throw new Error("This employee account is inactive. Contact your admin to activate it.");
  }

  if (!profile.role) {
    await signOut(auth);
    throw new Error("Your account profile is incomplete. Contact your admin.");
  }

  return { credential, profile };
}

const LOGIN_TIMEOUT_MS = 30_000;
const BOOTSTRAP_TIMEOUT_MS = 15_000;

async function withBootstrapTimeout(promise, label) {
  let timeoutId;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        const schedule =
          typeof window !== "undefined" ? window.setTimeout.bind(window) : setTimeout;
        timeoutId = schedule(() => {
          reject(new Error(`${label} timed out. Check your internet connection and reload.`));
        }, BOOTSTRAP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId != null) {
      const clear =
        typeof window !== "undefined" ? window.clearTimeout.bind(window) : clearTimeout;
      clear(timeoutId);
    }
  }
}

export async function loginWithRoleTimed(credentials, timeoutMs = LOGIN_TIMEOUT_MS) {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    const schedule =
      typeof window !== "undefined" ? window.setTimeout.bind(window) : setTimeout;
    timeoutId = schedule(() => {
      reject(
        new Error(
          "Login timed out. Check your internet connection, deploy Firestore rules (firebase deploy --only firestore:rules), then try again."
        )
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([loginWithRole(credentials), timeoutPromise]);
  } finally {
    if (timeoutId != null) {
      const clear =
        typeof window !== "undefined" ? window.clearTimeout.bind(window) : clearTimeout;
      clear(timeoutId);
    }
  }
}

function normalizeEmployeeStatus(status) {
  return String(status || "").toLowerCase() === "inactive" ? "inactive" : "active";
}

/** Internal email for collectors promoted to register without a login mailbox. */
export function buildEmployeeRegisterEmail(displayName) {
  const slug =
    String(displayName || "employee")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ".")
      .replace(/^\.+|\.+$/g, "") || "employee";
  return `${slug}@employees.loanweb`;
}

async function assertEmployeeEmailAvailable(email) {
  const normalizedEmail = normalizeText(email).toLowerCase();
  if (!normalizedEmail) {
    throw new Error("Email address is required.");
  }
  const existingQuery = query(collection(db, USERS_COLLECTION), where("email", "==", normalizedEmail));
  const existingSnap = await getDocs(existingQuery);
  if (!existingSnap.empty) {
    throw new Error("This username is already registered for login. Choose another username.");
  }
  return normalizedEmail;
}

export async function createManagedEmployee({
  employeeId,
  displayName,
  secondName = "",
  username,
  password,
  aadhaarNumber,
  phone,
  assignedCenters = [],
  employeeStatus = "active",
}) {
  const normalizedEmployeeId = normalizeText(employeeId)
    ? await assertEmployeeIdAvailable(employeeId)
    : await getNextEmployeeId();

  // Run username/email uniqueness lookups in parallel.
  const [normalizedUsername, normalizedEmail] = await Promise.all([
    assertUsernameAvailable(username),
    assertEmployeeEmailAvailable(employeeLoginEmail(normalizeUsername(username))),
  ]);
  const aadhaarError = validateAadhaarNumber(aadhaarNumber);
  if (aadhaarError) throw new Error(aadhaarError);
  const phoneError = validateEmployeePhone(phone);
  if (phoneError) throw new Error(phoneError);
  const loginPassword = String(password ?? "").trim();
  if (!loginPassword || loginPassword.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }
  const centers = finalizeAssignedCenters(assignedCenters);
  const provisioned = await executeFinancialMutation({
    operation: "provisionEmployee",
    idempotencyKey: `employee-provision-${normalizedEmail.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 120),
    email: normalizedEmail,
    password: loginPassword,
    record: {
      email: normalizedEmail,
      username: normalizedUsername,
      role: "employee",
      displayName: normalizeText(displayName),
      secondName: normalizeText(secondName),
      phone: normalizePhoneNumber(phone),
      aadhaarNumber: String(aadhaarNumber || "").replace(/\D/g, ""),
      assignedCenters: centers,
      location: centers[0] || "",
      employeeStatus: normalizeEmployeeStatus(employeeStatus),
      employeeId: normalizedEmployeeId,
    },
  });
  await setEmployeeLoginMapping(normalizedUsername, normalizedEmail, provisioned.uid);
  return { id: provisioned.uid, employeeId: normalizedEmployeeId, username: normalizedUsername };
}

export async function createEmployeeProfile({
  name,
  email,
  phone = "",
  address = "",
  location = "",
  joiningDate = "",
  employeeStatus = "active",
}) {
  const normalizedEmail = await assertEmployeeEmailAvailable(email);
  const normalizedLocation = normalizeText(location);
  if (!normalizedLocation) {
    throw new Error("Assigned center is required.");
  }
  const employeeId = makeEmployeeId();
  const profileRef = doc(collection(db, USERS_COLLECTION));
  const profileRecord = {
    email: normalizedEmail,
    role: "employee",
    displayName: normalizeText(name),
    phone: normalizeText(phone),
    address: normalizeText(address),
    location: normalizedLocation,
    joiningDate: normalizeText(joiningDate),
    employeeStatus: normalizeEmployeeStatus(employeeStatus),
    employeeId,
  };
  await executeFinancialMutation({
    operation: "employeeMutation",
    action: "createProfile",
    employeeId: profileRef.id,
    record: profileRecord,
  });

  return {
    id: profileRef.id,
    employeeId,
  };
}

export async function createEmployeeAccount({
  name,
  email = "",
  username = "",
  password,
  phone,
  role,
  address = "",
  location = "",
  joiningDate = "",
  employeeStatus = "active",
}) {
  if (!auth.currentUser) {
    throw new Error("Only a signed-in administrator can provision employee accounts.");
  }
  const loginPassword = String(password ?? "").trim() || `Emp@${Math.random().toString(36).slice(2, 10)}!1`;
  if (loginPassword.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }

  const usernameCandidate = normalizeUsername(username || (!String(email).includes("@") ? email : ""));
  let normalizedUsername;
  let normalizedEmail;

  if (usernameCandidate) {
    normalizedUsername = await assertUsernameAvailable(usernameCandidate);
    normalizedEmail = await assertEmployeeEmailAvailable(employeeLoginEmail(normalizedUsername));
  } else {
    normalizedEmail = await assertEmployeeEmailAvailable(email);
    normalizedUsername = normalizeUsername(normalizedEmail.split("@")[0] || "");
  }

  const employeeId = makeEmployeeId();

  const provisioned = await executeFinancialMutation({
    operation: "provisionEmployee",
    idempotencyKey: `employee-provision-${normalizedEmail.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 120),
    email: normalizedEmail,
    password: loginPassword,
    record: {
      email: normalizedEmail,
      username: normalizedUsername,
      role: normalizeText(role) || "employee",
      displayName: normalizeText(name),
      phone: normalizeText(phone),
      address: normalizeText(address),
      location: normalizeText(location),
      joiningDate: normalizeText(joiningDate),
      employeeStatus: normalizeEmployeeStatus(employeeStatus),
      employeeId,
    },
  });
  if (normalizedUsername) {
    await setEmployeeLoginMapping(normalizedUsername, normalizedEmail, provisioned.uid);
  }

  return {
    uid: provisioned.uid,
    employeeId,
    username: normalizedUsername,
    loginUsername: normalizedUsername,
  };
}

export async function loadCurrentProfile(user) {
  if (!user) return null;

  const profileSnap = await getDoc(doc(db, USERS_COLLECTION, user.uid));
  return profileSnap.exists() ? profileSnap.data() : null;
}

export async function updateEmployeeAdmin(employeeDocId, payload) {
  if (!employeeDocId) {
    throw new Error("Employee record is missing.");
  }

  const userRef = doc(db, USERS_COLLECTION, employeeDocId);
  const currentSnap = await getDoc(userRef);
  if (!currentSnap.exists()) {
    throw new Error("Employee record was not found.");
  }
  const current = currentSnap.data();

  const centers =
    payload.assignedCenters !== undefined
      ? finalizeAssignedCenters(payload.assignedCenters)
      : finalizeAssignedCenters(
          Array.isArray(current.assignedCenters)
            ? current.assignedCenters
            : current.location
              ? [current.location]
              : []
        );

  const phone = normalizePhoneNumber(payload.phone ?? current.phone ?? "");
  const phoneError = validateEmployeePhone(phone);
  if (phoneError) throw new Error(phoneError);

  if (payload.aadhaarNumber !== undefined) {
    const aadhaarError = validateAadhaarNumber(payload.aadhaarNumber);
    if (aadhaarError) throw new Error(aadhaarError);
  }

  let nextEmployeeId = current.employeeId || "";
  if (payload.employeeId !== undefined) {
    nextEmployeeId = await assertEmployeeIdAvailable(payload.employeeId, employeeDocId);
  }

  let nextUsername = current.username || "";
  let nextEmail = current.email || "";
  let usernameChanged = false;
  if (payload.username !== undefined) {
    const normalizedUsername = await assertUsernameAvailable(payload.username, employeeDocId);
    if (normalizedUsername !== (current.username || "")) {
      usernameChanged = true;
      nextUsername = normalizedUsername;
      nextEmail = employeeLoginEmail(normalizedUsername);
    }
  }

  const normalizedPayload = {
    displayName: normalizeText(payload.displayName ?? current.displayName),
    secondName:
      payload.secondName !== undefined
        ? normalizeText(payload.secondName)
        : normalizeText(current.secondName || ""),
    phone,
    aadhaarNumber:
      payload.aadhaarNumber !== undefined
        ? String(payload.aadhaarNumber || "").replace(/\D/g, "")
        : current.aadhaarNumber || "",
    assignedCenters: centers,
    location: centers[0] || "",
    employeeStatus: normalizeEmployeeStatus(payload.employeeStatus ?? current.employeeStatus),
    employeeId: nextEmployeeId,
    username: nextUsername,
    email: nextEmail,
  };

  const nextPassword = String(payload.password ?? "").trim();
  const usernameForLogin = nextUsername || current.username || "";
  const emailForAuth =
    nextEmail ||
    current.email ||
    employeeLoginEmail(usernameForLogin || "employee");
  if (nextPassword) {
    if (nextPassword.length < 6) {
      throw new Error("Password must be at least 6 characters.");
    }

    const mergedProfile = {
      ...current,
      ...normalizedPayload,
      username: usernameForLogin,
      email: emailForAuth,
    };

    await applyEmployeePasswordChange({
      newPassword: nextPassword,
      profileData: mergedProfile,
      employeeDocId,
    });
  } else if (usernameChanged) {
    await executeFinancialMutation({
      operation: "employeeMutation",
      action: "updateProfile",
      employeeId: employeeDocId,
      record: normalizedPayload,
    });
    if (usernameForLogin && current.uid) {
      await setEmployeeLoginMapping(usernameForLogin, emailForAuth, current.uid);
    }
  } else {
    await executeFinancialMutation({
      operation: "employeeMutation",
      action: "updateProfile",
      employeeId: employeeDocId,
      record: normalizedPayload,
    });
  }
  const updatedSnap = await getDoc(userRef);
  return updatedSnap.exists() ? updatedSnap.data() : null;
}

const EMPLOYEE_CENTERS_COLLECTION = "employee_centers";

/** Assigns (or clears) the multi-center list for an existing employee. */
export async function updateEmployeeCenters(employeeDocId, assignedCenters = []) {
  if (!employeeDocId) {
    throw new Error("Employee record is missing.");
  }
  const userRef = doc(db, USERS_COLLECTION, employeeDocId);
  const currentSnap = await getDoc(userRef);
  if (!currentSnap.exists()) {
    throw new Error("Employee record was not found.");
  }
  const centers = finalizeAssignedCenters(assignedCenters);

  // Source of truth for scoping/reports lives on the user profile.
  await executeFinancialMutation({
    operation: "employeeMutation",
    action: "updateCenters",
    employeeId: employeeDocId,
    record: { assignedCenters: centers, location: centers[0] || "" },
  });

  const updatedSnap = await getDoc(userRef);
  const updated = updatedSnap.exists() ? updatedSnap.data() : null;
  return updated ? { ...updated, assignedCenters: centers } : { assignedCenters: centers };
}

/** Stores or updates the fixed monthly salary on an employee profile. */
export async function assignEmployeeMonthlySalary(employeeDocId, monthlySalary) {
  if (!employeeDocId) {
    throw new Error("Employee record is missing.");
  }

  const amount = Number(monthlySalary);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Enter a valid monthly salary greater than zero.");
  }

  const userRef = doc(db, USERS_COLLECTION, employeeDocId);
  const currentSnap = await getDoc(userRef);
  if (!currentSnap.exists()) {
    throw new Error("Employee record was not found.");
  }
  const current = currentSnap.data();
  if (normalizeEmployeeStatus(current) === "inactive") {
    throw new Error("Salary can only be assigned to active employees.");
  }

  await executeFinancialMutation({
    operation: "employeeMutation",
    action: "assignSalary",
    employeeId: employeeDocId,
    record: { monthlySalary: amount },
  });

  const updatedSnap = await getDoc(userRef);
  return updatedSnap.exists() ? { id: employeeDocId, ...updatedSnap.data() } : null;
}

/** Reads the assignment record(s) from the employee_centers table. */
export async function listEmployeeCenterAssignments() {
  const snapshot = await getDocs(collection(db, EMPLOYEE_CENTERS_COLLECTION));
  return snapshot.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
}

export async function updateEmployeeStatus(employeeDocId, employeeStatus) {
  if (!employeeDocId) {
    throw new Error("Employee record is missing.");
  }

  const userRef = doc(db, USERS_COLLECTION, employeeDocId);
  const normalizedStatus = normalizeEmployeeStatus(employeeStatus);

  await executeFinancialMutation({
    operation: "employeeMutation",
    action: "updateStatus",
    employeeId: employeeDocId,
    record: { employeeStatus: normalizedStatus },
  });
  const updatedSnap = await getDoc(userRef);
  return updatedSnap.exists() ? updatedSnap.data() : null;
}

export async function promoteCollectorToEmployeeProfile({
  collectorName,
  employeeStatus = "active",
  phone = "",
  address = "",
  location = "",
  joiningDate = "",
}) {
  const displayName = normalizeText(collectorName);
  if (!displayName) {
    throw new Error("Collector name is required.");
  }

  const employees = await listEmployees();
  const existing = employees.find((employee) =>
    getEmployeeCollectorAliases(employee).some(
      (alias) => normalizeCollectorKey(alias) === normalizeCollectorKey(displayName)
    )
  );

  if (existing?.id) {
    await updateEmployeeStatus(existing.id, employeeStatus);
    return { id: existing.id, employeeId: existing.employeeId, created: false };
  }

  const created = await createEmployeeProfile({
    name: displayName,
    email: buildEmployeeRegisterEmail(displayName),
    phone,
    address,
    location,
    joiningDate,
    employeeStatus,
  });

  return { ...created, created: true };
}

export async function updateUserProfile(userId, payload) {
  const normalizedPayload = {
    displayName: normalizeText(payload.displayName),
    phone: normalizeText(payload.phone),
    location: normalizeText(payload.location),
  };
  await executeFinancialMutation({ operation: "profileMutation", userId, record: normalizedPayload });
  const userRef = doc(db, USERS_COLLECTION, userId);
  const updatedSnap = await getDoc(userRef);
  return updatedSnap.exists() ? updatedSnap.data() : null;
}

export async function updateUserSettings(userId, settings) {
  const userRef = doc(db, USERS_COLLECTION, userId);
  const currentSnap = await getDoc(userRef);
  const existingPrefs = currentSnap.exists() ? currentSnap.data()?.preferences || {} : {};

  const normalizeLoanPreset = (preset, index) => {
    if (!preset) return null;
    const loanAmount = Number(preset.loanAmount ?? 0);
    const loanWeeks = Number(preset.loanWeeks ?? 0);
    const emiAmount = Number(preset.emiAmount ?? 0);
    const totalPayable =
      loanWeeks > 0 && emiAmount > 0 ? loanWeeks * emiAmount : Number(preset.totalPayable ?? 0);
    const interestAmount = Math.max(totalPayable - loanAmount, 0);
    const hasContent =
      (loanAmount > 0 && loanWeeks > 0) || emiAmount > 0 || totalPayable > 0;

    if (!hasContent) return null;

    return {
      id: normalizeText(preset.id) || `preset-${index + 1}`,
      loanAmount,
      loanWeeks,
      emiAmount,
      interestAmount,
      totalPayable,
    };
  };

  const normalizedSettings = {
    preferences: {
      ...existingPrefs,
      theme: normalizeText(settings.theme ?? existingPrefs.theme) || "system",
      dashboardDensity: normalizeText(settings.dashboardDensity ?? existingPrefs.dashboardDensity) || "comfortable",
      collectionStartTime: normalizeText(settings.collectionStartTime ?? existingPrefs.collectionStartTime) || "09:00",
      collectionEndTime: normalizeText(settings.collectionEndTime ?? existingPrefs.collectionEndTime) || "18:00",
      defaultReminderTiming: normalizeText(settings.defaultReminderTiming ?? existingPrefs.defaultReminderTiming) || "24 hours before",
      reportPreference: normalizeText(settings.reportPreference ?? existingPrefs.reportPreference) || "detailed",
      walletAccountName: normalizeText(settings.walletAccountName ?? existingPrefs.walletAccountName) || "Main Wallet",
      walletAccountNumber: normalizeText(settings.walletAccountNumber ?? existingPrefs.walletAccountNumber),
      interestRate: Number(settings.interestRate ?? existingPrefs.interestRate ?? 12.5),
      defaultLoanAmount: Number(settings.defaultLoanAmount ?? existingPrefs.defaultLoanAmount ?? 0),
      emi10Weeks: Number(settings.emi10Weeks ?? existingPrefs.emi10Weeks ?? 0),
      emi20Weeks: Number(settings.emi20Weeks ?? existingPrefs.emi20Weeks ?? 0),
      emi30Weeks: Number(settings.emi30Weeks ?? existingPrefs.emi30Weeks ?? 0),
      loanPresets: Array.isArray(settings.loanPresets)
        ? settings.loanPresets.map(normalizeLoanPreset).filter(Boolean)
        : Array.isArray(existingPrefs.loanPresets)
          ? existingPrefs.loanPresets
          : [],
      emailNotifications: settings.emailNotifications ?? existingPrefs.emailNotifications ?? false,
      inAppNotifications: settings.inAppNotifications ?? existingPrefs.inAppNotifications ?? true,
      smsNotifications: settings.smsNotifications ?? existingPrefs.smsNotifications ?? false,
      approvalAlerts: settings.approvalAlerts ?? existingPrefs.approvalAlerts ?? false,
      weeklySummary: settings.weeklySummary ?? existingPrefs.weeklySummary ?? false,
      /** Opening cash on hand (user-editable). Dashboard shows: this − total loan principal out + approved collections. */
      cashInHandOpening: Number(settings.cashInHandOpening ?? existingPrefs.cashInHandOpening ?? 0) || 0,
      /** Opening EMI collected (user-editable). Added to approved ledger collections on the dashboard. */
      emiCollectedOpening: Number(settings.emiCollectedOpening ?? existingPrefs.emiCollectedOpening ?? 0) || 0,
    },
  };

  await updateDoc(userRef, normalizedSettings);
  await createAuditLog({
    action: "update_settings",
    entityType: "user",
    entityId: userId,
    message: "Settings were updated.",
    actorName: "User",
    actorRole: "user",
  });
  const updatedSnap = await getDoc(userRef);
  return updatedSnap.exists() ? updatedSnap.data() : null;
}

export async function listUsers() {
  const snapshot = await getDocs(collection(db, USERS_COLLECTION));

  return snapshot.docs
    .map((userDoc) => ({
      id: userDoc.id,
      ...userDoc.data(),
    }))
    .sort((a, b) => {
      const left = a.createdAt?.seconds ?? 0;
      const right = b.createdAt?.seconds ?? 0;
      return right - left;
    });
}

export async function updateUserRole(userId, role) {
  const userRef = doc(db, USERS_COLLECTION, userId);
  await updateDoc(userRef, {
    role: normalizeText(role) || "employee",
  });
  await createAuditLog({
    action: "update_role",
    entityType: "user",
    entityId: userId,
    message: `User role was changed to ${role}.`,
    actorName: "Admin",
    actorRole: "admin",
  });
  const updatedSnap = await getDoc(userRef);
  return updatedSnap.exists() ? updatedSnap.data() : null;
}

export async function getEmployeeProfile(employeeDocId) {
  if (!employeeDocId) return null;
  const userRef = doc(db, USERS_COLLECTION, employeeDocId);
  const snapshot = await getDoc(userRef);
  if (!snapshot.exists()) return null;
  const data = snapshot.data();
  const assignedCenters = finalizeAssignedCenters(
    Array.isArray(data.assignedCenters) ? data.assignedCenters : data.location ? [data.location] : []
  );
  return {
    id: snapshot.id,
    ...data,
    assignedCenters,
    location: assignedCenters[0] || data.location || "",
  };
}

export async function listEmployees() {
  const employeesQuery = query(collection(db, USERS_COLLECTION), where("role", "==", "employee"));

  const [snapshot, centerAssignmentsSnap] = await Promise.all([
    getDocs(employeesQuery),
    getDocs(collection(db, EMPLOYEE_CENTERS_COLLECTION)).catch(() => null),
  ]);

  const centersByEmployeeId = new Map();
  centerAssignmentsSnap?.docs?.forEach((assignmentDoc) => {
    const data = assignmentDoc.data();
    const employeeDocId = data.employeeDocId || assignmentDoc.id;
    const centers = normalizeAssignedCenters(data.centers || []);
    if (employeeDocId && centers.length) {
      centersByEmployeeId.set(employeeDocId, centers);
    }
  });

  return snapshot.docs
    .map((employeeDoc) => {
      const data = employeeDoc.data();
      const mirroredCenters = centersByEmployeeId.get(employeeDoc.id) || [];
      const rawCenters = Array.isArray(data.assignedCenters)
        ? data.assignedCenters
        : mirroredCenters;
      const assignedCenters = finalizeAssignedCenters(rawCenters);
      return {
        id: employeeDoc.id,
        ...data,
        assignedCenters,
        location: assignedCenters[0] || data.location || "",
      };
    })
    .sort((a, b) => {
      const left = a.createdAt?.seconds ?? 0;
      const right = b.createdAt?.seconds ?? 0;
      return right - left;
    });
}

export async function upsertLoanApplication({
  customerId,
  applicationId,
  customerName,
  mobileNumber,
  alternateNumber,
  identityType,
  identityNumber,
  address,
  country,
  selectedDay,
  parentCenterLabel,
  subCenterLabel,
  loanAmount,
  loanWeeks,
  loanPresetId,
  loanPresetLabel,
  loanPresetLoanAmount,
  loanPresetLoanWeeks,
  loanPresetEmiAmount,
  loanPresetInterestAmount,
  loanPresetTotalPayable,
  disbursementDate,
  dueDate,
  loanIssueDate = "",
  collectionFrequency,
  nomineeName,
  nomineeContact,
  additionalContact,
  idDocumentName,
  idDocumentDataUrl = "",
  addressProofName,
  addressProofDataUrl = "",
  loanAgreementName,
  loanAgreementDataUrl = "",
  supportingDocumentNames,
  coApplicantName,
  coApplicantContact,
  coApplicantRelation,
  coApplicantAddress,
  coApplicantIdProofName,
  coApplicantIdProofDataUrl = "",
  isArchived,
  archivedAt,
  loanStatus,
  closedAt,
  rescheduledAt,
  rescheduleReason,
  coApplicantIdentityType = "",
  coApplicantIdentityNumber = "",
  coApplicantPhotoName = "",
  coApplicantPhotoDataUrl = "",
  coApplicantPhotoDocName = "",
  coApplicantPhotoDocDataUrl = "",
  customerPhotoName = "",
  customerPhotoDataUrl = "",
}) {
  await validateCustomerUniqueness({ customerId, mobileNumber, alternateNumber, identityNumber });

  let record = await buildLoanApplicationRecord({
    customerId,
    applicationId,
    customerName,
    mobileNumber,
    alternateNumber,
    identityType,
    identityNumber,
    address,
    country,
    selectedDay,
    parentCenterLabel,
    subCenterLabel,
    loanAmount,
    loanWeeks,
    loanPresetId,
    loanPresetLabel,
    loanPresetLoanAmount,
    loanPresetLoanWeeks,
    loanPresetEmiAmount,
    loanPresetInterestAmount,
    loanPresetTotalPayable,
    disbursementDate,
    dueDate,
    loanIssueDate,
    collectionFrequency,
    nomineeName,
    nomineeContact,
    additionalContact,
    idDocumentName,
    idDocumentDataUrl,
    addressProofName,
    addressProofDataUrl,
    loanAgreementName,
    loanAgreementDataUrl,
    supportingDocumentNames,
    coApplicantName,
    coApplicantContact,
    coApplicantRelation,
    coApplicantAddress,
    coApplicantIdentityType,
    coApplicantIdentityNumber,
    coApplicantIdProofName,
    coApplicantIdProofDataUrl,
    coApplicantPhotoName,
    coApplicantPhotoDocName,
    coApplicantPhotoDocDataUrl,
    customerPhotoName,
    customerPhotoDataUrl,
    coApplicantPhotoDataUrl,
    isArchived,
    archivedAt,
    loanStatus,
    closedAt,
    rescheduledAt,
    rescheduleReason,
  });

  const recordPayload = { ...record };
  delete recordPayload.createdAt;
  const result = await executeFinancialMutation({
    operation: "loanApplicationMutation",
    action: applicationId ? "update" : "create",
    applicationId: normalizeText(applicationId),
    record: recordPayload,
  });

  return {
    customerId: result.customerId,
    applicationId: result.applicationId,
    submittedAt: result.submittedAt || record.submittedAt,
    weeklyDue: record.weeklyDue,
    totalPayable: record.totalPayable,
    mode: result.created ? "created" : "updated",
  };
}

export async function createLoanApplication(payload) {
  return upsertLoanApplication(payload);
}

export async function updateCustomerDay(customerId, selectedDay, centerMeta = {}) {
  const customerRef = doc(db, "customers", customerId);
  const sd = normalizeText(selectedDay);
  const patch = { selectedDay: sd };
  if (!sd) {
    patch.parentCenterLabel = "";
    patch.subCenterLabel = "";
  } else {
    if (centerMeta.parentCenterLabel !== undefined) {
      patch.parentCenterLabel = normalizeText(centerMeta.parentCenterLabel);
    }
    if (centerMeta.subCenterLabel !== undefined) {
      patch.subCenterLabel = normalizeText(centerMeta.subCenterLabel);
    }
  }
  await updateDoc(customerRef, patch);
}

/** Internal demo reference for CRIF-style flows (not shown in UI). */
export function makeDemoCrifReferenceId() {
  const year = new Date().getFullYear();
  const num = Math.floor(10000 + Math.random() * 90000);
  return `DEMO-CRIF-${year}-${String(num).padStart(5, "0")}`;
}

/** Merges KYC / CRIF demo fields on an existing customer (e.g. detail page save). */
export async function mergeCustomerProfileFields(
  customerId,
  { griefId, crifDemoEligibility, lastEligibilityCheckedAt } = {}
) {
  if (!customerId) return;
  const patch = {};
  if (griefId !== undefined && String(griefId).trim() !== "") {
    patch.griefId = normalizeText(griefId);
  }
  if (crifDemoEligibility && typeof crifDemoEligibility === "object") {
    const snap = await getDoc(doc(db, "customers", customerId));
    const existingRef = snap.exists() ? normalizeText(snap.data()?.griefId) : "";
    patch.crifDemoEligibility = {
      ...crifDemoEligibility,
      ...(existingRef ? { demoInternalReference: existingRef } : {}),
    };
    patch.lastEligibilityCheckedAt = normalizeText(lastEligibilityCheckedAt) || crifDemoEligibility.checkedAt || "";
  }
  if (Object.keys(patch).length === 0) return;
  await updateDoc(doc(db, "customers", customerId), patch);
}

export async function createCustomer({
  customerId: requestedCustomerId = "",
  customerName,
  mobileNumber,
  alternateNumber,
  identityType,
  identityNumber,
  address,
  country,
  griefId = "",
  idDocumentName = "",
  idDocumentDataUrl = "",
  addressProofName = "",
  addressProofDataUrl = "",
  loanAgreementName = "",
  loanAgreementDataUrl = "",
  supportingDocumentNames = [],
  coApplicantName = "",
  coApplicantContact = "",
  coApplicantRelation = "",
  coApplicantAddress = "",
  coApplicantIdentityType = "",
  coApplicantIdentityNumber = "",
  coApplicantIdProofName = "",
  coApplicantIdProofDataUrl = "",
  coApplicantPhotoName = "",
  customerPhotoName = "",
  customerPhotoDataUrl = "",
  coApplicantPhotoDataUrl = "",
  selectedDay = "",
  parentCenterLabel = "",
  subCenterLabel = "",
  centerId = "",
  subCenterId = "",
  crifDemoEligibility = null,
  lastEligibilityCheckedAt = "",
  createdByUid = "",
  createdByEmployeeId = "",
  createdByEmployeeName = "",
  customerSource = "",
}) {
  const customerId = requestedCustomerId
    ? await assertCustomerIdAvailable(requestedCustomerId)
    : await getNextCustomerId();
  await validateCustomerUniqueness({ customerId, mobileNumber, alternateNumber, identityNumber });

  const now = new Date();
  const demoInternalReference = normalizeText(griefId) || makeDemoCrifReferenceId();
  const crifSnapshot =
    crifDemoEligibility && typeof crifDemoEligibility === "object"
      ? { ...crifDemoEligibility, demoInternalReference }
      : null;

  const customerRecord = {
    customerId,
    customerName: normalizeText(customerName),
    mobileNumber: normalizePhoneNumber(mobileNumber),
    alternateNumber: normalizePhoneNumber(alternateNumber),
    identityType: normalizeText(identityType),
    identityNumber: normalizeText(identityNumber),
    address: normalizeText(address),
    country: normalizeText(country),
    griefId: demoInternalReference,
    idDocumentName: normalizeText(idDocumentName),
    idDocumentDataUrl: normalizeText(idDocumentDataUrl),
    addressProofName: normalizeText(addressProofName),
    addressProofDataUrl: normalizeText(addressProofDataUrl),
    loanAgreementName: normalizeText(loanAgreementName),
    loanAgreementDataUrl: normalizeText(loanAgreementDataUrl),
    selectedDay: normalizeText(selectedDay),
    parentCenterLabel: normalizeText(parentCenterLabel),
    subCenterLabel: normalizeText(subCenterLabel),
    ...(normalizeText(centerId) ? { centerId: normalizeText(centerId) } : {}),
    ...(normalizeText(subCenterId) ? { subCenterId: normalizeText(subCenterId) } : {}),
    loanAmount: "",
    loanWeeks: "",
    weeklyDue: "",
    totalPayable: "",
    interestAmount: "",
    emiAmount: "",
    disbursementDate: "",
    dueDate: "",
    collectionFrequency: "Weekly",
    nomineeName: "",
    nomineeContact: "",
    additionalContact: "",
    supportingDocumentNames: Array.isArray(supportingDocumentNames)
      ? supportingDocumentNames.map((name) => normalizeText(name)).filter(Boolean)
      : [],
    coApplicantName: normalizeText(coApplicantName),
    coApplicantContact: normalizeText(coApplicantContact),
    coApplicantRelation: normalizeText(coApplicantRelation),
    coApplicantAddress: normalizeText(coApplicantAddress),
    coApplicantIdentityType: normalizeText(coApplicantIdentityType),
    coApplicantIdentityNumber: normalizeText(coApplicantIdentityNumber),
    coApplicantIdProofName: normalizeText(coApplicantIdProofName),
    coApplicantIdProofDataUrl: normalizeText(coApplicantIdProofDataUrl),
    coApplicantPhotoName: normalizeText(coApplicantPhotoName),
    customerPhotoName: normalizeText(customerPhotoName),
    customerPhotoDataUrl: normalizeText(customerPhotoDataUrl),
    coApplicantPhotoDataUrl: normalizeText(coApplicantPhotoDataUrl),
    isArchived: false,
    archivedAt: null,
    loanStatus: "open",
    closedAt: null,
    rescheduledAt: null,
    rescheduleReason: "",
    approvalStatus: "pending",
    amountStatus: "open",
    loanApprovedAt: null,
    createdByUid: normalizeText(createdByUid),
    createdByEmployeeId: normalizeText(createdByEmployeeId),
    createdByEmployeeName: normalizeText(createdByEmployeeName),
    customerSource: normalizeText(customerSource) || (createdByUid ? "employee" : "admin"),
    createdAt: serverTimestamp(),
    submittedAt: now.toISOString(),
    ...(crifSnapshot
      ? {
          crifDemoEligibility: crifSnapshot,
          lastEligibilityCheckedAt: normalizeText(lastEligibilityCheckedAt) || crifDemoEligibility.checkedAt || "",
        }
      : {}),
  };
  const customerPayload = { ...customerRecord };
  delete customerPayload.createdAt;
  await executeFinancialMutation({ operation: "customerCreate", customerId, record: customerPayload });

  return { customerId };
}

export async function approveCustomer(customerId) {
  const normalizedId = normalizeCustomerId(customerId);
  const customerSnap = await getDoc(doc(db, "customers", normalizedId));
  if (!customerSnap.exists()) {
    throw new Error("Customer not found.");
  }
  const customer = customerSnap.data();
  const displayName = normalizeText(customer.customerName) || "Customer";
  const result = await executeFinancialMutation({ operation: "customerApproval", action: "approve", customerId: normalizedId });

  await createNotification({
    type: "approval_notification",
    title: "Customer approved",
    message: `${displayName} (${normalizedId}) was approved. You can now apply for a loan.`,
    audienceRole: "employee",
    customerId: normalizedId,
    customerName: displayName,
    relatedId: normalizedId,
  });

  return { customerId: normalizedId, approvedAt: result.approvedAt };
}

export async function rejectCustomer(customerId, { rejectionNote = "" } = {}) {
  const normalizedId = normalizeCustomerId(customerId);
  const customerSnap = await getDoc(doc(db, "customers", normalizedId));
  if (!customerSnap.exists()) {
    throw new Error("Customer not found.");
  }
  const customer = customerSnap.data();
  const note = normalizeText(rejectionNote);
  const displayName = normalizeText(customer.customerName) || "Customer";
  const result = await executeFinancialMutation({ operation: "customerApproval", action: "reject", customerId: normalizedId, rejectionNote: note });

  await createNotification({
    type: "approval_notification",
    title: "Customer rejected",
    message: `${displayName} (${normalizedId}) was rejected.${note ? ` Note: ${note}` : ""}`,
    audienceRole: "employee",
    customerId: normalizedId,
    customerName: displayName,
    relatedId: normalizedId,
  });

  return { customerId: normalizedId, rejectedAt: result.rejectedAt };
}

/**
 * Renames a customer's primary ID and migrates every linked record
 * (loan applications, collection amounts, wallet transactions, notifications).
 */
export async function renameCustomerId(oldId, newId) {
  const normalizedOld = normalizeCustomerId(oldId);
  const normalizedNew = await assertCustomerIdAvailable(newId, normalizedOld);
  if (normalizedOld === normalizedNew) {
    return normalizedNew;
  }
  const result = await executeFinancialMutation({
    operation: "customerMutation",
    action: "rename",
    customerId: normalizedOld,
    newCustomerId: normalizedNew,
  });
  return result.customerId;
}

export async function listCustomers() {
  if (!auth.currentUser) {
    throw new Error("Sign in required to load customers.");
  }
  const loadCustomers = async () => {
    return loadScopedDocuments("customers");
  };

  await auth.currentUser.getIdToken();
  let docs;
  try {
    docs = await loadCustomers();
  } catch (error) {
    const permissionDenied =
      error?.code === "permission-denied" || String(error?.message || "").toLowerCase().includes("permission");
    if (!permissionDenied || !auth.currentUser) {
      throw error;
    }
    // Retry once with a forced token refresh to recover from stale sessions.
    await auth.currentUser.getIdToken(true);
    docs = await loadCustomers();
  }

  return docs
    .map((customerDoc) => {
      const data = customerDoc.data();
      return {
        id: customerDoc.id,
        ...data,
        customerId: String(data?.customerId || customerDoc.id || "").trim() || customerDoc.id,
      };
    })
    .filter(isVisibleCustomerRecord)
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

async function assertAdminActor(actorRole) {
  if (actorRole === "admin") return;
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error("Sign in required to delete customers.");
  }
  const userSnap = await getDoc(doc(db, USERS_COLLECTION, uid));
  if (!userSnap.exists() || userSnap.data().role !== "admin") {
    throw new Error("Only administrators can delete customers.");
  }
}

function mapCustomerDocSnap(customerDoc) {
  const data = customerDoc.data();
  return {
    id: customerDoc.id,
    ...data,
    customerId: String(data?.customerId || customerDoc.id || "").trim() || customerDoc.id,
  };
}

/** Customers hidden by soft-delete (still in Firestore `customers` collection). */
export async function listSoftDeletedCustomers() {
  if (!auth.currentUser) {
    throw new Error("Sign in required to load deleted customers.");
  }
  const snapshot = await getDocs(collection(db, "customers"));
  return snapshot.docs
    .map(mapCustomerDocSnap)
    .filter(isRecordDeleted)
    .sort((a, b) => String(b.deletedAt || b.submittedAt || "").localeCompare(String(a.deletedAt || a.submittedAt || "")));
}

/**
 * Soft-deletes a customer and linked loan/collection/ledger rows (production-safe).
 * Customer is archived in `customers`, snapshot stored in `deletedCustomers`, hidden from live lists.
 */
export async function deleteCustomer(
  customerId
) {
  if (!auth.currentUser) {
    throw new Error("Sign in required to delete customers.");
  }

  if (!normalizeText(customerId)) {
    throw new Error("Customer id is required.");
  }

  const canonicalId = normalizeCustomerId(customerId);
  return executeFinancialMutation({ operation: "customerMutation", action: "delete", customerId: canonicalId });
}

/** Restores a soft-deleted customer and linked loan/collection/ledger rows. */
export async function restoreCustomer(customerId) {
  if (!auth.currentUser) {
    throw new Error("Sign in required to restore customers.");
  }
  const canonicalId = normalizeCustomerId(customerId);
  return executeFinancialMutation({ operation: "customerMutation", action: "restore", customerId: canonicalId });
}

/** Restores every soft-deleted customer in Firestore. */
export async function restoreAllDeletedCustomers({ actorName, actorRole } = {}) {
  const deletedRows = await listSoftDeletedCustomers();
  const restored = [];
  for (const row of deletedRows) {
    const result = await restoreCustomer(row.customerId, {
      actorName,
      actorRole,
      firestoreDocId: row.id,
    });
    restored.push(result);
  }
  return { restoredCount: restored.length, customers: restored };
}

export async function setCustomerArchived(customerId, isArchived) {
  return executeFinancialMutation({ operation: "customerMutation", action: "archive", customerId, isArchived: Boolean(isArchived) });
}

export async function closeCustomerLoan(customerId) {
  return executeFinancialMutation({ operation: "customerMutation", action: "close", customerId });
}

export async function rescheduleCustomerLoan(customerId, { dueDate, collectionFrequency, rescheduleReason }) {
  return executeFinancialMutation({
    operation: "customerMutation",
    action: "reschedule",
    customerId,
    dueDate,
    collectionFrequency,
    rescheduleReason,
  });
}

export async function listLoanApplications() {
  const docs = await loadScopedDocuments("loanApplications");

  return docs
    .map((applicationDoc) => ({
      id: applicationDoc.id,
      ...applicationDoc.data(),
    }))
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

export async function approveLoanApplication(applicationId) {
  const approved = await executeFinancialMutation({ operation: "approveLoan", applicationId });

  if (!approved.idempotent) {
    await createNotification({
      type: "approval_notification",
      title: "Loan approved",
      message: `Loan ${applicationId} was approved.`,
      audienceRole: "admin",
      customerId: "",
      customerName: "",
      relatedId: applicationId,
    });
  }

  return { applicationId, approvedAt: approved.approvedAt, walletBalance: approved.balance };
}

export async function rejectLoanApplication(applicationId, { rejectionNote = "" } = {}) {
  const result = await executeFinancialMutation({
    operation: "rejectLoanApplication",
    applicationId: normalizeText(applicationId),
    rejectionNote: normalizeText(rejectionNote),
  });
  return result;
}

export async function createLoanRequest({
  customerId,
  loanAmount,
  loanWeeks,
  collectionFrequency,
  remarks = "",
  employeeId = "",
  employeeName = "",
  requestedByUid = "",
}) {
  const normalizedCustomerId = normalizeText(customerId);
  if (!normalizedCustomerId) {
    throw new Error("Customer is required.");
  }

  const principal = Math.round(Number(loanAmount || 0));
  const tenure = Math.round(Number(loanWeeks || 0));
  if (principal <= 0) throw new Error("Loan amount must be greater than zero.");
  if (tenure <= 0) throw new Error("Tenure must be greater than zero.");

  const customerRef = doc(db, "customers", normalizedCustomerId);
  const customerSnap = await getDoc(customerRef);
  if (!customerSnap.exists()) {
    throw new Error("Customer not found.");
  }
  const customer = customerSnap.data();

  if (String(customer.approvalStatus || "pending").toLowerCase() !== "approved") {
    throw new Error("This customer is not approved yet. Wait for admin approval before applying for a loan.");
  }

  if (await customerHasOutstandingLoan(normalizedCustomerId)) {
    throw new Error("This customer already has a loan.");
  }

  const pendingDocs = await loadScopedDocuments("loanRequests", [where("customerId", "==", normalizedCustomerId)]);
  const hasPending = pendingDocs.some((item) => String(item.data().status || "").toLowerCase() === "pending");
  if (hasPending) {
    throw new Error("A pending loan request already exists for this customer.");
  }

  const requestId = generateLoanRequestId();
  const now = new Date();
  const submittedAt = now.toISOString();
  const frequency = normalizeCollectionFrequency(collectionFrequency);

  const requestRecord = {
    requestId,
    customerId: normalizedCustomerId,
    customerName: normalizeText(customer.customerName),
    ...(normalizeText(customer.centerId) ? { centerId: normalizeText(customer.centerId) } : {}),
    ...(normalizeText(customer.subCenterId) ? { subCenterId: normalizeText(customer.subCenterId) } : {}),
    loanAmount: principal,
    loanWeeks: tenure,
    collectionFrequency: frequency,
    remarks: normalizeText(remarks),
    status: "pending",
    employeeId: normalizeText(employeeId),
    employeeName: normalizeText(employeeName),
    requestedByUid: normalizeText(requestedByUid),
    submittedAt,
    approvedAt: null,
    rejectedAt: null,
    rejectionNote: "",
    loanId: "",
    applicationId: "",
    createdAt: undefined,
  };
  delete requestRecord.createdAt;

  await executeFinancialMutation({
    operation: "loanRequestMutation",
    action: "create",
    requestId,
    record: requestRecord,
  });

  return { requestId, submittedAt };
}

export async function listLoanRequests() {
  const profileSnap = await getDoc(doc(db, USERS_COLLECTION, auth.currentUser?.uid || ""));
  const isAdmin = String(profileSnap.data()?.role || "").toLowerCase() === "admin";
  const docs = isAdmin
    ? await loadScopedDocuments("loanRequests")
    : await loadScopedDocuments("loanRequests", [where("requestedByUid", "==", auth.currentUser?.uid)]);
  return docs
    .map((requestDoc) => ({
      id: requestDoc.id,
      ...requestDoc.data(),
    }))
    .sort((a, b) => String(b.submittedAt || "").localeCompare(String(a.submittedAt || "")));
}

export async function approveLoanRequest(requestId) {
  return executeFinancialMutation({
    operation: "loanRequestMutation",
    action: "approve",
    requestId,
  });
}

export async function rejectLoanRequest(requestId, { rejectionNote = "" } = {}) {
  return executeFinancialMutation({
    operation: "loanRequestMutation",
    action: "reject",
    requestId,
    rejectionNote: normalizeText(rejectionNote),
  });
}

function buildDemoLoanApplicationPayload({
  customerId = "",
  customerName = DEMO_CUSTOMER_NAME,
  mobileNumber = DEMO_CUSTOMER_MOBILE,
  identityNumber = DEMO_CUSTOMER_IDENTITY,
  nomineeContact = DEMO_CUSTOMER_NOMINEE_CONTACT,
} = {}) {
  return {
    customerId,
    customerName,
    mobileNumber,
    alternateNumber: "",
    identityType: "Aadhaar Card",
    identityNumber,
    address: "123 Demo Street, Demo City",
    country: "India",
    selectedDay: "Monday Centre",
    loanAmount: DEFAULT_LOAN_PRESET.loanAmount,
    loanWeeks: DEFAULT_LOAN_PRESET.loanWeeks,
    loanPresetId: DEFAULT_LOAN_PRESET.id,
    loanPresetLabel: "₹20,000 / 20 weeks",
    loanPresetLoanAmount: DEFAULT_LOAN_PRESET.loanAmount,
    loanPresetLoanWeeks: DEFAULT_LOAN_PRESET.loanWeeks,
    loanPresetEmiAmount: DEFAULT_LOAN_PRESET.emiAmount,
    loanPresetInterestAmount: DEFAULT_LOAN_PRESET.interestAmount,
    loanPresetTotalPayable: DEFAULT_LOAN_PRESET.totalPayable,
    disbursementDate: new Date().toISOString().slice(0, 10),
    dueDate: "",
    collectionFrequency: "Weekly",
    nomineeName: "Demo Nominee",
    nomineeContact,
    additionalContact: "",
    idDocumentName: "demo-id-proof.pdf",
    addressProofName: "demo-address-proof.pdf",
    loanAgreementName: "demo-loan-agreement.pdf",
    supportingDocumentNames: [],
    coApplicantName: "",
    coApplicantContact: "",
    coApplicantRelation: "",
    coApplicantAddress: "",
    coApplicantIdProofName: "",
  };
}

/** Recreates the fixed demo customer (CUST-26001) when missing — e.g. after finance reset. */
async function seedDemoCustomerIfMissing() {
  if (typeof window === "undefined") {
    return false;
  }

  let signedIn = false;
  try {
    await signInWithEmailAndPassword(auth, ADMIN_EMAIL, ADMIN_PASSWORD);
    signedIn = true;

    const customerRef = doc(db, "customers", DEMO_CUSTOMER_ID);
    const existing = await getDoc(customerRef);
    if (existing.exists() && !existing.data()?.isDeleted && !existing.data()?.isArchived) {
      return true;
    }

    const loan = await upsertLoanApplication(
      buildDemoLoanApplicationPayload({ customerId: DEMO_CUSTOMER_ID })
    );

    try {
      await approveLoanApplication(loan.applicationId);
    } catch (approveError) {
      console.warn("[loan-web] Demo customer saved; loan approval skipped:", approveError?.message || approveError);
    }

    try {
      await createCustomerAmountEntry({
        customerId: loan.customerId,
        customerName: DEMO_CUSTOMER_NAME,
        amount: DEFAULT_LOAN_PRESET.emiAmount,
        note: "Demo seed — first weekly collection",
        createdBy: DEMO_EMPLOYEE_DISPLAY_NAME,
        collectorName: DEMO_EMPLOYEE_DISPLAY_NAME,
        paymentMethod: "Cash",
        collectionStatus: "Collected",
        collectionDate: new Date().toISOString().slice(0, 10),
      });
    } catch (collectionError) {
      console.warn("[loan-web] Demo collection entry skipped:", collectionError?.message || collectionError);
    }

    return true;
  } catch (error) {
    console.warn("[loan-web] Demo customer bootstrap:", error);
    return false;
  } finally {
    if (signedIn) {
      try {
        await signOut(auth);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Creates one demo customer with a full loan application (Monday Centre), approves the loan,
 * and adds a pending collection entry so admin can exercise approval and employees can see the customer on Monday.
 */
export async function seedDemoLoanFlowData() {
  assertLocalFirebaseEnvironment("Creating sample loan data");
  const stamp = Date.now();
  const mobileNumber = `9${String(stamp).slice(-9)}`;
  const identityNumber = String(stamp).padStart(12, "0").slice(-12);
  const customerName = `Demo Customer ${String(stamp).slice(-4)}`;
  const nomineeContact = `8${String(stamp + 7).slice(-9)}`;

  const loan = await upsertLoanApplication(
    buildDemoLoanApplicationPayload({
      customerName,
      mobileNumber,
      identityNumber,
      nomineeContact,
    })
  );

  await approveLoanApplication(loan.applicationId);

  const collection = await createCustomerAmountEntry({
    customerId: loan.customerId,
    customerName,
    amount: DEFAULT_LOAN_PRESET.emiAmount,
    note: "Demo seed — first weekly collection",
    createdBy: DEMO_EMPLOYEE_DISPLAY_NAME,
    collectorName: DEMO_EMPLOYEE_DISPLAY_NAME,
    paymentMethod: "Cash",
    collectionStatus: "Collected",
    collectionDate: new Date().toISOString().slice(0, 10),
  });

  return {
    customerId: loan.customerId,
    applicationId: loan.applicationId,
    customerName,
    mobileNumber,
    amountEntryId: collection.entryId,
  };
}

/**
 * Seeds several customers for QA: one approved loan per weekday centre (Mon–Sat),
 * Monday includes a pending collection entry, Tuesday includes a co-applicant,
 * Friday is archived after creation, plus one KYC-only customer (no loan yet).
 */
export async function seedAllTestData() {
  assertLocalFirebaseEnvironment("Creating the local sample dataset");
  const base = Date.now();
  const disbursementDate = new Date().toISOString().slice(0, 10);
  const collectionDate = disbursementDate;

  const rows = [
    { centre: "Monday Centre", short: "Mon", withCollection: true, coApplicantName: "", coApplicantContact: "" },
    {
      centre: "Tuesday Centre",
      short: "Tue",
      withCollection: false,
      coApplicantName: "Test Co-Applicant",
      coApplicantContact: `7${String(base + 211).slice(-9)}`,
    },
    { centre: "Wednesday Centre", short: "Wed", withCollection: false, coApplicantName: "", coApplicantContact: "" },
    { centre: "Thursday Centre", short: "Thu", withCollection: false, coApplicantName: "", coApplicantContact: "" },
    { centre: "Friday Centre", short: "Fri", withCollection: false, coApplicantName: "", coApplicantContact: "", archiveAfter: true },
    { centre: "Saturday Centre", short: "Sat", withCollection: false, coApplicantName: "", coApplicantContact: "" },
  ];

  const customers = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const mobileNumber = `9${String(base + i * 791).slice(-9)}`;
    const identityNumber = String(base + i * 10_000).padStart(12, "0").slice(-12);
    const nomineeContact = `8${String(base + i * 503 + 1).slice(-9)}`;
    const customerName = `Test Customer ${row.short}`;

    const loan = await upsertLoanApplication({
      customerName,
      mobileNumber,
      alternateNumber: "",
      identityType: "Aadhaar Card",
      identityNumber,
      address: `${100 + i} Seed Street, Test Nagar`,
      country: "India",
      selectedDay: row.centre,
      loanAmount: DEFAULT_LOAN_PRESET.loanAmount,
      loanWeeks: DEFAULT_LOAN_PRESET.loanWeeks,
      loanPresetId: DEFAULT_LOAN_PRESET.id,
      loanPresetLabel: "₹20,000 / 20 weeks",
      loanPresetLoanAmount: DEFAULT_LOAN_PRESET.loanAmount,
      loanPresetLoanWeeks: DEFAULT_LOAN_PRESET.loanWeeks,
      loanPresetEmiAmount: DEFAULT_LOAN_PRESET.emiAmount,
      loanPresetInterestAmount: DEFAULT_LOAN_PRESET.interestAmount,
      loanPresetTotalPayable: DEFAULT_LOAN_PRESET.totalPayable,
      disbursementDate,
      dueDate: "",
      collectionFrequency: "Weekly",
      nomineeName: `Nominee ${row.short}`,
      nomineeContact,
      additionalContact: "",
      idDocumentName: `seed-id-${row.short}.pdf`,
      addressProofName: `seed-addr-${row.short}.pdf`,
      loanAgreementName: `seed-loan-${row.short}.pdf`,
      supportingDocumentNames: [],
      coApplicantName: row.coApplicantName || "",
      coApplicantContact: row.coApplicantContact || "",
      coApplicantRelation: row.coApplicantName ? "Spouse" : "",
      coApplicantAddress: row.coApplicantName ? "Same as applicant" : "",
      coApplicantIdProofName: "",
    });

    await approveLoanApplication(loan.applicationId);

    let amountEntryId = null;
    if (row.withCollection) {
      const col = await createCustomerAmountEntry({
        customerId: loan.customerId,
        customerName,
        amount: DEFAULT_LOAN_PRESET.emiAmount,
        note: `Seed — ${row.centre} collection`,
        createdBy: DEMO_EMPLOYEE_DISPLAY_NAME,
        collectorName: DEMO_EMPLOYEE_DISPLAY_NAME,
        paymentMethod: "Cash",
        collectionStatus: "Collected",
        collectionDate,
      });
      amountEntryId = col.entryId;
    }

    if (row.archiveAfter) {
      await setCustomerArchived(loan.customerId, true);
    }

    customers.push({
      customerId: loan.customerId,
      applicationId: loan.applicationId,
      customerName,
      mobileNumber,
      selectedDay: row.centre,
      amountEntryId,
      archived: Boolean(row.archiveAfter),
    });
  }

  const kycMobile = `9${String(base + 50_000).slice(-9)}`;
  const kycIdentity = String(base + 60_000).padStart(12, "0").slice(-12);
  const kycOnly = await createCustomer({
    customerName: "Test Customer (KYC only)",
    mobileNumber: kycMobile,
    alternateNumber: "",
    identityType: "Aadhaar Card",
    identityNumber: kycIdentity,
    address: "88 Draft Lane",
    country: "India",
    selectedDay: "Wednesday Centre",
    idDocumentName: "kyc-id.pdf",
    addressProofName: "kyc-address.pdf",
    loanAgreementName: "",
  });

  return { customers, kycOnlyCustomerId: kycOnly.customerId };
}

/** Top-level day centres used across the app (sub-centres use these as `parent`). */
/** Re-exported list kept local to avoid circular imports; mirrors `DAY_CENTER_LABELS` in dayCenters.js */
const DUMMY_DAY_CENTER_PARENTS = [
  "Monday Centre",
  "Tuesday Centre",
  "Wednesday Centre",
  "Thursday Centre",
  "Friday Centre",
  "Saturday Centre",
];

const DUMMY_SUBCENTER_SUFFIXES = ["Demo Block A", "Demo Block B"];

const DUMMY_SUBCENTER_EXTRA_COLORS = [
  "border-cyan-200 bg-cyan-50 text-cyan-600",
  "border-indigo-200 bg-indigo-50 text-indigo-600",
  "border-lime-200 bg-lime-50 text-lime-600",
  "border-orange-200 bg-orange-50 text-orange-600",
  "border-pink-200 bg-pink-50 text-pink-600",
];

function formatDummySubcenterLabel(parentDay, displaySuffix) {
  const key = parentDay.trim().toLowerCase().slice(0, 3).replace(/[^a-z0-9]/g, "") || "day";
  const cleaned = displaySuffix.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  return cleaned.startsWith(`${key}-`) ? cleaned : `${key}-${cleaned}`;
}

/**
 * Merges two named dummy sub-centres per weekday into `loanCenters` localStorage (same shape as Center Manage).
 * Idempotent: skips labels that already exist.
 * @returns {{ added: string[], labels: string[] }}
 */
export function ensureDummySubcentersInLocalStorage() {
  if (typeof window === "undefined") {
    return { added: [], labels: [] };
  }

  let extra;
  try {
    const stored = window.localStorage.getItem("loanCenters");
    extra = stored ? JSON.parse(stored) : [];
    if (!Array.isArray(extra)) extra = [];
  } catch {
    extra = [];
  }

  const labels = [];
  for (const parent of DUMMY_DAY_CENTER_PARENTS) {
    for (const suffix of DUMMY_SUBCENTER_SUFFIXES) {
      labels.push(formatDummySubcenterLabel(parent, suffix));
    }
  }

  const added = [];
  let colorIdx = 0;
  for (const parent of DUMMY_DAY_CENTER_PARENTS) {
    for (const suffix of DUMMY_SUBCENTER_SUFFIXES) {
      const label = formatDummySubcenterLabel(parent, suffix);
      if (extra.some((c) => c.label === label)) continue;
      if (DUMMY_DAY_CENTER_PARENTS.includes(label)) continue;
      extra.push({
        label,
        color: DUMMY_SUBCENTER_EXTRA_COLORS[colorIdx % DUMMY_SUBCENTER_EXTRA_COLORS.length],
        parent,
      });
      added.push(label);
      colorIdx += 1;
    }
  }

  if (added.length > 0) {
    window.localStorage.setItem("loanCenters", JSON.stringify(extra));
  }
  notifyLoanCentersChanged();
  return { added, labels };
}

/**
 * For QA: ensures dummy sub-centres under Mon–Fri day centres, then creates one approved loan customer
 * per sub-centre (skipped if a customer already has that `selectedDay`). Reloads centre-dependent UI via event.
 */
export async function seedDummySubcenterCustomers() {
  assertLocalFirebaseEnvironment("Creating sample sub-centre customers");
  if (typeof window === "undefined") {
    throw new Error("This seed runs in the browser only.");
  }

  const { labels } = ensureDummySubcentersInLocalStorage();
  const existing = await listCustomers();
  const takenDays = new Set(existing.map((c) => normalizeText(c.selectedDay)));
  const initiallyTakenLabels = labels.filter((l) => takenDays.has(normalizeText(l)));

  const base = Date.now();
  const disbursementDate = new Date().toISOString().slice(0, 10);
  const customers = [];
  let idx = 0;

  for (const parent of DUMMY_DAY_CENTER_PARENTS) {
    for (const suffix of DUMMY_SUBCENTER_SUFFIXES) {
      const label = formatDummySubcenterLabel(parent, suffix);
      if (takenDays.has(normalizeText(label))) continue;

      const mobileNumber = `9${String(base + idx * 137 + 120_000).slice(-9)}`;
      const identityNumber = String(base + idx * 10_000 + 190_000).padStart(12, "0").slice(-12);
      const nomineeContact = `8${String(base + idx * 331 + 190_000).slice(-9)}`;
      const dayShort = parent.replace(" Centre", "");
      const customerName = `Dummy ${dayShort} — ${suffix}`;

      const loan = await upsertLoanApplication({
        customerName,
        mobileNumber,
        alternateNumber: "",
        identityType: "Aadhaar Card",
        identityNumber,
        address: `${200 + idx} Dummy Subcenter Rd, Test Nagar`,
        country: "India",
        selectedDay: label,
        loanAmount: DEFAULT_LOAN_PRESET.loanAmount,
        loanWeeks: DEFAULT_LOAN_PRESET.loanWeeks,
        loanPresetId: DEFAULT_LOAN_PRESET.id,
        loanPresetLabel: "₹20,000 / 20 weeks",
        loanPresetLoanAmount: DEFAULT_LOAN_PRESET.loanAmount,
        loanPresetLoanWeeks: DEFAULT_LOAN_PRESET.loanWeeks,
        loanPresetEmiAmount: DEFAULT_LOAN_PRESET.emiAmount,
        loanPresetInterestAmount: DEFAULT_LOAN_PRESET.interestAmount,
        loanPresetTotalPayable: DEFAULT_LOAN_PRESET.totalPayable,
        disbursementDate,
        dueDate: "",
        collectionFrequency: "Weekly",
        nomineeName: `Nominee ${dayShort}`,
        nomineeContact,
        additionalContact: "",
        idDocumentName: `dummy-sub-${label}.pdf`,
        addressProofName: `dummy-sub-addr-${label}.pdf`,
        loanAgreementName: `dummy-sub-loan-${label}.pdf`,
        supportingDocumentNames: [],
        coApplicantName: "",
        coApplicantContact: "",
        coApplicantRelation: "",
        coApplicantAddress: "",
        coApplicantIdProofName: "",
      });

      await approveLoanApplication(loan.applicationId);
      customers.push({ customerId: loan.customerId, customerName, selectedDay: label, parent });
      takenDays.add(normalizeText(label));
      idx += 1;
    }
  }

  return {
    subCenterLabels: labels,
    customers,
    skippedSlotCount: initiallyTakenLabels.length,
    createdCount: customers.length,
  };
}

async function resolvePaymentLoanId(customerId, applicationId = "") {
  const given = normalizeText(applicationId);
  if (given) return given;
  const snap = await getDoc(doc(db, "customers", customerId));
  return snap.exists() ? normalizeText(snap.data().applicationId) : "";
}

export async function createCustomerAmountEntry({
  customerId,
  customerName,
  amount,
  note,
  createdBy: _createdBy,
  collectorName: _collectorName,
  paymentMethod,
  collectionStatus,
  collectionDate,
  applicationId = "",
}) {
  const entryId = `AMT-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random()
    .toString(36)
    .slice(2, 8)
    .toUpperCase()}`;
  const loanId = await resolvePaymentLoanId(customerId, applicationId);
  const submitted = await executeFinancialMutation({
    operation: "submitCollection", entryId, customerId, applicationId: loanId, amount,
    note, paymentMethod: normalizeText(paymentMethod) || "Cash",
    collectionStatus: normalizeText(collectionStatus) || "Collected", collectionDate: normalizeText(collectionDate),
  });

  if ((normalizeText(collectionStatus) || "Collected") !== "Skipped") {
    await createNotification({
      type: "payment_received_confirmation",
      title: "Payment received",
      message: `${normalizeText(customerName) || "Customer"} payment of ₹${Number(amount || 0).toLocaleString("en-IN")} was recorded.`,
      audienceRole: "admin",
      customerId,
      customerName,
      relatedId: entryId,
    });
  }

  return {
    entryId: submitted.entryId,
  };
}

/**
 * Records an admin-approved collection entry so employee apps see the payment immediately.
 */
export async function recordApprovedCollectionEntry({
  customerId,
  customerName: _customerName,
  amount,
  note = "",
  createdByUid: _createdByUid = "",
  collectorName: _collectorName = "Admin",
  paymentMethod = "Cash",
  collectionStatus = "Collected",
  collectionDate,
  entrySource: _entrySource = "admin_collection_report",
  applicationId = "",
}) {
  const principal = Math.round(Number(amount || 0));
  if (principal <= 0) {
    throw new Error("Collection amount must be greater than zero.");
  }

  const normalizedCustomerId = normalizeText(customerId);
  if (!normalizedCustomerId) {
    throw new Error("Customer is required.");
  }

  const entryId = `AMT-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random()
    .toString(36)
    .slice(2, 8)
    .toUpperCase()}`;
  const now = new Date();
  const collectionDay = normalizeText(collectionDate) || now.toISOString().slice(0, 10);
  const status = normalizeText(collectionStatus) || "Collected";
  const loanId = await resolvePaymentLoanId(normalizedCustomerId, applicationId);

  const result = await executeFinancialMutation({
    operation: "recordApprovedCollection",
    entryId,
    customerId: normalizedCustomerId,
    applicationId: loanId,
    amount: principal,
    note: normalizeText(note),
    paymentMethod: normalizeText(paymentMethod) || "Cash",
    collectionStatus: status,
    collectionDate: collectionDay,
  });
  return { entryId: result.entryId, approvedAt: result.approvedAt, submittedAt: result.approvedAt };
}

export async function listCustomerAmountEntries(customerId) {
  const docs = await loadScopedDocuments("customerAmounts", [where("customerId", "==", customerId)]);

  return docs
    .map((amountDoc) => ({
      id: amountDoc.id,
      ...amountDoc.data(),
    }))
    .filter((entry) => !entry.isDeleted)
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

export async function listAllCustomerAmountEntries() {
  const docs = await loadScopedDocuments("customerAmounts");

  return docs
    .map((amountDoc) => ({
      id: amountDoc.id,
      ...amountDoc.data(),
    }))
    .filter((entry) => !entry.isDeleted)
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

export async function approveCustomerAmountEntry(entryId) {
  const result = await executeFinancialMutation({ operation: "approveCollection", entryId });
  return {
    entryId,
    approvedAt: result.approvedAt,
    walletBalance: result.balance,
  };
}

export async function rejectCustomerAmountEntry(entryId, { rejectionNote = "" } = {}) {
  const entryRef = doc(db, "customerAmounts", entryId);
  const entrySnap = await getDoc(entryRef);

  if (!entrySnap.exists()) {
    throw new Error("Amount entry not found");
  }

  const entry = entrySnap.data();
  const note = normalizeText(rejectionNote);

  const result = await executeFinancialMutation({
    operation: "rejectCustomerAmountEntry",
    entryId,
    rejectionNote: note,
  });
  const rejectedAt = result.rejectedAt;

  await createNotification({
    type: "reject_notification",
    title: "Collection rejected",
    message: `${entry.customerName || "Customer"} collection entry was rejected.`,
    audienceRole: "admin",
    customerId: entry.customerId,
    customerName: entry.customerName,
    relatedId: entryId,
  });

  await createNotification({
    type: "reject_notification",
    title: "Collection rejected",
    message: `${entry.customerName || "Customer"} collection was rejected by admin.${note ? ` Note: ${note}` : ""}`,
    audienceRole: "employee",
    customerId: entry.customerId,
    customerName: entry.customerName,
    relatedId: entryId,
  });

  return {
    entryId,
    rejectedAt,
  };
}

const BULK_APPROVAL_CONCURRENCY = 6;

async function runWithConcurrency(items, limit, handler) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      try {
        results[current] = { ok: true, value: await handler(items[current], current) };
      } catch (error) {
        results[current] = { ok: false, error };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function classifyEntryForBulkApproval(entryData) {
  const status = String(entryData?.approvalStatus || "pending").toLowerCase();
  if (status === "approved") return "already_approved";
  if (status === "rejected") return "already_rejected";
  if (entryData?.isDeleted) return "invalid";
  return "pending";
}

/**
 * Approve many collection entries with bounded concurrency (skips approved/rejected/missing).
 */
export async function bulkApproveCustomerAmountEntries(entryIds, { concurrency = BULK_APPROVAL_CONCURRENCY } = {}) {
  await assertAdminActor();

  const uniqueIds = [...new Set((entryIds || []).map((id) => normalizeText(id)).filter(Boolean))];
  if (!uniqueIds.length) {
    return { approved: 0, skipped: 0, failed: [] };
  }

  const snaps = await Promise.all(uniqueIds.map((id) => getDoc(doc(db, "customerAmounts", id))));
  const pendingIds = [];
  let skipped = 0;

  snaps.forEach((snap, index) => {
    const entryId = uniqueIds[index];
    if (!snap.exists()) {
      skipped += 1;
      return;
    }
    const bucket = classifyEntryForBulkApproval(snap.data());
    if (bucket !== "pending") {
      skipped += 1;
      return;
    }
    pendingIds.push(entryId);
  });

  const failed = [];
  let approved = 0;

  const outcomes = await runWithConcurrency(pendingIds, concurrency, async (entryId) => {
    await approveCustomerAmountEntry(entryId);
    return entryId;
  });

  outcomes.forEach((outcome, index) => {
    if (outcome?.ok) {
      approved += 1;
      return;
    }
    failed.push({
      entryId: pendingIds[index],
      error: outcome?.error?.message || "Unable to approve entry",
    });
  });

  if (approved > 0) {
    await createAuditLog({
      action: "bulk_approve_collection_entries",
      entityType: "collection",
      entityId: "bulk",
      message: `${approved} collection payment${approved === 1 ? "" : "s"} approved in bulk.`,
      actorName: "Admin",
      actorRole: "admin",
    });
  }

  return { approved, skipped, failed };
}

/**
 * Reject many collection entries with bounded concurrency (skips approved/rejected/missing).
 */
export async function bulkRejectCustomerAmountEntries(
  entryIds,
  { rejectionNote = "", concurrency = BULK_APPROVAL_CONCURRENCY } = {}
) {
  await assertAdminActor();

  const uniqueIds = [...new Set((entryIds || []).map((id) => normalizeText(id)).filter(Boolean))];
  if (!uniqueIds.length) {
    return { rejected: 0, skipped: 0, failed: [] };
  }

  const snaps = await Promise.all(uniqueIds.map((id) => getDoc(doc(db, "customerAmounts", id))));
  const pendingIds = [];
  let skipped = 0;

  snaps.forEach((snap, index) => {
    const entryId = uniqueIds[index];
    if (!snap.exists()) {
      skipped += 1;
      return;
    }
    const bucket = classifyEntryForBulkApproval(snap.data());
    if (bucket !== "pending") {
      skipped += 1;
      return;
    }
    pendingIds.push(entryId);
  });

  const failed = [];
  let rejected = 0;
  const note = normalizeText(rejectionNote);

  const outcomes = await runWithConcurrency(pendingIds, concurrency, async (entryId) => {
    await rejectCustomerAmountEntry(entryId, { rejectionNote: note });
    return entryId;
  });

  outcomes.forEach((outcome, index) => {
    if (outcome?.ok) {
      rejected += 1;
      return;
    }
    failed.push({
      entryId: pendingIds[index],
      error: outcome?.error?.message || "Unable to reject entry",
    });
  });

  if (rejected > 0) {
    await createAuditLog({
      action: "bulk_reject_collection_entries",
      entityType: "collection",
      entityId: "bulk",
      message: `${rejected} collection payment${rejected === 1 ? "" : "s"} rejected in bulk.`,
      actorName: "Admin",
      actorRole: "admin",
    });
  }

  return { rejected, skipped, failed };
}

export async function listNotifications() {
  const profileSnap = await getDoc(doc(db, USERS_COLLECTION, auth.currentUser?.uid || ""));
  const isAdmin = String(profileSnap.data()?.role || "").toLowerCase() === "admin";
  const docs = isAdmin
    ? await loadScopedDocuments("notifications")
    : await loadScopedDocuments("notifications", [where("audienceUid", "==", auth.currentUser?.uid)], { centerScoped: true });

  return docs
    .map((notificationDoc) => ({
      id: notificationDoc.id,
      ...notificationDoc.data(),
    }))
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

export async function markNotificationRead(notificationId) {
  await executeFinancialMutation({ operation: "notificationMutation", action: "read", notificationId });
}

export async function markAllNotificationsRead() {
  await executeFinancialMutation({ operation: "notificationMutation", action: "readAll" });
}

export async function createWalletTransaction({
  type: _type,
  amount,
  description,
  createdBy: _createdBy,
  adjustmentType = "",
}) {
  const transactionId = makeWalletTransactionId();
  const now = new Date();
  const numericAmount = Math.round(Math.abs(Number(amount || 0)));
  if (numericAmount <= 0) throw new Error("Wallet adjustment amount must be greater than zero.");
  const result = await executeFinancialMutation({
    operation: "manualAdjustment",
    idempotencyKey: transactionId,
    amount: numericAmount,
    adjustmentType: normalizeText(adjustmentType).toLowerCase() === "debit" ? "debit" : "credit",
    description: normalizeText(description),
  });
  return { transactionId: result.ledgerId, submittedAt: now.toISOString(), walletBalance: result.balance };
}

export async function listWalletTransactions() {
  const docs = await loadScopedDocuments("walletTransactions");

  return docs
    .map((transactionDoc) => ({
      id: transactionDoc.id,
      ...transactionDoc.data(),
    }))
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

export async function listAuditLogs() {
  const snapshot = await getDocs(collection(db, "auditLogs"));

  return snapshot.docs
    .map((auditDoc) => ({
      id: auditDoc.id,
      ...auditDoc.data(),
    }))
    .sort((a, b) => {
      const left = a.submittedAt || "";
      const right = b.submittedAt || "";
      return right.localeCompare(left);
    });
}

const FINANCE_AND_ACCOUNTS_RESET_COLLECTIONS = [
  "walletTransactions",
  "customers",
  "loanApplications",
  "customerAmounts",
  "notifications",
  ACCOUNTS_TRANSACTIONS_COLLECTION,
  ACCOUNTS_SALARY_COLLECTION,
  ACCOUNTS_REPORTS_COLLECTION,
];

async function deleteAllDocumentsInCollection(collectionName) {
  const snapshot = await getDocs(collection(db, collectionName));
  const refs = snapshot.docs.map((entry) => entry.ref);
  let deleted = 0;
  for (let i = 0; i < refs.length; i += 450) {
    const batch = writeBatch(db);
    const chunk = refs.slice(i, i + 450);
    chunk.forEach((ref) => batch.delete(ref));
    await batch.commit();
    deleted += chunk.length;
  }
  return deleted;
}

async function resetAllAdminWalletOpeningBalances() {
  const adminSnap = await getDocs(query(collection(db, USERS_COLLECTION), where("role", "==", "admin")));
  let updated = 0;
  await Promise.all(
    adminSnap.docs.map(async (adminDoc) => {
      const prefs = adminDoc.data()?.preferences || {};
      await updateDoc(adminDoc.ref, {
        preferences: {
          ...prefs,
          cashInHandOpening: 0,
        },
      });
      updated += 1;
    })
  );
  return updated;
}

/**
 * Clears loan finance + company office accounts for QA (keeps users, categories, audit logs).
 * Resets all admin opening wallet balances to 0. Does not delete collection schemas.
 */
export async function resetFinanceAndAccountsTestData() {
  assertLocalFirebaseEnvironment("Resetting local test data");
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error("You must be signed in to reset test data.");
  }
  const userSnap = await getDoc(doc(db, USERS_COLLECTION, uid));
  if (!userSnap.exists() || userSnap.data().role !== "admin") {
    throw new Error("Only administrators can reset finance and accounts data.");
  }

  const deletedByCollection = {};
  for (const collectionName of FINANCE_AND_ACCOUNTS_RESET_COLLECTIONS) {
    deletedByCollection[collectionName] = await deleteAllDocumentsInCollection(collectionName);
  }

  const adminsReset = await resetAllAdminWalletOpeningBalances();

  await createAuditLog({
    action: "reset_finance_test_data",
    entityType: "system",
    entityId: "finance-and-accounts",
    message: "Loan finance and office accounts test data were cleared (all admin wallet openings set to 0).",
    actorName: userSnap.data()?.displayName || userSnap.data()?.email || "Admin",
    actorRole: "admin",
  });

  const totalDeleted = Object.values(deletedByCollection).reduce((sum, n) => sum + n, 0);

  try {
    await seedDemoCustomerIfMissing();
  } catch (reseedError) {
    console.warn("[loan-web] Demo customer reseed after reset:", reseedError);
  }

  return {
    deletedByCollection,
    totalDeleted,
    cashInHandOpening: 0,
    adminsOpeningReset: adminsReset,
  };
}

/** Alias for dev/QA UI — same as resetFinanceAndAccountsTestData. */
export const resetDemoData = resetFinanceAndAccountsTestData;

export async function getLoanSettings() {
  const snapshot = await getDocs(query(collection(db, USERS_COLLECTION), where("role", "==", "admin")));
  if (snapshot.empty) {
    return {
      interestRate: 12.5,
      defaultLoanAmount: 0,
      emi10Weeks: 0,
      emi20Weeks: 0,
      emi30Weeks: 0,
      loanPresets: [DEFAULT_LOAN_PRESET],
    };
  }
  const prefs = snapshot.docs[0].data()?.preferences || {};
  const loanPresets = Array.isArray(prefs.loanPresets)
    ? prefs.loanPresets
        .map((preset, index) => {
          const loanAmount = Number(preset.loanAmount ?? 0);
          const loanWeeks = Number(preset.loanWeeks ?? 0);
          const emiAmount = Number(preset.emiAmount ?? 0);
          const totalPayable =
            loanWeeks > 0 && emiAmount > 0 ? loanWeeks * emiAmount : Number(preset.totalPayable ?? 0);
          return {
            id: normalizeText(preset.id) || `preset-${index + 1}`,
            loanAmount,
            loanWeeks,
            emiAmount,
            interestAmount: Math.max(totalPayable - loanAmount, 0),
            totalPayable,
          };
        })
        .filter(
          (preset) =>
            (preset.loanAmount > 0 && preset.loanWeeks > 0) || preset.emiAmount > 0 || preset.totalPayable > 0
        )
    : [DEFAULT_LOAN_PRESET];

  return {
    interestRate: Number(prefs.interestRate ?? 12.5),
    defaultLoanAmount: Number(prefs.defaultLoanAmount ?? 0),
    emi10Weeks: Number(prefs.emi10Weeks ?? 0),
    emi20Weeks: Number(prefs.emi20Weeks ?? 0),
    emi30Weeks: Number(prefs.emi30Weeks ?? 0),
    loanPresets,
  };
}

export {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ADMIN_EMPLOYEE_ID,
  DEMO_EMPLOYEE_EMAIL,
  DEMO_EMPLOYEE_PASSWORD,
  DEMO_EMPLOYEE_DISPLAY_NAME,
  DEMO_EMPLOYEE_ID,
  DEMO_CUSTOMER_ID,
  DEMO_CUSTOMER_NAME,
};
