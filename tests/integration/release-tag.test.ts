import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const validator = resolve(
  import.meta.dirname,
  '../../.github/actions/validate-release-tag.sh',
);

it('checks the tag, event, checkout, main ancestry and package version before publication', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ryro-release-'));
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const validate = (tag: string, sha: string) => {
    const result = spawnSync('bash', [validator], {
      cwd,
      env: { ...env, RELEASE_TAG: tag, RELEASE_SHA: sha },
    });
    if (result.error) throw result.error;
    if (result.status === null)
      throw new Error('validator terminated by signal');
    return result.status;
  };

  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    writeFileSync(join(cwd, 'package.json'), '{"version":"1.2.3"}\n');
    git('add', 'package.json');
    git('commit', '-qm', 'release');
    const release = git('rev-parse', 'HEAD');
    git('tag', '-a', 'v1.2.3', '-m', 'release');
    git('commit', '--allow-empty', '-qm', 'advance main');
    const tip = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', tip);
    expect(validate('v1.2.3', release), 'different checkout').not.toBe(0);

    git('checkout', '-q', '--detach', release);
    expect(validate('v1.2.3', release), 'main advanced after tagging').toBe(0);
    expect(validate('v1.2.3', tip), 'different event SHA').not.toBe(0);
    git('tag', 'v1.2.4');
    expect(validate('v1.2.4', release), 'wrong package version').not.toBe(0);
    git('tag', 'v1.2.3-rc.1');
    expect(validate('v1.2.3-rc.1', release), 'prerelease tag').not.toBe(0);

    git('update-ref', 'refs/remotes/origin/main', release);
    git('checkout', '-q', '--detach', tip);
    git('tag', '-f', 'v1.2.3', tip);
    expect(validate('v1.2.3', tip), 'release outside main').not.toBe(0);
    git('tag', '-d', 'v1.2.3');
    git('branch', 'v1.2.3', tip);
    git('update-ref', 'refs/remotes/origin/main', tip);
    expect(validate('v1.2.3', tip), 'branch with no matching tag').not.toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
