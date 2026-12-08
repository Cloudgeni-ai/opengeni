---
"@opengeni/runtime": patch
---

Cold restores on OpenSandbox with the desktop image work again. The workspace restore moves an entry by copying and removing it when overlayfs refuses to rename a directory from an image layer (EXDEV), in the swap and in its rollback, and the desktop image no longer bakes files into `/workspace`. A failed restore now logs the end of the restore script's error output, with quoted text and paths left out. The Helm chart gives the pods' IRSA role one stable STS session name (`AWS_ROLE_SESSION_NAME`, the release's name by default, overridable), and the Amazon Bedrock docs explain how to read per-user Bedrock costs in CUR.
