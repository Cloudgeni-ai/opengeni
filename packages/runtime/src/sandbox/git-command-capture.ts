/** How a bounded capture ended before Git finished, printed ahead of its frame. */
export const GIT_CAPTURE_STOPPED = "__OPENGENI_GIT_STOPPED__";

/** Stands in for the body of a file's patch that is over the per-file limit. */
export const GIT_SECTION_OVERSIZED = "__OPENGENI_GIT_SECTION_OVERSIZED__";

/** A bounded capture never outlives its limits: Git runs in its own process
 * group, which is killed at `seconds`, once `maxBytes` are kept, when the
 * capture itself is told to stop, or when a `cancel` for its name arrives.
 * What was read until then is kept, except after a cancel. A watcher in its own
 * session kills that group if the capture is itself killed without warning. */
export type GitCaptureBounds = {
  seconds: number;
  /** The command prints a patch: keep whole files only, and replace the body of
   * a file over this size with {@link GIT_SECTION_OVERSIZED}. */
  sectionBytes?: number;
};

/** Reads Git's output through a pipe, unlike the unbounded capture, so output
 * past a limit is never stored and a killed capture leaves no writer behind. */
const BOUNDED_PRODUCER = [
  "import select, time",
  "class Lines:",
  "    def __init__(self, fd, limit): self.fd, self.left = fd, limit",
  "    def write(self, data):",
  "        view = memoryview(data)[:self.left]",
  "        self.left -= len(view)",
  "        whole = len(view) == len(data)",
  "        while view: view = view[os.write(self.fd, view):]",
  "        return whole",
  "    def add(self, block): return self.write(block)",
  "    def finish(self): return True",
  "class Sections(Lines):",
  "    separator = b'\\ndiff --git '",
  `    marker = b'${GIT_SECTION_OVERSIZED}\\n'`,
  "    def __init__(self, fd, limit, section_limit):",
  "        Lines.__init__(self, fd, limit)",
  "        self.section_limit, self.held = section_limit, b''",
  "        self.section, self.size, self.over = bytearray(), 0, False",
  "    def append(self, data):",
  "        self.size += len(data)",
  "        if self.over: return",
  "        self.section += data",
  "        if self.size <= self.section_limit: return",
  "        header = self.section.find(b'\\n') + 1",
  "        if header: self.over = True; del self.section[header:]",
  "    def flush(self):",
  "        if self.over: self.section += self.marker",
  "        if len(self.section) > self.left: return False",
  "        self.write(self.section)",
  "        self.section, self.size, self.over = bytearray(), 0, False",
  "        return True",
  "    def add(self, block):",
  "        data = self.held + block",
  "        start = 0",
  "        while True:",
  "            at = data.find(self.separator, start)",
  "            if at < 0: break",
  "            self.append(data[start:at + 1])",
  "            if not self.flush(): return False",
  "            start = at + 1",
  "        end = max(start, len(data) - len(self.separator) + 1)",
  "        self.append(data[start:end])",
  "        self.held = data[end:]",
  "        return True",
  "    def finish(self):",
  "        self.append(self.held); self.held = b''",
  "        return self.flush()",
  "def told_to_stop(number, frame): raise SystemExit(128 + number)",
  "def on_stop_signals(action):",
  "    for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT): signal.signal(number, action)",
  // The kernel closes the capture's end of the pipe however the capture ends.
  "def watch(group):",
  "    reader, writer = os.pipe()",
  "    watcher = os.fork()",
  "    if watcher: os.close(reader); return watcher",
  "    try:",
  "        os.setsid(); os.dup2(reader, 0); os.closerange(1, 256)",
  "        os.read(0, 1); os.killpg(group, signal.SIGKILL)",
  "    finally: os._exit(0)",
  "def cancelled():",
  "    try: os.stat(request['name'] + '.cancel', dir_fd=parent, follow_symlinks=False)",
  "    except FileNotFoundError: return False",
  "    return True",
  // Asked first, so that Git can remove its own temporary files.
  "def stop(child):",
  "    on_stop_signals(signal.SIG_IGN)",
  "    try:",
  "        os.killpg(child.pid, signal.SIGTERM)",
  "        until = time.monotonic() + 1",
  "        while time.monotonic() < until: child.poll(); os.killpg(child.pid, 0); time.sleep(0.01)",
  "        os.killpg(child.pid, signal.SIGKILL)",
  "    except (ProcessLookupError, PermissionError): pass",
  "    child.wait()",
  "def produce(output):",
  "    bounds = request['bounded']",
  "    deadline = time.monotonic() + bounds['seconds']",
  "    kept = Sections(output, request['maxBytes'], bounds['sectionBytes']) if 'sectionBytes' in bounds else Lines(output, request['maxBytes'])",
  "    child, running, watcher = None, False, None",
  "    def interrupted():",
  "        if cancelled(): raise SystemExit(75)",
  "        return time.monotonic() >= deadline",
  "    on_stop_signals(told_to_stop)",
  // If the sandbox ignores it, the results of the processes below are lost.
  "    signal.signal(signal.SIGCHLD, signal.SIG_DFL)",
  "    try:",
  "        if interrupted(): return 0, 'time'",
  "        running = True",
  "        child = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c', request['command']], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)",
  "        watcher = watch(child.pid)",
  // Slow to load and needed only for the digest, so load it while Git works.
  "        import hashlib",
  "        pipe = child.stdout.fileno()",
  "        checked, exited = time.monotonic(), False",
  "        while True:",
  "            if time.monotonic() - checked >= 0.1:",
  "                if interrupted(): return 0, 'time'",
  "                checked = time.monotonic()",
  "            if select.select([pipe], [], [], 0.1)[0]:",
  "                block = os.read(pipe, 1048576)",
  "                if not block: break",
  "                if not kept.add(block): return 0, 'size'",
  "            elif exited: break",
  // A helper that outlives Git may hold the pipe open without writing to it.
  "            else: exited = child.poll() is not None",
  "        while True:",
  "            try: status = child.wait(0.1); break",
  "            except subprocess.TimeoutExpired:",
  "                if interrupted(): return 0, 'time'",
  "        running = False",
  "        return status, None if status or kept.finish() else 'size'",
  "    finally:",
  "        if running and child is not None: stop(child)",
  "        if watcher: os.kill(watcher, signal.SIGKILL); os.waitpid(watcher, 0)",
  "        on_stop_signals(told_to_stop)",
];

/** Bounded Git transport backed by one private producer result. All spool
 * operations use no-follow directory descriptors, including cleanup. */
export function gitCommandCapture(input: {
  name: string;
  action: "capture" | "read" | "cleanup";
  bounded?: GitCaptureBounds;
  command?: string;
  maxBytes?: number;
  chunkBytes: number;
  identity?: string;
  sizeBytes?: number;
  sha256?: string;
  offset?: number;
  expected?: number;
}): string {
  const script = [
    "import os, stat, sys, subprocess, base64, json, signal",
    `request = json.loads(${JSON.stringify(JSON.stringify(input))})`,
    // Cleanup owns no children. Bound it in the actual provider process so a
    // slow cleanup cannot strand a semantic timeout with physical work running.
    "if request['action'] == 'cleanup': signal.alarm(5)",
    "parent = directory = output = None",
    "keep = False",
    "def identity(fd):",
    "    info = os.fstat(fd)",
    "    return str(info.st_dev) + ':' + str(info.st_ino)",
    "def remove():",
    "    if directory is None: return",
    "    try: os.unlink('output', dir_fd=directory)",
    "    except FileNotFoundError: pass",
    "    try:",
    "        current = os.stat(request['name'], dir_fd=parent, follow_symlinks=False)",
    "        if str(current.st_dev) + ':' + str(current.st_ino) == identity(directory): os.rmdir(request['name'], dir_fd=parent)",
    "    except FileNotFoundError: pass",
    ...(input.bounded ? BOUNDED_PRODUCER : []),
    "try:",
    "    root = os.path.realpath(os.environ.get('TMPDIR') or '/tmp')",
    "    parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY)",
    "    if request['action'] == 'capture': os.mkdir(request['name'], 0o700, dir_fd=parent)",
    "    directory = os.open(request['name'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)",
    "    if request['action'] != 'capture' and identity(directory) != request['identity']:",
    "        os.close(directory); directory = None; raise ValueError('capture identity changed')",
    "    if request['action'] == 'cleanup':",
    "        remove()",
    "    else:",
    "        if request['action'] == 'capture':",
    "            output = os.open('output', os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)",
    ...(input.bounded
      ? ["            returncode, stopped = produce(output)"]
      : [
          "            returncode, stopped = subprocess.run(['/bin/bash', '--noprofile', '--norc', '-c', request['command']], stdout=output, stderr=subprocess.DEVNULL).returncode, None",
        ]),
    "            os.fchmod(output, 0o400)",
    "        else:",
    "            output = os.open('output', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)",
    "        if not stat.S_ISREG(os.fstat(output).st_mode): raise ValueError('capture is not a file')",
    "        if request['action'] == 'capture':",
    "            os.lseek(output, 0, os.SEEK_SET)",
    "            import hashlib",
    "            digest = hashlib.sha256()",
    "            size = 0",
    "            while True:",
    "                block = os.read(output, 65536)",
    "                if not block: break",
    "                size += len(block); digest.update(block)",
    "            sha = digest.hexdigest()",
    "            status = returncode if returncode >= 0 else 128 - returncode",
    "            offset = 0",
    "            expected = min(size, request['chunkBytes']) if status == 0 and size <= request['maxBytes'] else 0",
    "            keep = status == 0 and request['chunkBytes'] < size <= request['maxBytes']",
    "            sys.stdout.write('__OPENGENI_GIT_SPOOL__' + identity(directory) + '\\n')",
    `            if stopped: sys.stdout.write('${GIT_CAPTURE_STOPPED}' + stopped + '__\\n')`,
    "        else:",
    "            keep = True",
    "            size, sha, status = request['sizeBytes'], request['sha256'], 0",
    "            offset, expected = request['offset'], request['expected']",
    "        os.lseek(output, offset, os.SEEK_SET)",
    "        chunks = []",
    "        remaining = expected",
    "        while remaining:",
    "            block = os.read(output, remaining)",
    "            if not block: break",
    "            chunks.append(block); remaining -= len(block)",
    "        sys.stdout.write('__OPENGENI_GIT_CHUNK_V1__\\t%d\\t%d\\t%s\\t%d\\t%d\\n' % (status, size, sha, offset, expected))",
    "        sys.stdout.write(base64.b64encode(b''.join(chunks)).decode('ascii'))",
    "        sys.stdout.write('\\n__OPENGENI_GIT_CHUNK_END_V1__')",
    "except (OSError, ValueError):",
    "    sys.exit(70)",
    "finally:",
    "    if output is not None: os.close(output)",
    "    if not keep and directory is not None: remove()",
    "    if directory is not None: os.close(directory)",
    "    if parent is not None: os.close(parent)",
  ].join("\n");
  return runtimePython(script);
}

/** Ask the bounded capture of this name to stop (`cancel`), from a separate
 * operation: a provider's cancel only stops waiting for the first one. The
 * request is one empty private file, which `release` removes afterwards. */
export function gitCaptureCancellation(name: string, action: "cancel" | "release"): string {
  return runtimePython(
    [
      "import os, signal",
      "signal.alarm(5)",
      "parent = os.open(os.path.realpath(os.environ.get('TMPDIR') or '/tmp'), os.O_RDONLY | os.O_DIRECTORY)",
      `name = ${JSON.stringify(`${name}.cancel`)}`,
      action === "cancel"
        ? "os.close(os.open(name, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=parent))"
        : ["try: os.unlink(name, dir_fd=parent)", "except FileNotFoundError: pass"].join("\n"),
    ].join("\n"),
  );
}

function runtimePython(script: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // Find only a runtime interpreter, while retaining the provider environment
  // for the original Git producer (credentials, PATH wrappers and TMPDIR).
  return `opengeni_python=$(PATH=/usr/bin:/bin:/usr/local/bin:/run/current-system/sw/bin command -v python3) || exit 127; "$opengeni_python" -I -S -c ${quote(script)}`;
}
