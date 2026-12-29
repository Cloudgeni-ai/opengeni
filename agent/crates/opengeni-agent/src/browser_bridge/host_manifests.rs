//! Registering the native-messaging host with each installed browser.

use serde::Serialize;
use std::path::{Path, PathBuf};

use super::framing::write_public_atomic;
use super::native_host::{extension_origin, is_extension_id};
use super::{BrowserBridgeError, EXTENSION_ID, NATIVE_HOST_NAME, STORE_EXTENSION_ID};

pub(super) struct NativeHostRegistration {
    pub(super) name: String,
    pub(super) origins: Vec<String>,
}

/// Each branded extension gets a separate browser registration (rather than
/// taking the shared name from an existing standalone installation).
pub(super) fn native_hosts(
    ids: &[String],
    standalone_service: bool,
) -> Vec<NativeHostRegistration> {
    let mut hosts: Vec<NativeHostRegistration> = Vec::new();
    for id in ids.iter().filter(|id| {
        is_extension_id(id) && id.as_str() != EXTENSION_ID && id.as_str() != STORE_EXTENSION_ID
    }) {
        let name = format!("{NATIVE_HOST_NAME}.{id}");
        if !hosts.iter().any(|host| host.name == name) {
            hosts.push(NativeHostRegistration {
                name,
                origins: vec![format!("chrome-extension://{id}/")],
            });
        }
    }
    if standalone_service || hosts.is_empty() {
        hosts.push(NativeHostRegistration {
            name: NATIVE_HOST_NAME.to_owned(),
            origins: vec![
                extension_origin(),
                format!("chrome-extension://{STORE_EXTENSION_ID}/"),
            ],
        });
    }
    hosts
}

/// Install the user-scoped Native Messaging manifest for Google Chrome and for
/// any already-present compatible Chromium channels. The manifest points at the
/// exact running agent binary. A branded app registers only its own extension
/// hosts; an ordinary app or standalone service registers Opengeni Browser.
/// A standalone service can also serve explicitly configured branded IDs.
/// `config_dir` binds a desktop runtime's host to its config. A standalone
/// service install uses its ordinary config discovery instead.
///
/// On Windows the browsers find the manifest through the per-user registry, so
/// each manifest file is written under `%LOCALAPPDATA%` and the browser's
/// `NativeMessagingHosts` key names it.
///
/// An agent shipped inside an app's MSIX package registers through the
/// package's execution alias instead, or fails naming the declarations the
/// package lacks (see [`crate::packaged_native_host`]).
pub fn install_native_host_manifests(
    binary_path: &Path,
    home: &Path,
    extra_extension_ids: &[String],
    config_dir: Option<&Path>,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    update_native_host_config(binary_path, home, config_dir)?;
    let hosts = native_hosts(extra_extension_ids, config_dir.is_none());
    #[cfg(windows)]
    {
        let target = windows_host_target(binary_path, home)?;
        install_registered_native_host(
            &target.launch_path,
            &target.manifest_directory,
            &hosts,
            &CurrentUserRegistry,
        )
    }
    #[cfg(not(windows))]
    install_native_host_manifests_in(binary_path, &browser_data_home(home), &hosts)
}

/// The program a Windows browser starts for this agent and where its manifest
/// files go: the agent itself beside `%LOCALAPPDATA%\Opengeni`, or for an agent
/// inside an app package, the package's execution alias.
#[cfg(windows)]
pub(super) fn windows_host_target(
    binary_path: &Path,
    home: &Path,
) -> Result<crate::packaged_native_host::PackagedHostTarget, BrowserBridgeError> {
    use crate::packaged_native_host::{
        packaged_host_target, PackagedHostProblem, PackagedHostTarget,
    };
    let Some(package_root) = opengeni_agent_windows_ffi::current_package_path() else {
        return Ok(PackagedHostTarget {
            launch_path: binary_path.to_path_buf(),
            manifest_directory: browser_data_home(home),
        });
    };
    let manifest = std::fs::read_to_string(package_root.join("AppxManifest.xml"))
        .map_err(|error| PackagedHostProblem::ManifestUnreadable(error.to_string()))
        .map_err(|problem| BrowserBridgeError::Package(problem.to_string()))?;
    packaged_host_target(
        &package_root,
        &manifest,
        binary_path,
        &local_app_data(home),
        home,
    )
    .map_err(|problem| BrowserBridgeError::Package(problem.to_string()))
}

#[cfg(windows)]
pub(super) fn local_app_data(home: &Path) -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join("AppData").join("Local"), PathBuf::from)
}

/// The host only gets its executable identity and the extension origin, not the
/// manifest's path. Key the binding by the executable so another installation
/// cannot redirect it. Keep it outside the app bundle and independent of any
/// browser-specific directory or XDG override.
pub(super) fn native_host_config_path(binary: &Path, home: &Path) -> PathBuf {
    let executable = launchable_program_path(binary);
    let key = blake3::hash(executable.as_os_str().as_encoded_bytes()).to_hex();
    home.join(".config/opengeni/native-hosts")
        .join(format!("{key}.json"))
}

pub(super) fn update_native_host_config(
    binary: &Path,
    home: &Path,
    config_dir: Option<&Path>,
) -> Result<(), BrowserBridgeError> {
    let path = native_host_config_path(binary, home);
    if let Some(config_dir) = config_dir {
        // Chrome need not start the host in the runtime's working directory.
        let config_dir = std::path::absolute(config_dir)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        write_public_atomic(&path, &serde_json::to_vec(&config_dir)?)
    } else {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

pub(super) fn read_native_host_config(
    binary: &Path,
    home: &Path,
) -> Result<Option<PathBuf>, BrowserBridgeError> {
    let body = match std::fs::read(native_host_config_path(binary, home)) {
        Ok(body) => body,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let config_dir: PathBuf = serde_json::from_slice(&body)?;
    if !config_dir.is_absolute() {
        return Err(BrowserBridgeError::Protocol(
            "the registered native host config directory is not absolute".to_string(),
        ));
    }
    Ok(Some(config_dir))
}

pub(super) fn write_native_host_manifest(
    binary_path: &Path,
    directory: &Path,
    host: &NativeHostRegistration,
) -> Result<PathBuf, BrowserBridgeError> {
    let binary = launchable_program_path(binary_path);
    let binary = binary.to_str().ok_or_else(|| {
        BrowserBridgeError::Protocol("agent binary path is not valid UTF-8".to_string())
    })?;
    let body = serde_json::to_vec_pretty(&NativeHostManifest {
        name: &host.name,
        description: "Opengeni attached-browser bridge",
        path: binary,
        kind: "stdio",
        allowed_origins: &host.origins,
    })?;
    let path = directory.join(format!("{}.json", host.name));
    write_public_atomic(&path, &body)?;
    Ok(path)
}

/// The path a manifest names for the agent binary. Chrome on Windows starts a
/// Native Messaging host through `cmd.exe`, which cannot run a program named by
/// a verbatim path (`\\?\C:\…`, the form `canonicalize` returns there): the host
/// never starts and the extension reports a broken connection. The manifest
/// therefore names the ordinary form of the same path.
pub(super) fn launchable_program_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(ordinary) = path.to_str().and_then(ordinary_windows_path) {
        return PathBuf::from(ordinary);
    }
    path.to_path_buf()
}

/// `\\?\C:\dir\file` as `C:\dir\file` and `\\?\UNC\server\share\file` as
/// `\\server\share\file`; `None` when `path` is not such a verbatim path.
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) fn ordinary_windows_path(path: &str) -> Option<String> {
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        return Some(format!(r"\\{share}"));
    }
    let rest = path.strip_prefix(r"\\?\")?;
    let drive = rest.as_bytes();
    (drive.len() >= 3 && drive[0].is_ascii_alphabetic() && drive[1] == b':' && drive[2] == b'\\')
        .then(|| rest.to_string())
}

/// Whether a manifest naming `target` belongs to the agent at `binary_path`:
/// it names this binary, or a program that no longer exists in this agent's
/// own directory (a leftover from before the agent was renamed).
pub(super) fn manifest_points_here(body: &[u8], binary_path: &Path) -> bool {
    let binary_path = launchable_program_path(binary_path);
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|manifest| {
            let target = manifest.get("path")?.as_str()?;
            Some(launchable_program_path(Path::new(target)))
        })
        .is_some_and(|target| {
            target == binary_path || (target.parent() == binary_path.parent() && !target.exists())
        })
}

#[cfg_attr(windows, allow(dead_code))]
pub(super) fn install_native_host_manifests_in(
    binary_path: &Path,
    data_home: &Path,
    hosts: &[NativeHostRegistration],
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    let mut installed = Vec::new();
    for (browser_root, primary) in native_host_browser_roots(data_home) {
        if !primary && !browser_root.exists() {
            continue;
        }
        let directory = browser_root.join("NativeMessagingHosts");
        std::fs::create_dir_all(&directory)?;
        for host in hosts {
            installed.push(write_native_host_manifest(binary_path, &directory, host)?);
        }
        remove_owned_manifests(binary_path, &directory, hosts, |_, _| Ok(()))?;
    }
    Ok(installed)
}

/// Remove the manifests that point at `binary_path`, leaving those another agent
/// on this computer wrote. A manifest that points at a program which no longer
/// exists in this agent's own directory is a leftover from before the agent was
/// renamed, so it is removed too. Returns the removed paths.
pub fn remove_native_host_manifests_for(
    binary_path: &Path,
    home: &Path,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    #[cfg(windows)]
    {
        let target = windows_host_target(binary_path, home)?;
        remove_registered_native_host_for(
            &target.launch_path,
            &target.manifest_directory,
            &CurrentUserRegistry,
        )
    }
    #[cfg(not(windows))]
    remove_native_host_manifests_for_in(binary_path, &browser_data_home(home))
}

#[cfg_attr(windows, allow(dead_code))]
pub(super) fn remove_native_host_manifests_for_in(
    binary_path: &Path,
    data_home: &Path,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    let mut removed = Vec::new();
    for (browser_root, _) in native_host_browser_roots(data_home) {
        removed.extend(remove_owned_manifests(
            binary_path,
            &browser_root.join("NativeMessagingHosts"),
            &[],
            |_, _| Ok(()),
        )?);
    }
    Ok(removed)
}

pub(super) fn is_native_host_name(name: &str) -> bool {
    name == NATIVE_HOST_NAME
        || name
            .strip_prefix(NATIVE_HOST_NAME)
            .and_then(|suffix| suffix.strip_prefix('.'))
            .is_some_and(is_extension_id)
}

/// Reconcile only our host namespace and this executable. `keep` protects the
/// newly written registrations while retiring an old name or changed ID list.
pub(super) fn remove_owned_manifests(
    binary_path: &Path,
    directory: &Path,
    keep: &[NativeHostRegistration],
    unregister: impl Fn(&str, &Path) -> Result<(), BrowserBridgeError>,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut removed = Vec::new();
    for entry in entries {
        let entry = entry?;
        let file_name = entry.file_name();
        let Some(name) = file_name
            .to_str()
            .and_then(|file| file.strip_suffix(".json"))
        else {
            continue;
        };
        if !is_native_host_name(name)
            || keep.iter().any(|host| host.name == name)
            || !entry.file_type()?.is_file()
        {
            continue;
        }
        let path = entry.path();
        let body = match std::fs::read(&path) {
            Ok(body) => body,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if manifest_points_here(&body, binary_path) {
            unregister(name, &path)?;
            match std::fs::remove_file(&path) {
                Ok(()) => removed.push(path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(removed)
}

/// Where a Chromium-family browser on Windows looks up a Native Messaging host:
/// the default value of a per-user registry key, naming the manifest file.
pub(super) trait NativeHostRegistry {
    fn key_exists(&self, key: &str) -> std::io::Result<bool>;
    fn default_value(&self, key: &str) -> std::io::Result<Option<String>>;
    fn set_default_value(&self, key: &str, value: &str) -> std::io::Result<()>;
    fn delete_key(&self, key: &str) -> std::io::Result<()>;
}

#[cfg(windows)]
pub(super) struct CurrentUserRegistry;

#[cfg(windows)]
impl NativeHostRegistry for CurrentUserRegistry {
    fn key_exists(&self, key: &str) -> std::io::Result<bool> {
        opengeni_agent_windows_ffi::current_user_registry::key_exists(key)
    }
    fn default_value(&self, key: &str) -> std::io::Result<Option<String>> {
        opengeni_agent_windows_ffi::current_user_registry::default_value(key)
    }
    fn set_default_value(&self, key: &str, value: &str) -> std::io::Result<()> {
        opengeni_agent_windows_ffi::current_user_registry::set_default_value(key, value)
    }
    fn delete_key(&self, key: &str) -> std::io::Result<()> {
        opengeni_agent_windows_ffi::current_user_registry::delete_key(key)
    }
}

/// The per-user registry roots of the Chromium-family browsers on Windows.
/// Google Chrome (all channels share its key) is always registered, so the
/// bridge works for a Chrome installed later; the others only when present.
pub(super) const WINDOWS_BROWSER_KEYS: [(&str, bool); 4] = [
    (r"Software\Google\Chrome", true),
    (r"Software\Chromium", false),
    (r"Software\Microsoft\Edge", false),
    (r"Software\BraveSoftware\Brave-Browser", false),
];

pub(super) fn windows_host_key(browser_key: &str, host_name: &str) -> String {
    format!(r"{browser_key}\NativeMessagingHosts\{host_name}")
}

/// Writes the manifest into `manifest_directory` and points each browser's
/// host key at it. Returns the manifest path.
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) fn install_registered_native_host(
    binary_path: &Path,
    manifest_directory: &Path,
    hosts: &[NativeHostRegistration],
    registry: &dyn NativeHostRegistry,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    std::fs::create_dir_all(manifest_directory)?;
    let mut installed = Vec::new();
    for host in hosts {
        let manifest = write_native_host_manifest(binary_path, manifest_directory, host)?;
        let value = manifest.to_str().ok_or_else(|| {
            BrowserBridgeError::Protocol("manifest path is not valid UTF-8".to_string())
        })?;
        for (browser_key, primary) in WINDOWS_BROWSER_KEYS {
            if primary || registry.key_exists(browser_key)? {
                registry.set_default_value(&windows_host_key(browser_key, &host.name), value)?;
            }
        }
        installed.push(manifest);
    }
    remove_owned_manifests(binary_path, manifest_directory, hosts, |name, path| {
        unregister_windows_manifest(name, path, registry)
    })?;
    Ok(installed)
}

/// Removes the registration when its manifest points at `binary_path` (or at a
/// renamed predecessor in the same directory), leaving another agent's.
#[cfg_attr(not(windows), allow(dead_code))]
pub(super) fn remove_registered_native_host_for(
    binary_path: &Path,
    manifest_directory: &Path,
    registry: &dyn NativeHostRegistry,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    remove_owned_manifests(binary_path, manifest_directory, &[], |name, path| {
        unregister_windows_manifest(name, path, registry)
    })
}

pub(super) fn unregister_windows_manifest(
    name: &str,
    manifest: &Path,
    registry: &dyn NativeHostRegistry,
) -> Result<(), BrowserBridgeError> {
    for (browser_key, _) in WINDOWS_BROWSER_KEYS {
        let key = windows_host_key(browser_key, name);
        let names_this = registry
            .default_value(&key)?
            .is_some_and(|value| Path::new(&value) == manifest);
        if names_this {
            registry.delete_key(&key)?;
        }
    }
    Ok(())
}

/// The directory under which Chromium-family browsers keep their per-user data
/// for `home`.
#[cfg(target_os = "macos")]
pub(super) fn browser_data_home(home: &Path) -> PathBuf {
    home.join("Library").join("Application Support")
}

/// The directory under which Chromium-family browsers keep their per-user data
/// for `home`: `$XDG_CONFIG_HOME` when set, as the browsers themselves resolve it.
#[cfg(target_os = "linux")]
pub(super) fn browser_data_home(home: &Path) -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join(".config"), PathBuf::from)
}

/// Where this agent keeps its Native Messaging manifest for `home`:
/// `%LOCALAPPDATA%\Opengeni\NativeMessagingHosts`, beside the agent's install
/// directory (`%LOCALAPPDATA%\Opengeni\bin`).
#[cfg(windows)]
pub(super) fn browser_data_home(home: &Path) -> PathBuf {
    local_app_data(home)
        .join("Opengeni")
        .join("NativeMessagingHosts")
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub(super) fn browser_data_home(home: &Path) -> PathBuf {
    home.to_path_buf()
}

#[cfg(target_os = "macos")]
pub(super) fn native_host_browser_roots(applications: &Path) -> Vec<(PathBuf, bool)> {
    vec![
        (applications.join("Google").join("Chrome"), true),
        (applications.join("Google").join("Chrome Beta"), false),
        (applications.join("Chromium"), false),
        (
            applications.join("BraveSoftware").join("Brave-Browser"),
            false,
        ),
        (applications.join("Microsoft Edge"), false),
    ]
}

#[cfg(target_os = "linux")]
pub(super) fn native_host_browser_roots(config: &Path) -> Vec<(PathBuf, bool)> {
    vec![
        (config.join("google-chrome"), true),
        (config.join("google-chrome-beta"), false),
        (config.join("chromium"), false),
        (config.join("BraveSoftware").join("Brave-Browser"), false),
        (config.join("microsoft-edge"), false),
    ]
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(super) fn native_host_browser_roots(_data_home: &Path) -> Vec<(PathBuf, bool)> {
    Vec::new()
}

#[derive(Serialize)]
pub(super) struct NativeHostManifest<'a> {
    pub(super) name: &'a str,
    pub(super) description: &'static str,
    pub(super) path: &'a str,
    #[serde(rename = "type")]
    pub(super) kind: &'static str,
    pub(super) allowed_origins: &'a [String],
}
