import { createRequire } from "node:module";
import { initializeApp as initializeClientApp, deleteApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithCustomToken } from "firebase/auth";
import { connectFirestoreEmulator, doc, getFirestore } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";

const PROFILE = {
  projectId: "demo-ruthra-financial-test-validation",
  auth: 19102,
  firestore: 18083,
  functions: 15004,
};
const HOST = "127.0.0.1";
const scenario = String(process.argv.find((value) => value.startsWith("--scenario=")) || "--scenario=missing-otp-pepper")
  .slice("--scenario=".length)
  .trim();

if (!new Set(["missing-otp-pepper", "missing-fast2sms"]).has(scenario)) {
  throw new Error("OTP regression requires --scenario=missing-otp-pepper or --scenario=missing-fast2sms.");
}
if (String(process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "").trim() !== PROFILE.projectId) {
  throw new Error(`OTP regression requires ${PROFILE.projectId}.`);
}
for (const credentialVariable of [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "FIREBASE_TOKEN",
  "CLOUDSDK_AUTH_ACCESS_TOKEN",
  "GCLOUD_AUTH_ACCESS_TOKEN",
]) {
  if (process.env[credentialVariable]) {
    throw new Error(`OTP regression must run without ${credentialVariable}.`);
  }
}
if (process.env.FIRESTORE_EMULATOR_HOST !== `${HOST}:${PROFILE.firestore}`
  || process.env.FIREBASE_AUTH_EMULATOR_HOST !== `${HOST}:${PROFILE.auth}`
  || process.env.FUNCTIONS_EMULATOR_HOST !== `${HOST}:${PROFILE.functions}`) {
  throw new Error("OTP regression requires the dedicated loopback Auth, Firestore and Functions emulators.");
}

const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp: initializeAdminApp } = require("firebase-admin/app");
const { getAuth: getAdminAuth } = require("firebase-admin/auth");
const { getFirestore: getAdminFirestore } = require("firebase-admin/firestore");

initializeAdminApp({ projectId: PROFILE.projectId });
const adminAuth = getAdminAuth();
const adminDb = getAdminFirestore();
const namespace = `OTP-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const email = `${namespace.toLowerCase()}@example.invalid`;
const phone = `9${String(Date.now()).slice(-9)}`;
const sessionRef = adminDb.doc(`phoneOtpSessions/${phone}`);

const user = await adminAuth.createUser({ email, password: "LocalOnly-Otp-Test-2026!" });
const app = initializeClientApp(
  { apiKey: "local-otp-test-only", projectId: PROFILE.projectId },
  namespace
);
const auth = getAuth(app);
connectAuthEmulator(auth, `http://${HOST}:${PROFILE.auth}`, { disableWarnings: true });
await signInWithCustomToken(auth, await adminAuth.createCustomToken(user.uid));

const firestore = getFirestore(app);
connectFirestoreEmulator(firestore, HOST, PROFILE.firestore);
const functions = getFunctions(app, "asia-south1");
connectFunctionsEmulator(functions, HOST, PROFILE.functions);

const sendPhoneOtp = httpsCallable(functions, "sendPhoneOtp");
const verifyPhoneOtp = httpsCallable(functions, "verifyPhoneOtp");

function errorCode(error) {
  return String(error?.code || "").toLowerCase();
}

function errorMessage(error) {
  return String(error?.message || "").toLowerCase();
}

function assertSafeConfigurationError(error, expectedLabel) {
  const code = errorCode(error);
  const message = errorMessage(error);
  if (!code.includes("failed-precondition")) {
    throw new Error(`Expected failed-precondition for ${expectedLabel}; received ${code || "unknown"}.`);
  }
  if (!message.includes("not configured") && !message.includes("disabled in the firebase emulator")) {
    throw new Error(`Unexpected configuration error for ${expectedLabel}.`);
  }
}

async function expectRejected(callable, payload, expectedLabel) {
  try {
    await callable(payload);
    throw new Error(`${expectedLabel} unexpectedly succeeded.`);
  } catch (error) {
    assertSafeConfigurationError(error, expectedLabel);
  }
}

const before = await sessionRef.get();
if (before.exists) throw new Error("OTP test session namespace already exists.");

if (scenario === "missing-otp-pepper") {
  await expectRejected(sendPhoneOtp, { phone }, "missing OTP_PEPPER send");
  await expectRejected(verifyPhoneOtp, { phone, otp: "123456" }, "missing OTP_PEPPER verify");
} else {
  await expectRejected(sendPhoneOtp, { phone }, "missing FAST2SMS_API_KEY send");
}

const after = await sessionRef.get();
if (after.exists) throw new Error("OTP configuration failure created a session.");

console.log(JSON.stringify({
  projectId: PROFILE.projectId,
  loopbackOnly: true,
  scenario,
  sendPhoneOtpRejectedSafely: true,
  verifyPhoneOtpTested: scenario === "missing-otp-pepper",
  otpSessionCreated: false,
  smsSent: false,
}, null, 2));

await deleteApp(app);
