//! Finding and starting installed applications.

use crate::{NativeAdapterError, NativeAdapterErrorCode, NativeAdapterResult};
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::process::Command;

use super::{invalid_action, LINUX_APPLICATION_ACCESSIBILITY_ENVIRONMENT};

pub(super) const APPLICATION_LAUNCH_STARTUP_GRACE: Duration = Duration::from_millis(250);

#[derive(Clone)]
pub(super) struct LinuxApplicationLauncher {
    pub(super) executable: PathBuf,
}

impl LinuxApplicationLauncher {
    pub(super) fn discover() -> Option<Self> {
        ["/usr/bin/gtk-launch", "/usr/local/bin/gtk-launch"]
            .into_iter()
            .map(Path::new)
            .find(|path| is_executable_file(path))
            .map(|path| Self {
                executable: path.to_path_buf(),
            })
    }

    pub(super) async fn launch(&self, application_id: &str) -> NativeAdapterResult<()> {
        validate_linux_application_id(application_id)?;
        let mut command = Command::new(&self.executable);
        command
            .arg(application_id)
            .envs(LINUX_APPLICATION_ACCESSIBILITY_ENVIRONMENT)
            .stdin(opengeni_agent_platform::discarded_stdio())
            .stdout(opengeni_agent_platform::discarded_stdio())
            .stderr(opengeni_agent_platform::discarded_stdio());
        let mut child = command.spawn().map_err(|error| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                format!("start Linux application launcher: {error}"),
                true,
            )
        })?;
        tokio::select! {
            result = child.wait() => {
                let status = result.map_err(|error| {
                    NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        format!("wait for Linux application launcher: {error}"),
                        true,
                    )
                })?;
                if status.success() {
                    Ok(())
                } else {
                    Err(NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        format!("Linux application launcher exited with {status}"),
                        false,
                    ))
                }
            }
            () = tokio::time::sleep(APPLICATION_LAUNCH_STARTUP_GRACE) => {
                tokio::spawn(async move {
                    let _ = child.wait().await;
                });
                Ok(())
            }
        }
    }
}

pub(super) fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

pub(super) fn validate_linux_application_id(application_id: &str) -> NativeAdapterResult<()> {
    let bytes = application_id.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 255
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
    {
        return Err(invalid_action(
            "Linux applicationId must be a desktop-file name using only letters, digits, '.', '_', '+', and '-'",
        ));
    }
    Ok(())
}
