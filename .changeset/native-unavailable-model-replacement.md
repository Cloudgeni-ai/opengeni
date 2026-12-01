---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A native chat whose stored model the workspace no longer offers now shows, and sends with, the model a new turn would actually run on, as the web session page does. New `useUnavailableModelReplacement` in `@opengeni/react-native` moves a session composer's policy off a model missing from the loaded catalog (the API refuses it with `model_unavailable`) to the workspace's default when selectable, else a selectable connected service, else the first selectable model. A label read from `composer.policy` then names that model. Aliases, connection-owned models, a catalog that hasn't loaded or failed, and a loading draft are left alone; `enabled: false` keeps the model (for example for a failed chat whose Retry re-runs it). The web resolvers `sessionModelMissingFromCatalog` and `unavailableModelReplacement` are now exported from `@opengeni/react/model-policy`, so native hosts reuse them instead of a second resolver.
