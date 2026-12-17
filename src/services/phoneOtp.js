import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import app from "../firebase/config";
import { assertLocalEmulatorsReady } from "../firebase/emulatorHealth";
import { getEmulatorEndpoints, isUsingFirebaseEmulators } from "../firebase/environment";

export const SPARK_PHONE_OTP_MESSAGE =
  "Phone verification is unavailable on the Firebase Spark plan because it requires a trusted backend. No data was changed.";

export {
  OTP_EXPIRY_SEC,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SEC,
  maskPhoneForDisplay,
} from "./phoneOtpDemo";

const functions = getFunctions(app, "asia-south1");
let emulatorConnected = false;

function connectFunctionsEmulatorIfNeeded() {
  if (!isUsingFirebaseEmulators() || typeof window === "undefined") {
    return;
  }
  assertLocalEmulatorsReady();
  if (emulatorConnected) {
    return;
  }
  const endpoints = getEmulatorEndpoints();
  connectFunctionsEmulator(functions, endpoints.host, endpoints.functionsPort);
  emulatorConnected = true;
}

function mapCallableError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "Unable to process OTP request.");
  if (isUsingFirebaseEmulators() && /failed to fetch|network|unavailable|emulator/i.test(`${code} ${message}`)) {
    return "Phone OTP could not reach the local Functions emulator. Production was not contacted. Start it with npm run emulators.";
  }
  if (code.includes("resource-exhausted")) return message;
  if (code.includes("deadline-exceeded")) return message;
  if (code.includes("invalid-argument")) return message;
  if (code.includes("not-found")) return message;
  if (code.includes("unauthenticated")) return "Sign in again to verify the mobile number.";
  if (code.includes("internal")) return message;
  return message.replace(/^FirebaseError:\s*/i, "");
}

/** Sends a 6-digit OTP SMS to the customer mobile (admin must be signed in). */
export async function sendPhoneOtp(phone) {
  if (!isUsingFirebaseEmulators()) {
    throw new Error(SPARK_PHONE_OTP_MESSAGE);
  }
  connectFunctionsEmulatorIfNeeded();
  try {
    const callable = httpsCallable(functions, "sendPhoneOtp");
    const result = await callable({ phone });
    return result.data || { ok: true };
  } catch (error) {
    throw new Error(mapCallableError(error), { cause: error });
  }
}

/** Verifies the OTP entered by admin against the server session. */
export async function verifyPhoneOtp(phone, otp) {
  if (!isUsingFirebaseEmulators()) {
    throw new Error(SPARK_PHONE_OTP_MESSAGE);
  }
  connectFunctionsEmulatorIfNeeded();
  try {
    const callable = httpsCallable(functions, "verifyPhoneOtp");
    const result = await callable({ phone, otp });
    return result.data || { ok: true, verified: true };
  } catch (error) {
    throw new Error(mapCallableError(error), { cause: error });
  }
}
