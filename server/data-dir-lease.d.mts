export interface DataDirLease {
  readonly ownerPid: number;
  release(): boolean;
}

export declare class DataDirLeaseError extends Error {
  override readonly name: "DataDirLeaseError";
}

export declare function acquireDataDirLease(
  dataDir: string,
  options?: { legacyDataDir?: string },
): DataDirLease;
