//! Object store builders configured by settings in place of the
//! environment, or by a token source in place of the provider's own
//! credential chain.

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
