// Does a guest's fsync reach the host's disk, and what does it cost if it does?
//
//   bun exp-flush.ts cost  [rounds]   time fsync-heavy and ordinary guest work
//                                     with the drive's cache_type Unsafe
//                                     (Firecracker's default) and Writeback
//   bun exp-flush.ts crash [rounds]   cut the host's power right after the
//                                     guest's fsyncs returned, boot the disk
//                                     again and count what survived
//
// Unsafe offers the guest no flush: a guest fsync ends in the host's page
// cache. Writeback offers one, and the VMM answers it with an fsync of the
// drive's file. The power cut is a device-mapper swap: the file system
// holding the drive sits on a linear target, which is replaced by an error
// target without flushing, so nothing the host had not made durable by then
// reaches the disk; the host's file system is then mounted again from what
// the disk holds. Results go to $LAB_DIR/results/flush.jsonl and stdout.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { LAB, Vm, ensureCgroupRoot, record, sh } from "./fc";

type Mode = "Unsafe" | "Writeback";
const MODES: Mode[] = ["Unsafe", "Writeback"];
const [what = "cost", roundsArg = "2"] = process.argv.slice(2);
const rounds = Number(roundsArg);

function emit(row: Record<string, unknown>) {
  record("flush", { exp: "flush", what, ...row });
}

/** Guest shell prelude: `t NAME CMD...` prints `T NAME <ms> <exit>`. */
const PRELUDE = String.raw`
export HOME=/root
t() { local n=$1; shift; local s=$(date +%s%N); "$@" >/tmp/t.out 2>&1; local rc=$?; local e=$(date +%s%N); echo "T $n $(( (e-s)/1000000 )) $rc"; [ $rc -eq 0 ] || tail -3 /tmp/t.out | sed 's/^/E /'; }
mkdir -p /root/w && cd /root/w
`;
const PY_FSYNC = String.raw`
import os, sys
fd = os.open("/root/w/fsync.dat", os.O_WRONLY | os.O_CREAT, 0o644)
buf = b"x" * 4096
for i in range(int(sys.argv[1])):
    os.pwrite(fd, buf, i * 4096)
    os.fsync(fd)
os.close(fd)
`;
const PY_SQLITE = String.raw`
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("PRAGMA journal_mode=" + sys.argv[2])
db.execute("PRAGMA synchronous=FULL")
db.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)")
for i in range(int(sys.argv[3])):
    db.execute("BEGIN")
    db.execute("INSERT INTO t (v) VALUES (?)", ("row %d" % i,))
    db.execute("COMMIT")
db.close()
`;

const WORKLOADS: [string, string][] = [
  ["fsync-4k-x1000", `t fsync-4k-x1000 python3 -c '${PY_FSYNC}' 1000`],
  [
    "sqlite-delete-x500",
    `rm -f d1.db*; t sqlite-delete-x500 python3 -c '${PY_SQLITE}' d1.db DELETE 500`,
  ],
  ["sqlite-wal-x500", `rm -f d2.db*; t sqlite-wal-x500 python3 -c '${PY_SQLITE}' d2.db WAL 500`],
  ["git-clone", "rm -rf repo; t git-clone git clone -q --no-local /opt/work/express repo"],
  [
    "git-commit-x100",
    `cd repo; t git-commit-x100 bash -c 'for i in $(seq 100); do echo $i >> lab.txt; git add lab.txt; git -c user.name=lab -c user.email=lab@example.com commit -qm "c $i"; done'; cd ..`,
  ],
  ["git-gc", "cd repo; t git-gc git gc -q; cd .."],
  [
    "npm-install-offline",
    "rm -rf app; cp -a /opt/work/express app; rm -rf app/node_modules; cd app; t npm-install-offline npm install --offline --no-audit --no-fund --loglevel=error; cd ..",
  ],
  ["copy-node-modules", "rm -rf nm; t copy-node-modules cp -a /opt/work/express/node_modules nm"],
  [
    "write-1g-then-fsync",
    "t write-1g-then-fsync dd if=/dev/zero of=big bs=1M count=1024 conv=fsync",
  ],
  ["sync-after-all", "t sync-after-all sync"],
];

async function cost() {
  for (let round = 0; round < rounds; round++) {
    for (const mode of MODES) {
      const vm = new Vm(`flush-${mode.toLowerCase()}`);
      sh("sync; echo 3 > /proc/sys/vm/drop_caches");
      await vm.boot({ cacheType: mode, metrics: true, vcpus: 2, memMib: 2048 });
      const cache = (await vm.exec("cat /sys/block/vda/queue/write_cache")).out.trim();
      emit({ round, mode, guestWriteCache: cache });
      await vm.blockMetrics();
      for (const [name, script] of WORKLOADS) {
        const r = await vm.exec(PRELUDE + script, 900_000);
        const m = await vm.blockMetrics();
        const line = r.out.split("\n").find((l) => l.startsWith(`T ${name} `));
        const [, , ms, rc] = line?.split(" ") ?? [];
        emit({
          round,
          mode,
          workload: name,
          ms: Number(ms),
          exit: Number(rc),
          errors: r.out.split("\n").filter((l) => l.startsWith("E ")),
          flushes: m.flush_count ?? 0,
          writes: m.write_count ?? 0,
          writeMiB: Math.round(((m.write_bytes ?? 0) / 1048576) * 10) / 10,
        });
      }
      await vm.destroy();
    }
  }
}

// --- power cut ---------------------------------------------------------------

const CUT_DIR = "/lab-cut";
const CUT_IMG = process.env.CUT_IMG ?? "/mnt/lab-cut.img";
const DM = "labcut";

function dmTable(kind: "linear" | "error", dev: string, sectors: number) {
  return kind === "linear" ? `0 ${sectors} linear ${dev} 0` : `0 ${sectors} error`;
}

function cutSetup(): { loop: string; sectors: number } {
  cutTeardown();
  sh(`truncate -s 40G ${CUT_IMG}`);
  const loop = sh(`losetup -f --show ${CUT_IMG}`).trim();
  const sectors = Number(sh(`blockdev --getsz ${loop}`).trim());
  sh(`dmsetup create ${DM} --table '${dmTable("linear", loop, sectors)}'`);
  sh(`mkfs.xfs -q -f /dev/mapper/${DM}`);
  mkdirSync(CUT_DIR, { recursive: true });
  sh(`mount -o noatime /dev/mapper/${DM} ${CUT_DIR}`);
  return { loop, sectors };
}

function cutTeardown() {
  Bun.spawnSync(["bash", "-c", `umount ${CUT_DIR} 2>/dev/null; dmsetup remove ${DM} 2>/dev/null`]);
  for (const l of sh(`losetup -j ${CUT_IMG} -O NAME -n || true`).split("\n").filter(Boolean)) {
    Bun.spawnSync(["losetup", "-d", l.trim()]);
  }
  rmSync(CUT_IMG, { force: true });
}

/** Swap the disk for one that fails every request, without flushing anything first. */
function powerCut(loop: string, sectors: number) {
  sh(`dmsetup suspend --noflush --nolockfs ${DM}`);
  sh(`dmsetup load ${DM} --table '${dmTable("error", loop, sectors)}'`);
  sh(`dmsetup resume ${DM}`);
}

/** Power back: unmount what the cut left (its page cache goes with it), restore the disk, mount. */
function powerBack(loop: string, sectors: number) {
  Bun.spawnSync(["bash", "-c", `umount ${CUT_DIR} || umount -l ${CUT_DIR}`]);
  sh(`dmsetup suspend ${DM}`);
  sh(`dmsetup load ${DM} --table '${dmTable("linear", loop, sectors)}'`);
  sh(`dmsetup resume ${DM}`);
  sh(`mount -o noatime /dev/mapper/${DM} ${CUT_DIR}`);
}

const WRITER = String.raw`
export HOME=/root
mkdir -p /root/cut/files && cd /root/cut
python3 - <<'PY'
import os, sqlite3
db = sqlite3.connect("/root/cut/db.sqlite", isolation_level=None)
db.execute("PRAGMA journal_mode=WAL"); db.execute("PRAGMA synchronous=FULL")
db.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)")
log = os.open("/root/cut/acked.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
d = os.open("/root/cut/files", os.O_RDONLY)
n = 300
for i in range(1, n + 1):
    os.write(log, b"%d\n" % i); os.fsync(log)
    f = os.open("/root/cut/files/%d" % i, os.O_WRONLY | os.O_CREAT, 0o644)
    os.write(f, os.urandom(8192)); os.fsync(f); os.close(f); os.fsync(d)
    db.execute("INSERT INTO t (id) VALUES (?)", (i,))
print("ACKED", n)
PY
cd /root && rm -rf repo && git clone -q --no-local /opt/work/express repo && cd repo && \
  for i in $(seq 20); do echo $i >> cut.txt; git add cut.txt; git -c user.name=lab -c user.email=lab@example.com commit -qm "cut $i"; done && \
  git -c core.fsync=all -c user.name=lab -c user.email=lab@example.com commit -q --allow-empty -m "cut fsynced" && sync && echo GIT_ACKED 21 && echo "GIT_COUNT $(git rev-list --count HEAD)"
`;

const CHECKER = String.raw`
export HOME=/root
[ -d /root/cut ] || echo "MISSING_DIR"
cd /root/cut 2>/dev/null
echo "LOG $(grep -c . acked.log 2>/dev/null || echo 0) $(tail -1 acked.log 2>/dev/null)"
echo "FILES $(ls files 2>/dev/null | wc -l) $(find files -type f -size 8192c 2>/dev/null | wc -l)"
python3 -c 'import sqlite3; db=sqlite3.connect("/root/cut/db.sqlite"); print("DB", db.execute("select count(*) from t").fetchone()[0], db.execute("pragma integrity_check").fetchone()[0])' 2>&1 | tail -1
if cd /root/repo 2>/dev/null; then echo "GIT $(git rev-list --count HEAD 2>&1 | tail -1) $(git fsck --no-progress 2>&1 | grep -ci -E 'error|missing|broken|corrupt')"; else echo "GIT_MISSING"; fi
echo "DMESG $(dmesg | grep -ci -E 'EXT4-fs error|corrupt|I/O error')"
sync; echo u > /proc/sysrq-trigger; sleep 1
`;

async function crash() {
  const { loop, sectors } = cutSetup();
  // The VM running on the cut disk, if any: it is killed before the disk is
  // torn down, whatever failed, so no VMM holds the disk past this run.
  let live: Vm | undefined;
  try {
    for (let round = 0; round < rounds; round++) {
      for (const mode of MODES) {
        const id = `cut-${mode.toLowerCase()}`;
        const vm = new Vm(id, CUT_DIR);
        live = vm;
        // A full copy, made durable before the VM starts: only what the
        // guest writes can be lost.
        await vm.boot({ cacheType: mode, reflink: "never", vcpus: 2, memMib: 2048 });
        sh(`sync -f ${vm.dir}/rootfs.ext4`);
        // The boot itself wrote (journal, logs); make it durable too, so the
        // count starts from a booted, synced disk in both modes.
        await vm.exec("sync");
        sh(`sync -f ${vm.dir}/rootfs.ext4`);
        const w = await vm.exec(WRITER, 600_000);
        const acked = Number(/ACKED (\d+)/.exec(w.out)?.[1] ?? -1);
        const gitAcked = Number(/GIT_ACKED (\d+)/.exec(w.out)?.[1] ?? -1);
        powerCut(loop, sectors);
        await vm.kill();
        powerBack(loop, sectors);
        const fsckBefore = Bun.spawnSync(["e2fsck", "-fn", `${vm.dir}/rootfs.ext4`], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const fsckLines = (fsckBefore.stdout.toString() + fsckBefore.stderr.toString()).split("\n");
        // The guest's own journal replay runs at its mount, as it would on a host's restart.
        const after = new Vm(id, CUT_DIR);
        live = after;
        let check = "";
        let bootError = "";
        try {
          await after.boot({ cacheType: mode, keepDisk: true, vcpus: 2, memMib: 2048 });
          check = (await after.exec(CHECKER, 300_000)).out;
        } catch (e) {
          bootError = String(e).slice(0, 300);
        }
        await after.kill();
        const fsckAfter = Bun.spawnSync(["e2fsck", "-fn", `${after.dir}/rootfs.ext4`], {
          stdout: "pipe",
          stderr: "pipe",
        });
        emit({
          round,
          mode,
          acked,
          gitAcked,
          writerTail: w.out.split("\n").slice(-4),
          fsckBeforeReplayExit: fsckBefore.exitCode,
          fsckBeforeReplay: fsckLines
            .filter((l) => /error|inode|block|journal|clean/i.test(l))
            .slice(0, 8),
          fsckAfterBootExit: fsckAfter.exitCode,
          check: check.trim().split("\n"),
          bootError,
        });
        await after.destroy();
      }
    }
  } finally {
    await live?.kill();
    cutTeardown();
  }
}

ensureCgroupRoot();
if (!existsSync(`${LAB}/results`)) mkdirSync(`${LAB}/results`, { recursive: true });
if (what === "cost") await cost();
else if (what === "crash") await crash();
else throw new Error(`unknown experiment ${what}`);
