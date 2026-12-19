// The canonical implementation is plain ESM so Electron's main process and
// the TypeScript harness server enforce exactly the same lease protocol.
export {
  acquireDataDirLease,
  acquireDataDirLeaseForProcess,
  DataDirLeaseError,
} from "./data-dir-lease.mjs";

export type {
  DataDirLease,
  DelegatedDataDirLease,
  OwnedDataDirLease,
} from "./data-dir-lease.mjs";
