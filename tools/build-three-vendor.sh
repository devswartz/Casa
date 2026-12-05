#!/bin/bash
# Rebuild web/assets/vendor/three-viewer.js, the Library's 3D viewer library
# (docs/library.md): three.js + OrbitControls + the GLTF/STL/OBJ/PLY/3MF
# loaders, tree-shaken and minified into ONE local file (no CDN). three is a
# devDependency pinned in package.json; bump it there, run this, commit the
# output. The test suite asserts the bundle exports what library-viewer.js uses.
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(node -p "require('./node_modules/three/package.json').version")
{
  echo "/* three.js r${v#0.} (MIT, (c) 2010-2026 three.js authors) + addons; built by tools/build-three-vendor.sh */"
  npx --yes esbuild@0.25.0 tools/three-viewer-entry.js --bundle --format=esm --minify --legal-comments=none --log-level=warning
} > web/assets/vendor/three-viewer.js
ls -l web/assets/vendor/three-viewer.js
