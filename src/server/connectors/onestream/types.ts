import type {
  ConnectionTestResult,
  DeploymentDimensionResult,
  DiagnoseResult,
  OneStreamDimensionInfo,
  OneStreamLoadMode,
  OneStreamLoadReport,
  PullResult
} from "../../../shared/environmentTypes";
import type { OneStreamBulkTransport } from "./bulk/types";

export type ProgressCallback = (completed: number, total: number, message: string) => void;

export interface PushResult {
  success: boolean;
  results: DeploymentDimensionResult[];
  report?: OneStreamLoadReport;
}

export interface OneStreamApiClient {
  testConnection(): Promise<ConnectionTestResult>;
  /** Step-by-step connectivity check: config, auth, Logon, OpenApplication, DimBuilder adapter. */
  diagnose(): Promise<DiagnoseResult>;
  listDimensions(): Promise<OneStreamDimensionInfo[]>;
  /** dimensionNames are OneStream dimension names (e.g. "CorpEntities"); empty = all dimensions. */
  pullDimensions(dimensionNames?: string[], onProgress?: ProgressCallback): Promise<PullResult>;
  pushXml(xml: string, dimensionTypes: string[], mode?: OneStreamLoadMode, onProgress?: ProgressCallback): Promise<PushResult>;
  /** Paged/batched operations used by the bulk import, export and delta-sync pipelines. */
  bulk(): OneStreamBulkTransport;
}
