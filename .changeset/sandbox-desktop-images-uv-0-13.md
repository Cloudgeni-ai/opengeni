---
---

The headless sandbox and desktop images move uv and uvx from 0.12.24 to 0.13.14, which is built with rustls 0.23.46. With nothing pinned, uv still uses the image's own Python (3.12 headless, 3.13 desktop). When uv has to download a Python, for a bare `uv python install` or a project that needs a newer Python than the image has, it now gets 3.15 instead of 3.14; project pins (`.python-version`, `requires-python`, `--python`) still decide first.
