//! Object store builders configured by settings in place of the
//! environment, or by a token source in place of the provider's own
//! credential chain.

use std::ffi::OsStr;
use std::path::Path;
use std::sync::Arc;

use crate::{Error, Result};

/// A Cloud Storage store's builder: with access tokens from `tokens` alone
/// when given, otherwise configured by `settings` or, without them, the
/// environment.
pub(crate) fn gcs_builder(
    settings: Option<&[(String, String)]>,
    tokens: Option<Arc<dyn crate::gcp_tokens::GcpTokens>>,
) -> Result<object_store::gcp::GoogleCloudStorageBuilder> {
    use object_store::gcp::GoogleCloudStorageBuilder;
    match (settings, tokens) {
        (_, Some(tokens)) => {
            Ok(GoogleCloudStorageBuilder::new()
                .with_credentials(crate::gcp_tokens::provider(tokens)))
        }
        (None, None) => Ok(GoogleCloudStorageBuilder::from_env()),
        (Some(settings), None) => configured(
            GoogleCloudStorageBuilder::new(),
            settings,
            "GOOGLE_",
            GoogleCloudStorageBuilder::with_config,
        ),
    }
}

/// Where gcloud keeps its application default credentials, under `home`.
pub(crate) const GCLOUD_CREDENTIALS: &str = ".config/gcloud/application_default_credentials.json";

/// Builds a Cloud Storage store given credentials of its own. `object_store`
/// 0.12 still reads gcloud's application default credentials under `home`
/// (`$HOME`) while it builds one, if there are any, and fails on a kind it
/// cannot read, such as `external_account` (0.14 skips them for a builder
/// given credentials). Such a failure names the file and what to do, not
/// only the parse error.
pub(crate) fn build_gcs_with_credentials(
    builder: object_store::gcp::GoogleCloudStorageBuilder,
    home: Option<&OsStr>,
) -> Result<object_store::gcp::GoogleCloudStorage> {
    builder.build().map_err(|error| {
        let Some(path) = home
            .map(|home| Path::new(home).join(GCLOUD_CREDENTIALS))
            .filter(|path| path.exists())
        else {
            return error.into();
        };
        conflicting_gcloud_credentials(&path, &error)
    })
}

fn conflicting_gcloud_credentials(path: &Path, error: &object_store::Error) -> Error {
    Error::Object(object_store::Error::Generic {
        store: "GCS",
        source: format!(
            "{error}: the Cloud Storage client reads gcloud's application default \
             credentials at {} even when it is given credentials, and cannot read \
             these; remove the file, or run with a HOME that has none",
            path.display()
        )
        .into(),
    })
}

/// `builder` given `settings` as its `from_env` takes the environment:
/// each named with `prefix`, the provider's, by its lowercase name. Others
/// are another provider's, and left out.
pub(crate) fn configured<B, K: std::str::FromStr>(
    builder: B,
    settings: &[(String, String)],
    prefix: &str,
    with: impl Fn(B, K, String) -> B,
) -> Result<B> {
    settings
        .iter()
        .filter(|(name, _)| name.starts_with(prefix))
        .try_fold(builder, |builder, (name, value)| {
            let key = name
                .to_ascii_lowercase()
                .parse()
                .map_err(|_| Error::Invalid("a store setting its provider does not take"))?;
            Ok(with(builder, key, value.clone()))
        })
}
