//! Access tokens a caller gives a Cloud Storage store
//! ([`ChunkStore::from_url_with_gcp_tokens`](crate::store::ChunkStore::from_url_with_gcp_tokens)),
//! for credentials the object store library cannot read itself, such as
//! workload identity federation's: the control service shares the tokens it
//! uses for its host group with its archive this way.

use std::fmt;
use std::sync::Arc;

use futures::future::BoxFuture;
use object_store::CredentialProvider;
use object_store::gcp::{GcpCredential, GcpCredentialProvider};

/// Why a token could not be had.
pub type TokenError = Box<dyn std::error::Error + Send + Sync>;

/// Where a store's access tokens come from. Each request asks for one, so
/// a source keeps a token until it nears its expiry.
pub trait GcpTokens: Send + Sync + fmt::Debug {
    /// A current access token for Cloud Storage.
    fn token(&self) -> BoxFuture<'_, Result<String, TokenError>>;
}

/// `tokens` as the object store library takes credentials.
pub(crate) fn provider(tokens: Arc<dyn GcpTokens>) -> GcpCredentialProvider {
    Arc::new(Provider(tokens))
}

#[derive(Debug)]
struct Provider(Arc<dyn GcpTokens>);

#[async_trait::async_trait]
impl CredentialProvider for Provider {
    type Credential = GcpCredential;

    async fn get_credential(&self) -> object_store::Result<Arc<GcpCredential>> {
        let bearer = self
            .0
            .token()
            .await
            .map_err(|source| object_store::Error::Generic {
                store: "GCS",
                source,
            })?;
        Ok(Arc::new(GcpCredential { bearer }))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::store::ChunkStore;

    #[derive(Debug, Default)]
    struct Counted(AtomicUsize);

    impl GcpTokens for Counted {
        fn token(&self) -> BoxFuture<'_, Result<String, TokenError>> {
            Box::pin(async move {
                let asked = self.0.fetch_add(1, Ordering::SeqCst);
                if asked == 0 {
                    Ok("federated".to_owned())
                } else {
                    Err("refused".into())
                }
            })
        }
    }

    /// A store's requests carry the tokens the caller gives it, and a token
    /// it cannot have fails the request rather than falling back to
    /// another credential.
    #[tokio::test]
    async fn a_store_uses_the_tokens_it_is_given() {
        let tokens = Arc::new(Counted::default());
        let provider = provider(tokens.clone());
        assert_eq!(provider.get_credential().await.unwrap().bearer, "federated");
        let error = provider.get_credential().await.unwrap_err();
        assert!(error.to_string().contains("refused"), "{error}");
        assert_eq!(tokens.0.load(Ordering::SeqCst), 2);
    }

    /// A Cloud Storage store opens with given tokens without the
    /// environment's credentials, and other stores open as they would.
    #[test]
    fn stores_open_with_given_tokens() {
        let tokens: Arc<dyn GcpTokens> = Arc::new(Counted::default());
        assert!(
            ChunkStore::from_url_with_gcp_tokens("gs://bucket/prefix", tokens.clone())
                .unwrap()
                .is_some()
        );
        assert!(
            ChunkStore::from_url_with_gcp_tokens("not a store", tokens)
                .unwrap()
                .is_none()
        );
    }

    /// gcloud credentials of a kind the Cloud Storage client cannot read,
    /// where it looks for them, stop a store with given tokens from
    /// opening (`object_store` 0.12 reads them all the same): the failure
    /// names the file and what to do.
    #[test]
    fn unreadable_gcloud_credentials_are_named() {
        let home = std::env::temp_dir().join(format!(
            "compute-storage-gcloud-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let file = home.join(crate::builders::GCLOUD_CREDENTIALS);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(
            &file,
            r#"{"type":"external_account","audience":"a","subject_token_type":"t","token_url":"u","credential_source":{"file":"f"}}"#,
        )
        .unwrap();
        let tokens: Arc<dyn GcpTokens> = Arc::new(Counted::default());
        let builder = || {
            crate::builders::gcs_builder(None, Some(tokens.clone()))
                .unwrap()
                .with_bucket_name("bucket")
                // Where object_store would look under `home`, read as it
                // would without one: `$HOME` is the process's.
                .with_application_credentials(file.to_str().unwrap())
        };
        let error = crate::builders::build_gcs_with_credentials(builder(), Some(home.as_os_str()))
            .unwrap_err()
            .to_string();
        assert!(error.contains(&file.display().to_string()), "{error}");
        assert!(error.contains("remove the file"), "{error}");
        let elsewhere = home.join("elsewhere");
        assert!(
            !crate::builders::build_gcs_with_credentials(builder(), Some(elsewhere.as_os_str()))
                .unwrap_err()
                .to_string()
                .contains("remove the file"),
            "a failure with no gcloud credentials there is passed on as it is"
        );
        std::fs::remove_dir_all(&home).unwrap();
    }
}
