---
"@opengeni/capabilities": patch
---

Updates the YAML reader for OpenAPI documents to js-yaml 4.3.3. Documents that use only standard YAML types read as before. A number written with underscores, such as `1_000`, is now read as text, and nesting deeper than 100 levels is refused.
