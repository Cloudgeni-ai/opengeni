---
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

The worker and API images are each about 200 MB smaller (65 MB compressed). Debian's ffmpeg pulls in Mesa's GPU driver stack through SDL and libGL, and its three largest libraries (Gallium, LLVM and Z3) are only ever loaded by GL/GBM drivers, which neither headless image uses. dpkg now leaves those files out while the packages stay installed, so ffmpeg and ffprobe keep exactly the same codecs, formats and filters, and the image build checks that every library and program still resolves what it links. The exclude is dropped again at the end of the install, so later package installs are complete. The sandbox image drops 69 MB (22 MB compressed) of Python bytecode that is never read: the Azure CLI's optimized (`-O`, `-OO`) copies and the bytecode of bundled libraries' own test suites. The desktop image drops the same Checkov test bytecode (12 MB, 4 MB compressed). Ordinary bytecode stays, because compiling on first use on a fresh box would slow the first `az`, pandas or checkov run by 1 to 5 seconds.
