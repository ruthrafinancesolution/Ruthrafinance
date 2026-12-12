import { useState } from "react";
import { Database, Trash2 } from "lucide-react";
import { notifyLoanCentersChanged } from "../constants/loanCenterStorage";
import useAuth from "../hooks/useAuth";
import { ensureDefaultAccountsCategories } from "../services/accounts";
import { isUsingFirebaseEmulators } from "../firebase/environment";
import { isDevTestingMode } from "../utils/devTesting";

async function runLocalDemoOperation(operation, ...args) {
  if (!import.meta.env.DEV || !isUsingFirebaseEmulators()) {
    throw new Error("Demo data operations are available only in the local Firebase Emulator.");
  }
  const localUserAuth = await import("../services/userAuth");
  if (typeof localUserAuth[operation] !== "function") {
    throw new Error(`Unknown local demo operation: ${operation}`);
  }
  return localUserAuth[operation](...args);
}

export default function LocalDemoTools({ onRefresh }) {
  const { user, profile, refreshProfile } = useAuth();
  const showDevReset = isDevTestingMode();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [seeding, setSeeding] = useState(false);
  const [seedingBundle, setSeedingBundle] = useState(false);
  const [seedingSub, setSeedingSub] = useState(false);
  const [seedSummary, setSeedSummary] = useState(null);
  const [bundleSummary, setBundleSummary] = useState(null);
  const [subcenterSummary, setSubcenterSummary] = useState(null);
  const [resettingFinance, setResettingFinance] = useState(false);
  const [resetSummary, setResetSummary] = useState(null);

  const refresh = async () => {
    if (onRefresh) await onRefresh();
  };

  const handleSeedDemo = async () => {
    if (!window.confirm("Create demo data: new customer on Monday Centre, approved loan, and one pending collection for admin approval?")) return;
    setSeeding(true); setSeedSummary(null); setError(""); setStatus("");
    try {
      const result = await runLocalDemoOperation("seedDemoLoanFlowData");
      setSeedSummary(result);
      setStatus("Demo loan flow data created. Check Customers, Monday day list, and Collection approvals.");
      await refresh();
    } catch (seedError) {
      setError(seedError.message || "Unable to seed demo data");
    } finally { setSeeding(false); }
  };

  const handleSeedBundle = async () => {
    if (!window.confirm("Create full test dataset? This adds 5 loan customers plus one KYC-only customer.")) return;
    setSeedingBundle(true); setBundleSummary(null); setError(""); setStatus("");
    try {
      const result = await runLocalDemoOperation("seedAllTestData");
      setBundleSummary(result);
      setStatus("Test dataset created. Use Customer day filters, Archived tab, and employee views.");
      await refresh();
    } catch (seedError) {
      setError(seedError.message || "Unable to seed test dataset");
    } finally { setSeedingBundle(false); }
  };

  const handleSeedSubcenters = async () => {
    if (!window.confirm("Add dummy sub-centres under each weekday centre and create missing test customers?")) return;
    setSeedingSub(true); setSubcenterSummary(null); setError(""); setStatus("");
    try {
      const result = await runLocalDemoOperation("seedDummySubcenterCustomers");
      setSubcenterSummary(result);
      setStatus(`Dummy sub-centres: created ${result.createdCount} customer(s); ${result.skippedSlotCount} slot(s) already had a customer.`);
      await refresh();
    } catch (seedError) {
      setError(seedError.message || "Unable to seed dummy sub-centre customers");
    } finally { setSeedingSub(false); }
  };

  const handleResetDemoData = async () => {
    if (!window.confirm("RESET DEMO DATA (testing only). This clears emulator finance data; users and login are kept. Continue?")) return;
    if (!window.confirm("Confirm: wipe all demo finance and office account transactions now?")) return;
    setResettingFinance(true); setResetSummary(null); setError(""); setStatus("");
    try {
      const result = await runLocalDemoOperation("resetDemoData");
      if (typeof window !== "undefined") {
        window.localStorage.removeItem("loanCenters");
        notifyLoanCentersChanged();
      }
      await ensureDefaultAccountsCategories({
        uid: user?.uid || "",
        name: profile?.displayName || profile?.email || user?.email || "Admin",
        role: profile?.role || "admin",
      });
      await refreshProfile();
      setResetSummary(result);
      setStatus(`Demo data cleared (${result.totalDeleted} docs).`);
      await refresh();
    } catch (resetError) {
      setError(resetError.message || "Unable to reset demo data");
    } finally { setResettingFinance(false); }
  };

  return (
    <section className="app-panel rounded-[30px] p-6 lg:col-span-2">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="app-icon-shell flex h-11 w-11 items-center justify-center rounded-2xl border border-white/70"><Database className="h-5 w-5" /></div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-blue-600">QA / demos</p>
            <h3 className="text-2xl font-semibold text-slate-950">Demo loan &amp; collection</h3>
            <p className="mt-1 max-w-2xl text-sm text-slate-600">Seed and reset tools are available only on the Firebase Emulator.</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <button type="button" onClick={handleSeedDemo} disabled={seeding || seedingBundle || seedingSub || resettingFinance} className="app-button-secondary rounded-2xl px-4 py-3 text-sm font-medium disabled:opacity-60">{seeding ? "Seeding…" : "Seed demo data"}</button>
          <button type="button" onClick={handleSeedBundle} disabled={seeding || seedingBundle || seedingSub || resettingFinance} className="app-button-primary rounded-2xl px-4 py-3 text-sm font-medium disabled:opacity-60">{seedingBundle ? "Seeding…" : "Seed full test dataset"}</button>
          <button type="button" onClick={handleSeedSubcenters} disabled={seeding || seedingBundle || seedingSub || resettingFinance} className="app-button-secondary rounded-2xl border-violet-200 bg-violet-50 px-4 py-3 text-sm font-medium text-violet-900 disabled:opacity-60">{seedingSub ? "Seeding…" : "Seed dummy sub-centres"}</button>
          {showDevReset ? <button type="button" onClick={handleResetDemoData} disabled={resettingFinance || seeding || seedingBundle || seedingSub} className="inline-flex items-center gap-2 rounded-2xl border border-rose-300 bg-rose-600 px-4 py-3 text-sm font-semibold text-white disabled:opacity-60"><Trash2 className="h-4 w-4" />{resettingFinance ? "Resetting…" : "Reset demo data"}</button> : null}
        </div>
      </div>
      {status ? <p className="mt-3 text-sm text-emerald-700">{status}</p> : null}
      {error ? <p className="mt-3 text-sm text-rose-700">{error}</p> : null}
      {resetSummary ? <div className="mt-4 rounded-2xl border border-rose-200 bg-rose-50/80 px-4 py-3 font-mono text-xs text-slate-700"><p>Deleted {resetSummary.totalDeleted} document(s)</p></div> : null}
      {seedSummary ? <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 font-mono text-xs text-slate-700"><p>customerId: {seedSummary.customerId}</p><p>applicationId: {seedSummary.applicationId}</p><p>amountEntryId: {seedSummary.amountEntryId}</p></div> : null}
      {bundleSummary ? <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 font-mono text-xs text-slate-700"><p>Created {bundleSummary.customers?.length || 0} test customer(s)</p></div> : null}
      {subcenterSummary ? <div className="mt-4 rounded-2xl border border-violet-200 bg-violet-50/80 px-4 py-3 text-xs text-slate-800"><p>Created {subcenterSummary.createdCount} customer(s); skipped {subcenterSummary.skippedSlotCount} occupied slot(s).</p></div> : null}
    </section>
  );
}
