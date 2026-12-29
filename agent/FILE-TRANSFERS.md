# File transfers between a machine and storage

The agent moves a file straight between the machine and storage, through a
signed address, without a shell, `curl` or the control connection in between.
It works the same on Linux, macOS and Windows. The content never passes through
the server, and memory use doesn't grow with the file.

`FileFetch` downloads one file, and `FileSend` uploads one. For content the
server itself holds and sends in chunks, see
[TRANSACTIONAL-WRITES.md](TRANSACTIONAL-WRITES.md).

## Starting, following and cancelling

Only send `OpStart.file_fetch` when the machine's current capabilities advertise
`file_fetch` (Capabilities field 23), and `OpStart.file_send` when they advertise
`file_send` (field 24). Both work like this:

1. Choose a unique operation ID: `xfer-` and letters, digits, `-` or `_`, at
   most 128 characters. Commands can't use that prefix.
2. Send the `OpStart` with the ID as `ControlRequest.request_id`. The
   answer comes at once; the transfer runs by itself, also while the control
   connection is away.
3. `OpQuery` gives the progress in `transferred_bytes`, and the end in `exit`:
   `cancelled`, a `failure_code`, or the result. There are no output frames to
   attach to or acknowledge.
4. `OpCancel` answers `cancelled` when the transfer is stopped. If it is finishing
   just then, the answer is still running; query again.

Starting the same ID again never starts a second transfer: it returns the job
that is running or has ended. The repeated start may carry a freshly signed
address, but must otherwise ask for the same. After a lost answer, repeat the
start or query. If the agent has restarted, a query answers `LOST`; starting
again is safe, clears what the dead agent left, and downloads nothing if the
file is already there. An ended transfer is forgotten after a day, with the same
result.

An agent update waits for running transfers. Removing the connection from the
machine cancels its transfers.

## Sending a file

It takes two operations, each with its own ID, because the size and SHA-256 are
part of what the addresses are signed for:

1. `FileSend` without `upload` reads the file and answers its size
   (`totals["content"]`) and SHA-256 (`digests["sha256"]`).
2. `FileSend` with `upload` sends it with one PUT per part, in order, one at a
   time, and answers the same.

- The second operation opens the file once and hashes the bytes it sends. If the
  content isn't what the first one answered, it fails with `TRANSFER_CHANGED`,
  also when size and modification time are the same. The last bytes are held back
  until that is known, so storage never has the whole of a changed file.
- A broken part is sent again from its start. The same address then gets the same
  bytes, so storage ends up with one copy.
- A part counts as sent only when storage accepts it after the agent has sent all
  of it. An earlier answer is a failed attempt, and a redirect is a refusal: it is
  never followed.
- Parts that did arrive stay in storage after a failure or a cancellation.
  Whoever signed the addresses discards that upload, and makes the file available
  only after storage confirms its size.
- After an expired address, start again with a new ID and newly signed addresses.
  All of the file is sent again.
- The request must fit in one control message with all its addresses, so choose
  the part size to give at most a few hundred parts.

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
seconds, and when storage answers 408, 425, 429 or 5xx. A fetch continues from
the byte it had with a range request, or starts over if storage ignores the
range. Content that ends early without having had a length counts as a broken
connection. A fetch gives up after eight attempts in a row without new content,
and a send after eight attempts at the same part. Any other refusal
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
| `TRANSFER_NOT_FOUND` | There is no such file to send |
| `TRANSFER_CHANGED` | The file to send is no longer the one that was read |
| `TRANSFER_NOT_A_FILE` | A folder or device has that name, or a symlink where a fetch would write |
| `TRANSFER_EXISTS` | Another file has that name and `replace` is false |
| `TRANSFER_LOCKED` | Another program holds the file open (Windows) |
| `TRANSFER_DENIED` | The account may not write there, or may not keep the owner of the file it replaces |
| `TRANSFER_DISK_FULL` | The disk or the account's quota is full |
| `TRANSFER_CONTENT` | The size or SHA-256 isn't the expected one |
| `TRANSFER_ADDRESS_REFUSED` | Storage refused the address, usually expired |
| `TRANSFER_STORAGE_UNREACHABLE` | Storage didn't answer through every attempt |
| `TRANSFER_IO` | Any other filesystem failure |

A signed address is a secret. The agent keeps it only while the transfer runs
and puts it in no status, error or log line of its own. With `RUST_LOG=trace` the
NATS client logs every message it receives, and so the address too: treat such a
log as a secret.
