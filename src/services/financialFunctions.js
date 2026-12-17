import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase/config";
import { isUsingFirebaseEmulators } from "../firebase/environment";

const financialMutation = httpsCallable(functions, "financialMutation");
export const SPARK_FINANCIAL_OPERATION_MESSAGE =
  "This operation is unavailable on the Firebase Spark plan because it requires a trusted backend. No data was changed.";

/** Financial writes are executed only by the trusted Callable Function. */
export async function executeFinancialMutation(payload) {
  if (!isUsingFirebaseEmulators()) {
    throw new Error(SPARK_FINANCIAL_OPERATION_MESSAGE);
  }
  const response = await financialMutation(payload);
  return response.data;
}
