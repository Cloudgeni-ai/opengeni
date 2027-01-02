//! Starting a program without copying the agent's memory map.
//!
//! The standard library starts a program with `fork` as soon as a pre-exec hook
//! is registered. `fork` copies the page tables of the whole agent while holding
//! its memory-map lock for writing, so the cost of every command grows with the
//! agent's own memory. Here the child borrows the agent's memory instead
//! (`CLONE_VM | CLONE_VFORK`, what `posix_spawn` does) and only the calling
//! thread waits until the child has called `execve`.
//!
//! The child is also born in its cgroup (`CLONE_INTO_CGROUP`) where the kernel
//! supports it. Moving a process afterwards by writing `cgroup.procs` takes a
//! system-wide lock and waits for an RCU grace period every time.
//!
//! The child runs on a stack of its own and shares everything else, so
//! [`child_main`] must not allocate, panic, or change anything the parent can
//! see except [`ChildPlan::error`].

use std::ffi::{CString, OsStr};
use std::io::{Error, ErrorKind, Result};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd as _, AsRawFd as _, BorrowedFd, FromRawFd as _, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt as _;
use std::ptr;

/// Room for [`child_main`] and the libc wrappers it calls.
const CHILD_STACK_BYTES: usize = 64 * 1024;
/// Where a program is looked up when the child has no `PATH`.
const DEFAULT_PATH: &[u8] = b"/usr/local/bin:/bin:/usr/bin";
/// The first descriptor number that is not stdin, stdout or stderr.
const FIRST_FREE_FD: RawFd = 3;

/// The cgroup a program starts in.
#[derive(Debug, Clone, Copy)]
pub struct SpawnCgroup<'a> {
    /// The cgroup's directory.
    pub dir: BorrowedFd<'a>,
    /// Its `cgroup.procs`, open for writing. Used where the kernel cannot
    /// create a process directly in a cgroup.
    pub procs: BorrowedFd<'a>,
}

/// How [`spawn_sharing_memory`] starts a program.
#[derive(Debug)]
pub struct SpawnOptions<'a> {
    /// The program's stdin, stdout and stderr.
    pub stdio: [BorrowedFd<'a>; 3],
    /// The process group to join; 0 makes the program the leader of a new one.
    pub process_group: i32,
    /// The program's `oom_score_adj`, set best-effort and capped at 1000.
    pub oom_score_adj: Option<u16>,
    /// Placement is an admission boundary: the program never runs elsewhere.
    pub cgroup: Option<SpawnCgroup<'a>>,
}

/// Everything the child reads, prepared before it exists.
struct ChildPlan {
    /// The paths to try, in order.
    programs: Vec<CString>,
    argv: Vec<*const libc::c_char>,
    envp: Vec<*const libc::c_char>,
    cwd: Option<CString>,
    stdio: [RawFd; 3],
    process_group: i32,
    /// The digits to write to `/proc/self/oom_score_adj`.
    oom_score_adj: Option<Vec<u8>>,
    /// Set when the child must still move itself into its cgroup.
    cgroup_procs: Option<RawFd>,
    /// The errno that stopped the child, or 0. The child's only output.
    error: libc::c_int,
}

/// Starts `command`'s program, with its arguments, working directory and
/// environment changes, and returns its process ID. The caller owns the child
/// and must reap it. The call returns once the program runs, so a program that
/// cannot be started is this call's error, as with `Command::spawn`.
///
/// Like the standard library it gives the program default `SIGPIPE` handling
/// and an empty signal mask, and looks a bare name up in the child's `PATH`.
/// Only the parts of `command` that can be read back are used: its stdio,
/// process group, credentials, pre-exec hooks and a cleared environment are
/// not, so callers must pass those in `options` or not use them.
///
/// # Errors
///
/// A string with a NUL byte, or the OS error that stopped the child before its
/// program ran.
pub fn spawn_sharing_memory(
    command: &std::process::Command,
    options: &SpawnOptions<'_>,
) -> Result<u32> {
    let mut environment: std::collections::BTreeMap<_, _> = std::env::vars_os().collect();
    for (name, value) in command.get_envs() {
        match value {
            Some(value) => environment.insert(name.to_owned(), value.to_owned()),
            None => environment.remove(name),
        };
    }
    let programs = candidates(
        command.get_program(),
        environment
            .get(OsStr::new("PATH"))
            .map(|path| path.as_bytes()),
    )?;
    let args = std::iter::once(command.get_program())
        .chain(command.get_args())
        .map(|arg| c_string(arg.as_bytes()))
        .collect::<Result<Vec<_>>>()?;
    let env = environment
        .iter()
        .map(|(name, value)| c_string(&[name.as_bytes(), b"=", value.as_bytes()].concat()))
        .collect::<Result<Vec<_>>>()?;
    let cwd = command
        .get_current_dir()
        .map(|cwd| c_string(cwd.as_os_str().as_bytes()))
        .transpose()?;

    // The child replaces 0, 1 and 2 one after another, so no source may be one
    // of them.
    let mut moved = Vec::new();
    let mut stdio = [0; 3];
    for (slot, fd) in stdio.iter_mut().zip(options.stdio) {
        *slot = if fd.as_raw_fd() < FIRST_FREE_FD {
            moved.push(duplicate_above_stdio(fd)?);
            moved[moved.len() - 1].as_raw_fd()
        } else {
            fd.as_raw_fd()
        };
    }

    let mut plan = ChildPlan {
        programs,
        argv: null_terminated(&args),
        envp: null_terminated(&env),
        cwd,
        stdio,
        process_group: options.process_group,
        oom_score_adj: options
            .oom_score_adj
            .map(|score| score.min(1000).to_string().into_bytes()),
        cgroup_procs: None,
        error: 0,
    };
    let pid = start_child(&mut plan, options.cgroup)?;
    if plan.error != 0 {
        reap(pid);
        return Err(Error::from_raw_os_error(plan.error));
    }
    Ok(pid.unsigned_abs())
}

/// Opens a handle that becomes readable when the child `pid` exits.
///
/// # Errors
///
/// The OS error, `ENOSYS` before Linux 5.3.
pub fn open_child_exit(pid: u32) -> Result<OwnedFd> {
    // SAFETY: pidfd_open takes two integers and returns a new descriptor.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    let fd = RawFd::try_from(fd).map_err(|_| Error::from(ErrorKind::InvalidData))?;
    if fd < 0 {
        return Err(Error::last_os_error());
    }
    // SAFETY: the kernel just created this descriptor (close-on-exec) for us.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn c_string(bytes: &[u8]) -> Result<CString> {
    // `Command` replaces a program, argument or directory that holds a NUL byte
    // with this text and remembers privately that it must not start.
    if bytes == b"<string-with-nul>" {
        return Err(nul_error());
    }
    CString::new(bytes).map_err(|_| nul_error())
}

fn nul_error() -> Error {
    Error::new(ErrorKind::InvalidInput, "nul byte found in provided data")
}

fn null_terminated(strings: &[CString]) -> Vec<*const libc::c_char> {
    strings
        .iter()
        .map(|string| string.as_ptr())
        .chain(std::iter::once(ptr::null()))
        .collect()
}

/// The paths `execvp` would try for `program`, in order.
fn candidates(program: &OsStr, path: Option<&[u8]>) -> Result<Vec<CString>> {
    let program = program.as_bytes();
    if program.is_empty() {
        return Err(Error::from_raw_os_error(libc::ENOENT));
    }
    if program.contains(&b'/') {
        return Ok(vec![c_string(program)?]);
    }
    path.unwrap_or(DEFAULT_PATH)
        .split(|byte| *byte == b':')
        .map(|dir| {
            if dir.is_empty() {
                c_string(program)
            } else {
                c_string(&[dir, b"/", program].concat())
            }
        })
        .collect()
}

fn duplicate_above_stdio(fd: BorrowedFd<'_>) -> Result<OwnedFd> {
    // SAFETY: F_DUPFD_CLOEXEC only creates a new descriptor for an open one.
    let copy = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, FIRST_FREE_FD) };
    if copy < 0 {
        return Err(Error::last_os_error());
    }
    // SAFETY: the descriptor was just created and has no other owner.
    Ok(unsafe { OwnedFd::from_raw_fd(copy) })
}

fn reap(pid: libc::pid_t) {
    // SAFETY: `pid` is our own unreaped child; a null status is allowed.
    while unsafe { libc::waitpid(pid, ptr::null_mut(), 0) } < 0
        && Error::last_os_error().kind() == ErrorKind::Interrupted
    {}
}

/// Creates the child and returns once it has called `execve` or given up.
fn start_child(plan: &mut ChildPlan, cgroup: Option<SpawnCgroup<'_>>) -> Result<libc::pid_t> {
    let mut stack = Vec::<MaybeUninit<u128>>::with_capacity(CHILD_STACK_BYTES / 16);
    let stack_base = stack.as_mut_ptr().cast::<libc::c_void>();
    let plan: *mut ChildPlan = plan;

    // SAFETY: `stack` and `plan` outlive the child's use of them, because
    // CLONE_VFORK suspends this thread until the child has exec'd or exited.
    // Signals stay blocked from before the child exists until it has replaced
    // the agent's handlers, so no handler runs twice on shared memory.
    unsafe {
        let mut all = MaybeUninit::<libc::sigset_t>::uninit();
        let mut previous = MaybeUninit::<libc::sigset_t>::uninit();
        libc::sigfillset(all.as_mut_ptr());
        let blocked = libc::pthread_sigmask(libc::SIG_SETMASK, all.as_ptr(), previous.as_mut_ptr());
        if blocked != 0 {
            return Err(Error::from_raw_os_error(blocked));
        }
        let result = match clone3_child(
            plan,
            stack_base,
            cgroup.map(|cgroup| cgroup.dir.as_fd().as_raw_fd()),
        ) {
            Err(error)
                if !matches!(
                    error.raw_os_error(),
                    Some(libc::EAGAIN | libc::ENOMEM | libc::EBUSY)
                ) =>
            {
                // An older kernel or a sandbox that hides clone3, or one that
                // refuses this placement: the child moves itself, and a move
                // that fails is reported as the reason the program never ran.
                (*plan).cgroup_procs = cgroup.map(|cgroup| cgroup.procs.as_raw_fd());
                let pid = libc::clone(
                    child_entry,
                    stack_base.byte_add(CHILD_STACK_BYTES),
                    libc::CLONE_VM | libc::CLONE_VFORK | libc::SIGCHLD,
                    plan.cast(),
                );
                if pid < 0 {
                    Err(Error::last_os_error())
                } else {
                    Ok(pid)
                }
            }
            result => result,
        };
        libc::pthread_sigmask(libc::SIG_SETMASK, previous.as_ptr(), ptr::null_mut());
        drop(stack);
        result
    }
}

/// The kernel's `struct clone_args`, version 2 (Linux 5.7).
#[repr(C)]
#[derive(Default)]
struct CloneArgs {
    flags: u64,
    pidfd: u64,
    child_tid: u64,
    parent_tid: u64,
    exit_signal: u64,
    stack: u64,
    stack_size: u64,
    tls: u64,
    set_tid: u64,
    set_tid_size: u64,
    cgroup: u64,
}

/// Starts the child with `clone3`, born in the cgroup whose directory is given.
///
/// # Safety
///
/// `plan` and the [`CHILD_STACK_BYTES`] at `stack` must stay valid until this
/// returns, and every signal must be blocked on the calling thread.
unsafe fn clone3_child(
    plan: *mut ChildPlan,
    stack: *mut libc::c_void,
    cgroup: Option<RawFd>,
) -> Result<libc::pid_t> {
    const CLONE_INTO_CGROUP: u64 = 0x2_0000_0000;
    #[allow(clippy::cast_sign_loss)] // positive flag and signal constants
    let mut args = CloneArgs {
        flags: (libc::CLONE_VM | libc::CLONE_VFORK) as u64,
        exit_signal: libc::SIGCHLD as u64,
        stack: stack as usize as u64,
        stack_size: CHILD_STACK_BYTES as u64,
        ..CloneArgs::default()
    };
    if let Some(cgroup) = cgroup {
        args.flags |= CLONE_INTO_CGROUP;
        args.cgroup = u64::try_from(cgroup).map_err(|_| Error::from(ErrorKind::InvalidInput))?;
    }
    let result = raw_clone3(&args, plan.cast());
    if result < 0 {
        return Err(Error::from_raw_os_error(
            i32::try_from(-result).unwrap_or(libc::EIO),
        ));
    }
    libc::pid_t::try_from(result).map_err(|_| Error::from(ErrorKind::InvalidData))
}

/// The bare `clone3` call. libc has no wrapper, and its generic `syscall` cannot
/// be used: the child returns on a new stack, so it must go straight to
/// [`child_entry`].
///
/// # Safety
///
/// As [`clone3_child`].
#[cfg(target_arch = "x86_64")]
unsafe fn raw_clone3(args: &CloneArgs, plan: *mut libc::c_void) -> i64 {
    let result: i64;
    std::arch::asm!(
        "syscall",
        "test rax, rax",
        "jnz 2f",
        "xor ebp, ebp",
        "mov rdi, r12",
        "call r13",
        "ud2",
        "2:",
        inlateout("rax") libc::SYS_clone3 => result,
        in("rdi") ptr::from_ref(args),
        in("rsi") size_of::<CloneArgs>(),
        in("r12") plan,
        in("r13") child_entry as extern "C" fn(*mut libc::c_void) -> libc::c_int,
        lateout("rcx") _,
        lateout("r11") _,
    );
    result
}

/// See the `x86_64` form.
///
/// # Safety
///
/// As [`clone3_child`].
#[cfg(target_arch = "aarch64")]
unsafe fn raw_clone3(args: &CloneArgs, plan: *mut libc::c_void) -> i64 {
    let result: i64;
    std::arch::asm!(
        "svc #0",
        "cbnz x0, 2f",
        "mov x29, xzr",
        "mov x0, x9",
        "blr x10",
        "brk #1",
        "2:",
        inlateout("x0") ptr::from_ref(args) => result,
        in("x1") size_of::<CloneArgs>(),
        in("x8") libc::SYS_clone3,
        in("x9") plan,
        in("x10") child_entry as extern "C" fn(*mut libc::c_void) -> libc::c_int,
    );
    result
}

/// Other architectures always take the `clone` path.
///
/// # Safety
///
/// Always safe.
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
unsafe fn raw_clone3(_args: &CloneArgs, _plan: *mut libc::c_void) -> i64 {
    -i64::from(libc::ENOSYS)
}

/// The child's first and only function. Never returns.
extern "C" fn child_entry(plan: *mut libc::c_void) -> libc::c_int {
    // SAFETY: the parent is suspended and passed its exclusive plan, which the
    // child alone uses until it execs or exits.
    unsafe {
        let plan = &mut *plan.cast::<ChildPlan>();
        plan.error = child_main(plan);
        libc::_exit(127)
    }
}

/// Turns the child into the requested program; returns only the errno that
/// stopped it. A failing step leaves a nonzero error even if libc reports none.
///
/// # Safety
///
/// Runs only in the child, on shared memory: system calls and reads only.
unsafe fn child_main(plan: &ChildPlan) -> libc::c_int {
    // First, so a process that is not in its cgroup does nothing else.
    if let Some(procs) = plan.cgroup_procs {
        // "0" is the writing process.
        while libc::write(procs, b"0".as_ptr().cast(), 1) != 1 {
            let error = errno();
            if error != libc::EINTR {
                return error;
            }
        }
    }
    if let Some(score) = &plan.oom_score_adj {
        // Best-effort: hardening never stops a program. The kernel keeps a
        // vfork child's score apart from the parent whose memory it borrows.
        let fd = libc::open(
            c"/proc/self/oom_score_adj".as_ptr(),
            libc::O_WRONLY | libc::O_CLOEXEC,
        );
        if fd >= 0 {
            libc::write(fd, score.as_ptr().cast(), score.len());
            libc::close(fd);
        }
    }
    let mut target = 0;
    while target < FIRST_FREE_FD {
        // The sources are all above 2, so dup2 always clears close-on-exec.
        #[allow(clippy::cast_sign_loss)] // 0, 1 and 2
        let Some(source) = plan.stdio.get(target as usize) else {
            return libc::EBADF;
        };
        while libc::dup2(*source, target) < 0 {
            let error = errno();
            if error != libc::EINTR {
                return error;
            }
        }
        target += 1;
    }
    if let Some(cwd) = &plan.cwd {
        if libc::chdir(cwd.as_ptr()) != 0 {
            return errno();
        }
    }
    if libc::setpgid(0, plan.process_group) != 0 {
        return errno();
    }
    reset_signals();

    let mut denied = false;
    for program in &plan.programs {
        libc::execve(program.as_ptr(), plan.argv.as_ptr(), plan.envp.as_ptr());
        match errno() {
            libc::EACCES => denied = true,
            libc::ENOENT | libc::ENOTDIR => {}
            error => return error,
        }
    }
    if denied {
        libc::EACCES
    } else {
        libc::ENOENT
    }
}

/// Removes the agent's signal handlers, then unblocks every signal. A handler
/// left in place could run in the child on the agent's memory before `execve`
/// resets it. Ignored signals stay ignored across `execve`, except `SIGPIPE`,
/// which the Rust runtime ignored for itself.
///
/// # Safety
///
/// As [`child_main`]. The child's handler table is its own.
unsafe fn reset_signals() {
    let mut default = MaybeUninit::<libc::sigaction>::zeroed().assume_init();
    default.sa_sigaction = libc::SIG_DFL;
    let mut signal = 1;
    while signal <= 64 {
        let mut current = MaybeUninit::<libc::sigaction>::zeroed().assume_init();
        if libc::sigaction(signal, ptr::null(), &raw mut current) == 0
            && current.sa_sigaction != libc::SIG_DFL
            && (current.sa_sigaction != libc::SIG_IGN || signal == libc::SIGPIPE)
        {
            libc::sigaction(signal, &raw const default, ptr::null_mut());
        }
        signal += 1;
    }
    let mut none = MaybeUninit::<libc::sigset_t>::zeroed().assume_init();
    libc::sigemptyset(&raw mut none);
    libc::sigprocmask(libc::SIG_SETMASK, &raw const none, ptr::null_mut());
}

/// The calling thread's errno, never 0.
///
/// # Safety
///
/// Always safe to call; `unsafe` only because it is part of the child's path.
unsafe fn errno() -> libc::c_int {
    match *libc::__errno_location() {
        0 => libc::EIO,
        error => error,
    }
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::io::{Read as _, Write as _};
    use std::os::unix::process::ExitStatusExt as _;
    use std::process::{Command, ExitStatus};

    use super::*;

    fn pipe() -> (File, File) {
        let mut fds = [0; 2];
        // SAFETY: `fds` has room for the two descriptors, which have no other
        // owner.
        unsafe {
            assert_eq!(libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC), 0);
            (File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1]))
        }
    }

    fn wait(pid: u32) -> ExitStatus {
        let mut status = 0;
        let pid = libc::pid_t::try_from(pid).unwrap();
        // SAFETY: `pid` is this test's own unreaped child.
        assert_eq!(unsafe { libc::waitpid(pid, &raw mut status, 0) }, pid);
        ExitStatus::from_raw(status)
    }

    fn start(command: &Command, stdin: &File, stdout: &File, stderr: &File) -> Result<u32> {
        spawn_sharing_memory(
            command,
            &SpawnOptions {
                stdio: [stdin.as_fd(), stdout.as_fd(), stderr.as_fd()],
                process_group: 0,
                oom_score_adj: Some(1000),
                cgroup: None,
            },
        )
    }

    /// Runs `command` with `input` and returns its status, stdout and stderr.
    fn run(command: &Command, input: &[u8]) -> Result<(ExitStatus, String, String)> {
        let (child_in, mut stdin) = pipe();
        let (mut stdout, child_out) = pipe();
        let (mut stderr, child_err) = pipe();
        let pid = start(command, &child_in, &child_out, &child_err)?;
        drop((child_in, child_out, child_err));
        stdin.write_all(input).unwrap();
        drop(stdin);
        let (mut out, mut err) = (String::new(), String::new());
        stdout.read_to_string(&mut out).unwrap();
        stderr.read_to_string(&mut err).unwrap();
        Ok((wait(pid), out, err))
    }

    fn sh(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    #[test]
    fn a_program_gets_its_arguments_environment_directory_and_stdio() {
        let mut command =
            sh("read line; echo \"$line|$0|$ADDED|${HOME-unset}|$(pwd)\"; echo err >&2; exit 7");
        command
            .arg("zero")
            .env("ADDED", "a=b c")
            .env_remove("HOME")
            .current_dir("/usr");
        let (status, out, err) = run(&command, b"in\n").unwrap();
        assert_eq!(status.code(), Some(7));
        assert_eq!(out, "in|zero|a=b c|unset|/usr\n");
        assert_eq!(err, "err\n");
    }

    #[test]
    fn a_program_leads_its_own_group_with_its_own_oom_score_and_clean_signals() {
        let before = std::fs::read_to_string("/proc/self/oom_score_adj").unwrap();
        let (_, out, _) = run(
            &sh("echo $$; cut -d' ' -f5 /proc/$$/stat; cat /proc/$$/oom_score_adj"),
            b"",
        )
        .unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], lines[1], "leads its process group");
        assert_eq!(lines[2], "1000");
        assert_eq!(
            std::fs::read_to_string("/proc/self/oom_score_adj").unwrap(),
            before,
            "the parent keeps its own score"
        );

        // Without a shell in between, which changes its own signals.
        let mut command = Command::new("cat");
        command.arg("/proc/self/status");
        let (_, out, _) = run(&command, b"").unwrap();
        let mask = |name: &str| {
            let line = out.lines().find(|line| line.starts_with(name)).unwrap();
            u64::from_str_radix(line.split_whitespace().nth(1).unwrap(), 16).unwrap()
        };
        assert_eq!(mask("SigBlk"), 0);
        assert_eq!(mask("SigIgn") & (1 << (libc::SIGPIPE - 1)), 0);

        // `cat` ends only if it holds no copy of its own input's write end.
        let (_, out, _) = run(&Command::new("cat"), b"all of it").unwrap();
        assert_eq!(out, "all of it");
    }

    #[test]
    fn a_bare_name_is_looked_up_in_the_childs_own_path() {
        let dir = std::env::temp_dir().join(format!("og-spawn-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink("/bin/sh", dir.join("only-here")).unwrap();
        let mut command = Command::new("only-here");
        command
            .args(["-c", "echo found"])
            .env("PATH", format!("/nonexistent:{}", dir.display()));
        let found = run(&command, b"");
        command.env("PATH", "/nonexistent");
        let missing = run(&command, b"");
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(found.unwrap().1, "found\n");
        assert_eq!(missing.unwrap_err().kind(), ErrorKind::NotFound);
    }

    #[test]
    fn a_program_that_cannot_start_is_the_callers_error() {
        for (command, kind) in [
            (Command::new("/nonexistent/program"), ErrorKind::NotFound),
            (Command::new("/etc/passwd"), ErrorKind::PermissionDenied),
            (Command::new(""), ErrorKind::NotFound),
            (Command::new("nul\0byte"), ErrorKind::InvalidInput),
        ] {
            assert_eq!(run(&command, b"").unwrap_err().kind(), kind, "{command:?}");
        }
        let mut command = sh("exit 0");
        command.arg("nul\0byte");
        assert_eq!(
            run(&command, b"").unwrap_err().kind(),
            ErrorKind::InvalidInput
        );
        let mut command = sh("exit 0");
        command.current_dir("/nonexistent");
        assert_eq!(run(&command, b"").unwrap_err().kind(), ErrorKind::NotFound);
    }

    #[test]
    fn a_program_that_cannot_enter_its_cgroup_never_runs() {
        let root = File::open("/").unwrap();
        let full = std::fs::OpenOptions::new()
            .write(true)
            .open("/dev/full")
            .unwrap();
        let null = File::open("/dev/null").unwrap();
        let marker = std::env::temp_dir().join(format!("og-spawn-ran-{}", std::process::id()));
        let error = spawn_sharing_memory(
            &sh(&format!("touch {}", marker.display())),
            &SpawnOptions {
                stdio: [null.as_fd(); 3],
                process_group: 0,
                oom_score_adj: None,
                cgroup: Some(SpawnCgroup {
                    dir: root.as_fd(),
                    procs: full.as_fd(),
                }),
            },
        )
        .unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ENOSPC));
        assert!(!marker.exists());
    }

    /// Without `clone3` the child still starts, by moving itself.
    #[test]
    fn a_kernel_without_clone_into_cgroup_falls_back_to_moving_the_child() {
        let root = File::open("/").unwrap();
        let path = std::env::temp_dir().join(format!("og-spawn-procs-{}", std::process::id()));
        let procs = File::create(&path).unwrap();
        let null = File::open("/dev/null").unwrap();
        let (mut stdout, child_out) = pipe();
        let pid = spawn_sharing_memory(
            &sh("echo ran"),
            &SpawnOptions {
                stdio: [null.as_fd(), child_out.as_fd(), child_out.as_fd()],
                process_group: 0,
                oom_score_adj: None,
                cgroup: Some(SpawnCgroup {
                    dir: root.as_fd(),
                    procs: procs.as_fd(),
                }),
            },
        )
        .unwrap();
        drop(child_out);
        let mut out = String::new();
        stdout.read_to_string(&mut out).unwrap();
        assert!(wait(pid).success());
        let moved = std::fs::read_to_string(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!((out.as_str(), moved.as_str()), ("ran\n", "0"));
    }

    #[test]
    fn many_threads_can_start_programs_at_once() {
        let threads: Vec<_> = (0..16)
            .map(|thread| {
                std::thread::spawn(move || {
                    for round in 0..40 {
                        let text = format!("{thread}-{round}");
                        let (status, out, _) = run(&sh(&format!("echo {text}")), b"").unwrap();
                        assert!(status.success());
                        assert_eq!(out.trim(), text);
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
    }

    #[test]
    fn the_exit_handle_becomes_readable_when_the_child_exits() {
        let null = File::open("/dev/null").unwrap();
        let pid = start(&sh("sleep 0.2; exit 3"), &null, &null, &null).unwrap();
        let exit = open_child_exit(pid).unwrap();
        let mut poll = libc::pollfd {
            fd: exit.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd.
        unsafe {
            assert_eq!(libc::poll(&raw mut poll, 1, 0), 0, "still running");
            assert_eq!(libc::poll(&raw mut poll, 1, 10_000), 1);
        }
        assert_eq!(wait(pid).code(), Some(3));
    }
}
