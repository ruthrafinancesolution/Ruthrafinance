export const LOCAL_PROJECT_ID = "demo-ruthra-local";
export const LOCAL_FIRESTORE_HOST = "127.0.0.1";
export const LOCAL_FIRESTORE_PORT = "8081";

function projectFromEnvironment() {
  const explicit = String(process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "").trim();
  if (explicit) return explicit;
  try {
    return String(JSON.parse(String(process.env.FIREBASE_CONFIG || "")).projectId || "").trim();
  } catch {
    return "";
  }
}

export function assertLocalFirestoreOnly(operation = "This utility") {
  if (projectFromEnvironment() !== LOCAL_PROJECT_ID) {
    throw new Error(`${operation} requires Firebase project ${LOCAL_PROJECT_ID}.`);
  }
  const endpoint = String(process.env.FIRESTORE_EMULATOR_HOST || "").trim();
  let parsed;
  try {
    parsed = new URL(`http://${endpoint}`);
  } catch {
    throw new Error(`${operation} requires FIRESTORE_EMULATOR_HOST on loopback.`);
  }
  const loopback = parsed.hostname === LOCAL_FIRESTORE_HOST || parsed.hostname === "localhost";
  if (!loopback || parsed.port !== LOCAL_FIRESTORE_PORT || parsed.pathname !== "/") {
    throw new Error(`${operation} requires the loopback Firestore Emulator at ${LOCAL_FIRESTORE_HOST}:${LOCAL_FIRESTORE_PORT}.`);
  }
  return { projectId: LOCAL_PROJECT_ID, host: LOCAL_FIRESTORE_HOST, port: Number(LOCAL_FIRESTORE_PORT) };
}
