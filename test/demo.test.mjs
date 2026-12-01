/*
 * The reviewer demo must never hold real household data.
 *
 * demo.devswartz.com runs the SAME image as the live app and bind-mounts the
 * SAME real ./config directory; the only thing separating it from the house is
 * which files its environment points at. `CASA_PEOPLE_PATH` was added to
 * src/config.ts with a bare fallback to the real people.yaml and never added
 * to the `demo:` service, so the demo served the real roster — three real
 * names and their device_tracker ids — to an authenticated reviewer.
 *
 * These assertions are about the PROPERTY, not about that one variable: a test
 * that checked only for CASA_PEOPLE_PATH in compose would pass again the next
 * time someone adds a seventh config file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import YAML from 'yaml';
import {
  CONFIG_PATHS, assertFixtureConfig, configPath, fixtureConfigProblems,
} from '../dist/config.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const configDir = join(root, 'config');

const compose = YAML.parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8'));
const demoEnv = compose?.services?.demo?.environment ?? {};
const apiEnv = compose?.services?.api?.environment ?? {};

/** An env lookup over a plain object, for the pure guard. */
const lookupOf = (obj) => (name) =>
  Object.prototype.hasOwnProperty.call(obj, name) ? String(obj[name]) : undefined;

const KEYS = Object.keys(CONFIG_PATHS);

console.log(`      ${KEYS.length} declared config paths · demo env: ${Object.keys(demoEnv).length} vars`);

test('the config-path table is not empty and names an env var and a real default for each', () => {
  // Guards against the table being emptied or the import silently resolving to
  // {} — in which case every loop below would pass having checked nothing.
  assert.ok(KEYS.length >= 6, `expected at least 6 config paths, found ${KEYS.length}`);
  for (const key of KEYS) {
    const { envVar, real } = CONFIG_PATHS[key];
    assert.match(envVar, /^CASA_[A-Z_]+$/, `${key}: odd env var ${envVar}`);
    assert.match(real, /^\/app\/config\/[a-z-]+\.(ya?ml|json)$/, `${key}: odd default ${real}`);
    assert.doesNotMatch(real, /\.example\./, `${key}: the default must be the REAL file`);
  }
});

test('no config path is declared anywhere in src/ except in the table', () => {
  // The actual anti-recurrence assertion. A future config path hard-coded
  // outside CONFIG_PATHS would be invisible to the guard, exactly as
  // peoplePath was — so it fails here instead. Comments are scanned too, on
  // purpose: a quoted config path in src/ is either declared or it is a typo,
  // and a false alarm costs a word of prose while a miss costs the roster.
  const declared = new Set(KEYS.map((k) => CONFIG_PATHS[k].real));
  const found = new Set();
  const srcDir = join(root, 'src');
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length > 5, `expected to scan the src tree, found ${files.length} files`);
  for (const f of files) {
    const text = readFileSync(join(srcDir, f), 'utf8');
    for (const m of text.matchAll(/['"`](\/app\/config\/[^'"`]+)['"`]/g)) found.add(m[1]);
  }
  assert.ok(found.size > 0, 'scanned src/ and found no /app/config literals at all');
  assert.deepEqual(
    [...found].sort(),
    [...declared].sort(),
    'a /app/config path is hard-coded in src/ but not declared in CONFIG_PATHS',
  );
});

test('every declared config path has a committed *.example.* counterpart', () => {
  let checked = 0;
  for (const key of KEYS) {
    const real = basename(CONFIG_PATHS[key].real);
    const example = real.replace(/\.(ya?ml|json)$/, '.example.$1');
    assert.ok(
      existsSync(join(configDir, example)),
      `${key}: config/${example} is missing, so the demo has nothing safe to point at`,
    );
    checked += 1;
  }
  assert.equal(checked, KEYS.length);
});

test('the demo service overrides EVERY config path, with an example that exists', () => {
  let checked = 0;
  for (const key of KEYS) {
    const { envVar } = CONFIG_PATHS[key];
    assert.ok(
      Object.prototype.hasOwnProperty.call(demoEnv, envVar),
      `docker-compose.yml demo: does not set ${envVar}, so it falls through to the real ` +
        `${CONFIG_PATHS[key].real} that the same block bind-mounts`,
    );
    const value = String(demoEnv[envVar]);
    assert.match(value, /\.example\.(ya?ml|json)$/, `demo: ${envVar}=${value} is not an example`);
    assert.ok(existsSync(join(configDir, basename(value))), `demo: ${envVar}=${value} does not exist`);
    checked += 1;
  }
  assert.equal(checked, KEYS.length, 'checked fewer paths than are declared');
});

test('the demo is in fixture mode and the live api is not', () => {
  assert.ok(String(demoEnv.CASA_FIXTURE_FILE ?? '') !== '', 'demo: CASA_FIXTURE_FILE is unset');
  assert.equal(apiEnv.CASA_FIXTURE_FILE, undefined, 'api: must never be in fixture mode');
  // And the demo must carry no credential that could reach the house.
  // CASA_RELOGIN_TOKEN is the shared secret for the agent re-login service on
  // CT105. Its absence is the ONLY thing keeping that control off the public
  // reviewer instance — `enabled()` is false without it and the whole surface
  // 404s — so its absence is asserted, not assumed.
  //
  // CASA_PROMETHEUS_URL is not a secret, but Prometheus holds the names of
  // Notivelo's real users, and the Apps page shows them. src/apps.ts also
  // refuses in fixture mode; this is the other half.
  for (const secret of ['CASA_HA_TOKEN', 'CASA_SURE_KEY', 'ANTHROPIC_API_KEY', 'CASA_SIGNING_SECRET',
                        'CASA_RELOGIN_URL', 'CASA_RELOGIN_TOKEN', 'CASA_PROMETHEUS_URL',
                        // Claude Code from the phone. src/claude.ts refuses in
                        // fixture mode too; this is the other half.
                        'CASA_CLAUDE_RUNNERS']) {
    assert.equal(demoEnv[secret], undefined, `demo: must not set ${secret}`);
  }
});

test("the demo service's own environment passes the guard", () => {
  // The real block out of docker-compose.yml, fed through the real check.
  assert.deepEqual(fixtureConfigProblems(lookupOf(demoEnv)), []);
});

test('fixture mode refuses a config path that falls through to a real file', () => {
  // Exactly the shipped bug: five paths overridden, the sixth left unset.
  const broken = { ...demoEnv };
  delete broken.CASA_PEOPLE_PATH;
  const problems = fixtureConfigProblems(lookupOf(broken));
  assert.equal(problems.length, 1, `expected 1 problem, got ${problems.length}: ${problems}`);
  assert.match(problems[0], /CASA_PEOPLE_PATH/);
  assert.match(problems[0], /people\.yaml/);
  assert.match(problems[0], /fell through/);
  assert.throws(() => assertFixtureConfig(lookupOf(broken)), /CASA_PEOPLE_PATH/);
});

test('fixture mode refuses a config path overridden to a real file', () => {
  for (const key of KEYS) {
    const { envVar, real } = CONFIG_PATHS[key];
    const problems = fixtureConfigProblems(lookupOf({ ...demoEnv, [envVar]: real }));
    assert.equal(problems.length, 1, `${envVar}: expected 1 problem, got ${problems}`);
    assert.match(problems[0], new RegExp(envVar));
    assert.doesNotMatch(problems[0], /fell through/, `${envVar}: an explicit value is not a fallthrough`);
  }
});

test('the fixture file itself may not be a real household config', () => {
  const problems = fixtureConfigProblems(
    lookupOf({ ...demoEnv, CASA_FIXTURE_FILE: '/app/config/home.yaml' }),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /CASA_FIXTURE_FILE/);
});

test('the guard says nothing about a real instance', () => {
  // Outside fixture mode the real files are the point. The api service, whose
  // paths resolve to the real household configs, must pass unremarked.
  assert.deepEqual(fixtureConfigProblems(lookupOf(apiEnv)), []);
  assert.deepEqual(fixtureConfigProblems(lookupOf({})), []);
  // …and resolution still works the ordinary way.
  assert.equal(configPath('peoplePath', lookupOf({})), '/app/config/people.yaml');
  assert.equal(
    configPath('peoplePath', lookupOf({ CASA_PEOPLE_PATH: '/x/y.yaml' })),
    '/x/y.yaml',
  );
});

test('no real household config is committed to this public repo', () => {
  // The demo leak and the repo leak are the same mistake one step apart.
  for (const key of KEYS) {
    const real = basename(CONFIG_PATHS[key].real);
    const ignored = readFileSync(join(root, '.gitignore'), 'utf8');
    assert.match(ignored, new RegExp(`^config/${real.replace('.', '\\.')}$`, 'm'),
      `.gitignore does not exclude config/${real}`);
  }
});
