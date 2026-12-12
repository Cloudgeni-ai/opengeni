//! AF_UNIX sockets that are never inheritable and directories only the
//! current account can use, for the per-command GitHub gateway proxy.
//!
//! `uds_windows` makes its sockets inheritable and only then clears the flag,
//! so a process another command starts in between (Rust starts every child
//! with handle inheritance on) could keep a copy of the proxy's socket. These
//! sockets are created non-inheritable instead. Sockets the listener accepts
//! take that from it, as Rust's own `TcpListener` relies on.

use std::io;
use std::os::windows::ffi::OsStrExt as _;
use std::os::windows::io::{AsRawSocket, AsSocket as _, FromRawSocket as _, IntoRawSocket as _};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;

use uds_windows::{UnixListener, UnixStream};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetHandleInformation, LocalFree, HANDLE, HANDLE_FLAG_INHERIT,
};
use windows_sys::Win32::Networking::WinSock::{
    bind, closesocket, listen, WSAGetLastError, WSASocketW, WSAStartup, AF_UNIX, INVALID_SOCKET,
    SOCKADDR, SOCKADDR_UN, SOCKET, SOCKET_ERROR, SOCK_STREAM, WSADATA, WSA_FLAG_NO_HANDLE_INHERIT,
    WSA_FLAG_OVERLAPPED,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

fn last_socket_error() -> io::Error {
    // SAFETY: reads this thread's last Winsock error.
    io::Error::from_raw_os_error(unsafe { WSAGetLastError() })
}

fn winsock_started() -> io::Result<()> {
    static STARTED: OnceLock<i32> = OnceLock::new();
    let started = *STARTED.get_or_init(|| {
        // SAFETY: WSADATA is plain data the call fills.
        unsafe {
            let mut data: WSADATA = std::mem::zeroed();
            WSAStartup(0x202, &raw mut data)
        }
    });
    match started {
        0 => Ok(()),
        error => Err(io::Error::from_raw_os_error(error)),
    }
}

/// A listening AF_UNIX socket at `path`, never inheritable.
///
/// # Errors
/// The path is not UTF-8 or too long, or the socket could not be created,
/// bound or put to listen.
pub fn bind_unix_listener(path: &Path) -> io::Result<UnixListener> {
    winsock_started()?;
    let mut address = SOCKADDR_UN {
        sun_family: AF_UNIX,
        ..SOCKADDR_UN::default()
    };
    let bytes = path
        .to_str()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not a UTF-8 path"))?
        .as_bytes();
    if bytes.is_empty() || bytes.contains(&0) || bytes.len() >= address.sun_path.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a usable socket path",
        ));
    }
    for (to, from) in address.sun_path.iter_mut().zip(bytes) {
        *to = i8::from_ne_bytes([*from]);
    }
    let length = i32::try_from(std::mem::offset_of!(SOCKADDR_UN, sun_path) + bytes.len() + 1)
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // SAFETY: no protocol info; the returned socket is owned below.
    let socket: SOCKET = unsafe {
        WSASocketW(
            i32::from(AF_UNIX),
            SOCK_STREAM,
            0,
            null(),
            0,
            WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT,
        )
    };
    if socket == INVALID_SOCKET {
        return Err(last_socket_error());
    }
    // SAFETY: `address` outlives the call and `length` is within it; the
    // socket is ours and closed on failure.
    let ready = unsafe {
        bind(socket, (&raw const address).cast::<SOCKADDR>(), length) != SOCKET_ERROR
            && listen(socket, 128) != SOCKET_ERROR
    };
    if !ready {
        let error = last_socket_error();
        // SAFETY: the socket is ours and not used again.
        unsafe { closesocket(socket) };
        return Err(error);
    }
    // SAFETY: the listener takes sole ownership of the socket.
    Ok(unsafe { UnixListener::from_raw_socket(socket as _) })
}

/// Another handle to `stream`, never inheritable.
///
/// # Errors
/// The socket could not be duplicated.
pub fn duplicate_unix_stream(stream: &UnixStream) -> io::Result<UnixStream> {
    // Rust duplicates a socket with `WSA_FLAG_NO_HANDLE_INHERIT`.
    let owned = stream.as_socket().try_clone_to_owned()?;
    // SAFETY: the stream takes sole ownership of the new socket.
    Ok(unsafe { UnixStream::from_raw_socket(owned.into_raw_socket()) })
}

/// Whether a socket handle would be inherited by a process started with
/// handle inheritance.
///
/// # Errors
/// Windows could not read the handle's flags.
pub fn socket_is_inheritable(socket: &impl AsRawSocket) -> io::Result<bool> {
    let mut flags = 0u32;
    // SAFETY: a socket is a kernel handle; the call only reads its flags.
    let read = unsafe { GetHandleInformation(socket.as_raw_socket() as HANDLE, &raw mut flags) };
    if read == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(flags & HANDLE_FLAG_INHERIT != 0)
}

/// The current account's SID, as a string (`S-1-5-21-…`).
fn current_user_sid() -> io::Result<String> {
    let mut token: HANDLE = null_mut();
    // SAFETY: the pseudo handle needs no closing; `token` is closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let sid = token_user_sid(token);
    // SAFETY: `token` was opened above and is not used again.
    unsafe { CloseHandle(token) };
    sid
}

fn token_user_sid(token: HANDLE) -> io::Result<String> {
    let mut needed = 0u32;
    // SAFETY: a size query: no buffer is written.
    unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &raw mut needed) };
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    // u64 words keep TOKEN_USER aligned.
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
    // SAFETY: `buffer` holds at least `needed` bytes.
    if unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            needed,
            &raw mut needed,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the call filled the buffer with a TOKEN_USER, whose SID points
    // into the same buffer.
    let sid = unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut text: windows_sys::core::PWSTR = null_mut();
    // SAFETY: `sid` is valid while `buffer` lives; `text` is freed below.
    if unsafe { ConvertSidToStringSidW(sid, &raw mut text) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: Windows returned a NUL-terminated string, read up to its end.
    let sid = unsafe {
        let mut length = 0;
        while *text.add(length) != 0 {
            length += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(text, length))
    };
    // SAFETY: allocated by ConvertSidToStringSidW and not used again.
    unsafe { LocalFree(text.cast()) };
    Ok(sid)
}

/// Creates the directory `path` with access for the current account only:
/// owned by it, with a protected access list (nothing inherited from the
/// parent) that the files created in it inherit.
///
/// # Errors
/// It exists already (`AlreadyExists`), or could not be created.
pub fn create_owner_only_directory(path: &Path) -> io::Result<()> {
    let sid = current_user_sid()?;
    let sddl: Vec<u16> = format!("O:{sid}D:P(A;OICI;FA;;;{sid})")
        .encode_utf16()
        .chain([0])
        .collect();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `sddl` is NUL-terminated; `descriptor` is freed below.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &raw mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: u32::try_from(std::mem::size_of::<SECURITY_ATTRIBUTES>()).unwrap_or(0),
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: both pointers are valid for the call.
    let created = unsafe { CreateDirectoryW(wide.as_ptr(), &raw const attributes) } != 0;
    let error = io::Error::last_os_error();
    // SAFETY: allocated by the conversion above and not used again.
    unsafe { LocalFree(descriptor) };
    if created {
        Ok(())
    } else {
        Err(error)
    }
}
