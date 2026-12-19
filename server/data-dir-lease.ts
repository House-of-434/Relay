// The canonical implementation is plain ESM so the TypeScript harness server
// and the bundle enforce exactly the same lease protocol.
export {
  acquireDataDirLease,
  DataDirLeaseError,
} from "./data-dir-lease.mjs";

export type {
  DataDirLease,
} from "./data-dir-lease.mjs";
