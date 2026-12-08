import type { TurnRecord, WorkerRecord } from "../shared/types.js";

type RecoveryWorker = Pick<WorkerRecord, "state" | "backend" | "company_id" | "agy_account_id">;
type RecoveryTurn = Pick<TurnRecord, "backend" | "company_id" | "status" | "error_kind">;

/**
 * Failed quota/auth turns are write attempts with an unresolved outcome. Only
 * require a coordinator-directed retry while the worker is still in error and
 * the failure belongs to its current backend/account assignment.
 */
export function requiresExplicitRecoveryRetry(
  worker: RecoveryWorker,
  latestTurn: RecoveryTurn | null,
): boolean {
  if (worker.state !== "error" || !latestTurn || latestTurn.status !== "failed") return false;
  if (latestTurn.error_kind !== "auth_error" && latestTurn.error_kind !== "quota_exhausted" && latestTurn.error_kind !== "evidence_missing") return false;
  if (latestTurn.backend !== worker.backend) return false;

  const assignedCompanyId = worker.company_id ??
    (worker.agy_account_id ? `agy-${worker.agy_account_id}` : null);
  const turnCompanyId = latestTurn.company_id ?? null;
  if (assignedCompanyId === turnCompanyId) return true;

  // Older AGY turns may not have persisted company_id. The backend still
  // matches, but account identity cannot be proven, so require an explicit
  // coordinator decision instead of treating a broad mention as safe replay.
  return assignedCompanyId !== null && turnCompanyId === null;
}
