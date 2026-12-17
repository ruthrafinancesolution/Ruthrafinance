import { collection, onSnapshot } from "firebase/firestore";
import { db } from "../firebase/config";
import { executeFinancialMutation } from "./financialFunctions.js";

export const WALLET_LEDGER_TYPES = {
  INVESTOR_DEPOSIT: "investor_deposit",
  LOAN_DISBURSEMENT: "loan_disbursement",
  EMI_COLLECTION: "emi_collection",
  OFFICE_INCOME: "office_income",
  EXPENSE: "expense",
  SALARY_PAYMENT: "salary_payment",
  MANUAL: "manual_entry",
};

export function walletDocIdForAccountsTransaction(transactionId) {
  return `office-txn-${String(transactionId || "").trim()}`;
}

export function walletDocIdForSalary(salaryId) {
  return `office-sal-${String(salaryId || "").trim()}`;
}

export function walletDocIdForLoanDisbursement(applicationId) {
  return `loan-disb-${String(applicationId || "").trim()}`;
}

function clean(value) {
  return String(value ?? "").trim();
}

/** Read-only subscription. All financial changes go through financialMutation. */
export function subscribeWalletLedger(onUpdate, onError) {
  return onSnapshot(
    collection(db, "walletTransactions"),
    (snapshot) => {
      const rows = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
      rows.sort((left, right) => {
        const leftTime = new Date(left.submittedAt || 0).getTime();
        const rightTime = new Date(right.submittedAt || 0).getTime();
        if (leftTime !== rightTime) return leftTime - rightTime;
        return String(left.transactionId || left.id).localeCompare(String(right.transactionId || right.id));
      });
      onUpdate(rows);
    },
    (error) => onError?.(error)
  );
}

export async function recordInvestorDeposit({ investorName, amount, depositDate, paymentMethod, referenceNumber, notes, idempotencyKey = "" }) {
  const roundedAmount = Math.round(Number(amount) || 0);
  if (roundedAmount <= 0) throw new Error("Deposit amount must be greater than zero.");
  const referenceKey = clean(referenceNumber).replace(/[^A-Za-z0-9_-]/g, "-");
  const stableKey = clean(idempotencyKey) || (referenceKey ? `reference-${referenceKey}` : "");
  if (!stableKey) throw new Error("A stable deposit reference is required so retries cannot duplicate the deposit.");
  const date = clean(depositDate) || new Date().toISOString().slice(0, 10);
  const result = await executeFinancialMutation({
    operation: "investorDeposit",
    idempotencyKey: stableKey,
    investorName: clean(investorName) || "Investor",
    amount: roundedAmount,
    depositDate: date,
    paymentMethod: clean(paymentMethod) || "Cash",
    referenceNumber: clean(referenceNumber),
    notes: clean(notes),
  });
  return { id: result.ledgerId, submittedAt: `${date}T12:00:00.000Z` };
}

export async function updateInvestorDeposit({ transactionId, investorName, amount, depositDate, paymentMethod, referenceNumber, notes }) {
  const id = clean(transactionId);
  const roundedAmount = Math.round(Number(amount) || 0);
  if (!id) throw new Error("Deposit id is required.");
  if (roundedAmount <= 0) throw new Error("Deposit amount must be greater than zero.");
  const date = clean(depositDate) || new Date().toISOString().slice(0, 10);
  await executeFinancialMutation({
    operation: "updateInvestorDeposit",
    transactionId: id,
    investorName: clean(investorName) || "Investor",
    amount: roundedAmount,
    depositDate: date,
    paymentMethod: clean(paymentMethod) || "Cash",
    referenceNumber: clean(referenceNumber),
    notes: clean(notes),
  });
  return { id, submittedAt: `${date}T12:00:00.000Z` };
}

export async function recordEmiCollectionLedgerEntry(entry) {
  const entryId = entry?.entryId || entry?.id;
  if (!entryId || Number(entry?.amount) <= 0) return null;
  const result = await executeFinancialMutation({ operation: "approveCollection", entryId });
  return result.ledgerId;
}
