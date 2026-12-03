import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  ReleaseManager,
  GitHubContext,
  ReleaseConfig,
  ReleaseOptions,
  ReleaseMode,
  Executor,
  addGitConfigEnv,
  parsePackagesInput,
  composeOpamPrMessage,
  DEFAULT_CHANGELOG_PATH,
  tagFromRef,
  parseInput,
  releaseMode,
  resolveUser,
  findDuneRelease
} from './core';
import Fs from 'fs';
import OS from 'os';
import Path from 'path';

function createMockExecutor(overrides: Partial<{
  execResults: Map<string, string>;
  execErrors: Map<string, Error>;
  files: Map<string, string>;
}> = {}): Executor & {
  commands: string[];
  calls: string[][];
  writtenFiles: Map<string, { content: string; options?: { mode?: number } }>;
  deletedFiles: string[];
  createdDirs: string[];
} {
  const execResults = overrides.execResults || new Map();
  const execErrors = overrides.execErrors || new Map();
  const files = overrides.files || new Map();

  const mock = {
    commands: [] as string[],
    calls: [] as string[][],
    writtenFiles: new Map<string, { content: string; options?: { mode?: number } }>(),
    deletedFiles: [] as string[],
    createdDirs: [] as string[],

    exec(file: string, args: string[], _options?: { silent?: boolean }): string {
      const command = [file, ...args].join(' ');
      mock.commands.push(command);
      mock.calls.push([file, ...args]);

      for (const [pattern, error] of execErrors) {
        if (command.includes(pattern)) {
          throw error;
        }
      }

      for (const [pattern, result] of execResults) {
        if (command.includes(pattern)) {
          return result;
        }
      }

      return '';
    },

    fileExists(path: string): boolean {
      return files.has(path);
    },

    readFile(path: string): string {
      const content = files.get(path);
      if (content === undefined) {
        throw new Error(`ENOENT: no such file: ${path}`);
      }
      return content;
    },

    writeFile(path: string, content: string, options?: { mode?: number }): void {
      mock.writtenFiles.set(path, { content, options });
      files.set(path, content);
    },

    mkdirSync(path: string, _options?: { recursive?: boolean }): void {
      mock.createdDirs.push(path);
    },

    unlinkSync(path: string): void {
      mock.deletedFiles.push(path);
      files.delete(path);
    }
  };

  return mock;
}

function createExactMatchExecutor(opts: { failing: string[][]; duneLock?: boolean }, commands: string[][] = []): Executor {
  return {
    exec(file: string, args: string[]): string {
      const argv = [file, ...args];
      commands.push(argv);
      if (opts.failing.some(f => JSON.stringify(f) === JSON.stringify(argv))) {
        throw new Error(`command failed: ${argv.join(' ')}`);
      }
      return '';
    },
    fileExists: (path: string) => Boolean(opts.duneLock) && path === '/workspace/dune.lock',
    readFile: () => '',
    writeFile: () => {},
    mkdirSync: () => {},
    unlinkSync: () => {}
  };
}

const RESTORED_ENV_KEYS = ['GITHUB_TOKEN', 'DUNE_RELEASE_DELEGATE', 'GITHUB_OUTPUT'];

function saveEnv(): () => void {
  const isTracked = (key: string) => key.startsWith('GIT_CONFIG_') || RESTORED_ENV_KEYS.includes(key);
  const saved = Object.entries(process.env).filter(([key]) => isTracked(key));
  return () => {
    for (const key of Object.keys(process.env).filter(isTracked)) {
      delete process.env[key];
    }
    for (const [key, value] of saved) {
      process.env[key] = value;
    }
  };
}

function gitConfigValues(env: NodeJS.ProcessEnv, key: string): string[] {
  const count = Number(env.GIT_CONFIG_COUNT);
  const values: string[] = [];
  for (let i = 0; i < count; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`] === key) {
      values.push(env[`GIT_CONFIG_VALUE_${i}`]!);
    }
  }
  return values;
}

function tokenInGitConfigEnv(token: string): boolean {
  return Object.entries(process.env).some(([key, value]) => key.startsWith('GIT_CONFIG_VALUE_') && value?.includes(token));
}

function createTestContext(overrides: Partial<GitHubContext> = {}): GitHubContext {
  return {
    tag: 'v1.0.0',
    repository: 'testuser/testrepo',
    workspace: '/workspace',
    token: 'test-token',
    ...overrides
  };
}

function createTestConfig(overrides: Partial<ReleaseConfig> = {}): ReleaseConfig {
  return {
    user: 'testuser',
    remote: 'git@github.com:testuser/opam-repository',
    local: '/tmp/opam-repository',
    ...overrides
  };
}

const DRY_RUN: ReleaseMode = { kind: 'dry-run' };
const FULL: ReleaseMode = { kind: 'release', github: 'publish', opam: true };
const DRAFT: ReleaseMode = { kind: 'release', github: 'draft', opam: false };
const VALIDATION_ONLY: ReleaseMode = { kind: 'release', github: 'skip', opam: false };

function createOptions(mode: ReleaseMode, overrides: Partial<ReleaseOptions> = {}): ReleaseOptions {
  return {
    packages: 'pkg',
    changelogPath: null,
    duneConfig: createTestConfig(),
    opamRepository: { owner: 'ocaml', repo: 'opam-repository' },
    mode,
    includeSubmodules: false,
    ...overrides
  };
}

type FlowResult = {
  mock: ReturnType<typeof createMockExecutor>;
  outputs: Record<string, string>;
  error?: Error;
};

async function runFlow(
  mode: ReleaseMode,
  opts: {
    options?: Partial<ReleaseOptions>;
    context?: Partial<GitHubContext>;
    mock?: Parameters<typeof createMockExecutor>[0];
    verbose?: boolean;
    onExec?: (command: string, mock: ReturnType<typeof createMockExecutor>) => void;
  } = {}
): Promise<FlowResult> {
  const outputFile = Path.join(OS.tmpdir(), `gh-output-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  Fs.writeFileSync(outputFile, '');
  const restoreEnv = saveEnv();
  process.env.GITHUB_OUTPUT = outputFile;
  const mock = createMockExecutor({
    ...opts.mock,
    execResults: opts.mock?.execResults ?? new Map([['dune-release --version', '2.0.0']])
  });
  if (opts.onExec) {
    const exec = mock.exec;
    mock.exec = (file, args, options) => {
      opts.onExec!([file, ...args].join(' '), mock);
      return exec(file, args, options);
    };
  }
  const manager = new ReleaseManager(createTestContext(opts.context), opts.verbose ?? false, mock);
  let error: Error | undefined;
  try {
    await manager.runRelease(createOptions(mode, opts.options));
  } catch (e: any) {
    error = e;
  }
  try {
    const raw = Fs.readFileSync(outputFile, 'utf-8');
    const outputs: Record<string, string> = {};
    for (const match of raw.matchAll(/^(\S+?)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
      outputs[match[1]] = match[3];
    }
    return { mock, outputs, error };
  } finally {
    restoreEnv();
    Fs.rmSync(outputFile, { force: true });
  }
}

const subcommands = (calls: string[][]): string[] =>
  calls
    .filter(c => c[0] === 'dune-release' && c[1] !== '--version')
    .map(c => (c[1] === 'opam' ? `opam ${c[2]}` : c[1]));

const findCall = (calls: string[][], subcommand: string): string[] => {
  const call = calls.find(c => c[0] === 'dune-release' && (c[1] === subcommand || `${c[1]} ${c[2]}` === subcommand));
  assert.ok(call, `dune-release ${subcommand} was not run`);
  return call;
};

const tagDeletionCalls = (calls: string[][]): string[][] =>
  calls.filter(c => c.includes('--delete') || (c[1] === 'tag' && c[2] === '-d'));

const tokenPath = Path.join(OS.homedir(), '.config', 'dune', 'github.token');

describe('Release flow', () => {
  test('dry-run lints, builds the archive and packages opam, but publishes and submits nothing', async () => {
    const { mock, outputs, error } = await runFlow(DRY_RUN);

    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(subcommands(mock.calls), ['lint', 'distrib', 'opam pkg']);
    assert.strictEqual(outputs['version'], 'v1.0.0');
    assert.strictEqual(outputs['github-release-url'], undefined);
    assert.strictEqual(outputs['opam-pr-url'], undefined);
  });

  test('clones opam-repository only to submit, after the token is set', async () => {
    const dryRun = await runFlow(DRY_RUN);
    assert.ok(!dryRun.mock.commands.some(command => command.startsWith('git clone')));

    const { mock } = await runFlow(FULL);
    const clone = mock.commands.findIndex(command => command.startsWith('git clone'));
    const publish = mock.commands.findIndex(command => command.startsWith('dune-release publish'));
    const submit = mock.commands.findIndex(command => command.startsWith('dune-release opam submit'));
    assert.ok(publish < clone && clone < submit, mock.commands.join('\n'));
  });

  test('dry-run puts no token in the environment or on disk, even after a failure', async () => {
    const token = 'ghp_DryRunToken';
    const before = process.env.GITHUB_TOKEN;
    const { mock, error } = await runFlow(DRY_RUN, {
      context: { token },
      mock: { execErrors: new Map([['dune-release opam pkg', new Error('pkg failed')]]) }
    });

    assert.match(error?.message ?? '', /pkg failed/);
    assert.strictEqual(tokenInGitConfigEnv(token), false);
    assert.strictEqual(process.env.GITHUB_TOKEN, before);
    assert.strictEqual(mock.writtenFiles.has(tokenPath), false);
    assert.deepStrictEqual(tagDeletionCalls(mock.calls), []);
    assert.ok(!mock.commands.some(c => c.startsWith('git ls-remote')));
  });

  test('full release publishes and submits with the per-version changelog and sets both URLs', async () => {
    const dir = Fs.mkdtempSync(Path.join(OS.tmpdir(), 'changelog-flow-'));
    const changelogPath = Path.join(dir, 'CHANGES.md');
    Fs.writeFileSync(changelogPath, '# Changes\n\n## v1.0.0 (2025-01-13)\n\n- Added feature A with a useful description\n\n## v0.9.0\n\n- Old version\n');
    const tempChangelog = Path.join(dir, 'CHANGES-v1.0.0.md');
    try {
      const { mock, outputs, error } = await runFlow(FULL, {
        options: { changelogPath },
        mock: { files: new Map([[changelogPath, 'present']]) }
      });

      assert.strictEqual(error, undefined);
      assert.deepStrictEqual(subcommands(mock.calls), ['lint', 'distrib', 'publish', 'opam pkg', 'opam submit']);
      assert.strictEqual(
        mock.writtenFiles.get(tempChangelog)?.content,
        '## v1.0.0 (2025-01-13)\n\n- Added feature A with a useful description\n'
      );
      for (const sub of ['publish', 'opam pkg', 'opam submit']) {
        assert.ok(findCall(mock.calls, sub).includes(`--change-log=${tempChangelog}`), `${sub} lacks --change-log`);
      }
      assert.deepStrictEqual(mock.deletedFiles.filter(f => f === tempChangelog), [tempChangelog]);
      assert.strictEqual(mock.fileExists(tempChangelog), false);
      assert.strictEqual(outputs['github-release-url'], 'https://github.com/testuser/testrepo/releases/tag/v1.0.0');
      assert.strictEqual(outputs['opam-pr-url'], 'https://github.com/ocaml/opam-repository/compare/master...testuser:opam-repository:release-pkg-v1.0.0');
    } finally {
      Fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('draft publishes a draft release and does not submit to opam', async () => {
    const { mock, outputs, error } = await runFlow(DRAFT);

    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(subcommands(mock.calls), ['lint', 'distrib', 'publish', 'opam pkg']);
    assert.ok(findCall(mock.calls, 'publish').includes('--draft'));
    assert.strictEqual(outputs['github-release-url'], 'https://github.com/testuser/testrepo/releases');
    assert.strictEqual(outputs['opam-pr-url'], undefined);
  });

  test('a normal release does not pass --draft', async () => {
    const { mock } = await runFlow(FULL);

    assert.ok(!findCall(mock.calls, 'publish').includes('--draft'));
  });

  test('validation only runs no publish or submit and does not delete the tag on failure', async () => {
    const ok = await runFlow(VALIDATION_ONLY);
    assert.strictEqual(ok.error, undefined);
    assert.deepStrictEqual(subcommands(ok.mock.calls), ['lint', 'distrib', 'opam pkg']);
    assert.strictEqual(ok.outputs['github-release-url'], undefined);
    assert.strictEqual(ok.outputs['opam-pr-url'], undefined);

    const failed = await runFlow(VALIDATION_ONLY, {
      mock: { execErrors: new Map([['dune-release distrib', new Error('distrib failed')]]) }
    });
    assert.match(failed.error?.message ?? '', /distrib failed/);
    assert.deepStrictEqual(tagDeletionCalls(failed.mock.calls), []);
  });

  test('passes --include-submodules to distrib only when enabled', async () => {
    const on = await runFlow(FULL, { options: { includeSubmodules: true } });
    const off = await runFlow(FULL);

    assert.ok(findCall(on.mock.calls, 'distrib').includes('--include-submodules'));
    assert.ok(!findCall(off.mock.calls, 'distrib').includes('--include-submodules'));
  });

  test('passes --build-dir to distrib, publish, opam pkg and opam submit', async () => {
    const { mock } = await runFlow(FULL, { options: { buildDir: 'out/dist' } });

    for (const sub of ['distrib', 'publish', 'opam pkg', 'opam submit']) {
      assert.ok(findCall(mock.calls, sub).includes('--build-dir=out/dist'), `${sub} lacks --build-dir`);
    }
  });

  test('follows the opam-repository input for the fork name and the compare URL', async () => {
    const { mock, outputs } = await runFlow(FULL, {
      options: { opamRepository: { owner: 'acme', repo: 'private-opam' } }
    });

    const submit = findCall(mock.calls, 'opam submit');
    assert.ok(submit.includes('--opam-repo=acme/private-opam'), JSON.stringify(submit));
    assert.ok(submit.includes('--remote-repo=git@github.com:testuser/private-opam'), JSON.stringify(submit));
    assert.strictEqual(outputs['opam-pr-url'], 'https://github.com/acme/private-opam/compare/master...testuser:private-opam:release-pkg-v1.0.0');
    assert.ok(mock.commands.includes('git clone --depth 1 https://github.com/acme/private-opam.git /tmp/opam-repository'));
  });

  test('sets the version output from the tag', async () => {
    for (const tag of ['v1.2.3', '1.2.3', 'v2.0.0-beta.1']) {
      const { outputs } = await runFlow(DRY_RUN, { context: { tag } });
      assert.strictEqual(outputs['version'], tag);
    }
  });

  test('builds the project before any token is in the environment or on disk', async () => {
    const token = 'ghp_BeforeDistribToken';
    const before = process.env.GITHUB_TOKEN;
    const seen: Array<{ gitConfig: boolean; githubToken: string | undefined; tokenFile: boolean }> = [];
    const { error } = await runFlow(FULL, {
      context: { token },
      onExec: (command, mock) => {
        if (command.startsWith('dune-release distrib')) {
          seen.push({
            gitConfig: tokenInGitConfigEnv(token),
            githubToken: process.env.GITHUB_TOKEN,
            tokenFile: mock.writtenFiles.has(tokenPath)
          });
        }
      }
    });

    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(seen, [{ gitConfig: false, githubToken: before, tokenFile: false }]);
  });

  test('a failure in opam submit after a successful publish still deletes the tag', async () => {
    const { mock, error } = await runFlow(FULL, {
      mock: {
        execResults: new Map([
          ['dune-release --version', '2.0.0'],
          ['git ls-remote --tags origin', 'abc\trefs/tags/v1.0.0'],
          ['git tag -l', 'v1.0.0']
        ]),
        execErrors: new Map([['dune-release opam submit', new Error('submit failed')]])
      }
    });

    assert.match(error?.message ?? '', /submit failed/);
    assert.ok(subcommands(mock.calls).includes('publish'));
    assert.deepStrictEqual(tagDeletionCalls(mock.calls), [
      ['git', 'push', 'origin', '--delete', 'v1.0.0'],
      ['git', 'tag', '-d', 'v1.0.0']
    ]);
  });
});

describe('Git configuration', () => {
  test('never runs git config and never puts the token on a command line', async () => {
    const token = 'ghp_SuccessPathToken789';
    const { mock, error } = await runFlow(FULL, { context: { token } });

    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(mock.commands.filter(c => c.startsWith('git config')), []);
    for (const command of mock.commands) {
      assert.ok(!command.includes(token), `command must not contain the token: ${command}`);
    }
  });

  test('puts identity and credentials in the environment before publish', async () => {
    const token = 'ghp_EnvToken';
    const seen: Record<string, string[]> = {};
    const { error } = await runFlow(FULL, {
      context: { token },
      onExec: command => {
        if (command.startsWith('dune-release publish')) {
          seen.name = gitConfigValues(process.env, 'user.name');
          seen.email = gitConfigValues(process.env, 'user.email');
          seen.url = gitConfigValues(process.env, `url.https://x-access-token:${token}@github.com/.insteadOf`);
        }
      }
    });

    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(seen.name, ['GitHub Actions']);
    assert.deepStrictEqual(seen.email, ['actions@github.com']);
    assert.deepStrictEqual(seen.url, ['https://github.com/', 'git@github.com:']);
  });

  test('never puts the token in logs or the thrown message', async () => {
    const token = 'ghp_SuperSecretToken123';
    const logged: string[] = [];
    const savedWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      logged.push(String(chunk));
      return true;
    };
    let result: FlowResult;
    try {
      result = await runFlow(FULL, {
        context: { token },
        verbose: true,
        mock: { execErrors: new Map([['dune-release publish', new Error('publish failed')]]) }
      });
    } finally {
      (process.stdout as any).write = savedWrite;
    }
    assert.ok(result.error, 'release should fail');
    assert.ok(!result.error!.message.includes(token), 'thrown message must not contain the token');
    for (const command of result.mock.commands) {
      assert.ok(!command.includes(token), `command must not contain the token: ${command}`);
    }
    assert.ok(!logged.join('').includes(token), 'logs must not contain the token');
  });

  test('redacts the token from failing command output', async () => {
    const token = 'ghp_AnotherSecret456';
    const savedWrite = process.stdout.write.bind(process.stdout);
    const logged: string[] = [];
    (process.stdout as any).write = (chunk: any) => { logged.push(String(chunk)); return true; };
    let result: FlowResult;
    try {
      result = await runFlow(FULL, {
        context: { token },
        verbose: true,
        mock: {
          execErrors: new Map([
            ['git clone', new Error(`fatal: unable to access 'https://x-access-token:${token}@github.com/ocaml/opam-repository.git/'`)]
          ])
        }
      });
    } finally {
      (process.stdout as any).write = savedWrite;
    }
    assert.ok(result.error);
    assert.ok(!result.error!.message.includes(token));
    assert.ok(logged.join('').includes('x-access-token:***@github.com'));
    assert.ok(!logged.join('').includes(token));
  });

  test('addGitConfigEnv starts at index 0 without GIT_CONFIG_COUNT', () => {
    const env: NodeJS.ProcessEnv = {};
    addGitConfigEnv(env, [['a.b', 'one'], ['c.d', 'two']]);
    assert.deepStrictEqual(env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'a.b',
      GIT_CONFIG_VALUE_0: 'one',
      GIT_CONFIG_KEY_1: 'c.d',
      GIT_CONFIG_VALUE_1: 'two'
    });
  });

  test('addGitConfigEnv appends after an existing count', () => {
    const env: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'x.y',
      GIT_CONFIG_VALUE_0: 'kept'
    };
    addGitConfigEnv(env, [['a.b', 'one']]);
    assert.deepStrictEqual(env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'x.y',
      GIT_CONFIG_VALUE_0: 'kept',
      GIT_CONFIG_KEY_1: 'a.b',
      GIT_CONFIG_VALUE_1: 'one'
    });
  });

  for (const invalid of ['abc', '-3', '']) {
    test(`addGitConfigEnv treats count ${JSON.stringify(invalid)} as 0`, () => {
      const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: invalid };
      addGitConfigEnv(env, [['a.b', 'one']]);
      assert.deepStrictEqual(env, {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'a.b',
        GIT_CONFIG_VALUE_0: 'one'
      });
    });
  }
});

describe('Token file', () => {
  test('is written with mode 0600 and removed after a successful run', async () => {
    const { mock, error } = await runFlow(FULL, { context: { token: 'tok-success' } });

    assert.strictEqual(error, undefined);
    assert.strictEqual(mock.writtenFiles.get(tokenPath)?.content, 'tok-success');
    assert.strictEqual(mock.writtenFiles.get(tokenPath)?.options?.mode, 0o600);
    assert.strictEqual(mock.fileExists(tokenPath), false);
  });

  test('is removed after a failed run', async () => {
    const { mock, error } = await runFlow(FULL, {
      context: { token: 'tok-failure' },
      mock: { execErrors: new Map([['dune-release publish', new Error('publish failed')]]) }
    });

    assert.ok(error);
    assert.strictEqual(mock.writtenFiles.get(tokenPath)?.content, 'tok-failure');
    assert.strictEqual(mock.fileExists(tokenPath), false);
  });

  test('replaces a stale file instead of overwriting it, so it gets mode 0600', async () => {
    const { mock } = await runFlow(FULL, {
      context: { token: 'tok-new' },
      mock: { files: new Map([[tokenPath, 'stale']]) }
    });

    assert.ok(mock.deletedFiles.includes(tokenPath));
    assert.strictEqual(mock.writtenFiles.get(tokenPath)?.content, 'tok-new');
    assert.strictEqual(mock.writtenFiles.get(tokenPath)?.options?.mode, 0o600);
  });

  test('leaves an existing token file alone in dry-run', async () => {
    const { mock } = await runFlow(DRY_RUN, { mock: { files: new Map([[tokenPath, 'users-own']]) } });

    assert.deepStrictEqual(mock.deletedFiles, []);
    assert.strictEqual(mock.fileExists(tokenPath), true);
  });
});

describe('Opam PR message', () => {
  test('composes preamble with changelog content', () => {
    const message = composeOpamPrMessage('This release drops OCaml 4.x support.', '- Fixed a bug\n- Added a feature\n');
    assert.strictEqual(message, 'This release drops OCaml 4.x support.\n\n- Fixed a bug\n- Added a feature');
  });

  test('uses preamble alone when changelog is missing', () => {
    assert.strictEqual(composeOpamPrMessage('Just the preamble', null), 'Just the preamble');
  });

  test('uses preamble alone when changelog is empty', () => {
    assert.strictEqual(composeOpamPrMessage('Just the preamble', '  \n'), 'Just the preamble');
  });

  test('passes the opam PR message to dune-release as one verbatim argument', async () => {
    const message = 'it\'s "quoted" $(id); `x`\nsecond line';
    const { mock } = await runFlow(FULL, { options: { preamble: message } });

    const submit = findCall(mock.calls, 'opam submit');
    assert.ok(submit.includes(`--message=${message}`), `argv: ${JSON.stringify(submit)}`);
  });
});

describe('Release failure', () => {
  test('propagates the original error after deleting the tag', async () => {
    const { mock, error } = await runFlow({ kind: 'release', github: 'publish', opam: false }, {
      mock: {
        execResults: new Map([
          ['dune-release --version', '2.0.0'],
          ['git ls-remote --tags origin', 'abc\trefs/tags/v1.0.0'],
          ['git tag -l', 'v1.0.0'],
        ]),
        execErrors: new Map([
          ['dune-release publish', new Error("EACCES: permission denied, mkdir '/some/path'")],
        ])
      }
    });

    assert.match(error?.message ?? '', /EACCES: permission denied, mkdir '\/some\/path'/);
    assert.deepStrictEqual(tagDeletionCalls(mock.calls), [
      ['git', 'push', 'origin', '--delete', 'v1.0.0'],
      ['git', 'tag', '-d', 'v1.0.0']
    ]);
  });

  test('does not delete a remote tag that only contains the tag name', async () => {
    const { mock } = await runFlow(FULL, {
      mock: {
        execResults: new Map([
          ['dune-release --version', '2.0.0'],
          ['git ls-remote --tags origin', 'abc\trefs/tags/v1.0.0-rc1\ndef\trefs/tags/xv1.0.0'],
        ]),
        execErrors: new Map([['dune-release publish', new Error('publish failed')]])
      }
    });

    assert.deepStrictEqual(tagDeletionCalls(mock.calls), []);
  });
});

describe('Tag name handling', () => {
  test('passes a hostile tag name to the delete commands as a single argument', async () => {
    const tag = 'v1$(touch pwned)';
    const { mock, error } = await runFlow({ kind: 'release', github: 'publish', opam: false }, {
      context: { tag },
      mock: {
        execResults: new Map([
          ['dune-release --version', '2.0.0'],
          ['git ls-remote --tags origin', `abc\trefs/tags/${tag}`],
          ['git tag -l', tag],
        ]),
        execErrors: new Map([['dune-release publish', new Error('publish failed')]])
      }
    });

    assert.match(error?.message ?? '', /publish failed/);
    assert.deepStrictEqual(tagDeletionCalls(mock.calls), [
      ['git', 'push', 'origin', '--delete', tag],
      ['git', 'tag', '-d', tag]
    ]);
  });

  test('accepts ordinary version tags', () => {
    for (const tag of ['v1.2.3', '1.0.0', 'v2.0.0-beta.1', '1.0.0+build.5', '0']) {
      assert.strictEqual(tagFromRef(`refs/tags/${tag}`), tag);
    }
  });

  for (const tag of ['v1;echo${IFS}PWNED>&2;#', 'v1$(echo${IFS}PWNED>&2)', '-v1', 'v 1', '', 'v1`id`', "v1'x"]) {
    test(`rejects tag ${JSON.stringify(tag)} before any command runs`, () => {
      assert.throws(
        () => tagFromRef(`refs/tags/${tag}`),
        /Invalid tag name .*Allowed characters/s
      );
    });
  }

  test('rejects a ref that is not a tag', () => {
    assert.throws(() => tagFromRef('refs/heads/main'), /must be run on a git tag/);
  });
});

describe('Dependency lookup', () => {
  function find(opts: { failing: string[][]; duneLock?: boolean }, commands: string[][] = []): string[] {
    return findDuneRelease(createExactMatchExecutor(opts, commands), '/workspace');
  }

  test('uses dune-release directly when it is on PATH', () => {
    const commands: string[][] = [];

    assert.deepStrictEqual(find({ failing: [] }, commands), ['dune-release']);
    assert.deepStrictEqual(commands, [['dune-release', '--version']]);
  });

  test('falls back to opam exec when dune-release is not directly on PATH and there is no dune.lock', () => {
    const commands: string[][] = [];

    assert.deepStrictEqual(find({ failing: [['dune-release', '--version']] }, commands), ['opam', 'exec', '--', 'dune-release']);
    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['opam', 'exec', '--', 'dune-release', '--version']
    ]);
  });

  test('uses dune tools exec when dune.lock is present and dune-release is not directly on PATH', () => {
    const commands: string[][] = [];

    assert.deepStrictEqual(
      find({ failing: [['dune-release', '--version']], duneLock: true }, commands),
      ['dune', 'tools', 'exec', 'dune-release', '--']
    );
    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['dune', 'tools', 'exec', 'dune-release', '--', '--version']
    ]);
  });

  test('falls back to opam exec when dune tools exec also fails', () => {
    const commands: string[][] = [];
    const prefix = find({
      failing: [['dune-release', '--version'], ['dune', 'tools', 'exec', 'dune-release', '--', '--version']],
      duneLock: true
    }, commands);

    assert.deepStrictEqual(prefix, ['opam', 'exec', '--', 'dune-release']);
    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['dune', 'tools', 'exec', 'dune-release', '--', '--version'],
      ['opam', 'exec', '--', 'dune-release', '--version']
    ]);
  });

  test('fails with a clear error when dune-release cannot be found directly or via opam exec', () => {
    const commands: string[][] = [];

    assert.throws(
      () => find({ failing: [['dune-release', '--version'], ['opam', 'exec', '--', 'dune-release', '--version']] }, commands),
      /Missing required dependency: dune-release/
    );
    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['opam', 'exec', '--', 'dune-release', '--version']
    ]);
  });

  test('carries the fallback prefix into every dune-release command of a release', async () => {
    const commands: string[][] = [];
    const executor = createExactMatchExecutor({ failing: [['dune-release', '--version']] }, commands);
    const restoreEnv = saveEnv();
    try {
      await new ReleaseManager(createTestContext(), false, executor).runRelease(createOptions(FULL));
    } finally {
      restoreEnv();
    }

    const subs = commands.filter(c => c.includes('dune-release') && c[c.length - 1] !== '--version');
    assert.strictEqual(subs.length, 5);
    for (const command of subs) {
      assert.deepStrictEqual(command.slice(0, 4), ['opam', 'exec', '--', 'dune-release'], `unexpected prefix: ${command}`);
    }
  });
});

describe('Package input parsing', () => {
  test('defaults changelog path to CHANGES.md', () => {
    assert.strictEqual(DEFAULT_CHANGELOG_PATH, './CHANGES.md');
  });

  test('parses single package', () => {
    assert.strictEqual(parsePackagesInput('my-package'), 'my-package');
  });

  test('parses comma-separated packages', () => {
    assert.strictEqual(parsePackagesInput('pkg1,pkg2,pkg3'), 'pkg1,pkg2,pkg3');
  });

  test('parses JSON array packages', () => {
    assert.strictEqual(parsePackagesInput('["pkg1", "pkg2"]'), 'pkg1,pkg2');
  });

  test('parses newline-separated packages (YAML list)', () => {
    assert.strictEqual(parsePackagesInput('pkg1\npkg2\npkg3'), 'pkg1,pkg2,pkg3');
  });

  test('filters empty packages', () => {
    assert.strictEqual(parsePackagesInput('pkg1,,pkg2,  ,pkg3'), 'pkg1,pkg2,pkg3');
  });

  test('rejects empty package input', () => {
    assert.throws(
      () => parsePackagesInput(' , \n '),
      /No valid packages/
    );
  });
});

describe('Input parsing', () => {
  const inputs = (values: Record<string, string>) => (name: string): string => values[name] ?? '';
  const base = { packages: 'pkg', 'github-token': 'tok' };

  test('uses the documented defaults when optional inputs are empty', () => {
    const input = parseInput(inputs({ ...base, 'to-opam-repository': '', 'to-github-releases': '', verbose: '', 'include-submodules': '', 'dry-run': '', draft: '' }));

    assert.strictEqual(input.toOpamRepository, true);
    assert.strictEqual(input.toGithubReleases, true);
    assert.strictEqual(input.verbose, false);
    assert.strictEqual(input.includeSubmodules, false);
    assert.strictEqual(input.dryRun, false);
    assert.strictEqual(input.draft, false);
    assert.strictEqual(input.changelogPath, DEFAULT_CHANGELOG_PATH);
    assert.deepStrictEqual(input.opamRepository, { owner: 'ocaml', repo: 'opam-repository' });
  });

  test('reads the YAML spellings True, TRUE, FALSE and False', () => {
    const input = parseInput(inputs({ ...base, 'dry-run': 'True', 'to-opam-repository': 'FALSE', draft: 'TRUE', 'to-github-releases': 'False' }));

    assert.strictEqual(input.dryRun, true);
    assert.strictEqual(input.toOpamRepository, false);
    assert.strictEqual(input.draft, true);
    assert.strictEqual(input.toGithubReleases, false);
  });

  test('treats a whitespace-only boolean as empty', () => {
    assert.strictEqual(parseInput(inputs({ ...base, 'dry-run': '  ' })).dryRun, false);
  });

  test('rejects a boolean that is not true or false', () => {
    assert.throws(() => parseInput(inputs({ ...base, 'dry-run': 'yes' })), /Invalid boolean input dry-run/);
  });

  test('parses a custom opam-repository', () => {
    const input = parseInput(inputs({ ...base, 'opam-repository': 'custom-org/custom-repo' }));

    assert.deepStrictEqual(input.opamRepository, { owner: 'custom-org', repo: 'custom-repo' });
  });

  for (const invalid of ['invalid-format', '/repo', 'owner/']) {
    test(`rejects opam-repository ${JSON.stringify(invalid)}`, () => {
      assert.throws(
        () => parseInput(inputs({ ...base, 'opam-repository': invalid })),
        /Invalid opam-repository format/
      );
    });
  }
});

describe('releaseMode', () => {
  const mode = (overrides: Partial<Parameters<typeof releaseMode>[0]> = {}) =>
    releaseMode({ dryRun: false, draft: false, toGithubReleases: true, toOpamRepository: true, ...overrides });

  test('is dry-run whenever dry-run is set', () => {
    assert.deepStrictEqual(mode({ dryRun: true, draft: true }), { kind: 'dry-run' });
  });

  test('publishes to GitHub and opam by default', () => {
    assert.deepStrictEqual(mode(), { kind: 'release', github: 'publish', opam: true });
  });

  test('draft forces opam off', () => {
    assert.deepStrictEqual(mode({ draft: true }), { kind: 'release', github: 'draft', opam: false });
  });

  test('skips GitHub when releases are disabled', () => {
    assert.deepStrictEqual(mode({ toGithubReleases: false }), { kind: 'release', github: 'skip', opam: true });
  });

  test('is validation only when both targets are disabled', () => {
    assert.deepStrictEqual(mode({ toGithubReleases: false, toOpamRepository: false }), VALIDATION_ONLY);
  });
});

describe('resolveUser', () => {
  test('returns the authenticated login', async () => {
    assert.strictEqual(await resolveUser(async () => 'alice', 'owner'), 'alice');
  });

  test('falls back to the repository owner when the lookup fails', async () => {
    assert.strictEqual(await resolveUser(async () => { throw new Error('403'); }, 'owner'), 'owner');
  });

  test('rethrows the lookup error when there is no repository owner', async () => {
    await assert.rejects(resolveUser(async () => { throw new Error('403'); }, ''), /403/);
  });
});

describe('Action metadata', () => {
  test('declares the changelog input default', () => {
    const actionYmlPath = Path.join(process.cwd(), 'action.yml');
    const actionYml = Fs.readFileSync(actionYmlPath, 'utf-8');

    assert.ok(actionYml.includes("default: './CHANGES.md'"));
  });

  test('declares the draft input defaulting to false', () => {
    const actionYml = Fs.readFileSync(Path.join(process.cwd(), 'action.yml'), 'utf-8');

    assert.match(actionYml, /\n  draft:\n(?: {4}.*\n)*? {4}default: 'false'\n/);
  });
});
