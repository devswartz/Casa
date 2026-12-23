/*
 * The heavy guard (src/heavy.mjs): the classifier (positives and the
 * negatives that must never wait), and the slots as real lock files in a
 * temp dir: acquire, release, wait-then-allow, wait-then-deny, stale locks,
 * one slot per session, background runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeavyGuard, HeavySlots, classify, defaultSlots, heavyConfig } from '../src/heavy.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'casa-heavy-'));
const bash = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command, ...extra } });
const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';

const POSITIVE = {
  'npm test': 'test', 'npm t': 'test', 'npm run test': 'test', 'npm run test:e2e': 'test', 'npm run e2e': 'test', 'pnpm test': 'test',
  'yarn test --coverage': 'test', 'bun test': 'test', 'pnpm build': 'build', 'npm run build': 'build', 'yarn build:prod': 'build',
  'npm run dev': 'dev', 'npm start': 'dev', 'yarn dev': 'dev', 'pnpm --filter web dev': 'dev', 'npm run storybook': 'dev', 'npm run preview': 'dev',
  vitest: 'test', 'npx vitest run': 'test', 'jest --ci': 'test', 'npx jest': 'test', 'npx playwright test': 'test', 'playwright test --project=chromium': 'test',
  'npx cypress run': 'test', 'cargo test': 'test', 'cargo nextest run': 'test', 'cargo build --release': 'build', 'cargo test --workspace': 'test',
  'dotnet test': 'test', 'dotnet build -c Release': 'build', './gradlew build': 'build', 'gradle test': 'test', 'mvn -q package': 'build', 'mvn verify': 'test',
  pytest: 'test', 'python -m pytest': 'test', 'python3 -m pytest -x': 'test', 'uv run pytest': 'test', 'go test ./...': 'test',
  vite: 'dev', 'npx vite': 'dev', 'vite dev --port 5173': 'dev', 'vite preview': 'dev', 'vite build': 'build', 'next dev': 'dev', 'next build': 'build',
  'webpack serve': 'dev', 'webpack-dev-server': 'dev', 'storybook dev -p 6006': 'dev', 'ng serve': 'dev', 'ng test': 'test',
  'cd web && npm test': 'test', 'FOO=1 CI=true npm test': 'test', 'timeout 600 npm test': 'test', 'nice npm run build': 'build',
  'casa-lock run --machine homepc --lock quiet --reason "perf" -- npm test': 'test', 'timeout 900 casa-lock run --lock gpu --reason x -- npm run build': 'build',
  'bash -c "npm run build"': 'build', 'cmd /c npm run dev': 'dev', 'powershell -Command npm test': 'test', 'npm ci && npm run build': 'build',
  'npm run build 2>&1 | tail -20': 'build', 'cross-env NODE_ENV=test jest': 'test', 'turbo run build': 'build', 'nx test web': 'test',
};
const NEGATIVE = [
  'git status', 'git commit -m "npm test and vite build"', 'git log --grep vitest', 'ls -la', 'grep -r vitest src', 'rg "npm run dev"', 'cat package.json',
  'echo npm test', 'node scripts/build-index.mjs', 'node -e "1"', 'npm install', 'npm ci', 'npm run lint', 'npm run typecheck', 'npx tsc --noEmit',
  'tsc --build', 'npm --version', 'vitest --help', 'cargo fmt', 'cargo check', 'go build ./...', 'go vet ./...', 'dotnet restore', 'pip install -r r.txt',
  'yarn install', 'pnpm add -D vitest', 'npx prettier --write .', 'python script.py', 'docker ps', 'curl -s http://localhost:5173', 'gh pr view',
  'npm view vite version', 'casa-lock status', 'casa-lock run --lock screen --reason "npm test" -- ./shot.sh', 'casa-lock acquire --lock screen --reason "npm test"', 'find . -name "*.test.ts"', 'git diff -- test/x.test.mjs', '',
];
// What a busy machine tells the model to do instead: targeted runs never wait.
const TARGETED = [
  'npx vitest run src/a.test.ts', 'npm test -- test/foo.test.mjs', 'pytest tests/test_x.py::test_a', 'pytest -k login', 'go test -run TestX ./pkg',
  'npx playwright test e2e/login.spec.ts', 'npx jest src/x.test.js', 'dotnet test --filter Name~X', 'npx vitest -t "logs in"',
];

test('classify: heavy runs by command word', () => {
  for (const [cmd, kind] of Object.entries(POSITIVE)) {
    const c = classify(cmd);
    assert.equal(c?.kind, kind, `${cmd} -> ${JSON.stringify(c)}`);
    assert.ok(!c.targeted, `${cmd} is not targeted`);
  }
});

test('classify: ordinary commands, text in strings, and info flags are never heavy', () => {
  for (const cmd of NEGATIVE) assert.equal(classify(cmd), null, cmd);
  assert.equal(classify(undefined), null);
});

test('classify: targeted test runs are recognised (and never wait)', () => {
  for (const cmd of TARGETED) assert.equal(classify(cmd)?.targeted, true, cmd);
  assert.ok(!classify('npx vitest run "src/**/*.test.ts"').targeted, 'a glob is the full suite');
  assert.ok(!classify('go test ./...').targeted);
});

test('config: env wins, then config; defaults max(1, cpus/4) slots and 90 s; bad values warn', () => {
  assert.equal(defaultSlots(2), 1);
  assert.equal(defaultSlots(8), 2);
  assert.equal(defaultSlots(16), 4);
  assert.deepEqual(heavyConfig({}, {}, () => {}, 12), { slots: 3, waitMs: 90_000 });
  assert.deepEqual(heavyConfig({ CASA_RUNNER_HEAVY_SLOTS: '5', CASA_RUNNER_HEAVY_WAIT_SECONDS: '10' }, { heavySlots: 2 }, () => {}, 12), { slots: 5, waitMs: 10_000 });
  assert.deepEqual(heavyConfig({}, { heavySlots: 0, heavyWaitSeconds: 30 }, () => {}, 12), { slots: 0, waitMs: 30_000 });
  const w = [];
  assert.equal(heavyConfig({ CASA_RUNNER_HEAVY_SLOTS: 'lots' }, {}, (m) => w.push(m), 8).slots, 2);
  assert.match(w[0], /CASA_RUNNER_HEAVY_SLOTS=lots/);
});

test('slots: real lock files; a full machine waits, then the run gets the slot freed meanwhile', async () => {
  const dir = tmp();
  const logs = [];
  const slots = new HeavySlots({ dir, slots: 1, log: (m) => logs.push(m) });
  const a = new HeavyGuard({ slots, sid: 'aaaa', owner: 'Notivelo aaaa', waitMs: 3000, pollMs: 20, log: (m) => logs.push(m) });
  const b = new HeavyGuard({ slots, sid: 'bbbb', owner: 'Church bbbb', waitMs: 3000, pollMs: 20, log: (m) => logs.push(m) });
  assert.deepEqual(await a.pre(bash('npm test'), 'tu1'), { continue: true });
  assert.deepEqual(readdirSync(dir), ['slot-0.json']);
  assert.equal(slots.view().used, 1);
  assert.equal(slots.view().runs[0].owner, 'Notivelo aaaa');
  // Ordinary commands never wait, even on a full machine.
  const t0 = Date.now();
  assert.deepEqual(await b.pre(bash('git status'), 'x'), { continue: true });
  assert.deepEqual(await b.pre(bash('npx vitest run src/a.test.ts'), 'x2'), { continue: true });
  assert.ok(Date.now() - t0 < 200);
  const waiting = b.pre(bash('npm run build'), 'tu2');
  setTimeout(() => a.post({ hook_event_name: 'PostToolUse', tool_use_id: 'tu1', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok' } }), 150);
  assert.deepEqual(await waiting, { continue: true });
  assert.equal(slots.view().runs[0].owner, 'Church bbbb');
  assert.ok(logs.some((m) => /slot 1\/1 to Church bbbb: npm run build/.test(m)));
  b.post({ hook_event_name: 'PostToolUseFailure', tool_use_id: 'tu2', error: 'exit 1' });
  assert.equal(slots.view().used, 0);
});

test('slots: after the wait, a clear deny naming the owners and what to do instead', async () => {
  const dir = tmp();
  const logs = [];
  const slots = new HeavySlots({ dir, slots: 2, log: (m) => logs.push(m) });
  const owners = ['Notivelo 11111111', 'Church 22222222'].map((o, i) => new HeavyGuard({ slots, sid: `s${i}`, owner: o, waitMs: 100, pollMs: 20 }));
  await owners[0].pre(bash('npx playwright test'), 'p');
  await owners[1].pre(bash('npm run dev', { run_in_background: true }), 'd');
  const c = new HeavyGuard({ slots, sid: 's3', owner: 'Casa 33333333', waitMs: 150, pollMs: 20, log: (m) => logs.push(m) });
  const t0 = Date.now();
  const r = await c.pre(bash('cargo test'), 'c');
  assert.ok(Date.now() - t0 >= 140, 'it waited');
  assert.ok(denied(r));
  const why = r.hookSpecificOutput.permissionDecisionReason;
  assert.match(why, /machine busy: 2 heavy runs in progress \(Notivelo 11111111: playwright test; Church 22222222: npm run dev\)/);
  assert.match(why, /targeted tests/);
  assert.ok(logs.some((m) => /heavy: denied Casa 33333333: cargo test/.test(m)));
  // Not a shell tool, or an abort while waiting: allowed (the tool will not run anyway).
  assert.deepEqual(await c.pre({ tool_name: 'Read', tool_input: { file_path: 'x' } }, 'r'), { continue: true });
  const ac = new AbortController();
  const p = c.pre(bash('cargo test'), 'c2', { signal: ac.signal });
  ac.abort();
  assert.deepEqual(await p, { continue: true });
});

test('slots: one per session; foreground runs end with the turn; background runs when their task leaves', async () => {
  const slots = new HeavySlots({ dir: tmp(), slots: 1 });
  const g = new HeavyGuard({ slots, sid: 'w', owner: 'P w', waitMs: 50, pollMs: 10 });
  await g.pre(bash('npm run dev', { run_in_background: true }), 'dev');
  g.post({ hook_event_name: 'PostToolUse', tool_use_id: 'dev', tool_input: {}, tool_response: { backgroundTaskId: 'bg1' } });
  // Its own test run shares its slot instead of waiting on itself.
  assert.deepEqual(await g.pre(bash('npm test'), 'test'), { continue: true });
  assert.equal(slots.view().used, 1);
  g.turnEnded();   // the test run was interrupted: no PostToolUse
  assert.equal(slots.view().used, 1, 'the dev server still holds it');
  assert.equal(slots.view().runs[0].background, true);
  g.bgTasks(['bg1']);
  assert.equal(slots.view().used, 1);
  g.bgTasks([]);
  assert.equal(slots.view().used, 0, 'released when its background task ended');
  // A command the CLI moved to the background (no run_in_background flag) holds until its task goes too.
  await g.pre(bash('npm run build'), 'b');
  g.post({ hook_event_name: 'PostToolUse', tool_use_id: 'b', tool_response: { backgroundTaskId: 'bg2' } });
  g.turnEnded();
  assert.equal(slots.view().used, 1);
  g.ended();
  assert.equal(slots.view().used, 0, 'the session ended');
});

test('stale locks: a dead runner\'s slot, an old slot and an unreadable one are released; a fresh unreadable one is not', async () => {
  const dir = tmp();
  const logs = [];
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  writeFileSync(join(dir, 'slot-0.json'), JSON.stringify({ sid: 'x', owner: 'old runner', what: 'npm test', runner: Number(dead.stdout), at: Date.now() }));
  writeFileSync(join(dir, 'slot-1.json'), JSON.stringify({ sid: 'y', owner: 'forgotten', what: 'vite', runner: process.pid, at: Date.now() - 4 * 3_600_000 }));
  writeFileSync(join(dir, 'slot-2.json'), '');
  utimesSync(join(dir, 'slot-2.json'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  writeFileSync(join(dir, 'slot-3.json'), '');
  const slots = new HeavySlots({ dir, slots: 4, log: (m) => logs.push(m) });
  const l = slots.list();
  assert.deepEqual(l.map((e) => e.i), [3], 'only the fresh (being written) one stays');
  assert.ok(logs.some((m) => /stale slot 0 \(old runner: npm test\): its runner process \d+ is gone/.test(m)));
  assert.ok(logs.some((m) => /stale slot 1 \(forgotten: vite\): older than 180 min/.test(m)));
  assert.ok(logs.some((m) => /unreadable lock/.test(m)));
  // A live slot of ANOTHER runner process (alive) is respected.
  writeFileSync(join(dir, 'slot-0.json'), JSON.stringify({ sid: 'z', owner: 'other runner', what: 'npm test', runner: process.ppid, at: Date.now() }));
  assert.deepEqual(slots.list().map((e) => e.i), [0, 3]);
});

test('slots: two holders racing for the last slot: exactly one wins (O_EXCL)', async () => {
  const dir = tmp();
  const s1 = new HeavySlots({ dir, slots: 1 });
  const s2 = new HeavySlots({ dir, slots: 1 });
  const got = [s1.tryAcquire({ sid: 'a', owner: 'a', what: 'x' }), s2.tryAcquire({ sid: 'b', owner: 'b', what: 'y' })];
  assert.deepEqual(got, [0, null]);
});

test('classify: media renders, through scripts and wrappers; never mentions of ffmpeg', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'build_clips.py'), 'import subprocess\nsubprocess.run(["ffmpeg", "-i", "a.mp4", "b.mp4"])\n');
  writeFileSync(join(dir, 'tidy.py'), 'print("hello")\n');
  const media = [
    'python3 marketing/scripts/v1/assemble.py --out final.mp4', 'ffmpeg -i in.mp4 -c:v libx264 out.mp4', 'timeout 600 ffmpeg -i a b',
    'find . -name "*.mov" -exec ffmpeg -i {} {}.mp4 \;', 'ls *.mov | xargs -n1 ffmpeg -i', 'bash -c "python3 render_cut.py"',
    './assemble.py', 'uv run assemble.py', 'python3 build_clips.py', 'cd x && python video_encode.py',
  ];
  for (const cmd of media) assert.equal(classify(cmd, 0, { cwd: dir })?.kind, 'media', cmd);
  const not = ['ffmpeg -version', 'ffmpeg -codecs', 'grep ffmpeg x', 'which ffmpeg', 'git commit -m "ffmpeg fix"', 'python3 tidy.py', 'python3 -c "import ffmpeg"', 'cat assemble.py'];
  for (const cmd of not) assert.equal(classify(cmd, 0, { cwd: dir }), null, cmd);
  // A script seen starting ffmpeg (memcap.mjs learn) is media next time.
  assert.equal(classify('python3 tidy.py', 0, { cwd: dir, learned: new Set(['tidy.py']) })?.kind, 'media');
});
