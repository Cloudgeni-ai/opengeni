//! How an agent shipped inside an app's MSIX package registers its Chrome
//! Native Messaging host so the browser can see and start it.
//!
//! A packaged desktop app runs in a container that redirects its writes to the
//! per-user registry and to `%LOCALAPPDATA%` into a private copy only the
//! package sees. Chrome reads the real ones, so the ordinary registration is
//! invisible to it. Chrome also cannot start a program inside the package's
//! `WindowsApps` directory by its path; a package makes such a program
//! startable from outside through an execution alias.
//!
//! So a packaged agent:
//! - names its execution alias (`%LOCALAPPDATA%\Microsoft\WindowsApps\<alias>`)
//!   as the host program, which starts the agent inside its package;
//! - writes the manifest file under the profile's `.config`, which the
//!   container does not redirect;
//! - needs the package to turn off registry write virtualization
//!   (`desktop6:RegistryWriteVirtualization` set to `disabled`, with the
//!   `unvirtualizedResources` restricted capability), so the browser's
//!   `NativeMessagingHosts` key lands in the real registry.
//!
//! The package manifest says whether both declarations are there; without them
//! the agent reports exactly what the package is missing instead of writing a
//! registration no browser can see.

use std::path::{Path, PathBuf};

use quick_xml::escape::unescape;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};

/// Where a packaged agent's Native Messaging host is registered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PackagedHostTarget {
    /// The program the browser starts: the package's execution alias.
    pub(crate) launch_path: PathBuf,
    /// Where the manifest files go, outside the container's redirection.
    pub(crate) manifest_directory: PathBuf,
}

/// What keeps a packaged agent's registration from reaching the browser.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum PackagedHostProblem {
    /// The package manifest could not be read or parsed.
    #[error("the app package's manifest could not be read: {0}")]
    ManifestUnreadable(String),
    /// The agent's executable is not inside the package directory.
    #[error("the agent at {binary} is not inside its app package at {package}")]
    OutsidePackage { binary: String, package: String },
    /// The package does not declare what the browser needs.
    #[error(
        "the app package hides the browser registration from the browser; its manifest must {}",
        missing_declarations(*.missing_alias, *.registry_virtualized, .executable)
    )]
    MissingDeclarations {
        executable: String,
        missing_alias: bool,
        registry_virtualized: bool,
    },
}

fn missing_declarations(
    missing_alias: bool,
    registry_virtualized: bool,
    executable: &str,
) -> String {
    let mut needs = Vec::new();
    if missing_alias {
        needs.push(format!(
            "declare an execution alias (uap3:AppExecutionAlias) for {executable}"
        ));
    }
    if registry_virtualized {
        needs.push(
            "turn off registry write virtualization (desktop6:RegistryWriteVirtualization \
             set to disabled, with the unvirtualizedResources restricted capability)"
                .to_string(),
        );
    }
    needs.join(" and ")
}

/// The package declarations that matter for the browser registration.
#[derive(Debug, Default, PartialEq, Eq)]
struct PackageDeclarations {
    /// `(executable relative to the package, alias file name)`.
    aliases: Vec<(String, String)>,
    registry_write_virtualization_disabled: bool,
}

/// Plans the registration for the agent at `binary` inside the package
/// installed at `package_root`, whose `AppxManifest.xml` is `manifest`.
/// `local_app_data` is `%LOCALAPPDATA%` and `home` the profile directory.
pub(crate) fn packaged_host_target(
    package_root: &Path,
    manifest: &str,
    binary: &Path,
    local_app_data: &Path,
    home: &Path,
) -> Result<PackagedHostTarget, PackagedHostProblem> {
    let executable = package_relative(package_root, binary).ok_or_else(|| {
        PackagedHostProblem::OutsidePackage {
            binary: binary.display().to_string(),
            package: package_root.display().to_string(),
        }
    })?;
    let declarations = read_declarations(manifest)?;
    let alias = declarations
        .aliases
        .iter()
        .find(|(target, _)| same_package_path(target, &executable))
        .map(|(_, alias)| alias.clone());
    match alias {
        Some(alias) if declarations.registry_write_virtualization_disabled => {
            Ok(PackagedHostTarget {
                launch_path: local_app_data
                    .join("Microsoft")
                    .join("WindowsApps")
                    .join(alias),
                manifest_directory: home
                    .join(".config")
                    .join("opengeni")
                    .join("NativeMessagingHosts"),
            })
        }
        alias => Err(PackagedHostProblem::MissingDeclarations {
            executable,
            missing_alias: alias.is_none(),
            registry_virtualized: !declarations.registry_write_virtualization_disabled,
        }),
    }
}

/// `binary` relative to `package_root`, with backslashes, compared without
/// regard to case as Windows paths are; `None` outside the package.
pub(crate) fn package_relative(package_root: &Path, binary: &Path) -> Option<String> {
    let root = windows_path_text(package_root);
    let root = root.trim_end_matches('\\');
    let binary = windows_path_text(binary);
    let prefix = binary.get(..root.len())?;
    let rest = binary.get(root.len()..)?;
    (prefix.eq_ignore_ascii_case(root) && rest.starts_with('\\'))
        .then(|| rest.trim_start_matches('\\').to_string())
        .filter(|rest| !rest.is_empty())
}

fn windows_path_text(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    // `current_exe` and `canonicalize` can return the verbatim form.
    text.strip_prefix(r"\\?\")
        .map_or(text.clone(), str::to_string)
}

fn same_package_path(left: &str, right: &str) -> bool {
    let normalize = |path: &str| {
        path.replace('/', "\\")
            .trim_start_matches(".\\")
            .to_string()
    };
    normalize(left).eq_ignore_ascii_case(&normalize(right))
}

fn attribute(element: &BytesStart<'_>, name: &[u8]) -> Option<String> {
    element
        .attributes()
        .flatten()
        .find(|attribute| attribute.key.local_name().as_ref() == name)
        .and_then(|attribute| attribute.normalized_value(XmlVersion::Implicit1_0).ok())
        .map(|value| value.trim().to_string())
}

fn read_declarations(manifest: &str) -> Result<PackageDeclarations, PackagedHostProblem> {
    let mut reader = Reader::from_str(manifest);
    let mut declarations = PackageDeclarations::default();
    // The executable of the enclosing Application and alias Extension.
    let mut application_executable: Option<String> = None;
    let mut alias_executable: Option<String> = None;
    // The text so far of the enclosing RegistryWriteVirtualization, still
    // escaped: the reader reports each entity reference as an event of its own.
    let mut registry_virtualization: Option<String> = None;
    loop {
        let event = reader
            .read_event()
            .map_err(|error| PackagedHostProblem::ManifestUnreadable(error.to_string()))?;
        match event {
            Event::Start(ref element) | Event::Empty(ref element) => {
                let empty = matches!(event, Event::Empty(_));
                match element.local_name().as_ref() {
                    b"Application" if !empty => {
                        application_executable = attribute(element, b"Executable");
                    }
                    b"Extension" if !empty => {
                        alias_executable = (attribute(element, b"Category").as_deref()
                            == Some("windows.appExecutionAlias"))
                        .then(|| {
                            attribute(element, b"Executable")
                                .or_else(|| application_executable.clone())
                        })
                        .flatten();
                    }
                    b"ExecutionAlias" => {
                        if let (Some(executable), Some(alias)) =
                            (alias_executable.clone(), attribute(element, b"Alias"))
                        {
                            declarations.aliases.push((executable, alias));
                        }
                    }
                    b"RegistryWriteVirtualization" if !empty => {
                        registry_virtualization = Some(String::new());
                    }
                    _ => {}
                }
            }
            Event::Text(text) => {
                if let Some(value) = registry_virtualization.as_mut() {
                    value.push_str(&text.decode().map_err(|error| {
                        PackagedHostProblem::ManifestUnreadable(error.to_string())
                    })?);
                }
            }
            Event::GeneralRef(reference) => {
                if let Some(value) = registry_virtualization.as_mut() {
                    let name = reference.decode().map_err(|error| {
                        PackagedHostProblem::ManifestUnreadable(error.to_string())
                    })?;
                    value.push('&');
                    value.push_str(&name);
                    value.push(';');
                }
            }
            Event::End(element) => match element.local_name().as_ref() {
                b"Application" => application_executable = None,
                b"Extension" => alias_executable = None,
                b"RegistryWriteVirtualization" => {
                    let value = registry_virtualization.take().unwrap_or_default();
                    let value = unescape(&value).map_err(|error| {
                        PackagedHostProblem::ManifestUnreadable(error.to_string())
                    })?;
                    if value.trim().eq_ignore_ascii_case("disabled") {
                        declarations.registry_write_virtualization_disabled = true;
                    }
                }
                _ => {}
            },
            Event::Eof => return Ok(declarations),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = r"C:\Program Files\WindowsApps\Example.App_1.2.3.0_x64__abc123";

    fn manifest(alias_extension: &str, properties: &str, capabilities: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap3="http://schemas.microsoft.com/appx/manifest/uap/windows10/3"
  xmlns:desktop="http://schemas.microsoft.com/appx/manifest/desktop/windows10"
  xmlns:desktop6="http://schemas.microsoft.com/appx/manifest/desktop/windows10/6"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities">
  <Properties>
    <DisplayName>Example</DisplayName>
    {properties}
  </Properties>
  <Applications>
    <Application Id="App" Executable="app\Example.exe" EntryPoint="Windows.FullTrustApplication">
      <Extensions>
        <uap3:Extension Category="windows.protocol"><uap3:Protocol Name="example" /></uap3:Extension>
        {alias_extension}
      </Extensions>
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" />{capabilities}</Capabilities>
</Package>"#
        )
    }

    const AGENT_ALIAS: &str = r#"<uap3:Extension Category="windows.appExecutionAlias" Executable="app\resources\agent\Example Agent.exe" EntryPoint="Windows.FullTrustApplication">
          <uap3:AppExecutionAlias><desktop:ExecutionAlias Alias="example-agent.exe" /></uap3:AppExecutionAlias>
        </uap3:Extension>"#;
    const UNVIRTUALIZED: &str =
        "<desktop6:RegistryWriteVirtualization>disabled</desktop6:RegistryWriteVirtualization>";
    const CAPABILITY: &str = r#"<rescap:Capability Name="unvirtualizedResources" />"#;

    fn agent() -> PathBuf {
        PathBuf::from(format!(r"{ROOT}\app\resources\agent\Example Agent.exe"))
    }

    fn plan(manifest: &str, binary: &Path) -> Result<PackagedHostTarget, PackagedHostProblem> {
        packaged_host_target(
            Path::new(ROOT),
            manifest,
            binary,
            Path::new(r"C:\Users\Person\AppData\Local"),
            Path::new(r"C:\Users\Person"),
        )
    }

    #[test]
    fn a_declared_package_registers_its_execution_alias_outside_the_redirected_folders() {
        let target = plan(&manifest(AGENT_ALIAS, UNVIRTUALIZED, CAPABILITY), &agent())
            .expect("declared package");
        assert_eq!(
            target.launch_path,
            Path::new(r"C:\Users\Person\AppData\Local")
                .join("Microsoft")
                .join("WindowsApps")
                .join("example-agent.exe")
        );
        assert_eq!(
            target.manifest_directory,
            Path::new(r"C:\Users\Person")
                .join(".config")
                .join("opengeni")
                .join("NativeMessagingHosts")
        );
    }

    #[test]
    fn the_agent_path_matches_its_alias_without_regard_to_case_or_the_verbatim_prefix() {
        let binary = PathBuf::from(format!(
            r"\\?\{}\APP\Resources\Agent\example agent.EXE",
            ROOT.to_lowercase()
        ));
        assert!(plan(&manifest(AGENT_ALIAS, UNVIRTUALIZED, CAPABILITY), &binary).is_ok());
    }

    #[test]
    fn a_default_package_names_both_missing_declarations() {
        let problem = plan(&manifest("", "", ""), &agent()).expect_err("default package");
        assert_eq!(
            problem,
            PackagedHostProblem::MissingDeclarations {
                executable: r"app\resources\agent\Example Agent.exe".to_string(),
                missing_alias: true,
                registry_virtualized: true,
            }
        );
        let message = problem.to_string();
        assert!(message.contains(
            r"execution alias (uap3:AppExecutionAlias) for app\resources\agent\Example Agent.exe"
        ));
        assert!(message.contains("desktop6:RegistryWriteVirtualization"));
    }

    #[test]
    fn an_alias_alone_still_reports_the_virtualized_registry() {
        let problem = plan(&manifest(AGENT_ALIAS, "", ""), &agent()).expect_err("virtualized");
        assert!(matches!(
            problem,
            PackagedHostProblem::MissingDeclarations {
                missing_alias: false,
                registry_virtualized: true,
                ..
            }
        ));
    }

    #[test]
    fn an_alias_for_another_program_does_not_count() {
        let other =
            AGENT_ALIAS.replace(r"app\resources\agent\Example Agent.exe", r"app\Example.exe");
        let problem = plan(&manifest(&other, UNVIRTUALIZED, CAPABILITY), &agent())
            .expect_err("alias for the app");
        assert!(matches!(
            problem,
            PackagedHostProblem::MissingDeclarations {
                missing_alias: true,
                registry_virtualized: false,
                ..
            }
        ));
    }

    #[test]
    fn an_alias_extension_without_its_own_executable_uses_the_application_one() {
        let application_alias = r#"<uap3:Extension Category="windows.appExecutionAlias">
          <uap3:AppExecutionAlias><desktop:ExecutionAlias Alias="example.exe" /></uap3:AppExecutionAlias>
        </uap3:Extension>"#;
        let target = plan(
            &manifest(application_alias, UNVIRTUALIZED, CAPABILITY),
            Path::new(&format!(r"{ROOT}\app\Example.exe")),
        )
        .expect("application alias");
        assert!(target.launch_path.ends_with("example.exe"));
    }

    #[test]
    fn an_agent_outside_the_package_is_reported() {
        let problem = plan(
            &manifest(AGENT_ALIAS, UNVIRTUALIZED, CAPABILITY),
            Path::new(r"C:\Users\Person\AppData\Local\Example\agent.exe"),
        )
        .expect_err("outside");
        assert!(matches!(
            problem,
            PackagedHostProblem::OutsidePackage { .. }
        ));
        // A sibling directory that only shares the prefix is outside too.
        assert!(package_relative(
            Path::new(ROOT),
            Path::new(&format!(r"{ROOT}-other\agent.exe"))
        )
        .is_none());
    }

    #[test]
    fn an_unreadable_manifest_is_reported() {
        assert!(matches!(
            plan("<Package><Properties></Package>", &agent()),
            Err(PackagedHostProblem::ManifestUnreadable(_))
        ));
    }

    #[test]
    fn escaped_characters_are_read_as_what_they_stand_for() {
        let alias = AGENT_ALIAS.replace("Example Agent.exe", "Example &amp; Agent.exe");
        let binary = PathBuf::from(format!(r"{ROOT}\app\resources\agent\Example & Agent.exe"));
        let escaped = UNVIRTUALIZED.replace(">disabled<", ">disa&#98;led<");
        assert!(plan(&manifest(&alias, &escaped, CAPABILITY), &binary).is_ok());

        // The whole text counts, not the part before a reference.
        let longer = UNVIRTUALIZED.replace(">disabled<", ">disabled&amp;<");
        assert!(matches!(
            plan(&manifest(AGENT_ALIAS, &longer, CAPABILITY), &agent()),
            Err(PackagedHostProblem::MissingDeclarations {
                registry_virtualized: true,
                ..
            })
        ));
        let unknown = UNVIRTUALIZED.replace(">disabled<", ">&unknown;<");
        assert!(matches!(
            plan(&manifest(AGENT_ALIAS, &unknown, CAPABILITY), &agent()),
            Err(PackagedHostProblem::ManifestUnreadable(_))
        ));
    }
}
