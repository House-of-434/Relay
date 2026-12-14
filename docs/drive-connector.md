# Google Drive connector

Drive is the fourth first-party Google service, alongside Gmail, Google
Calendar, and the non-Google connectors. It is not a Composio connector.

## OAuth scope and the narrower Relay boundary

The connection requests:

```
https://www.googleapis.com/auth/drive
```

This is intentional. Relay reads the whole company Drive and uploads or
replaces rendered files in existing folders and shared drives. Google fixes the
consented scope set for the life of a grant, so requesting a narrower scope
first would force every user to reconnect when uploads ship.

The token is broader than the product capability. The BFF is the only process
that holds it, and `services/bff/drive-internal.ts` exposes only these
operations:

- list shared drives
- search files
- list a folder
- read file metadata
- export and extract text from a document
- download a file
- create a folder
- initiate/complete a resumable upload
- replace a file's contents

There is no generic method pass-through. `files.delete`, `permissions.*`,
`revisions.*`, `comments.*`, `files.copy`, moves, and metadata-only updates are
not reachable.

The connectors panel states this distinction in the Drive row. The refresh
token never leaves the BFF.

### Workspace verification

`drive` is a restricted Google OAuth scope. An internal Workspace app can
reduce the verification work, but the deployment must confirm its actual
requirements, including whether Google's security assessment applies. Record
the determination here before production rollout.

## Authorization

Two independent gates:

1. The harness checks the Drive connection once per Mercury turn and decides
   whether to advertise the tools.
2. The BFF verifies the capability and signed actor assertion on every call,
   requires `actor.agent === "mercury"`, and resolves the connection from the
   signed `userId`.

The harness gate controls exposure; the BFF gate controls authorization.
Neither substitutes for the other.

## Streaming

Download:

```
Drive -> BFF stream -> harness temp file -> atomic rename
```

Upload:

```
harness file descriptor -> BFF octet-stream -> resumable Drive session
```

- Both directions use `pipeline` and backpressure; no body is buffered whole.
- Client aborts, stream errors and protocol timeouts destroy the stream; a
  partial transfer never becomes a successful file.
- Downloads write a hidden `.part-*` file, validate the byte count, then rename.
  A failed or short transfer leaves no destination file.
- Uploads only report a file after Drive finalizes. An interrupted session stays
  resumable.
- The Google client is not used for upload because the BFF must own the session
  URI, confirmed offset and cancellation. The resumable REST path is used
  directly.
- The harness validates the source path, opens the file descriptor, `fstat`s
  it, and streams from that descriptor.

## Idempotency

Uploads use a durable key reserved before Drive is contacted. State is kept in
`drive-uploads.json`:

| State | Meaning |
| --- | --- |
| `reserved` | Key claimed, no session yet |
| `uploading` | Resumable session exists and its URI is persisted |
| `completed` | Drive finalized the file and the result is stored |
| `failed` | Nothing was finalized; retry is safe |

The Drive file carries `appProperties.relayUploadKey`. If the BFF crashes after
Google finalizes but before the local record is marked complete, recovery finds
the file by that marker and reports the original result instead of creating a
duplicate.

The BFF is a single instance with durable local storage. A retry with different
upload parameters under the same key is a conflict.

The harness derives a key from the thread, resolved path, size, mtime,
destination and name when the model omits one. That key is deliberately stable
across turns so a lost response can be retried safely; a new render changes size
or mtime and gets a new key. An intentional duplicate of unchanged bytes passes
an explicit `idempotencyKey`.

## Search semantics

- My Drive: `corpora=user`
- Known shared drive: `corpora=drive` with `driveId`
- Cross-drive discovery: `corpora=allDrives`

`incompleteSearch` is surfaced to the model. Shared-drive membership and file
permissions are Google's; Relay never reconstructs them.

## Bounds

- Default upload/download cap: 1 GB (`RELAY_DRIVE_MAX_FILE_BYTES`).
- Document source cap: 25 MB.
- Extracted text cap: 200k characters (`RELAY_DRIVE_DOC_MAX_CHARS`).
- Optional default upload folder: `RELAY_DRIVE_UPLOAD_FOLDER_ID`, validated
  against the connected account on first use.
- Transient 429/5xx responses are retried with a bounded backoff that respects
  `Retry-After`. Authorization and invalid-request failures are never retried,
  and a completed write is never repeated.

## Out of scope

Move, rename, delete, share, permissions, comments, revisions, folder
allowlists, and a Drive integration inside the tool layer.
