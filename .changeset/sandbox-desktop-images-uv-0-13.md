---
---

The headless sandbox and desktop images move uv and uvx from 0.12.24 to 0.13.14, which is built with rustls 0.23.46. With nothing pinned, uv still uses the image's own Python (3.12 headless, 3.13 desktop). When uv has to download a Python, for a bare `uv python install` or a project that needs a newer Python than the image has, it now gets 3.15 instead of 3.14; project pins (`.python-version`, `requires-python`, `--python`) still decide first.

Both images now ship npm 11.21.3 (from 10.9.9) as its own checksum-pinned release, with fixed copies of sigstore, pacote, picomatch, brace-expansion, ip-address and postcss-selector-parser. npm 11 also skips `prepare` scripts under `--ignore-scripts` and needs `--tag` to publish a pre-release version.

The desktop image moves from NodeSource's Node 20 to the headless image's Node 22.24.0, with the same distrusted compiled-in roots removed. Node, npm, npx and corepack now live in /usr/local/bin, with links at their earlier /usr/bin paths, and global npm installs go to /usr/local. Native add-ons built for Node 20 in an existing workspace need `npm rebuild` once.
