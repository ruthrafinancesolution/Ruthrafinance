const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,79}$/;

export function isCanonicalCenterId(value) {
  return ID_PATTERN.test(String(value || "").trim());
}

export function canonicalCenterOwnership(record) {
  const centerId = String(record?.centerId || "").trim();
  const subCenterId = String(record?.subCenterId || "").trim();
  if (!isCanonicalCenterId(centerId)) return null;
  if (subCenterId && !isCanonicalCenterId(subCenterId)) return null;
  return { centerId, subCenterId };
}

export function assignedCanonicalCenterIds(profile) {
  return Array.isArray(profile?.assignedCenterIds)
    ? [...new Set(profile.assignedCenterIds.map((value) => String(value || "").trim()).filter(isCanonicalCenterId))]
    : [];
}

export function assignedCanonicalSubCenterIds(profile) {
  return Array.isArray(profile?.assignedSubCenterIds)
    ? [...new Set(profile.assignedSubCenterIds.map((value) => String(value || "").trim()).filter(isCanonicalCenterId))]
    : [];
}

export function recordMatchesAssignedCenters(record, profile) {
  const ownership = canonicalCenterOwnership(record);
  if (!ownership) return false;
  const centers = assignedCanonicalCenterIds(profile);
  const subcenters = assignedCanonicalSubCenterIds(profile);
  if (!centers.includes(ownership.centerId)) return false;
  return !ownership.subCenterId || subcenters.length === 0 || subcenters.includes(ownership.subCenterId);
}
