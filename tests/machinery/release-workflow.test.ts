import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEMPLATE_ROOT, run, scratch } from './helpers.js';

// release.yml's look-up step: a push to a release channel whose version is already
// released (tagged v<version> plus the channel's tagSuffix on an earlier commit of the
// branch, and on npm unless the package is private) must stop green with a notice;
// anything else must go on to the release-flow action, whose exists-guard refuses a real
// collision. The step's script is read out of the workflow itself and run in a scratch git
// repository, with `npm` stubbed so `npm view` answers without the network.

const WORKFLOW = readFileSync(join(TEMPLATE_ROOT, '.github/workflows/release.yml'), 'utf8');

/** The `run: |` body of the step whose `id:` is `id`, de-indented. */
function stepScript(id: string): string {
  const lines = WORKFLOW.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- id: ${id}`);
  if (at === -1) throw new Error(`no step "${id}" in release.yml`);
  const runAt = lines.findIndex((l, i) => i > at && l.trim() === 'run: |');
  const indent = (lines[runAt + 1] ?? '').search(/\S/);
  const body: string[] = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== '' && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

let s: ReturnType<typeof scratch>;
let repo: string;
let bin: string;

function git(...args: string[]) {
  const r = run('git', args, repo);
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

function commit(version: string, priv: boolean, message: string) {
  const pkg: Record<string, unknown> = { name: '@snackbyte/demo', version };
  if (priv) pkg.private = true;
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(repo, 'change.txt'), message);
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

/** Run the look-up for a push to `branch`, with `npm view` answering `onNpm` (empty: not published). */
function runLookup(onNpm: string, branch: string) {
  const output = join(s.dir, 'github-output');
  writeFileSync(output, '');
  const r = run(
    'bash',
    [
      '-c',
      `set -euo pipefail\nexport PATH="${bin}:$PATH" GITHUB_OUTPUT="${output}" GITHUB_REF_NAME="${branch}" ON_NPM="${onNpm}"\n${stepScript('pkg')}`,
    ],
    repo,
  );
  return { ...r, outputs: readFileSync(output, 'utf8') };
}

function lookup(onNpm: string, branch = 'main'): { outputs: string; stdout: string } {
  const r = runLookup(onNpm, branch);
  expect(r.status, r.stderr).toBe(0);
  return r;
}

beforeEach(() => {
  s = scratch();
  repo = join(s.dir, 'repo');
  bin = join(s.dir, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  // `npm view <name>@<version> version` prints $ON_NPM, or nothing (404) when it is empty
  writeFileSync(
    join(bin, 'npm'),
    '#!/usr/bin/env bash\n[ "$1" = view ] || exit 2\n[ -n "$ON_NPM" ] || exit 1\necho "$ON_NPM"\n',
  );
  chmodSync(join(bin, 'npm'), 0o755);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  // the release channels: main tags v<version>, a pre-release lane tags v<version>-next
  writeFileSync(
    join(repo, 'environments.json'),
    JSON.stringify({
      environments: [
        { name: 'release', branch: 'main', tagSuffix: '' },
        { name: 'next', branch: 'next', tagSuffix: '-next' },
      ],
    }),
  );
});
afterEach(() => s.cleanup());

describe('release.yml look-up: is this push already released?', () => {
  it('reads the step out of the workflow', () => {
    expect(stepScript('pkg')).toContain('merge-base --is-ancestor');
  });

  it('a private package, version tagged on an earlier commit: released, with a notice', () => {
    commit('0.7.0', true, 'release 0.7.0');
    git('tag', 'v0.7.0');
    commit('0.7.0', true, 'docs only');
    const { outputs, stdout } = lookup('');
    expect(outputs).toContain('private=true');
    expect(outputs).toContain('released=true');
    expect(stdout).toContain('::notice::@snackbyte/demo@0.7.0 is already released as v0.7.0');
  });

  it('a bumped version with no tag: goes on to the release', () => {
    commit('0.7.0', true, 'release 0.7.0');
    git('tag', 'v0.7.0');
    commit('0.8.0', true, 'release 0.8.0');
    expect(lookup('').outputs).not.toContain('released=');
  });

  it('a tag on a commit outside this branch: goes on, so the Action refuses the collision', () => {
    commit('0.7.0', true, 'base');
    git('switch', '-q', '-c', 'elsewhere');
    commit('0.8.0', true, 'tagged elsewhere');
    git('tag', 'v0.8.0');
    git('switch', '-q', 'main');
    commit('0.8.0', true, 'same version on main');
    expect(lookup('').outputs).not.toContain('released=');
  });

  it('a public package, tagged and on npm: released', () => {
    commit('1.2.0', false, 'release 1.2.0');
    git('tag', 'v1.2.0');
    commit('1.2.0', false, 'chore');
    const { outputs } = lookup('1.2.0');
    expect(outputs).toContain('private=false');
    expect(outputs).toContain('released=true');
  });

  it('a public package, tagged but never on npm: goes on, so the Action fails loudly', () => {
    commit('1.2.0', false, 'release 1.2.0');
    git('tag', 'v1.2.0');
    commit('1.2.0', false, 'chore');
    expect(lookup('').outputs).not.toContain('released=');
  });

  it('a channel with a tagSuffix, its suffixed tag on an earlier commit: released', () => {
    git('switch', '-q', '-c', 'next');
    commit('0.9.0', true, 'release 0.9.0 on next');
    git('tag', 'v0.9.0-next');
    commit('0.9.0', true, 'docs only');
    const { outputs, stdout } = lookup('', 'next');
    expect(outputs).toContain('released=true');
    expect(stdout).toContain('is already released as v0.9.0-next');
  });

  it('a channel with a tagSuffix, only the unsuffixed tag exists: goes on to the release', () => {
    commit('0.9.0', true, 'release 0.9.0 on main');
    git('tag', 'v0.9.0');
    git('switch', '-q', '-c', 'next');
    commit('0.9.0', true, 'same version on next');
    expect(lookup('', 'next').outputs).not.toContain('released=');
  });

  it('a branch with no row in environments.json: fails loudly, naming the branch', () => {
    commit('0.9.0', true, 'base');
    const r = runLookup('', 'feature');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('release.yml ran on feature, which has no row in environments.json');
  });
});

describe('release.yml wiring: the look-up gates the Action', () => {
  it('the release-flow action step runs only when the look-up found nothing released', () => {
    const lines = WORKFLOW.split('\n');
    const at = lines.findIndex((l) =>
      l.includes('uses: jeff-fichtner/snackbyte-release-flow-action@'),
    );
    expect(at, 'no release-flow action step in release.yml').toBeGreaterThan(-1);
    const stepStart = lines.slice(0, at + 1).findLastIndex((l) => /^ {6}- /.test(l));
    const stepEnd = lines.findIndex((l, i) => i > at && /^ {6}- /.test(l));
    const step = lines.slice(stepStart, stepEnd).join('\n');
    expect(step).toContain("if: steps.pkg.outputs.released != 'true'");
  });
});
