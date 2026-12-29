# File transfers between a machine and storage

The agent moves a file straight between the machine and storage, through a
signed address, without a shell, `curl` or the control connection in between.
It works the same on Linux, macOS and Windows. The content never passes through
the server, and memory use doesn't grow with the file.

`FileFetch` downloads one file. For content the server itself holds and sends in
chunks, see [TRANSACTIONAL-WRITES.md](TRANSACTIONAL-WRITES.md).

## Starting, following and cancelling

Only send `OpStart.file_fetch` when the machine's current capabilities advertise
`file_fetch` (Capabilities field 23).

1. Choose a unique operation ID: `xfer-` and letters, digits, `-` or `_`, at
   most 128 characters. Commands can't use that prefix.
2. Send `OpStart.file_fetch` with the ID as `ControlRequest.request_id`. The
   answer comes at once; the transfer runs by itself, also while the control
   connection is away.
3. `OpQuery` gives the progress in `transferred_bytes`, and the end in `exit`:
   `cancelled`, a `failure_code`, or a `file_fetch_outcome`. There are no
   output frames to attach to or acknowledge.
4. `OpCancel` answers `cancelled` when nothing will be published. If the file is
   being given its name just then, the answer is still running; query again.

Starting the same ID again never starts a second transfer: it returns the job
that is running or has ended. The repeated start may carry a freshly signed
address, but must otherwise ask for the same. After a lost answer, repeat the
start or query. If the agent has restarted, a query answers `LOST`; starting
again is safe, clears what the dead agent left, and downloads nothing if the
file is already there. An ended transfer is forgotten after a day, with the same
result.

An agent update waits for running transfers. Removing the connection from the
machine cancels its transfers.

## What reaches the disk

- The content is staged in the target's folder as `.opengeni-<ID>.part` and
  renamed when its size and SHA-256 are right. The target's name only ever holds
  the previous file or the verified one.
- A target that already has the content is left alone (`ALREADY_PRESENT`), and
  nothing is downloaded.
- Without `replace`, any other file with that name is a failure, also one that
  appears during the download: the rename itself refuses to replace it.
- With `replace`, the new file takes over the owner, group and permissions of the
  old one on Linux and macOS. If the account may not give it that owner or group,
  the transfer fails with `TRANSFER_DENIED` before anything is downloaded, and the
  old file stays.
- `within` keeps the target inside a folder after symlinks are resolved. A
  target that is itself a symlink is refused.
- `create_parents` creates missing folders. They stay if the transfer fails.
- Room for the content is reserved first, where the filesystem can, so a full
  disk is reported before the download.
- The staged file is removed on every failure and on cancellation. Only an agent
  that is killed leaves one behind, until the same operation is started again.

## When storage doesn't answer

The agent tries again when a connection fails, breaks, or is silent for 60
seconds, and when storage answers 408, 425, 429 or 5xx. It continues from the
byte it had with a range request, or starts over if storage ignores the range.
Content that ends early without having had a length counts as a broken connection.
It gives up after eight attempts in a row without new content. Any other refusal
is final, since the address has most likely expired.

`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` in the agent's environment apply. The
system's own certificates are trusted, as for every connection the agent makes.

## Failure codes

`exit.failure_detail["message"]` explains the failure to a person, and `errno` or
`http_status` is there when one caused it.

| Code | Meaning |
| --- | --- |
| `TRANSFER_REQUEST` | The request is malformed, or its `run_as` can't be used |
| `TRANSFER_PATH` | The path can't name a file on this system |
| `TRANSFER_NO_FOLDER` | The folder doesn't exist, or isn't a folder |
| `TRANSFER_OUTSIDE` | The path leads outside `within` |
| `TRANSFER_NOT_A_FILE` | A folder, symlink or device has that name |
| `TRANSFER_EXISTS` | Another file has that name and `replace` is false |
| `TRANSFER_LOCKED` | Another program holds the file open (Windows) |
| `TRANSFER_DENIED` | The account may not write there, or may not keep the owner of the file it replaces |
| `TRANSFER_DISK_FULL` | The disk or the account's quota is full |
| `TRANSFER_CONTENT` | The size or SHA-256 isn't the expected one |
| `TRANSFER_ADDRESS_REFUSED` | Storage refused the address, usually expired |
| `TRANSFER_STORAGE_UNREACHABLE` | Storage didn't answer through every attempt |
| `TRANSFER_IO` | Any other filesystem failure |

The signed address is a secret. The agent keeps it only while the transfer runs
and puts it in no status, error or log line of its own. With `RUST_LOG=trace` the
NATS client logs every message it receives, and so the address too: treat such a
log as a secret.
