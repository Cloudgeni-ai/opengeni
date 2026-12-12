---
---

The headless sandbox and desktop images move uv and uvx from 0.12.24 to 0.13.14, which is built with rustls 0.23.46. With nothing pinned and no Python downloaded into the workspace, uv still uses the image's own Python (3.12 headless, 3.13 desktop). When uv has to download a Python, for a bare `uv python install` or a project that needs a newer Python than the image has, it now gets 3.15 instead of 3.14; project pins (`.python-version`, `requires-python`, `--python`) still decide first. uv 0.13 also treats each `-c`/`--override` value as one path and reads source archives more strictly.

Both images now ship npm 11.21.3 (from 10.9.9) as its own checksum-pinned release, with fixed copies of sigstore, pacote, picomatch, brace-expansion, ip-address and postcss-selector-parser. Node stays at 22.24.0 headless and 20 on the desktop. npm 11 skips `prepare` scripts under `--ignore-scripts`, needs `--tag` to publish a pre-release version, warns about unknown `.npmrc` keys, and warns when an install runs dependency scripts not listed in `allowScripts` (the scripts still run).
