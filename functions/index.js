import crypto from "crypto";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import {
  assertActorOwnsCenter,
  assertMatchingOwnership,
  actorCenterScope,
  normalizeCenterId,
  readCenterOwnership,
} from "./centerAuthorization.js";

function assertLocalFunctionRuntime() {
  if (process.env.FUNCTIONS_EMULATOR !== "true") return;
  const projectId = String(process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "").trim();
  const firestoreHost = String(process.env.FIRESTORE_EMULATOR_HOST || "").trim();
  const authHost = String(process.env.FIREBASE_AUTH_EMULATOR_HOST || "").trim();
  const localEndpoint = (value, port) => {
    try {
      const parsed = new URL(`http://${value}`);
      return (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.port === String(port);
    } catch {
      return false;
    }
  };
  const localProjects = {
    "demo-ruthra-local": { firestore: 8081, auth: 9100 },
    "demo-ruthra-financial-test": { firestore: 18081, auth: 19100 },
    "demo-ruthra-financial-test-secondary": { firestore: 18082, auth: 19101 },
    "demo-ruthra-financial-test-validation": { firestore: 18083, auth: 19102 },
    "demo-ruthra-financial-test-final": { firestore: 18084, auth: 19103 },
  };
  const expected = localProjects[projectId];
  if (!expected) {
    throw new Error("Emulator Functions require an approved local demo project.");
  }
  // Firebase CLI injects emulator routing into the child process. If an
  // endpoint is explicitly present, it must still be loopback-only.
  if ((firestoreHost && !localEndpoint(firestoreHost, expected.firestore)) || (authHost && !localEndpoint(authHost, expected.auth))) {
    throw new Error("Emulator Functions reject non-loopback Auth or Firestore endpoints.");
  }
}

assertLocalFunctionRuntime();
initializeApp();

const db = getFirestore();
const adminAuth = getAuth();
const OTP_EXPIRY_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_PEPPER = defineSecret("OTP_PEPPER");
const FAST2SMS_API_KEY = defineSecret("FAST2SMS_API_KEY");
const OTP_BRAND = "Ruthra Financial Solutions";

function requiredSecret(secret, label) {
  const rawValue = (() => {
    try {
      return secret.value();
    } catch {
      throw new HttpsError("failed-precondition", `${label} is not configured.`);
    }
  })();
  const value = String(rawValue || "").trim();
  if (!value || value === "__RUTHRA_MISSING_SECRET__") {
    throw new HttpsError("failed-precondition", `${label} is not configured.`);
  }
  return value;
}

function normalizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "").slice(-10);
  if (digits.length !== 10 || !/^[6-9]\d{9}$/.test(digits)) {
    throw new HttpsError("invalid-argument", "Enter a valid 10-digit Indian mobile number.");
  }
  return digits;
}

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function hashOtp(otp, phone, pepper) {
  return crypto.createHash("sha256").update(`${phone}:${otp}:${pepper}`).digest("hex");
}

async function sendSms(phone, otp, apiKey) {
  if (process.env.FUNCTIONS_EMULATOR === "true") {
    throw new HttpsError("failed-precondition", "SMS delivery is disabled in the Firebase Emulator.");
  }
  const message = `Dear Customer, your verification OTP is ${otp}. Valid for 5 minutes. - ${OTP_BRAND}`;

  const response = await fetch("https://www.fast2sms.com/dev/bulkV2", {
    method: "POST",
    headers: {
      authorization: apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      route: "q",
      message,
      language: "english",
      numbers: phone,
    }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.return !== true) {
    console.error("[sendPhoneOtp] Fast2SMS request failed", { status: response.status });
    throw new HttpsError("internal", "Unable to send OTP SMS. Try again.");
  }
}

export const sendPhoneOtp = onCall({ region: "asia-south1", cors: true, secrets: [OTP_PEPPER, FAST2SMS_API_KEY] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be signed in to send OTP.");
  }

  const phone = normalizePhone(request.data?.phone);
  const pepper = requiredSecret(OTP_PEPPER, "OTP service");
  const apiKey = requiredSecret(FAST2SMS_API_KEY, "SMS provider");
  if (process.env.FUNCTIONS_EMULATOR === "true") {
    throw new HttpsError("failed-precondition", "SMS delivery is disabled in the Firebase Emulator.");
  }
  const ref = db.doc(`phoneOtpSessions/${phone}`);
  const existing = await ref.get();

  if (existing.exists) {
    const sentAt = Number(existing.data()?.sentAt || 0);
    if (sentAt && Date.now() - sentAt < OTP_RESEND_COOLDOWN_MS) {
      throw new HttpsError("resource-exhausted", "Please wait before requesting another OTP.");
    }
  }

  const otp = generateOtp();
  await ref.set({
    otpHash: hashOtp(otp, phone, pepper),
    expiresAt: Date.now() + OTP_EXPIRY_MS,
    attempts: 0,
    sentAt: Date.now(),
    createdBy: request.auth.uid,
  });

  await sendSms(phone, otp, apiKey);

  return {
    ok: true,
    expiresInSec: Math.floor(OTP_EXPIRY_MS / 1000),
    resendCooldownSec: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
  };
});

export const verifyPhoneOtp = onCall({ region: "asia-south1", cors: true, secrets: [OTP_PEPPER] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "You must be signed in to verify OTP.");
  }

  const phone = normalizePhone(request.data?.phone);
  const input = String(request.data?.otp || "").replace(/\D/g, "");
  if (input.length !== 6) {
    throw new HttpsError("invalid-argument", "Enter the 6-digit OTP.");
  }
  const pepper = requiredSecret(OTP_PEPPER, "OTP service");

  const ref = db.doc(`phoneOtpSessions/${phone}`);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "No OTP found for this number. Request a new OTP.");
  }

  const data = snap.data();
  if (Date.now() > Number(data.expiresAt || 0)) {
    await ref.delete().catch(() => {});
    throw new HttpsError("deadline-exceeded", "OTP has expired. Request a new OTP.");
  }

  if (Number(data.attempts || 0) >= OTP_MAX_ATTEMPTS) {
    throw new HttpsError("resource-exhausted", "Maximum attempts reached. Request a new OTP.");
  }

  if (hashOtp(input, phone, pepper) !== data.otpHash) {
    await ref.update({ attempts: FieldValue.increment(1) });
    throw new HttpsError("invalid-argument", "Invalid OTP. Please try again.");
  }

  await ref.delete().catch(() => {});
  return { ok: true, verified: true };
});

const WALLET_STATE_PATH = "walletState/current";
const WALLET_LEDGER_COLLECTION = "walletTransactions";

function money(value) {
  const amount = Math.round(Number(value));
  if (!Number.isSafeInteger(amount)) {
    throw new HttpsError("invalid-argument", "Amount must be a whole number of rupees.");
  }
  return amount;
}

function requiredText(value, label) {
  const text = String(value || "").trim();
  if (!text) throw new HttpsError("invalid-argument", `${label} is required.`);
  return text;
}

function cleanText(value) {
  return String(value || "").trim();
}

function nextLoanNumberFromIds(ids) {
  const highest = ids.reduce((max, value) => {
    const match = /^RFS(\d+)$/i.exec(cleanText(value));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return highest + 1;
}

async function requireFinanceAdmin(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in is required.");
  const profile = await db.doc(`users/${request.auth.uid}`).get();
  if (!profile.exists || String(profile.data()?.role || "").toLowerCase() !== "admin") {
    throw new HttpsError("permission-denied", "Only administrators can perform financial operations.");
  }
  return {
    uid: request.auth.uid,
    role: "admin",
    name: cleanText(profile.data()?.displayName || profile.data()?.email) || "Admin",
  };
}

async function requireStaff(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in is required.");
  const profile = await db.doc(`users/${request.auth.uid}`).get();
  const role = String(profile.data()?.role || "").toLowerCase();
  if (!profile.exists || (role !== "admin" && role !== "employee")) {
    throw new HttpsError("permission-denied", "Only staff can perform this operation.");
  }
  const profileData = profile.data() || {};
  return {
    uid: request.auth.uid,
    role,
    name: cleanText(profileData.displayName || profileData.email) || role,
    ...actorCenterScope(profileData),
  };
}

function walletLedgerRecord({ id, type, amount, credit = 0, debit = 0, actor, referenceId = "", extra = {} }) {
  return {
    transactionId: id,
    ledgerType: type,
    type,
    amount,
    credit,
    debit,
    referenceId,
    createdBy: actor.name,
    submittedAt: new Date().toISOString(),
    createdAt: FieldValue.serverTimestamp(),
    ...extra,
  };
}

function walletDelta(record) {
  return money(record?.credit || 0) - money(record?.debit || 0);
}

async function applyWalletEntry(transaction, { ledgerId, record, actor, allowExisting = false }) {
  const stateRef = db.doc(WALLET_STATE_PATH);
  const ledgerRef = db.collection(WALLET_LEDGER_COLLECTION).doc(ledgerId);
  const [stateSnap, ledgerSnap] = await Promise.all([transaction.get(stateRef), transaction.get(ledgerRef)]);
  if (!stateSnap.exists) {
    throw new HttpsError("failed-precondition", "Wallet state is not initialized. A verified reconciliation is required.");
  }
  if (ledgerSnap.exists) {
    if (allowExisting) return { ledgerId, idempotent: true, balance: money(stateSnap.data()?.availableBalance || 0) };
    throw new HttpsError("already-exists", "This financial operation has already been recorded.");
  }
  const currentBalance = money(stateSnap.data()?.availableBalance || 0);
  const nextBalance = currentBalance + walletDelta(record);
  if (nextBalance < 0) {
    throw new HttpsError("failed-precondition", `Insufficient wallet balance. Available ₹${currentBalance.toLocaleString("en-IN")}.`);
  }
  transaction.set(ledgerRef, record);
  transaction.update(stateRef, {
    availableBalance: nextBalance,
    updatedAt: FieldValue.serverTimestamp(),
    lastLedgerId: ledgerId,
    lastMutationBy: actor.uid,
  });
  return { ledgerId, idempotent: false, balance: nextBalance };
}

async function replaceWalletEntry(transaction, { ledgerId, record, actor }) {
  const stateRef = db.doc(WALLET_STATE_PATH);
  const ledgerRef = db.collection(WALLET_LEDGER_COLLECTION).doc(ledgerId);
  const [stateSnap, existingSnap] = await Promise.all([transaction.get(stateRef), transaction.get(ledgerRef)]);
  if (!stateSnap.exists) throw new HttpsError("failed-precondition", "Wallet state is not initialized.");
  const currentBalance = money(stateSnap.data()?.availableBalance || 0);
  const nextBalance = currentBalance - (existingSnap.exists ? walletDelta(existingSnap.data()) : 0) + (record ? walletDelta(record) : 0);
  if (nextBalance < 0) throw new HttpsError("failed-precondition", `Insufficient wallet balance. Available ₹${currentBalance.toLocaleString("en-IN")}.`);
  if (record) transaction.set(ledgerRef, record); else if (existingSnap.exists) transaction.delete(ledgerRef);
  transaction.update(stateRef, { availableBalance: nextBalance, updatedAt: FieldValue.serverTimestamp(), lastLedgerId: ledgerId, lastMutationBy: actor.uid });
  return { ledgerId, balance: nextBalance, idempotent: existingSnap.exists && JSON.stringify(existingSnap.data()) === JSON.stringify(record) };
}

function auditRecord(action, entityId, actor, message, entityType = "wallet") {
  const ref = db.collection("auditLogs").doc();
  return {
    ref,
    data: {
      auditId: ref.id,
      action,
      entityType,
      entityId,
      message,
      actorUid: actor.uid,
      actorName: actor.name,
      actorRole: actor.role || "admin",
      createdAt: FieldValue.serverTimestamp(),
      submittedAt: new Date().toISOString(),
    },
  };
}

function idempotencyKey(value, label = "Idempotency key") {
  const key = cleanText(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,119}$/.test(key)) {
    throw new HttpsError("invalid-argument", `${label} must be 8-120 safe characters.`);
  }
  return key;
}

function requestFingerprint({ email, record }) {
  const stable = JSON.stringify({
    email: cleanText(email).toLowerCase(),
    record: Object.fromEntries(
      Object.entries(record || {})
        .filter(([key]) => key !== "password" && key !== "loginPassword" && key !== "currentPassword")
        .sort(([a], [b]) => a.localeCompare(b))
    ),
  });
  return crypto.createHash("sha256").update(stable).digest("hex");
}

function safeProvisioningError(error) {
  const code = String(error?.code || "internal").replace(/[^a-z0-9_-]/gi, "_").slice(0, 80) || "internal";
  return { code, message: "Provisioning did not complete. Retry with the same idempotency key or request admin review." };
}

/**
 * Authoritative financial mutation boundary. It is intentionally the only
 * function that may create or alter wallet ledger/state records.
 */
export const financialMutation = onCall({ region: "asia-south1", cors: true }, async (request) => {
  const data = request.data || {};
  const operation = requiredText(data.operation, "Operation");

  if (operation === "notificationMutation") {
    const actor = await requireStaff(request);
    const action = requiredText(data.action, "Notification action").toLowerCase();
    if (!["create", "read", "readAll"].includes(action)) {
      throw new HttpsError("invalid-argument", "Unsupported notification action.");
    }
    if (action === "create") {
      const notificationId = requiredText(data.notificationId, "Notification ID");
      const notificationRef = db.doc(`notifications/${notificationId}`);
      const ownership = actor.role === "employee"
        ? assertActorOwnsCenter(actor, data, "Notification")
        : readCenterOwnership(data, { required: false });
      return db.runTransaction(async (transaction) => {
        const existing = await transaction.get(notificationRef);
        if (existing.exists) return { notificationId, idempotent: true };
        const record = {
          notificationId,
          type: cleanText(data.type),
          title: cleanText(data.title),
          message: cleanText(data.message),
          audienceRole: cleanText(data.audienceRole) || "admin",
          customerId: cleanText(data.customerId),
          customerName: cleanText(data.customerName),
          relatedId: cleanText(data.relatedId),
          ...(ownership ? { centerId: ownership.centerId, subCenterId: ownership.subCenterId || "" } : {}),
          status: "unread",
          createdByUid: actor.uid,
          createdByRole: actor.role,
          createdAt: FieldValue.serverTimestamp(),
          submittedAt: new Date().toISOString(),
        };
        transaction.create(notificationRef, record);
        const audit = auditRecord("create_notification", notificationId, actor, "Notification created.", "notification");
        transaction.set(audit.ref, audit.data);
        return { notificationId, idempotent: false };
      });
    }
    if (action === "read") {
      const notificationId = requiredText(data.notificationId, "Notification ID");
      return db.runTransaction(async (transaction) => {
        const ref = db.doc(`notifications/${notificationId}`);
        const snap = await transaction.get(ref);
        if (!snap.exists) throw new HttpsError("not-found", "Notification not found.");
        const notification = snap.data() || {};
        if (actor.role !== "admin") {
          if (cleanText(notification.audienceUid) !== actor.uid) {
            throw new HttpsError("permission-denied", "You may update only your own notifications.");
          }
          assertActorOwnsCenter(actor, notification, "Notification");
        }
        transaction.update(ref, { status: "read", readAt: FieldValue.serverTimestamp(), readByUid: actor.uid });
        return { notificationId, updated: true };
      });
    }
    if (actor.role !== "admin" && actor.centerIds.length === 0) {
      return { updated: 0 };
    }
    return db.runTransaction(async (transaction) => {
      const source = actor.role === "admin"
        ? db.collection("notifications")
        : db.collection("notifications")
          .where("audienceUid", "==", actor.uid)
          .where("centerId", "in", actor.centerIds);
      const snapshot = await transaction.get(source);
      snapshot.docs.forEach((item) => transaction.update(item.ref, { status: "read", readAt: FieldValue.serverTimestamp(), readByUid: actor.uid }));
      return { updated: snapshot.size };
    });
  }

  if (operation === "customerCreate") {
    const actor = await requireStaff(request);
    const requestedId = requiredText(data.customerId, "Customer ID");
    const customerRef = db.doc(`customers/${requestedId}`);
    const source = data.record && typeof data.record === "object" ? data.record : {};
    const {
      approvalStatus: _ignoredApprovalStatus,
      amountStatus: _ignoredAmountStatus,
      loanStatus: _ignoredLoanStatus,
      applicationId: _ignoredApplicationId,
      loanId: _ignoredLoanId,
      loanAmount: _ignoredLoanAmount,
      totalPayable: _ignoredTotalPayable,
      amountPaid: _ignoredAmountPaid,
      loanHistory: _ignoredLoanHistory,
      ...safeSource
    } = source;
    const ownership = actor.role === "employee"
      ? assertActorOwnsCenter(actor, source, "Customer")
      : readCenterOwnership(source, { required: false });
    if (ownership && actor.role === "employee") {
      safeSource.centerId = ownership.centerId;
      safeSource.subCenterId = ownership.subCenterId || "";
    }
    return db.runTransaction(async (transaction) => {
      const existing = await transaction.get(customerRef);
      if (existing.exists) throw new HttpsError("already-exists", "Customer ID is already in use.");
      const customer = {
        ...safeSource,
        customerId: requestedId,
        approvalStatus: "pending",
        amountStatus: "open",
        loanStatus: cleanText(source.loanStatus) || "open",
        createdByUid: actor.uid,
        createdByEmployeeName: actor.name,
        customerSource: actor.role,
        createdAt: FieldValue.serverTimestamp(),
        submittedAt: cleanText(source.submittedAt) || new Date().toISOString(),
      };
      transaction.create(customerRef, customer);
      const displayName = cleanText(customer.customerName) || "Customer";
      const adminNotification = db.collection("notifications").doc();
      transaction.create(adminNotification, {
        notificationId: adminNotification.id,
        type: "approval_notification",
        title: "New customer submitted",
        message: `${displayName} (${requestedId}) was submitted for review.`,
        audienceRole: "admin",
        customerId: requestedId,
        customerName: displayName,
        relatedId: requestedId,
        ...(ownership ? { centerId: ownership.centerId, subCenterId: ownership.subCenterId || "" } : {}),
        status: "unread",
        createdByUid: actor.uid,
        createdByRole: actor.role,
        createdAt: FieldValue.serverTimestamp(),
        submittedAt: new Date().toISOString(),
      });
      if (actor.role === "employee") {
        const employeeNotification = db.collection("notifications").doc();
        transaction.create(employeeNotification, {
          notificationId: employeeNotification.id,
          type: "approval_notification",
          title: "Customer submitted",
          message: `${displayName} (${requestedId}) was submitted for admin approval.`,
          audienceRole: "employee",
          audienceUid: actor.uid,
          customerId: requestedId,
          customerName: displayName,
          relatedId: requestedId,
          ...(ownership ? { centerId: ownership.centerId, subCenterId: ownership.subCenterId || "" } : {}),
          status: "unread",
          createdByUid: actor.uid,
          createdByRole: actor.role,
          createdAt: FieldValue.serverTimestamp(),
          submittedAt: new Date().toISOString(),
        });
      }
      const audit = auditRecord("create_customer", requestedId, actor, `${displayName} record was created.`, "customer");
      transaction.set(audit.ref, audit.data);
      return { customerId: requestedId, notificationId: adminNotification.id };
    });
  }

  if (operation === "provisionEmployee") {
    const actor = await requireFinanceAdmin(request);
    const key = idempotencyKey(data.idempotencyKey);
    const email = cleanText(data.email).toLowerCase();
    const password = String(data.password || "");
    if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpsError("invalid-argument", "A valid employee email is required.");
    if (password.length < 6 || password.length > 128) throw new HttpsError("invalid-argument", "Password must be 6-128 characters.");
    const source = data.record && typeof data.record === "object" ? data.record : {};
    const fingerprint = requestFingerprint({ email, record: source });
    const operationRef = db.doc(`provisioningOperations/${key}`);
    const begin = await db.runTransaction(async (transaction) => {
      const current = await transaction.get(operationRef);
      if (current.exists) {
        const existing = current.data() || {};
        if (existing.requestFingerprint !== fingerprint) {
          throw new HttpsError("already-exists", "Idempotency key was already used for another request.");
        }
        if (existing.state === "complete") return { state: "complete", result: existing.result || {} };
        if (existing.state === "provisioning") return { state: "provisioning" };
        transaction.set(operationRef, {
          state: "provisioning",
          attempts: Number(existing.attempts || 0) + 1,
          retryAt: FieldValue.serverTimestamp(),
          lastActorUid: actor.uid,
          lastActorRole: actor.role,
          errorCode: FieldValue.delete(),
          errorMessage: FieldValue.delete(),
        }, { merge: true });
        return { state: "retry" };
      }
      transaction.create(operationRef, {
        operationId: key,
        operationType: "employee_provision",
        requestFingerprint: fingerprint,
        state: "provisioning",
        attempts: 1,
        actorUid: actor.uid,
        actorRole: actor.role,
        createdAt: FieldValue.serverTimestamp(),
      });
      return { state: "start" };
    });

    if (begin.state === "complete") return { ...begin.result, idempotent: true };
    if (begin.state === "provisioning") {
      throw new HttpsError("aborted", "This provisioning request is already in progress. Retry with the same idempotency key.");
    }

    let authUser;
    try {
      try {
        authUser = await adminAuth.getUserByEmail(email);
      } catch (error) {
        if (String(error?.code || "") !== "auth/user-not-found") throw error;
        authUser = await adminAuth.createUser({ email, password, displayName: cleanText(source.displayName) || undefined, disabled: false });
      }

      const profileRef = db.doc(`users/${authUser.uid}`);
      const result = await db.runTransaction(async (transaction) => {
        const [profileSnap, operationSnap] = await Promise.all([transaction.get(profileRef), transaction.get(operationRef)]);
        if (profileSnap.exists && String(profileSnap.data()?.role || "").toLowerCase() !== "employee") {
          throw new HttpsError("failed-precondition", "The existing Auth account is linked to a non-employee profile.");
        }
        const current = profileSnap.exists ? profileSnap.data() : {};
        const requestedEmployeeId = cleanText(source.employeeId);
        if (current.employeeId && requestedEmployeeId && current.employeeId !== requestedEmployeeId) {
          throw new HttpsError("already-exists", "The employee profile already has a different employee ID.");
        }
        const profile = {
          uid: authUser.uid,
          email,
          role: "employee",
          displayName: cleanText(source.displayName) || cleanText(current.displayName),
          secondName: cleanText(source.secondName),
          phone: cleanText(source.phone),
          address: cleanText(source.address),
          location: cleanText(source.location),
          joiningDate: cleanText(source.joiningDate),
          employeeStatus: cleanText(source.employeeStatus) || "active",
          employeeId: requestedEmployeeId || cleanText(current.employeeId),
          username: cleanText(source.username) || cleanText(current.username),
          assignedCenters: Array.isArray(source.assignedCenters) ? source.assignedCenters.map(cleanText).filter(Boolean) : (current.assignedCenters || []),
          provisionedByUid: actor.uid,
          updatedAt: FieldValue.serverTimestamp(),
          ...(profileSnap.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
        };
        transaction.set(profileRef, profile, { merge: true });
        const audit = auditRecord("provision_employee", authUser.uid, actor, "Employee Auth account and profile provisioned.", "user");
        transaction.set(audit.ref, audit.data);
        const output = { uid: authUser.uid, employeeId: profile.employeeId || "", email };
        if (!operationSnap.exists || operationSnap.data()?.state !== "complete") {
          transaction.set(operationRef, { state: "complete", authUid: authUser.uid, result: output, completedAt: FieldValue.serverTimestamp(), requiresReview: false }, { merge: true });
        }
        return output;
      });
      return { ...result, idempotent: false };
    } catch (error) {
      const safe = safeProvisioningError(error);
      await operationRef.set({ state: "provisioning_failed", failedAt: FieldValue.serverTimestamp(), requiresReview: true, authUid: authUser?.uid || "", errorCode: safe.code, errorMessage: safe.message }, { merge: true });
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", safe.message);
    }
  }

  if (operation === "employeePasswordMutation") {
    const actor = await requireFinanceAdmin(request);
    const key = idempotencyKey(data.idempotencyKey);
    const employeeId = requiredText(data.employeeId, "Employee ID");
    const password = String(data.password || "");
    if (password.length < 6 || password.length > 128) throw new HttpsError("invalid-argument", "Password must be 6-128 characters.");
    const operationRef = db.doc(`provisioningOperations/password-${key}`);
    const begin = await db.runTransaction(async (transaction) => {
      const current = await transaction.get(operationRef);
      if (current.exists && current.data()?.state === "complete") return { state: "complete", result: current.data()?.result || {} };
      if (current.exists && current.data()?.state === "provisioning") return { state: "provisioning" };
      transaction.set(operationRef, { operationId: `password-${key}`, operationType: "employee_password", state: "provisioning", actorUid: actor.uid, actorRole: actor.role, employeeId, attempts: Number(current.data()?.attempts || 0) + 1, createdAt: current.exists ? current.data()?.createdAt : FieldValue.serverTimestamp() }, { merge: true });
      return { state: "start" };
    });
    if (begin.state === "complete") return { ...begin.result, idempotent: true };
    if (begin.state === "provisioning") throw new HttpsError("aborted", "This password update is already in progress.");
    try {
      const profileRef = db.doc(`users/${employeeId}`);
      const profileSnap = await profileRef.get();
      if (!profileSnap.exists || String(profileSnap.data()?.role || "").toLowerCase() !== "employee") throw new HttpsError("not-found", "Employee profile not found.");
      await adminAuth.updateUser(employeeId, { password });
      const result = await db.runTransaction(async (transaction) => {
        const current = await transaction.get(profileRef);
        if (!current.exists) throw new HttpsError("not-found", "Employee profile not found.");
        const source = data.record && typeof data.record === "object" ? data.record : {};
        const {
          uid: _ignoredUid,
          role: _ignoredRole,
          password: _ignoredPassword,
          loginPassword: _ignoredLoginPassword,
          currentPassword: _ignoredCurrentPassword,
          createdAt: _ignoredCreatedAt,
          ...safeProfile
        } = source;
        transaction.set(profileRef, { ...safeProfile, passwordUpdatedAt: FieldValue.serverTimestamp(), passwordManagedBy: actor.uid, loginPassword: FieldValue.delete() }, { merge: true });
        const audit = auditRecord("change_employee_password", employeeId, actor, "Employee password updated by admin.", "user");
        transaction.set(audit.ref, audit.data);
        const output = { employeeId };
        transaction.set(operationRef, { state: "complete", result: output, completedAt: FieldValue.serverTimestamp(), requiresReview: false }, { merge: true });
        return output;
      });
      return { ...result, idempotent: false };
    } catch (error) {
      const safe = safeProvisioningError(error);
      await operationRef.set({ state: "provisioning_failed", failedAt: FieldValue.serverTimestamp(), requiresReview: true, errorCode: safe.code, errorMessage: safe.message }, { merge: true });
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", safe.message);
    }
  }

  if (operation === "employeeMutation") {
    const actor = await requireFinanceAdmin(request);
    const action = requiredText(data.action, "Employee action").toLowerCase();
    const employeeId = requiredText(data.employeeId, "Employee ID");
    const employeeRef = db.doc(`users/${employeeId}`);
    if (!["createprofile", "updateprofile", "updatestatus", "updatecenters", "assignsalary"].includes(action)) {
      throw new HttpsError("invalid-argument", "Unsupported employee action.");
    }
    return db.runTransaction(async (transaction) => {
      const currentSnap = await transaction.get(employeeRef);
      if (action === "createprofile") {
        if (currentSnap.exists) throw new HttpsError("already-exists", "Employee profile already exists.");
        const record = data.record && typeof data.record === "object" ? data.record : {};
        const { password: _ignoredPassword, loginPassword: _ignoredLoginPassword, currentPassword: _ignoredCurrentPassword, ...safeRecord } = record;
        transaction.create(employeeRef, {
          ...safeRecord,
          uid: employeeId,
          role: "employee",
          employeeStatus: cleanText(record.employeeStatus) || "active",
          createdAt: FieldValue.serverTimestamp(),
        });
      } else {
        if (!currentSnap.exists) throw new HttpsError("not-found", "Employee profile not found.");
        const record = data.record && typeof data.record === "object" ? data.record : {};
        const {
          uid: _ignoredUid,
          role: _ignoredRole,
          createdAt: _ignoredCreatedAt,
          createdByUid: _ignoredCreatedByUid,
          password: _ignoredPassword,
          loginPassword: _ignoredLoginPassword,
          currentPassword: _ignoredCurrentPassword,
          ...safeRecord
        } = record;
        transaction.set(employeeRef, { ...safeRecord, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        if (action === "updatecenters") {
          const centers = Array.isArray(safeRecord.assignedCenters)
            ? safeRecord.assignedCenters.map((value) => cleanText(value)).filter(Boolean)
            : [];
          const canonicalCenterIds = Array.isArray(safeRecord.assignedCenterIds)
            ? [...new Set(safeRecord.assignedCenterIds.map((value) => normalizeCenterId(value, "Assigned center ID")))]
            : undefined;
          const canonicalSubCenterIds = Array.isArray(safeRecord.assignedSubCenterIds)
            ? [...new Set(safeRecord.assignedSubCenterIds.map((value) => normalizeCenterId(value, "Assigned subcenter ID")))]
            : undefined;
          transaction.set(db.doc(`employee_centers/${employeeId}`), {
            employeeDocId: employeeId,
            employeeId: cleanText(currentSnap.data()?.employeeId),
            username: cleanText(currentSnap.data()?.username),
            centers,
            ...(canonicalCenterIds ? { centerIds: canonicalCenterIds } : {}),
            ...(canonicalSubCenterIds ? { subCenterIds: canonicalSubCenterIds } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
        }
      }
      const audit = auditRecord(`${action}_employee`, employeeId, actor, `Employee ${action} completed.`, "user");
      transaction.set(audit.ref, audit.data);
      return { employeeId, action };
    });
  }

  if (operation === "profileMutation") {
    const actor = await requireStaff(request);
    const userId = requiredText(data.userId, "User ID");
    if (actor.uid !== userId && actor.role !== "admin") {
      throw new HttpsError("permission-denied", "You may update only your own profile.");
    }
    const source = data.record && typeof data.record === "object" ? data.record : {};
    const allowed = {};
    ["displayName", "phone", "location", "photoURL"].forEach((key) => {
      if (source[key] !== undefined) allowed[key] = cleanText(source[key]);
    });
    if (!Object.keys(allowed).length) throw new HttpsError("invalid-argument", "No profile fields were supplied.");
    return db.runTransaction(async (transaction) => {
      const userRef = db.doc(`users/${userId}`);
      const current = await transaction.get(userRef);
      if (!current.exists) throw new HttpsError("not-found", "User profile not found.");
      transaction.update(userRef, { ...allowed, updatedAt: FieldValue.serverTimestamp() });
      const audit = auditRecord("update_profile", userId, actor, "User profile updated.", "user");
      transaction.set(audit.ref, audit.data);
      return { userId, updated: true };
    });
  }

  if (operation === "loanApplicationMutation") {
    const actor = await requireFinanceAdmin(request);
    const action = requiredText(data.action || "upsert", "Loan application action").toLowerCase();
    if (!["create", "update", "upsert"].includes(action)) {
      throw new HttpsError("invalid-argument", "Unsupported loan application action.");
    }
    const source = data.record && typeof data.record === "object" ? data.record : {};
    const customerId = requiredText(source.customerId, "Customer ID");
    const requestedApplicationId = cleanText(data.applicationId || source.applicationId);
    const loanAmount = money(source.loanAmount);
    const loanWeeks = Math.round(Number(source.loanWeeks || 0));
    if (loanAmount <= 0 || loanWeeks <= 0) {
      throw new HttpsError("invalid-argument", "Loan amount and tenure must be greater than zero.");
    }
    const {
      applicationId: _ignoredApplicationId,
      approvalStatus: _ignoredApprovalStatus,
      loanApprovedAt: _ignoredLoanApprovedAt,
      amountStatus: _ignoredAmountStatus,
      createdAt: _ignoredCreatedAt,
      updatedAt: _ignoredUpdatedAt,
      loanHistory: _ignoredLoanHistory,
      ...safeSource
    } = source;
    const initialNextNumber = requestedApplicationId
      ? 1
      : nextLoanNumberFromIds(
          (await Promise.all([
            db.collection("loanApplications").get(),
            db.collection("customers").get(),
            db.collection("loanRequests").get(),
          ])).flatMap((snapshot) => snapshot.docs.map((docSnap) => docSnap.data().applicationId || docSnap.data().loanId || docSnap.id))
        );
    return db.runTransaction(async (transaction) => {
      const customerRef = db.doc(`customers/${customerId}`);
      const customerSnap = await transaction.get(customerRef);
      const customer = customerSnap.exists ? customerSnap.data() || {} : null;
      const customerApplications = await transaction.get(db.collection("loanApplications").where("customerId", "==", customerId));
      let existingApplicationSnap = null;
      if (requestedApplicationId) {
        existingApplicationSnap = await transaction.get(db.doc(`loanApplications/${requestedApplicationId}`));
        if (existingApplicationSnap.exists && cleanText(existingApplicationSnap.data()?.customerId) !== customerId) {
          throw new HttpsError("permission-denied", "The loan application does not belong to this customer.");
        }
      }
      if (existingApplicationSnap?.exists && String(existingApplicationSnap.data()?.approvalStatus || "pending").toLowerCase() !== "pending") {
        throw new HttpsError("failed-precondition", "Approved or rejected loan applications cannot be edited.");
      }
      if (!customer && action === "update") throw new HttpsError("not-found", "Customer not found.");
      if (!existingApplicationSnap?.exists && customer) {
        const currentLoanId = cleanText(customer.applicationId || customer.loanId);
        if (currentLoanId && !["completed", "rejected"].includes(String(customer.loanStatus || "").toLowerCase())) {
          throw new HttpsError("failed-precondition", "This customer already has an active loan.");
        }
        const pendingOther = customerApplications.docs.some((item) =>
          String(item.data()?.approvalStatus || "").toLowerCase() === "pending"
          && cleanText(item.data()?.applicationId || item.id) !== requestedApplicationId
        );
        if (pendingOther) throw new HttpsError("failed-precondition", "A pending loan application already exists for this customer.");
      }

      let applicationId = requestedApplicationId;
      if (!existingApplicationSnap?.exists) {
        const counterRef = db.doc("loanIdSequence/current");
        const counter = await transaction.get(counterRef);
        const storedNext = Number(counter.data()?.nextNumber || 0);
        const nextNumber = Math.max(storedNext || 1, initialNextNumber);
        if (!Number.isSafeInteger(nextNumber) || nextNumber < 1) {
          throw new HttpsError("failed-precondition", "Loan ID sequence is invalid.");
        }
        applicationId = `RFS${String(nextNumber).padStart(4, "0")}`;
        transaction.set(counterRef, { nextNumber: nextNumber + 1, updatedAt: FieldValue.serverTimestamp(), reservedBy: actor.uid }, { merge: true });
      }
      const existingApplication = existingApplicationSnap?.exists ? existingApplicationSnap.data() || {} : {};
      const submittedAt = cleanText(existingApplication.submittedAt) || cleanText(source.submittedAt) || new Date().toISOString();
      const application = {
        ...safeSource,
        customerId,
        applicationId,
        loanAmount,
        loanWeeks,
        approvalStatus: "pending",
        amountStatus: "open",
        loanStatus: cleanText(existingApplication.loanStatus) || "active",
        loanApprovedAt: null,
        createdAt: existingApplication.createdAt || FieldValue.serverTimestamp(),
        submittedAt,
        updatedAt: FieldValue.serverTimestamp(),
      };
      const applicationRef = db.doc(`loanApplications/${applicationId}`);
      transaction.set(applicationRef, application, { merge: false });

      if (!customer) {
        transaction.create(customerRef, {
          ...safeSource,
          customerId,
          applicationId,
          loanId: applicationId,
          loanAmount,
          loanWeeks,
          approvalStatus: "pending",
          amountStatus: "open",
          loanStatus: "active",
          loanApprovedAt: null,
          createdByUid: actor.uid,
          createdByEmployeeName: actor.name,
          customerSource: actor.role,
          createdAt: FieldValue.serverTimestamp(),
          submittedAt,
        });
      } else {
        const currentLoanId = cleanText(customer.applicationId || customer.loanId);
        // Repeat applications must not overwrite the currently approved loan
        // projection; the new application remains isolated until disbursement.
        if (!currentLoanId || currentLoanId === applicationId) {
          transaction.set(customerRef, {
            ...safeSource,
            customerId,
            applicationId,
            loanId: applicationId,
            loanAmount,
            loanWeeks,
            approvalStatus: customer.approvalStatus || "approved",
            amountStatus: customer.amountStatus || "open",
            loanStatus: "active",
            loanApprovedAt: customer.loanApprovedAt || null,
            updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
        }
      }
      const audit = auditRecord(existingApplicationSnap?.exists ? "update_loan" : "create_loan", applicationId, actor, `Loan ${applicationId} was ${existingApplicationSnap?.exists ? "updated" : "created"}.`, "loan");
      transaction.set(audit.ref, audit.data);
      return {
        customerId,
        applicationId,
        submittedAt,
        loanAmount,
        loanWeeks,
        idempotent: Boolean(existingApplicationSnap?.exists && JSON.stringify(existingApplication) === JSON.stringify(application)),
        created: !existingApplicationSnap?.exists,
      };
    });
  }

  if (operation === "loanRequestMutation") {
    const actor = await requireStaff(request);
    const action = requiredText(data.action, "Loan request action").toLowerCase();
    const requestId = requiredText(data.requestId, "Loan request ID");
    const requestRef = db.doc(`loanRequests/${requestId}`);
    return db.runTransaction(async (transaction) => {
      if (action === "create") {
        const existing = await transaction.get(requestRef);
        if (existing.exists) return { requestId, idempotent: true };
        const record = data.record && typeof data.record === "object" ? data.record : {};
        const {
          status: _ignoredStatus,
          approvedAt: _ignoredApprovedAt,
          rejectedAt: _ignoredRejectedAt,
          loanId: _ignoredLoanId,
          applicationId: _ignoredApplicationId,
          createdAt: _ignoredCreatedAt,
          ...safeRecord
        } = record;
        const customerId = cleanText(safeRecord.customerId);
        const loanAmount = Number(safeRecord.loanAmount || 0);
        const loanWeeks = Number(safeRecord.loanWeeks || 0);
        if (!customerId || loanAmount <= 0 || loanWeeks <= 0) {
          throw new HttpsError("invalid-argument", "Customer, loan amount and tenure are required.");
        }
        if (cleanText(safeRecord.requestedByUid) && actor.role === "employee" && cleanText(safeRecord.requestedByUid) !== actor.uid) {
          throw new HttpsError("permission-denied", "The request actor does not match the signed-in employee.");
        }
        const customerSnap = await transaction.get(db.doc(`customers/${customerId}`));
        if (!customerSnap.exists) throw new HttpsError("not-found", "Customer not found.");
        const customer = customerSnap.data() || {};
        if (cleanText(customer.approvalStatus).toLowerCase() !== "approved") {
          throw new HttpsError("failed-precondition", "Customer approval is required before a loan request.");
        }
        if (actor.role === "employee") {
          const customerOwnership = assertActorOwnsCenter(actor, customer, "Customer");
          const requestOwnership = assertMatchingOwnership(customerOwnership, safeRecord, "Customer and loan request");
          safeRecord.centerId = requestOwnership.centerId;
          safeRecord.subCenterId = requestOwnership.subCenterId || "";
        }
        const notificationOwnership = readCenterOwnership(safeRecord, { required: false });
        transaction.create(requestRef, {
          ...safeRecord,
          requestId,
          customerId,
          loanAmount,
          loanWeeks,
          status: "pending",
          requestedByUid: actor.role === "employee" ? actor.uid : cleanText(safeRecord.requestedByUid),
          createdAt: FieldValue.serverTimestamp(),
          submittedAt: cleanText(safeRecord.submittedAt) || new Date().toISOString(),
        });
        const customerName = cleanText(safeRecord.customerName) || "Customer";
        const principal = Number(safeRecord.loanAmount || 0);
        const adminNotification = db.doc(`notifications/loan-request-${requestId}-admin`);
        transaction.set(adminNotification, {
          notificationId: adminNotification.id,
          type: "approval_notification",
          title: "New loan request",
          message: `${customerName} loan request submitted for admin approval.`,
          audienceRole: "admin",
          customerId: cleanText(safeRecord.customerId),
          customerName,
          relatedId: requestId,
          ...(notificationOwnership ? { centerId: notificationOwnership.centerId, subCenterId: notificationOwnership.subCenterId || "" } : {}),
          status: "unread",
          createdByUid: actor.uid,
          createdByRole: actor.role,
          createdAt: FieldValue.serverTimestamp(),
          submittedAt: new Date().toISOString(),
          principal,
        }, { merge: true });
        if (cleanText(safeRecord.requestedByUid)) {
          const employeeNotification = db.doc(`notifications/loan-request-${requestId}-employee`);
          transaction.set(employeeNotification, {
            notificationId: employeeNotification.id,
            type: "approval_notification",
            title: "Loan request sent",
            message: `${customerName} loan request was sent for admin approval.`,
            audienceRole: "employee",
            audienceUid: cleanText(safeRecord.requestedByUid),
            customerId: cleanText(safeRecord.customerId),
            customerName,
            relatedId: requestId,
            ...(notificationOwnership ? { centerId: notificationOwnership.centerId, subCenterId: notificationOwnership.subCenterId || "" } : {}),
            status: "unread",
            createdByUid: actor.uid,
            createdByRole: actor.role,
            createdAt: FieldValue.serverTimestamp(),
            submittedAt: new Date().toISOString(),
            principal,
          }, { merge: true });
        }
        const audit = auditRecord("create_loan_request", requestId, actor, "Loan request submitted.", "loan_request");
        transaction.set(audit.ref, audit.data);
        return { requestId, idempotent: false };
      }
      if (action === "approve") {
        if (actor.role !== "admin") throw new HttpsError("permission-denied", "Only administrators can approve loan requests.");
        const existing = await transaction.get(requestRef);
        if (!existing.exists) throw new HttpsError("not-found", "Loan request not found.");
        const requestData = existing.data() || {};
        if (String(requestData.status || "").toLowerCase() === "approved") {
          return { requestId, loanId: cleanText(requestData.loanId || requestData.applicationId), idempotent: true };
        }
        if (String(requestData.status || "").toLowerCase() !== "pending") {
          throw new HttpsError("failed-precondition", "Only pending loan requests can be approved.");
        }
        const customerId = requiredText(requestData.customerId, "Customer ID");
        const customerRef = db.doc(`customers/${customerId}`);
        const customerSnap = await transaction.get(customerRef);
        if (!customerSnap.exists) throw new HttpsError("not-found", "Customer not found.");
        const customer = customerSnap.data() || {};
        if (String(customer.approvalStatus || "").toLowerCase() !== "approved") {
          throw new HttpsError("failed-precondition", "Customer approval is required before disbursement.");
        }
        const currentLoanId = cleanText(customer.applicationId || customer.loanId);
        if (currentLoanId && !["completed", "rejected"].includes(String(customer.loanStatus || "").toLowerCase())) {
          throw new HttpsError("failed-precondition", "Customer has an active loan.");
        }
        const counterRef = db.doc("loanIdSequence/current");
        const counter = await transaction.get(counterRef);
        const storedNext = Number(counter.data()?.nextNumber || 0);
        const initialNextNumber = nextLoanNumberFromIds(
          (await Promise.all([
            db.collection("loanApplications").get(),
            db.collection("customers").get(),
            db.collection("loanRequests").get(),
          ])).flatMap((snapshot) => snapshot.docs.map((docSnap) => docSnap.data().applicationId || docSnap.data().loanId || docSnap.id))
        );
        const nextNumber = Math.max(storedNext || 1, initialNextNumber);
        if (!Number.isSafeInteger(nextNumber) || nextNumber < 1) throw new HttpsError("failed-precondition", "Loan ID sequence is invalid.");
        const loanId = `RFS${String(nextNumber).padStart(4, "0")}`;
        const approvedAt = new Date().toISOString();
        const principal = money(requestData.loanAmount);
        const loanWeeks = Math.round(Number(requestData.loanWeeks || 0));
        if (principal <= 0 || loanWeeks <= 0) throw new HttpsError("invalid-argument", "Loan amount and tenure must be greater than zero.");
        const emiAmount = Number(customer.loanPresetEmiAmount || customer.emiAmount || 0);
        const totalPayable = emiAmount > 0 ? emiAmount * loanWeeks : Number(customer.totalPayable || principal);
        const application = {
          ...customer,
          customerId,
          applicationId: loanId,
          loanId,
          loanAmount: principal,
          loanWeeks,
          collectionFrequency: cleanText(requestData.collectionFrequency) || "Weekly",
          remarks: cleanText(requestData.remarks),
          employeeId: cleanText(requestData.employeeId),
          employeeName: cleanText(requestData.employeeName),
          approvalStatus: "approved",
          amountStatus: "open",
          loanStatus: "active",
          loanApprovedAt: approvedAt,
          emiAmount,
          weeklyDue: emiAmount,
          totalPayable,
          submittedAt: cleanText(requestData.submittedAt) || approvedAt,
          createdAt: FieldValue.serverTimestamp(),
        };
        const appRef = db.doc(`loanApplications/${loanId}`);
        const ledgerId = `loan-disb-${loanId}`;
        const ledgerRecord = walletLedgerRecord({
          id: ledgerId,
          type: "loan_disbursement",
          amount: principal,
          debit: principal,
          actor,
          referenceId: loanId,
          extra: { applicationId: loanId, loanId, customerId, customerName: cleanText(customer.customerName) || customerId, personName: cleanText(customer.customerName) || customerId, description: `Loan disbursement - ${cleanText(customer.customerName) || customerId}` },
        });
        const walletResult = await applyWalletEntry(transaction, { ledgerId, record: ledgerRecord, actor, allowExisting: false });
        transaction.set(counterRef, { nextNumber: nextNumber + 1, updatedAt: FieldValue.serverTimestamp(), reservedBy: actor.uid }, { merge: true });
        transaction.create(appRef, application);
        const historyEntry = {
          applicationId: loanId,
          loanAmount: principal,
          loanWeeks,
          collectionFrequency: application.collectionFrequency,
          remarks: application.remarks,
          employeeId: application.employeeId,
          employeeName: application.employeeName,
          requestedAt: application.submittedAt,
          approvedAt,
          source: "employee_request",
          requestId,
        };
        transaction.set(customerRef, {
          applicationId: loanId,
          loanId,
          loanAmount: principal,
          loanWeeks,
          collectionFrequency: application.collectionFrequency,
          approvalStatus: "approved",
          amountStatus: "open",
          loanStatus: "active",
          loanApprovedAt: approvedAt,
          loanHistory: FieldValue.arrayUnion(historyEntry),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        transaction.update(requestRef, { status: "approved", approvedAt, loanId, applicationId: loanId });
        const notification = db.doc(`notifications/loan-request-${requestId}-approved`);
        transaction.set(notification, {
          notificationId: notification.id,
          type: "approval_notification",
          title: "Loan request approved",
          message: `${cleanText(requestData.customerName) || "Customer"} loan request was approved. Loan ID: ${loanId}.`,
          audienceRole: "employee",
          audienceUid: cleanText(requestData.requestedByUid),
          customerId,
          customerName: cleanText(requestData.customerName),
          relatedId: requestId,
          status: "unread",
          createdByUid: actor.uid,
          createdByRole: actor.role,
          createdAt: FieldValue.serverTimestamp(),
          submittedAt: new Date().toISOString(),
        }, { merge: true });
        const audit = auditRecord("approve_loan_request", requestId, actor, `Loan request approved (${loanId}).`, "loan_request");
        transaction.set(audit.ref, audit.data);
        const loanAudit = auditRecord("approve_loan", loanId, actor, `Loan ${loanId} approved and disbursed.`, "loan");
        transaction.set(loanAudit.ref, loanAudit.data);
        return { requestId, loanId, approvedAt, ...walletResult, idempotent: false };
      }
      if (action !== "reject") throw new HttpsError("invalid-argument", "Only create, approve and reject are supported by this operation.");
      if (actor.role !== "admin") throw new HttpsError("permission-denied", "Only administrators can reject loan requests.");
      const existing = await transaction.get(requestRef);
      if (!existing.exists) throw new HttpsError("not-found", "Loan request not found.");
      if (String(existing.data()?.status || "").toLowerCase() !== "pending") throw new HttpsError("failed-precondition", "Only pending loan requests can be rejected.");
      const rejectedAt = new Date().toISOString();
      const requestData = existing.data() || {};
      transaction.update(requestRef, { status: "rejected", rejectedAt, ...(cleanText(data.rejectionNote) ? { rejectionNote: cleanText(data.rejectionNote) } : {}) });
      const rejectionNotification = db.doc(`notifications/loan-request-${requestId}-rejected`);
      transaction.set(rejectionNotification, {
        notificationId: rejectionNotification.id,
        type: "approval_notification",
        title: "Loan request rejected",
        message: `${cleanText(requestData.customerName) || "Customer"} loan request was rejected.`,
        audienceRole: "employee",
        audienceUid: cleanText(requestData.requestedByUid),
        customerId: cleanText(requestData.customerId),
        customerName: cleanText(requestData.customerName),
        relatedId: requestId,
        status: "unread",
        createdByUid: actor.uid,
        createdByRole: actor.role,
        createdAt: FieldValue.serverTimestamp(),
        submittedAt: new Date().toISOString(),
      }, { merge: true });
      const audit = auditRecord("reject_loan_request", requestId, actor, "Loan request rejected.", "loan_request");
      transaction.set(audit.ref, audit.data);
      return { requestId, rejectedAt };
    });
  }

  if (operation === "recordAudit") {
    const actor = await requireStaff(request);
    const action = requiredText(data.action, "Audit action");
    const entityId = requiredText(data.entityId, "Audit entity ID");
    const audit = auditRecord(action, entityId, actor, cleanText(data.message), cleanText(data.entityType) || "application");
    await audit.ref.set(audit.data);
    return { auditId: audit.ref.id };
  }

  const actor = operation === "submitCollection" ? await requireStaff(request) : await requireFinanceAdmin(request);

  if (operation === "reserveLoanId") {
    const testNamespace = cleanText(data.testNamespace);
    if (testNamespace && !process.env.FUNCTIONS_EMULATOR) {
      throw new HttpsError("permission-denied", "Test namespaces are emulator-only.");
    }
    if (testNamespace && !/^SECURITY-[A-Z0-9-]{8,80}$/.test(testNamespace)) {
      throw new HttpsError("invalid-argument", "Invalid test namespace.");
    }
    const counterRef = testNamespace
      ? db.doc(`loanIdSequenceTests/${testNamespace}`)
      : db.doc("loanIdSequence/current");
    const initialNextNumber = testNamespace
      ? 1
      : nextLoanNumberFromIds(
          (await Promise.all([
            db.collection("loanApplications").get(),
            db.collection("customers").get(),
            db.collection("loanRequests").get(),
          ])).flatMap((snapshot) => snapshot.docs.map((docSnap) => docSnap.data().applicationId || docSnap.data().loanId || docSnap.id))
        );
    return db.runTransaction(async (transaction) => {
      const counter = await transaction.get(counterRef);
      const storedNextNumber = Number(counter.data()?.nextNumber || 0);
      // A pre-existing counter may lag behind legacy RFS#### documents. Never
      // reuse an identifier: advance from the larger authoritative candidate.
      const nextNumber = Math.max(storedNextNumber || 1, initialNextNumber);
      if (!Number.isSafeInteger(nextNumber) || nextNumber < 1) {
        throw new HttpsError("failed-precondition", "Loan ID sequence is invalid.");
      }
      const applicationId = `RFS${String(nextNumber).padStart(4, "0")}`;
      transaction.set(counterRef, { nextNumber: nextNumber + 1, updatedAt: FieldValue.serverTimestamp(), reservedBy: actor.uid }, { merge: true });
      const audit = auditRecord("reserve_loan_id", applicationId, actor, `Loan ID ${applicationId} reserved.`, "loan");
      transaction.set(audit.ref, audit.data);
      return { applicationId };
    });
  }

  if (operation === "customerMutation") {
    const action = requiredText(data.action, "Customer action").toLowerCase();
    if (!["rename", "delete", "restore", "archive", "close", "reschedule"].includes(action)) {
      throw new HttpsError("invalid-argument", "Unsupported customer action.");
    }

    const customerIdPattern = /^[A-Za-z0-9_-]{3,80}$/;
    const normalizeCustomerId = (value, label) => {
      const id = requiredText(value, label);
      if (!customerIdPattern.test(id)) throw new HttpsError("invalid-argument", `${label} is invalid.`);
      return id;
    };
    const oldId = normalizeCustomerId(data.customerId, "Customer ID");
    const customerRef = db.doc(`customers/${oldId}`);

    if (action === "rename") {
      const newId = normalizeCustomerId(data.newCustomerId, "New customer ID");
      if (oldId === newId) return { customerId: newId, idempotent: true };
      const newRef = db.doc(`customers/${newId}`);
      return db.runTransaction(async (transaction) => {
        const loanDisbRef = db.doc(`${WALLET_LEDGER_COLLECTION}/loan-disb-${oldId}`);
        const newLoanDisbRef = db.doc(`${WALLET_LEDGER_COLLECTION}/loan-disb-${newId}`);
        const [oldSnap, newSnap, appsSnap, amountsSnap, walletSnap, notificationsSnap, loanDisbSnap, existingNewDisb] = await Promise.all([
          transaction.get(customerRef),
          transaction.get(newRef),
          transaction.get(db.collection("loanApplications").where("customerId", "==", oldId)),
          transaction.get(db.collection("customerAmounts").where("customerId", "==", oldId)),
          transaction.get(db.collection(WALLET_LEDGER_COLLECTION).where("customerId", "==", oldId)),
          transaction.get(db.collection("notifications").where("customerId", "==", oldId)),
          transaction.get(loanDisbRef),
          transaction.get(newLoanDisbRef),
        ]);
        if (!oldSnap.exists) throw new HttpsError("not-found", "Customer record not found.");
        if (newSnap.exists) throw new HttpsError("already-exists", "The new customer ID is already in use.");
        const writeCount = 2 + appsSnap.size + amountsSnap.size + walletSnap.size + notificationsSnap.size + (loanDisbSnap.exists ? 2 : 0);
        if (writeCount > 450) throw new HttpsError("resource-exhausted", "Customer has too many linked records to rename safely.");

        transaction.set(newRef, { ...oldSnap.data(), customerId: newId, updatedAt: FieldValue.serverTimestamp() });
        transaction.delete(customerRef);
        appsSnap.docs.forEach((item) => transaction.update(item.ref, { customerId: newId }));
        amountsSnap.docs.forEach((item) => transaction.update(item.ref, { customerId: newId }));
        notificationsSnap.docs.forEach((item) => transaction.update(item.ref, { customerId: newId }));
        walletSnap.docs.forEach((item) => transaction.update(item.ref, { customerId: newId }));
        if (loanDisbSnap.exists && !walletSnap.docs.some((item) => item.ref.path === loanDisbRef.path)) {
          if (existingNewDisb.exists) throw new HttpsError("already-exists", "The renamed disbursement already exists.");
          transaction.set(newLoanDisbRef, { ...loanDisbSnap.data(), customerId: newId, transactionId: newLoanDisbRef.id });
          transaction.delete(loanDisbRef);
        }
        const audit = auditRecord("rename_customer_id", newId, actor, `Customer ID changed from ${oldId} to ${newId}.`, "customer");
        transaction.set(audit.ref, audit.data);
        return { customerId: newId, previousCustomerId: oldId, idempotent: false };
      });
    }

    if (action === "archive" || action === "close" || action === "reschedule") {
      return db.runTransaction(async (transaction) => {
        const customerSnap = await transaction.get(customerRef);
        if (!customerSnap.exists) throw new HttpsError("not-found", "Customer not found.");
        const customer = customerSnap.data();
        const appsSnap = await transaction.get(db.collection("loanApplications").where("customerId", "==", oldId));
        const currentLoanId = cleanText(customer.applicationId);
        const selectedApps = action === "close" && currentLoanId
          ? appsSnap.docs.filter((item) => cleanText(item.data()?.applicationId || item.id) === currentLoanId)
          : appsSnap.docs;
        const now = new Date().toISOString();
        const patch = action === "archive"
          ? { isArchived: Boolean(data.isArchived), archivedAt: data.isArchived ? now : null }
          : action === "close"
          ? { loanStatus: "closed", closedAt: now }
          : {
              dueDate: cleanText(data.dueDate),
              collectionFrequency: cleanText(data.collectionFrequency) || "Weekly",
              loanStatus: "rescheduled",
              rescheduledAt: now,
              rescheduleReason: cleanText(data.rescheduleReason),
              closedAt: null,
            };
        transaction.set(customerRef, patch, { merge: true });
        selectedApps.forEach((item) => transaction.set(item.ref, patch, { merge: true }));
        const audit = auditRecord(`${action}_customer_loan`, oldId, actor, `Customer ${action} operation completed.`, "customer");
        transaction.set(audit.ref, audit.data);
        return { customerId: oldId, ...patch };
      });
    }

    return db.runTransaction(async (transaction) => {
      const customerSnap = await transaction.get(customerRef);
      if (!customerSnap.exists) throw new HttpsError("not-found", "Customer not found.");
      const customer = customerSnap.data();
      const appsSnap = await transaction.get(db.collection("loanApplications").where("customerId", "==", oldId));
      const amountsSnap = await transaction.get(db.collection("customerAmounts").where("customerId", "==", oldId));
      const walletSnap = await transaction.get(db.collection(WALLET_LEDGER_COLLECTION).where("customerId", "==", oldId));
      const notificationsSnap = await transaction.get(db.collection("notifications").where("customerId", "==", oldId));
      const archiveRef = db.doc(`deletedCustomers/${oldId}`);
      const archiveSnap = await transaction.get(archiveRef);
      const now = new Date().toISOString();
      const isRestore = action === "restore";
      if (isRestore && !customer.isDeleted && !customer.isArchived) {
        throw new HttpsError("failed-precondition", "Customer is not deleted.");
      }
      if (!isRestore && customer.isDeleted) {
        return { customerId: oldId, idempotent: true };
      }
      const patch = isRestore
        ? { isDeleted: false, deletedAt: null, deletedByUid: "", deletedByName: "", isArchived: false, archivedAt: null }
        : { isDeleted: true, deletedAt: now, deletedByUid: actor.uid, deletedByName: actor.name, isArchived: true, archivedAt: now };
      transaction.set(customerRef, patch, { merge: true });
      appsSnap.docs.forEach((item) => transaction.set(item.ref, patch, { merge: true }));
      amountsSnap.docs.forEach((item) => transaction.set(item.ref, patch, { merge: true }));
      walletSnap.docs.forEach((item) => transaction.set(item.ref, patch, { merge: true }));
      notificationsSnap.docs.forEach((item) => transaction.set(item.ref, patch, { merge: true }));
      if (isRestore) {
        if (archiveSnap.exists) transaction.delete(archiveRef);
      } else {
        transaction.set(archiveRef, { ...customer, customerId: oldId, ...patch, originalCollection: "customers" }, { merge: true });
      }
      const audit = auditRecord(`${action}_customer`, oldId, actor, `Customer ${isRestore ? "restored" : "archived"}.`, "customer");
      transaction.set(audit.ref, audit.data);
      return { customerId: oldId, [isRestore ? "restoredAt" : "deletedAt"]: isRestore ? now : now, idempotent: false };
    });
  }

  if (operation === "customerApproval") {
    const action = requiredText(data.action, "Customer approval action").toLowerCase();
    if (!["approve", "reject"].includes(action)) throw new HttpsError("invalid-argument", "Unsupported customer approval action.");
    const customerId = requiredText(data.customerId, "Customer ID");
    const note = cleanText(data.rejectionNote);
    if (note.length > 1000) throw new HttpsError("invalid-argument", "Rejection note is too long.");
    return db.runTransaction(async (transaction) => {
      const customerRef = db.doc(`customers/${customerId}`);
      const customerSnap = await transaction.get(customerRef);
      if (!customerSnap.exists) throw new HttpsError("not-found", "Customer not found.");
      const customer = customerSnap.data();
      if (String(customer.approvalStatus || "").toLowerCase() !== "pending") {
        throw new HttpsError("failed-precondition", "Only pending customers can be reviewed.");
      }
      const at = new Date().toISOString();
      const patch = action === "approve"
        ? { approvalStatus: "approved", customerApprovedAt: at }
        : { approvalStatus: "rejected", customerRejectedAt: at, isArchived: true, archivedAt: at, ...(note ? { customerRejectionNote: note } : {}) };
      transaction.update(customerRef, patch);
      const audit = auditRecord(`${action}_customer`, customerId, actor, `Customer ${action}d.`, "customer");
      transaction.set(audit.ref, audit.data);
      return action === "approve"
        ? { customerId, approvedAt: at }
        : { customerId, rejectedAt: at };
    });
  }

  if (operation === "initializeWalletState") {
    const openingBalance = money(data.openingBalance);
    if (openingBalance < 0) throw new HttpsError("invalid-argument", "Opening balance cannot be negative.");
    const reconciliationReference = requiredText(data.reconciliationReference, "Verified reconciliation reference");
    return db.runTransaction(async (transaction) => {
      const stateRef = db.doc(WALLET_STATE_PATH);
      const stateSnap = await transaction.get(stateRef);
      if (stateSnap.exists) throw new HttpsError("already-exists", "Wallet state is already initialized.");
      transaction.create(stateRef, {
        availableBalance: openingBalance,
        reconciliationReference,
        initializedAt: FieldValue.serverTimestamp(),
        initializedBy: actor.uid,
        updatedAt: FieldValue.serverTimestamp(),
      });
      const audit = auditRecord("initialize_wallet", stateRef.path, actor, "Authoritative wallet state initialized.", "wallet");
      transaction.set(audit.ref, audit.data);
      return { initialized: true, balance: openingBalance };
    });
  }

  if (operation === "approveLoan") {
    const applicationId = requiredText(data.applicationId, "Loan ID");
    return db.runTransaction(async (transaction) => {
      const appRef = db.doc(`loanApplications/${applicationId}`);
      const appSnap = await transaction.get(appRef);
      if (!appSnap.exists) throw new HttpsError("not-found", "Loan application not found.");
      const application = appSnap.data();
      const applicationStatus = String(application.approvalStatus || "pending").toLowerCase();
      if (applicationStatus !== "pending" && applicationStatus !== "approved") {
        throw new HttpsError("failed-precondition", "Only pending loan applications can be approved.");
      }
      if (String(application.approvalStatus || "").toLowerCase() === "rejected") {
        throw new HttpsError("failed-precondition", "Rejected loan applications cannot be disbursed.");
      }
      const principal = money(application.loanAmount);
      if (principal <= 0) throw new HttpsError("invalid-argument", "Loan principal must be greater than zero.");
      const customerId = requiredText(application.customerId, "Customer ID");
      const ledgerId = `loan-disb-${applicationId}`;
      const record = walletLedgerRecord({
        id: ledgerId,
        type: "loan_disbursement",
        amount: principal,
        debit: principal,
        actor,
        referenceId: applicationId,
        extra: { applicationId, loanId: applicationId, customerId, customerName: cleanText(application.customerName) || customerId, personName: cleanText(application.customerName) || customerId, description: `Loan disbursement — ${cleanText(application.customerName) || customerId}` },
      });
      const result = await applyWalletEntry(transaction, { ledgerId, record, actor, allowExisting: true });
      const approvedAt = application.loanApprovedAt || new Date().toISOString();
      transaction.set(appRef, { approvalStatus: "approved", loanStatus: application.loanStatus || "active", loanApprovedAt: approvedAt }, { merge: true });
      transaction.set(db.doc(`customers/${customerId}`), { ...application, applicationId, loanId: applicationId, approvalStatus: "approved", loanStatus: application.loanStatus || "active", loanApprovedAt: approvedAt }, { merge: true });
      if (!result.idempotent) {
        const audit = auditRecord("approve_loan", applicationId, actor, `Loan ${applicationId} approved and disbursed.`);
        transaction.set(audit.ref, audit.data);
      }
      return { applicationId, ...result, approvedAt };
    });
  }

  if (operation === "rejectLoanApplication") {
    const applicationId = requiredText(data.applicationId, "Loan ID");
    const rejectionNote = cleanText(data.rejectionNote);
    if (rejectionNote.length > 1000) throw new HttpsError("invalid-argument", "Rejection note is too long.");
    return db.runTransaction(async (transaction) => {
      const appRef = db.doc(`loanApplications/${applicationId}`);
      const appSnap = await transaction.get(appRef);
      if (!appSnap.exists) throw new HttpsError("not-found", "Loan application not found.");
      const application = appSnap.data();
      if (String(application.approvalStatus || "pending").toLowerCase() !== "pending") {
        throw new HttpsError("failed-precondition", "Only pending loan applications can be rejected.");
      }
      const rejectedAt = new Date().toISOString();
      transaction.update(appRef, {
        approvalStatus: "rejected",
        loanStatus: "rejected",
        rejectedAt,
        ...(rejectionNote ? { rejectionNote } : {}),
      });
      const audit = auditRecord("reject_loan_application", applicationId, actor, `Loan ${applicationId} rejected.`, "loan");
      transaction.set(audit.ref, audit.data);
      return { applicationId, rejectedAt };
    });
  }

  if (operation === "investorDeposit" || operation === "manualAdjustment") {
    const idempotencyKey = requiredText(data.idempotencyKey, "Idempotency key");
    if (!/^[A-Za-z0-9_-]{8,120}$/.test(idempotencyKey)) {
      throw new HttpsError("invalid-argument", "Idempotency key contains unsupported characters.");
    }
    const amount = money(data.amount);
    if (amount <= 0) throw new HttpsError("invalid-argument", "Amount must be greater than zero.");
    const isDeposit = operation === "investorDeposit";
    const isDebit = !isDeposit && String(data.adjustmentType || "").toLowerCase() === "debit";
    const ledgerId = isDeposit ? `invdep-${idempotencyKey}` : `manual-${idempotencyKey}`;
    const record = walletLedgerRecord({
      id: ledgerId,
      type: isDeposit ? "investor_deposit" : "manual_entry",
      amount,
      credit: isDebit ? 0 : amount,
      debit: isDebit ? amount : 0,
      actor,
      referenceId: cleanText(data.referenceId || data.referenceNumber || idempotencyKey),
      extra: isDeposit
        ? { investorName: cleanText(data.investorName) || "Investor", personName: cleanText(data.investorName) || "Investor", paymentMethod: cleanText(data.paymentMethod) || "Cash", referenceNumber: cleanText(data.referenceNumber), notes: cleanText(data.notes), description: `Investor deposit — ${cleanText(data.investorName) || "Investor"}` }
        : { description: cleanText(data.description), adjustmentType: isDebit ? "debit" : "credit" },
    });
    return db.runTransaction(async (transaction) => {
      const result = await applyWalletEntry(transaction, { ledgerId, record, actor, allowExisting: true });
      if (!result.idempotent) { const audit = auditRecord(operation, ledgerId, actor, `${operation} recorded.`); transaction.set(audit.ref, audit.data); }
      return result;
    });
  }

  if (operation === "updateInvestorDeposit") {
    const ledgerId = requiredText(data.transactionId, "Deposit ID");
    const amount = money(data.amount);
    if (amount <= 0) throw new HttpsError("invalid-argument", "Amount must be greater than zero.");
    const investorName = cleanText(data.investorName) || "Investor";
    const record = walletLedgerRecord({ id: ledgerId, type: "investor_deposit", amount, credit: amount, actor, referenceId: cleanText(data.referenceNumber), extra: { investorName, personName: investorName, paymentMethod: cleanText(data.paymentMethod) || "Cash", referenceNumber: cleanText(data.referenceNumber), notes: cleanText(data.notes), description: `Investor deposit — ${investorName}` } });
    return db.runTransaction(async (transaction) => {
      const result = await replaceWalletEntry(transaction, { ledgerId, record, actor });
      if (!result.idempotent) {
        const audit = auditRecord("update_investor_deposit", ledgerId, actor, "Investor deposit updated.", "wallet");
        transaction.set(audit.ref, audit.data);
      }
      return result;
    });
  }

  if (operation === "approveCollection") {
    const entryId = requiredText(data.entryId, "Collection entry ID");
    return db.runTransaction(async (transaction) => {
      const entryRef = db.doc(`customerAmounts/${entryId}`);
      const entrySnap = await transaction.get(entryRef);
      if (!entrySnap.exists) throw new HttpsError("not-found", "Collection entry not found.");
      const entry = entrySnap.data();
      const entryStatus = String(entry.approvalStatus || "").toLowerCase();
      if (entryStatus !== "pending" && entryStatus !== "approved") {
        throw new HttpsError("failed-precondition", "Only pending collection entries can be approved.");
      }
      const customerId = requiredText(entry.customerId, "Customer ID");
      const applicationId = requiredText(entry.applicationId || entry.loanId, "Loan ID");
      const applicationSnap = await transaction.get(db.doc(`loanApplications/${applicationId}`));
      if (!applicationSnap.exists || cleanText(applicationSnap.data()?.customerId) !== customerId || String(applicationSnap.data()?.approvalStatus || "").toLowerCase() !== "approved") {
        throw new HttpsError("failed-precondition", "Collection must reference an approved loan for this customer.");
      }
      if (entryStatus === "approved") {
        const [ledgerSnap, stateSnap] = await Promise.all([
          transaction.get(db.doc(`${WALLET_LEDGER_COLLECTION}/emi-${entryId}`)),
          transaction.get(db.doc(WALLET_STATE_PATH)),
        ]);
        if (!ledgerSnap.exists || !stateSnap.exists) {
          throw new HttpsError("failed-precondition", "Approved collection has no matching wallet record.");
        }
        return { entryId, ledgerId: `emi-${entryId}`, idempotent: true, balance: money(stateSnap.data()?.availableBalance || 0), approvedAt: entry.approvedAt || "" };
      }
      const amount = money(entry.amount);
      if (amount <= 0) throw new HttpsError("invalid-argument", "Collection amount must be greater than zero.");
      const ledgerId = `emi-${entryId}`;
      const record = walletLedgerRecord({ id: ledgerId, type: "emi_collection", amount, credit: amount, actor, referenceId: entryId, extra: { entryId, customerId: cleanText(entry.customerId), customerName: cleanText(entry.customerName), personName: cleanText(entry.customerName) || cleanText(entry.customerId), description: `EMI collection — ${cleanText(entry.customerName) || cleanText(entry.customerId)}` } });
      // Persist the server-validated relationship on the ledger record.
      record.customerId = customerId;
      record.applicationId = applicationId;
      record.loanId = applicationId;
      const result = await applyWalletEntry(transaction, { ledgerId, record, actor, allowExisting: true });
      const approvedAt = entry.approvedAt || new Date().toISOString();
      transaction.set(entryRef, { approvalStatus: "approved", approvedAt, applicationId }, { merge: true });
      transaction.set(db.doc(`customers/${customerId}`), { amountStatus: "approved", latestAmountEntryId: entryId, latestAmount: amount, latestAmountApprovedAt: approvedAt }, { merge: true });
      if (!result.idempotent) {
        const audit = auditRecord("approve_collection", entryId, actor, `Collection ${entryId} approved.`, "collection");
        transaction.set(audit.ref, audit.data);
      }
      return { entryId, ...result, approvedAt };
    });
  }

  if (operation === "submitCollection") {
    const staff = await requireStaff(request);
    const entryId = requiredText(data.entryId, "Collection entry ID");
    const customerId = requiredText(data.customerId, "Customer ID");
    const applicationId = requiredText(data.applicationId, "Loan ID");
    const amount = money(data.amount);
    if (amount <= 0) throw new HttpsError("invalid-argument", "Collection amount must be greater than zero.");
    return db.runTransaction(async (transaction) => {
      const entryRef = db.doc(`customerAmounts/${entryId}`);
      const applicationRef = db.doc(`loanApplications/${applicationId}`);
      const [existing, application] = await Promise.all([transaction.get(entryRef), transaction.get(applicationRef)]);
      if (existing.exists) throw new HttpsError("already-exists", "Collection entry already exists.");
      if (!application.exists || cleanText(application.data()?.customerId) !== customerId || String(application.data()?.approvalStatus || "").toLowerCase() !== "approved") {
        throw new HttpsError("failed-precondition", "Collection must reference an approved loan for this customer.");
      }
      const applicationData = application.data() || {};
      const ownership = assertActorOwnsCenter(staff, applicationData, "Loan");
      transaction.create(entryRef, {
        entryId, customerId, applicationId, customerName: cleanText(application.data()?.customerName), amount,
        note: cleanText(data.note), collectorName: staff.name, createdBy: staff.uid,
        paymentMethod: cleanText(data.paymentMethod) || "Cash", collectionStatus: cleanText(data.collectionStatus) || "Collected",
        collectionDate: cleanText(data.collectionDate) || new Date().toISOString().slice(0, 10), approvalStatus: "pending",
        ...(ownership ? { centerId: ownership.centerId, subCenterId: ownership.subCenterId || "" } : {}),
        createdAt: FieldValue.serverTimestamp(), submittedAt: new Date().toISOString(),
      });
      const audit = auditRecord("create_collection_entry", entryId, staff, `Collection ${entryId} submitted.`, "collection");
      transaction.set(audit.ref, audit.data);
      return { entryId };
    });
  }

  if (operation === "rejectCustomerAmountEntry") {
    const entryId = requiredText(data.entryId, "Collection entry ID");
    const rejectionNote = cleanText(data.rejectionNote);
    if (rejectionNote.length > 1000) {
      throw new HttpsError("invalid-argument", "Rejection note is too long.");
    }
    return db.runTransaction(async (transaction) => {
      const entryRef = db.doc(`customerAmounts/${entryId}`);
      const entrySnap = await transaction.get(entryRef);
      if (!entrySnap.exists) throw new HttpsError("not-found", "Collection entry not found.");
      if (String(entrySnap.data()?.approvalStatus || "").toLowerCase() !== "pending") {
        throw new HttpsError("failed-precondition", "Only pending collection entries can be rejected.");
      }
      const rejectedAt = new Date().toISOString();
      transaction.update(entryRef, {
        approvalStatus: "rejected",
        rejectedAt,
        ...(rejectionNote ? { rejectionNote } : {}),
      });
      const audit = auditRecord("reject_collection_entry", entryId, actor, `Collection ${entryId} rejected.`, "collection");
      transaction.set(audit.ref, audit.data);
      return { entryId, rejectedAt };
    });
  }

  if (operation === "recordApprovedCollection") {
    const entryId = requiredText(data.entryId, "Collection entry ID");
    const customerId = requiredText(data.customerId, "Customer ID");
    const applicationId = requiredText(data.applicationId, "Loan ID");
    const amount = money(data.amount);
    if (amount <= 0) throw new HttpsError("invalid-argument", "Collection amount must be greater than zero.");
    return db.runTransaction(async (transaction) => {
      const entryRef = db.doc(`customerAmounts/${entryId}`);
      const applicationRef = db.doc(`loanApplications/${applicationId}`);
      const [existing, application] = await Promise.all([transaction.get(entryRef), transaction.get(applicationRef)]);
      if (existing.exists) return { entryId, ledgerId: `emi-${entryId}`, idempotent: true };
      if (!application.exists || cleanText(application.data()?.customerId) !== customerId || String(application.data()?.approvalStatus || "").toLowerCase() !== "approved") {
        throw new HttpsError("failed-precondition", "Collection must reference an approved loan for this customer.");
      }
      const record = walletLedgerRecord({ id: `emi-${entryId}`, type: "emi_collection", amount, credit: amount, actor, referenceId: entryId, extra: { entryId, customerId, applicationId, loanId: applicationId, customerName: cleanText(application.data()?.customerName), personName: cleanText(application.data()?.customerName) || customerId, description: `EMI collection — ${cleanText(application.data()?.customerName) || customerId}` } });
      const result = await applyWalletEntry(transaction, { ledgerId: `emi-${entryId}`, record, actor, allowExisting: false });
      const approvedAt = new Date().toISOString();
      transaction.create(entryRef, { entryId, customerId, applicationId, customerName: cleanText(application.data()?.customerName), amount, note: cleanText(data.note), collectorName: actor.name, createdBy: actor.uid, paymentMethod: cleanText(data.paymentMethod) || "Cash", collectionStatus: cleanText(data.collectionStatus) || "Collected", collectionDate: cleanText(data.collectionDate) || approvedAt.slice(0, 10), approvalStatus: "approved", approvedAt, entrySource: "admin_collection_report", createdAt: FieldValue.serverTimestamp(), submittedAt: approvedAt });
      transaction.set(db.doc(`customers/${customerId}`), { amountStatus: "approved", latestAmountEntryId: entryId, latestAmount: amount, latestAmountApprovedAt: approvedAt }, { merge: true });
      const audit = auditRecord("record_approved_collection", entryId, actor, `Collection ${entryId} recorded and approved.`, "collection");
      transaction.set(audit.ref, audit.data);
      return { entryId, ...result, approvedAt };
    });
  }

  if (operation === "accountsTransaction" || operation === "salaryPayment") {
    const action = requiredText(data.action, "Action").toLowerCase();
    if (!["create", "update", "delete"].includes(action)) {
      throw new HttpsError("invalid-argument", "Action must be create, update, or delete.");
    }
    const id = requiredText(data.id, operation === "accountsTransaction" ? "Transaction ID" : "Salary ID");
    const isAccounts = operation === "accountsTransaction";
    const sourceRef = db.doc(`${isAccounts ? "accounts_transactions" : "accounts_salary"}/${id}`);
    const ledgerId = isAccounts ? `office-txn-${id}` : `office-sal-${id}`;
    return db.runTransaction(async (transaction) => {
      const sourceSnap = await transaction.get(sourceRef);
      if (action === "create" && sourceSnap.exists) {
        const stateSnap = await transaction.get(db.doc(WALLET_STATE_PATH));
        return { id, idempotent: true, balance: money(stateSnap.data()?.availableBalance || 0) };
      }
      if (action === "delete") {
        await replaceWalletEntry(transaction, { ledgerId, record: null, actor });
        transaction.delete(sourceRef);
        const audit = auditRecord(
          `${operation}_delete`,
          id,
          actor,
          `${operation} delete recorded.`,
          isAccounts ? "accounts_transaction" : "salary"
        );
        transaction.set(audit.ref, audit.data);
        return { id, deleted: true };
      }
      const payload = data.record || {};
      const amount = money(isAccounts ? payload.amount : payload.final_salary);
      if (amount < 0) throw new HttpsError("invalid-argument", "Amount cannot be negative.");
      const active = isAccounts
        ? String(payload.status || "completed").toLowerCase() === "completed" && amount > 0
        : String(payload.payment_status || payload.paymentStatus || "pending").toLowerCase() === "paid" && amount > 0;
      const isIncome = isAccounts && String(payload.transaction_type || payload.transactionType || "").toLowerCase() === "income";
      const record = active
        ? walletLedgerRecord({
            id: ledgerId,
            type: isAccounts ? (isIncome ? "office_income" : "expense") : "salary_payment",
            amount,
            credit: isIncome ? amount : 0,
            debit: isIncome ? 0 : amount,
            actor,
            referenceId: id,
            extra: isAccounts
              ? { accountsTransactionId: id, personName: cleanText(payload.party_name || payload.partyName) || "Accounts", category: cleanText(payload.category), description: cleanText(payload.description) }
              : { salaryId: id, employeeName: cleanText(payload.employee_name || payload.employeeName), personName: cleanText(payload.employee_name || payload.employeeName) || "Employee", description: cleanText(payload.description) },
          })
        : null;
      const result = await replaceWalletEntry(transaction, { ledgerId, record, actor });
      transaction.set(sourceRef, { ...payload, ...(isAccounts ? { transaction_id: id } : { salary_id: id }), updated_at: FieldValue.serverTimestamp(), updated_local_at: new Date().toISOString(), created_by: actor.uid, created_by_name: actor.name }, { merge: action === "update" });
      const audit = auditRecord(
        `${operation}_${action}`,
        id,
        actor,
        `${operation} ${action} recorded.`,
        isAccounts ? "accounts_transaction" : "salary"
      );
      transaction.set(audit.ref, audit.data);
      return { id, ...result };
    });
  }

  throw new HttpsError("invalid-argument", "Unsupported financial operation.");
});
