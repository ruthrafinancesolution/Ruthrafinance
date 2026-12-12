import { HttpsError } from "firebase-functions/v2/https";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,79}$/;

export function normalizeCenterId(value, label = "Center ID") {
  const id = String(value || "").trim();
  if (!id || !ID_PATTERN.test(id)) {
    throw new HttpsError("failed-precondition", `${label} is missing or invalid.`);
  }
  return id;
}

export function readCenterOwnership(record, { required = true } = {}) {
  const centerId = String(record?.centerId || "").trim();
  const subCenterId = String(record?.subCenterId || "").trim();
  if (!centerId && !subCenterId) {
    if (required) throw new HttpsError("failed-precondition", "Canonical center ownership is required.");
    return null;
  }
  if (!centerId || !ID_PATTERN.test(centerId)) {
    throw new HttpsError("failed-precondition", "Canonical center ownership is missing or invalid.");
  }
  if (subCenterId && !ID_PATTERN.test(subCenterId)) {
    throw new HttpsError("failed-precondition", "Canonical subcenter ownership is invalid.");
  }
  return { centerId, subCenterId };
}

export function actorCenterScope(profile = {}) {
  return {
    centerIds: Array.isArray(profile.assignedCenterIds)
      ? profile.assignedCenterIds.map((value) => String(value || "").trim()).filter((value) => ID_PATTERN.test(value))
      : [],
    subCenterIds: Array.isArray(profile.assignedSubCenterIds)
      ? profile.assignedSubCenterIds.map((value) => String(value || "").trim()).filter((value) => ID_PATTERN.test(value))
      : [],
  };
}

export function assertActorOwnsCenter(actor, ownership, label = "Record") {
  if (actor?.role === "admin") return readCenterOwnership(ownership, { required: false });
  const normalized = readCenterOwnership(ownership, { required: true });
  if (!actor?.centerIds?.includes(normalized.centerId)) {
    throw new HttpsError("permission-denied", `${label} is outside the employee's assigned centers.`);
  }
  if (normalized.subCenterId && actor.subCenterIds.length > 0 && !actor.subCenterIds.includes(normalized.subCenterId)) {
    throw new HttpsError("permission-denied", `${label} is outside the employee's assigned subcenters.`);
  }
  return normalized;
}

export function assertMatchingOwnership(left, right, label = "Records") {
  const first = readCenterOwnership(left, { required: true });
  const second = readCenterOwnership(right, { required: true });
  if (first.centerId !== second.centerId || first.subCenterId !== second.subCenterId) {
    throw new HttpsError("failed-precondition", `${label} have conflicting center ownership.`);
  }
  return first;
}
