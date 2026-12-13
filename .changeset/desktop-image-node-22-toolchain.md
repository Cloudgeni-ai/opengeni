---
---

The desktop image moves from NodeSource's Node 20 to the headless image's Node 22.24.0, with the same distrusted roots (emSign) removed from Node's built-in certificate list. node, nodejs, npm, npx and corepack still answer from `/usr/bin`; npm stays at 11.21.3, and `npm i -g` now installs under `/usr/local`. As on the headless image, `apt-get install nodejs` (or a package that needs it) replaces `/usr/bin/node` and `/usr/bin/nodejs` with Debian's own Node, while `node` on PATH stays 22.24.0.

The desktop image now also has a C/C++ toolchain (build-essential, pkgconf) and the Cairo, Pango, JPEG, GIF and SVG headers, so `npm rebuild` can compile native add-ons, including canvas. A desktop workspace that comes back on this image with add-ons built for Node 20 (such as better-sqlite3 or canvas 2) gets a `NODE_MODULE_VERSION` error until `npm rebuild` runs once; compiling from source downloads Node's headers from nodejs.org. Moving a workspace back to an earlier desktop image needs `npm rebuild` too, and there only prebuilt binaries work.
