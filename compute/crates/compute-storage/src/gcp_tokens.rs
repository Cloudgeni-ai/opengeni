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

    /// A Cloud Storage store opens with given tokens without reading the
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
}
