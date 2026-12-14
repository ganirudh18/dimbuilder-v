import type { AppConfig } from "../../shared/appConfigTypes";
import type { AuthUser } from "../../shared/authTypes";
import type { ChangeRequestItemRecord } from "../db/changeRequestRepository";
import type { Repositories } from "../db/repositories";

/**
 * Deferred change-request operations: actions too broad to flag row by row (imports into an
 * existing project, version/snapshot restores, dimension create/delete, ...). The route records
 * the inputs; on admin approval the executor registered for the kind performs the real change.
 * Route modules register their executors when they load so the code stays next to the route.
 */

export interface DeferredExecutionContext {
  repos: Repositories;
  config: AppConfig;
  /** The approving admin; the change is applied with their authority. */
  actor: AuthUser;
  item: ChangeRequestItemRecord;
  payload: Record<string, unknown>;
  /** Large stored input (e.g. an uploaded file, base64) saved with the item. */
  loadBlob(): Promise<string | null>;
}

export type DeferredExecutor = (context: DeferredExecutionContext) => Promise<void>;

const executors = new Map<string, DeferredExecutor>();

export function registerDeferredOperation(kind: string, executor: DeferredExecutor): void {
  executors.set(kind, executor);
}

export function deferredOperationReplacesProject(item: Pick<ChangeRequestItemRecord, "payload">): boolean {
  return item.payload.replacesProject === true;
}

export async function executeDeferredOperation(
  repos: Repositories,
  config: AppConfig,
  item: ChangeRequestItemRecord,
  actor: AuthUser
): Promise<void> {
  const kind = String(item.payload.kind ?? item.action);
  const executor = executors.get(kind);
  if (!executor) throw new Error(`No handler is registered for change type '${kind}'`);
  const payloadId = typeof item.payload.payloadId === "string" ? item.payload.payloadId : "";
  await executor({
    repos,
    config,
    actor,
    item,
    payload: item.payload,
    loadBlob: () => (payloadId ? repos.changeRequests.getPayload(payloadId) : Promise.resolve(null))
  });
}
