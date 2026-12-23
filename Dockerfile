# Build stage: compiles TypeScript and runs the policy self-tests, so a policy
# regression fails the build rather than reaching the container.
# curl: test/machine-lock.test.mjs runs scripts/casa-lock, which calls it.
FROM node:24-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
COPY config ./config
# The demo self-test reads the `demo:` service's environment out of compose and
# asserts it overrides every config path declared in src/config.ts, and reads
# .gitignore to assert no real household config is committable to this public
# repo. Copied into the BUILD stage only; neither ships in the runtime image.
COPY docker-compose.yml .gitignore .env.example ./
# test/library-agent.test.mjs drives the runner's save client against the real
# server routes; test/library.test.mjs reads .env.example. Build stage only.
COPY runner/src/library-save.mjs ./runner/src/
# test/imagegen.test.mjs drives the runner's generate_image client (which uses
# library-save.mjs's HTTP helper) against the real routes. Build stage only.
COPY runner/src/comfy.mjs ./runner/src/
# test/harness.test.mjs drives the runner's harness op and harness_* tools
# against the real routes (docs/image-3d-harness.md §10). Build stage only.
COPY runner/src/harness.mjs ./runner/src/
# test/usage.test.mjs checks the casa and runner weight tables are identical
# (runner/src/allowance.mjs). Build stage only.
COPY runner/src/allowance.mjs ./runner/src/
# test/machine-lock.test.mjs drives scripts/casa-lock through the runner's relay
# (vault.mjs, machine-lock.mjs) against the real routes. Build stage only.
COPY runner/src/vault.mjs runner/src/machine-lock.mjs ./runner/src/
# The image generator's workflow (src/imagegen.ts reads ../workflows/ beside
# dist/). Tests read it here; the runtime stage copies it again below.
COPY workflows ./workflows
# test/pwa.test.mjs reads this Dockerfile to assert its asset-stamp sed still
# covers every module import. Build stage only, like the two files above.
COPY Dockerfile ./
# test/runner-update.test.mjs reads deploy.sh to assert it still hands this
# build the CASA_COMMIT/CASA_HISTORY args, in the format src/build-info.ts
# parses. Build stage only. test/library.test.mjs runs scripts/casa-save,
# test/imagegen.test.mjs runs scripts/casa-image, test/machine-lock.test.mjs scripts/casa-lock.
COPY scripts/deploy.sh scripts/casa-doc scripts/casa-save scripts/casa-image scripts/casa-lock ./scripts/
# test/avatars.test.mjs imports the photo-avatar seed tool. Build stage only (the
# runtime image mounts tools/ when it is run, see the tool header).
COPY tools/seed-avatars.mjs ./tools/
# The icon self-test reads web/assets/icons.js and web/assets/places.js: the
# server names a glyph, the browser owns the SVG and the hue, and nothing but
# a test spanning both files can catch them drifting apart. Copied into the
# BUILD stage for that; the runtime stage copies web/ separately, below.
COPY web ./web
# The collector's contract spans three languages and only one of them is
# compiled here. Two tests read the Swift and ios/COLLECTOR.md to assert the
# server, the page and the app still name `has_credential` the same way — the
# only mechanical check that they have not drifted, since Swift is built in
# CI and not in this image. Copied into the BUILD stage only; it does not
# ship, like docker-compose.yml and .gitignore above.
#
# They are deliberately NOT written to skip when ios/ is absent: a suite that
# quietly runs fewer checks than it claims is how this repo has been bitten
# before, so a missing ios/ fails the build instead — which is exactly what
# it did the first time this COPY was missing.
COPY ios ./ios
# The reviewer demo's sample media (src/media-demo.ts). Tests read it here;
# the runtime stage copies it again below.
COPY demo ./demo
# test/docs.test.mjs renders the real docs/ and runs scripts/casa-doc (copied above).
COPY docs ./docs
COPY test ./test
# The tests make thousands of small sqlite writes and temp dirs; /tmp as a
# build-time tmpfs keeps them off the overlay disk, which is slow on the deploy
# host. (Fixture DBs also skip fsync, see test/wrapped.test.mjs.)
RUN --mount=type=tmpfs,target=/tmp npm run build && npm test && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The built-in town list that names unsaved spots offline (src/area-names.ts,
# docs/area-names.md). Read beside dist/ as ../src/geo; ~600 KB.
COPY src/geo ./src/geo
COPY package.json ./
# Sample books, films and shows for the reviewer demo, ~3 MB, all generated
# (demo/media/LICENSE.md). Served only when CASA_MEDIA_DEMO=1 in fixture
# mode; a real instance never reads it.
COPY demo ./demo
# NOTE: config/ is deliberately NOT copied here. It is bind-mounted read-only
# at /app/config, so the house's policy, user map and home layout live on the
# box and never inside a published image. The BUILD stage above still copies
# it, which is what keeps the policy self-tests running against the real file:
# the gate is unchanged, it just no longer ships in the artifact.
COPY web ./web
# The repo's docs/, read by the Docs reader (src/docs.ts, CASA_DOCS_DIR defaults
# to /app/docs). Baked in rather than mounted so they update with each deploy.
COPY docs ./docs
# The image generator's ComfyUI workflow (src/imagegen.ts, docs/image-gen.md).
COPY workflows ./workflows
# Stamp every asset URL with a hash of the assets themselves.
#
# Cloudflare hands browsers `max-age=14400` for static files whatever the
# origin says, so a changed file behind an UNCHANGED `?v=` is invisible for
# four hours. The version used to be a number bumped by hand, which worked
# exactly until the hand forgot: the live camera view shipped behind a `?v=20`
# that phones had already cached from an earlier build of the same version.
# Now it cannot drift — change any asset and every URL changes with it.
# `find`, not `web/assets/*.js`: the glob does not descend into
# web/assets/vendor/, so a vendored library upgrade would leave the hash
# unchanged and phones would keep the old copy behind Cloudflare's four-hour
# max-age — the same invisible-stale-asset bug this stamping exists to kill.
#
# privacy.html and support.html are stamped too, and their stylesheet lives
# under web/assets/ for the same reason rather than at the web root: as
# `/legal.css` it was in NONE of the three nets — not in the hash, not
# carrying a `?v=`, and not a sed target — so an edit to it was invisible for
# four hours. Those two pages are the privacy policy and support URL Apple's
# reviewer loads, which makes them the worst place in the app to serve a
# stale file from. Anything else referenced from an HTML file must be added
# here and live under web/assets/, or it is in that same position.
#
# The service worker and its offline page are in the hash too, and the worker
# is registered as `/sw.js?v=<hash>` (web/assets/shell.js): its cache is named
# after that version and `activate` drops every other one, so a deploy is
# what invalidates the installed app's cache. The last check below fails the
# build if that URL ever stops being stamped.
RUN V=$(find web/assets web/sw.js web/offline.html -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' \) | sort | xargs cat | md5sum | cut -c1-8) \
 && sed -i "s/?v=[0-9a-f]\+/?v=$V/g" web/index.html web/privacy.html web/support.html web/assets/*.js \
 && echo "asset version: $V" \
 && grep -q "legal.css?v=$V" web/privacy.html \
 && grep -q "legal.css?v=$V" web/support.html \
 && echo "legal.css stamped on both Apple-facing pages" \
 && grep -q "sw.js?v=$V" web/assets/shell.js \
 && grep -q "desktop.css?v=$V" web/index.html \
 && echo "service worker and desktop stylesheet stamped" \
 && echo "$V" > web/asset-version
# `web/asset-version` tells src/static.ts which `?v=` is THIS build's: those
# URLs are served `immutable` (a year, no revalidation), every other one keeps
# `no-cache`. A dev checkout has no such file, so nothing there is immutable.
# The server also lists app.js's whole static import graph as modulepreload
# hints in index.html, read from these stamped files. Fail the build if that
# list is empty or names a URL that is not this build's (each would be a
# second download of the module in the browser).
RUN node --input-type=module -e "const s = await import('./dist/static.js'); const sh = await s.appShell('web'); const bad = sh.preload.filter((u) => !u.endsWith('?v=$(cat web/asset-version)')); if (sh.preload.length < 10 || bad.length) { console.error('modulepreload list wrong:', sh.preload.length, bad); process.exit(1); } console.log('modulepreload: ' + sh.preload.length + ' modules at ?v=' + await s.assetVersion('web'));"
# The commit this image was built from and the ones before it, newest first,
# for the Machines section's "N commits behind" (src/build-info.ts explains
# why the image and not a checkout). scripts/deploy.sh passes both; a build
# without them writes nulls and the page says it does not know main's head.
# Last, so a new commit rebuilds only this one small layer.
ARG CASA_COMMIT=
ARG CASA_HISTORY=
RUN node -e "require('fs').writeFileSync('build-info.json', JSON.stringify({ commit: process.env.CASA_COMMIT || null, history: process.env.CASA_HISTORY || '' }))" \
 && echo "build-info: ${CASA_COMMIT:-unknown commit}"
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
