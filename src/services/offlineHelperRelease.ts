export const OFFLINE_HELPER_EXPECTED_VERSION = "1.0.1";

export type OfflineHelperStatus = {
  ok?: boolean;
  version?: string;
  workspacePath?: string;
  workspaceWritable?: boolean;
  snapshotExists?: boolean;
  offlineAppExists?: boolean;
  offlineAppVersion?: string;
  offlineAppCompatibilityEpoch?: number;
  productionBundleVersion?: number;
  surveyArchiveVersion?: number;
  submissionDeliveryVersion?: number;
  appUpdateInProgress?: boolean;
  lastAppUpdateResult?: string | null;
  lastAppUpdateError?: string | null;
  lastAppUpdateAt?: string | null;
};

export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(part => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map(part => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(a.length,b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function workstationProtectionReady(status: OfflineHelperStatus): boolean {
  return status.ok === true && status.workspaceWritable === true &&
    compareVersions(status.version ?? "", OFFLINE_HELPER_EXPECTED_VERSION) >= 0 &&
    (status.surveyArchiveVersion ?? 0) >= 1 &&
    (status.submissionDeliveryVersion ?? 0) >= 1 &&
    (status.productionBundleVersion ?? 0) >= 1 &&
    (status.offlineAppCompatibilityEpoch ?? 0) >= 1 &&
    status.offlineAppExists === true;
}

export function confirmedApplicationUpdate(status: OfflineHelperStatus): string {
  if (status.ok !== true || status.appUpdateInProgress !== false) throw new Error("No completed update was confirmed.");
  if (status.lastAppUpdateResult === "failed")
    throw new Error(status.lastAppUpdateError || "Offline application update failed. Existing application retained.");
  if (status.lastAppUpdateResult !== "updated" && status.lastAppUpdateResult !== "current")
    throw new Error("The helper did not report a verified update result.");
  if (!status.offlineAppVersion || (status.offlineAppCompatibilityEpoch ?? 0) < 1)
    throw new Error("The helper did not confirm an installed compatible application.");
  return status.lastAppUpdateResult === "current"
    ? "Local NAIADD already matches the verified production application."
    : "Local NAIADD application updated and verified. Reopen NAIADD to load the new version.";
}
