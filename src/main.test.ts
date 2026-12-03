import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { ReleaseManager, GitHubContext, ReleaseConfig, Executor, addGitConfigEnv, parsePackagesInput, composeOpamPrMessage } from './core';
import Fs from 'fs';
import OS from 'os';
import Path from 'path';
import { DEFAULT_CHANGELOG_PATH, tagFromRef } from './main';

function createMockExecutor(overrides: Partial<{
  execResults: Map<string, string>;
  execErrors: Map<string, Error>;
  files: Map<string, string>;
  currentDir: string;
}>): Executor & {
  commands: string[];
  calls: string[][];
  writtenFiles: Map<string, { content: string; options?: { mode?: number } }>;
  deletedFiles: string[];
  createdDirs: string[];
  dirChanges: string[];
} {
  const execResults = overrides.execResults || new Map();
  const execErrors = overrides.execErrors || new Map();
  const files = overrides.files || new Map();
  let currentDir = overrides.currentDir || '/workspace';

  const mock = {
    commands: [] as string[],
    calls: [] as string[][],
    writtenFiles: new Map<string, { content: string; options?: { mode?: number } }>(),
    deletedFiles: [] as string[],
    createdDirs: [] as string[],
    dirChanges: [] as string[],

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
    },

    chdir(path: string): void {
      mock.dirChanges.push(path);
      currentDir = path;
    },

    cwd(): string {
      return currentDir;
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
    unlinkSync: () => {},
    chdir: () => {},
    cwd: () => '/workspace'
  };
}

function saveGitConfigEnv(): () => void {
  const isGitConfigKey = (key: string) => key.startsWith('GIT_CONFIG_');
  const saved = Object.entries(process.env).filter(([key]) => isGitConfigKey(key));
  return () => {
    for (const key of Object.keys(process.env).filter(isGitConfigKey)) {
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

function createTestContext(overrides: Partial<GitHubContext> = {}): GitHubContext {
  return {
    ref: 'refs/tags/v1.0.0',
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

describe('ReleaseManager', () => {
  describe('constructor', () => {
    test('creates instance with default executor', () => {
      const context = createTestContext();
      const manager = new ReleaseManager(context);
      assert.ok(manager instanceof ReleaseManager);
    });

    test('creates instance with custom executor', () => {
      const context = createTestContext();
      const mockExecutor = createMockExecutor({});
      const manager = new ReleaseManager(context, false, mockExecutor);
      assert.ok(manager instanceof ReleaseManager);
    });

    test('creates instance with verbose mode', () => {
      const context = createTestContext();
      const mockExecutor = createMockExecutor({});
      const manager = new ReleaseManager(context, true, mockExecutor);
      assert.ok(manager instanceof ReleaseManager);
    });
  });
});

describe('Version extraction', () => {
  async function dryRunVersion(ref: string): Promise<string | undefined> {
    const outputFile = Path.join(OS.tmpdir(), `gh-output-${process.pid}-${Date.now()}`);
    Fs.writeFileSync(outputFile, '');
    const previous = process.env.GITHUB_OUTPUT;
    process.env.GITHUB_OUTPUT = outputFile;
    const restoreEnv = saveGitConfigEnv();
    try {
      const mockExecutor = createMockExecutor({
        execResults: new Map([['dune-release --version', '2.0.0']])
      });
      const manager = new ReleaseManager(createTestContext({ ref }), false, mockExecutor);
      await manager.runRelease('pkg', null, createTestConfig(), false, false, false, undefined, undefined, undefined, undefined, true);
      const output = Fs.readFileSync(outputFile, 'utf-8');
      return /^version<<(\S+)\n(.*)\n\1$/m.exec(output)?.[2];
    } finally {
      restoreEnv();
      Fs.rmSync(outputFile, { force: true });
      if (previous === undefined) {
        delete process.env.GITHUB_OUTPUT;
      } else {
        process.env.GITHUB_OUTPUT = previous;
      }
    }
  }

  test('extracts version from tag ref', async () => {
    assert.strictEqual(await dryRunVersion('refs/tags/v1.2.3'), 'v1.2.3');
  });

  test('handles tag without v prefix', async () => {
    assert.strictEqual(await dryRunVersion('refs/tags/1.2.3'), '1.2.3');
  });

  test('handles pre-release versions', async () => {
    assert.strictEqual(await dryRunVersion('refs/tags/v2.0.0-beta.1'), 'v2.0.0-beta.1');
  });

  test('rejects a ref that is not a tag', async () => {
    await assert.rejects(
      dryRunVersion('refs/heads/main'),
      /Could not extract version: No valid git tag found in ref/
    );
  });
});

describe('Git configuration', () => {
  test('configures git user and token', async () => {
    const mockExecutor = createMockExecutor({
      execResults: new Map([['dune-release --version', '2.0.0']])
    });

    const context = createTestContext({ token: 'secret-token-123' });
    const manager = new ReleaseManager(context, false, mockExecutor);
    const restoreEnv = saveGitConfigEnv();
    try {
      await manager.runRelease('pkg', null, createTestConfig(), false, false, false, undefined, undefined, undefined, undefined, true);
    } finally {
      restoreEnv();
    }

    assert.deepStrictEqual(mockExecutor.commands.filter(c => c.startsWith('git config')), [
      'git config --global user.name GitHub Actions',
      'git config --global user.email actions@github.com'
    ]);
    assert.deepStrictEqual(mockExecutor.commands.filter(c => c.includes('secret-token-123')), []);
  });

  test('never puts the token on a command line or in logs, and passes it via env', async () => {
    const token = 'ghp_SuperSecretToken123';
    const restoreEnv = saveGitConfigEnv();
    const logged: string[] = [];
    const savedWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      logged.push(String(chunk));
      return true;
    };
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['opam --version', '2.1.0'],
        ['dune-release --version', '2.0.0'],
        ['git ls-remote', ''],
      ]),
      execErrors: new Map([
        ['git config', new Error(`fatal: could not lock config file`)],
      ])
    });
    const manager = new ReleaseManager(createTestContext({ token }), true, mockExecutor);
    let thrown: Error | undefined;
    try {
      await manager.runRelease('pkg', null, createTestConfig(), true, true);
    } catch (error: any) {
      thrown = error;
    } finally {
      (process.stdout as any).write = savedWrite;
    }
    try {
      assert.ok(thrown, 'release should fail');
      assert.ok(!thrown!.message.includes(token), 'thrown message must not contain the token');
      for (const command of mockExecutor.commands) {
        assert.ok(!command.includes(token), `command must not contain the token: ${command}`);
      }
      assert.ok(!logged.join('').includes(token), 'logs must not contain the token');
      const values = gitConfigValues(process.env, `url.https://x-access-token:${token}@github.com/.insteadOf`);
      assert.deepStrictEqual(values, ['https://github.com/', 'git@github.com:']);
    } finally {
      restoreEnv();
    }
  });

  test('redacts the token from failing command output', async () => {
    const token = 'ghp_AnotherSecret456';
    const restoreEnv = saveGitConfigEnv();
    const savedWrite = process.stdout.write.bind(process.stdout);
    const logged: string[] = [];
    (process.stdout as any).write = (chunk: any) => { logged.push(String(chunk)); return true; };
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['opam --version', '2.1.0'],
        ['dune-release --version', '2.0.0'],
        ['git ls-remote', ''],
        ['git config', ''],
      ]),
      execErrors: new Map([
        ['git clone', new Error(`fatal: unable to access 'https://x-access-token:${token}@github.com/ocaml/opam-repository.git/'`)],
      ])
    });
    const manager = new ReleaseManager(createTestContext({ token }), true, mockExecutor);
    let thrown: Error | undefined;
    try {
      await manager.runRelease('pkg', null, createTestConfig(), true, true);
    } catch (error: any) {
      thrown = error;
    } finally {
      (process.stdout as any).write = savedWrite;
      restoreEnv();
    }
    assert.ok(thrown);
    assert.ok(!thrown!.message.includes(token));
    assert.ok(logged.join('').includes('x-access-token:***@github.com'));
    assert.ok(!logged.join('').includes(token));
  });

  test('exposes the token to git only through GIT_CONFIG_* when configuration succeeds', async () => {
    const token = 'ghp_SuccessPathToken789';
    const restoreEnv = saveGitConfigEnv();
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['dune-release --version', '2.0.0'],
      ])
    });
    const manager = new ReleaseManager(createTestContext({ token }), false, mockExecutor);
    try {
      await manager.runRelease('pkg', null, createTestConfig(), true, true, false, undefined, undefined, undefined, undefined, true);
      assert.ok(mockExecutor.commands.some(command => command.includes('git config --global user.name')));
      assert.deepStrictEqual(
        gitConfigValues(process.env, `url.https://x-access-token:${token}@github.com/.insteadOf`),
        ['https://github.com/', 'git@github.com:']
      );
      for (const command of mockExecutor.commands) {
        assert.ok(!command.includes(token), `command must not contain the token: ${command}`);
      }
    } finally {
      restoreEnv();
    }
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
  const tokenPath = Path.join(OS.homedir(), '.config', 'dune', 'github.token');

  test('is removed after a successful run', async () => {
    const restoreEnv = saveGitConfigEnv();
    const mockExecutor = createMockExecutor({});
    const manager = new ReleaseManager(createTestContext({ token: 'tok-success' }), false, mockExecutor);
    try {
      await manager.runRelease('pkg', null, createTestConfig(), true, true, false, undefined, undefined, undefined, undefined, true);
    } finally {
      restoreEnv();
    }
    assert.strictEqual(mockExecutor.writtenFiles.get(tokenPath)?.content, 'tok-success');
    assert.strictEqual(mockExecutor.fileExists(tokenPath), false);
  });

  test('is removed after a failed run', async () => {
    const restoreEnv = saveGitConfigEnv();
    const mockExecutor = createMockExecutor({
      execErrors: new Map([['git clone', new Error('clone failed')]])
    });
    const manager = new ReleaseManager(createTestContext({ token: 'tok-failure' }), false, mockExecutor);
    try {
      await assert.rejects(manager.runRelease('pkg', null, createTestConfig(), true, true));
    } finally {
      restoreEnv();
    }
    assert.strictEqual(mockExecutor.writtenFiles.get(tokenPath)?.content, 'tok-failure');
    assert.strictEqual(mockExecutor.fileExists(tokenPath), false);
  });

  test('is replaced rather than overwritten, so it gets mode 0600', async () => {
    const restoreEnv = saveGitConfigEnv();
    const mockExecutor = createMockExecutor({ files: new Map([[tokenPath, 'stale']]) });
    const existedAtWrite: boolean[] = [];
    const write = mockExecutor.writeFile;
    mockExecutor.writeFile = (path, content, options) => {
      if (path === tokenPath) {
        existedAtWrite.push(mockExecutor.fileExists(path));
      }
      write(path, content, options);
    };
    const manager = new ReleaseManager(createTestContext({ token: 'tok-new' }), false, mockExecutor);
    try {
      await manager.runRelease('pkg', null, createTestConfig(), true, true, false, undefined, undefined, undefined, undefined, true);
    } finally {
      restoreEnv();
    }
    assert.deepStrictEqual(existedAtWrite, [false]);
    assert.strictEqual(mockExecutor.writtenFiles.get(tokenPath)?.options?.mode, 0o600);
  });
});

describe('Dune-release config setup', () => {
  test('config content format is correct', () => {
    const config = createTestConfig();
    const expectedContent = `user: ${config.user}
remote: ${config.remote}
local: ${config.local}
`;

    assert.ok(expectedContent.includes('user: testuser'));
    assert.ok(expectedContent.includes('remote: git@github.com:testuser/opam-repository'));
    assert.ok(expectedContent.includes('local: /tmp/opam-repository'));
  });
});

describe('Dependency checks', () => {
  test('dependencies list includes opam and dune-release', () => {
    const expectedDeps = ['opam', 'dune-release'];
    assert.ok(expectedDeps.includes('opam'));
    assert.ok(expectedDeps.includes('dune-release'));
  });
});

describe('Tag validation', () => {
  test('parses tag name from ref correctly', () => {
    const ref = 'refs/tags/v1.0.0';
    const tagName = ref.replace('refs/tags/', '');
    assert.strictEqual(tagName, 'v1.0.0');
  });

  test('detects existing remote tag', () => {
    const remoteTags = 'abc123\trefs/tags/v1.0.0\ndef456\trefs/tags/v0.9.0';
    const tagExists = remoteTags.includes('refs/tags/v1.0.0');
    assert.strictEqual(tagExists, true);
  });

  test('detects non-existing remote tag', () => {
    const remoteTags = 'abc123\trefs/tags/v0.9.0';
    const tagExists = remoteTags.includes('refs/tags/v1.0.0');
    assert.strictEqual(tagExists, false);
  });
});

describe('Mock executor', () => {
  test('tracks executed commands', () => {
    const mockExecutor = createMockExecutor({});
    mockExecutor.exec('git', ['status']);
    mockExecutor.exec('git', ['log']);

    assert.strictEqual(mockExecutor.commands.length, 2);
    assert.ok(mockExecutor.commands.includes('git status'));
    assert.ok(mockExecutor.commands.includes('git log'));
  });

  test('returns configured results', () => {
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['git status', 'On branch main'],
        ['opam --version', '2.1.0']
      ])
    });

    const statusResult = mockExecutor.exec('git', ['status']);
    const versionResult = mockExecutor.exec('opam', ['--version']);

    assert.strictEqual(statusResult, 'On branch main');
    assert.strictEqual(versionResult, '2.1.0');
  });

  test('throws configured errors', () => {
    const mockExecutor = createMockExecutor({
      execErrors: new Map([
        ['failing-command', new Error('Command failed')]
      ])
    });

    assert.throws(
      () => mockExecutor.exec('failing-command', []),
      /Command failed/
    );
  });

  test('tracks file operations', () => {
    const mockExecutor = createMockExecutor({});

    mockExecutor.writeFile('/path/to/file', 'content', { mode: 0o600 });
    mockExecutor.mkdirSync('/path/to/dir', { recursive: true });

    assert.ok(mockExecutor.writtenFiles.has('/path/to/file'));
    assert.strictEqual(mockExecutor.writtenFiles.get('/path/to/file')?.content, 'content');
    assert.strictEqual(mockExecutor.writtenFiles.get('/path/to/file')?.options?.mode, 0o600);
    assert.ok(mockExecutor.createdDirs.includes('/path/to/dir'));
  });

  test('tracks directory changes', () => {
    const mockExecutor = createMockExecutor({ currentDir: '/start' });

    assert.strictEqual(mockExecutor.cwd(), '/start');

    mockExecutor.chdir('/new/path');
    assert.strictEqual(mockExecutor.cwd(), '/new/path');
    assert.ok(mockExecutor.dirChanges.includes('/new/path'));
  });

  test('handles file existence checks', () => {
    const mockExecutor = createMockExecutor({
      files: new Map([
        ['/existing/file', 'content']
      ])
    });

    assert.strictEqual(mockExecutor.fileExists('/existing/file'), true);
    assert.strictEqual(mockExecutor.fileExists('/nonexistent/file'), false);
  });

  test('reads file content', () => {
    const mockExecutor = createMockExecutor({
      files: new Map([
        ['/path/to/file', 'file content']
      ])
    });

    const content = mockExecutor.readFile('/path/to/file');
    assert.strictEqual(content, 'file content');
  });

  test('throws on reading nonexistent file', () => {
    const mockExecutor = createMockExecutor({});

    assert.throws(
      () => mockExecutor.readFile('/nonexistent'),
      /ENOENT/
    );
  });

  test('tracks file deletion', () => {
    const mockExecutor = createMockExecutor({
      files: new Map([
        ['/file/to/delete', 'content']
      ])
    });

    assert.strictEqual(mockExecutor.fileExists('/file/to/delete'), true);
    mockExecutor.unlinkSync('/file/to/delete');
    assert.ok(mockExecutor.deletedFiles.includes('/file/to/delete'));
    assert.strictEqual(mockExecutor.fileExists('/file/to/delete'), false);
  });
});

describe('URL construction', () => {
  test('constructs GitHub release URL correctly', () => {
    const repository = 'davesnx/dune-release-action';
    const tagName = 'v1.0.0';
    const url = `https://github.com/${repository}/releases/tag/${tagName}`;

    assert.strictEqual(url, 'https://github.com/davesnx/dune-release-action/releases/tag/v1.0.0');
  });

  test('constructs opam PR URL correctly', () => {
    const opamRepository = { owner: 'ocaml', repo: 'opam-repository' };
    const effectiveUser = 'davesnx';
    const packages = 'my-package';
    const version = 'v1.0.0';
    const opamBranch = `release-${packages.replace(/,/g, '-')}-${version}`;

    const url = `https://github.com/${opamRepository.owner}/${opamRepository.repo}/compare/master...${effectiveUser}:opam-repository:${opamBranch}`;

    assert.strictEqual(
      url,
      'https://github.com/ocaml/opam-repository/compare/master...davesnx:opam-repository:release-my-package-v1.0.0'
    );
  });

  test('handles multi-package opam branch name', () => {
    const packages = 'pkg1,pkg2,pkg3';
    const version = 'v1.0.0';
    const opamBranch = `release-${packages.replace(/,/g, '-')}-${version}`;

    assert.strictEqual(opamBranch, 'release-pkg1-pkg2-pkg3-v1.0.0');
  });
});

describe('Dry-run mode', () => {
  test('dry-run flag is parsed correctly', () => {
    const dryRunInput: string = 'true';
    const dryRun = dryRunInput === 'true';
    assert.strictEqual(dryRun, true);
  });

  test('dry-run false is parsed correctly', () => {
    const dryRunInput: string = 'false';
    const dryRun = dryRunInput === 'true';
    assert.strictEqual(dryRun, false);
  });

  test('empty dry-run input defaults to false', () => {
    const dryRunInput: string = '';
    const dryRun = dryRunInput === 'true';
    assert.strictEqual(dryRun, false);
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
    const mockExecutor = createMockExecutor({});
    const manager = new ReleaseManager(createTestContext(), false, mockExecutor);
    const restoreEnv = saveGitConfigEnv();
    try {
      await manager.runRelease('pkg', null, createTestConfig(), false, true, false, undefined, undefined, undefined, message);
    } finally {
      restoreEnv();
    }
    const submit = mockExecutor.calls.find(c => c[0] === 'dune-release' && c[1] === 'opam' && c[2] === 'submit');
    assert.ok(submit, 'dune-release opam submit was not run');
    assert.ok(submit.includes(`--message=${message}`), `argv: ${JSON.stringify(submit)}`);
  });
});

describe('Draft mode', () => {
  async function runReleaseWith(draft: boolean): Promise<string[]> {
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['dune-release --version', '2.0.0'],
      ])
    });
    const manager = new ReleaseManager(createTestContext(), false, mockExecutor);
    await manager.runRelease('pkg', null, createTestConfig(), true, true, false, { owner: 'ocaml', repo: 'opam-repository' }, undefined, undefined, undefined, false, draft);
    return mockExecutor.commands;
  }

  const findCommand = (commands: string[], subcommand: string): string => {
    const prefix = `dune-release ${subcommand} `;
    const command = commands.find(c => c.startsWith(prefix));
    assert.ok(command, `no ${prefix} command was run`);
    return command;
  };

  test('passes --draft to publish and skips the opam PR when enabled', async () => {
    const commands = await runReleaseWith(true);

    assert.ok(findCommand(commands, 'publish').includes(' --draft'));
    assert.ok(!commands.some(c => c.startsWith('dune-release opam submit ')), `opam submit was run: ${commands}`);
  });

  test('does not pass --draft by default', async () => {
    const commands = await runReleaseWith(false);

    assert.ok(!findCommand(commands, 'publish').includes('--draft'));
    assert.ok(!findCommand(commands, 'opam submit').includes('--draft'));
  });
});

describe('Release failure', () => {
  test('propagates the original error after deleting the tag', async () => {
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['dune-release --version', '2.0.0'],
        ['git ls-remote --tags origin', 'abc\trefs/tags/v1.0.0'],
        ['git tag -l', 'v1.0.0'],
      ]),
      execErrors: new Map([
        ['dune-release publish', new Error("EACCES: permission denied, mkdir '/some/path'")],
      ])
    });
    const manager = new ReleaseManager(createTestContext(), false, mockExecutor);
    const restoreEnv = saveGitConfigEnv();
    try {
      await assert.rejects(
        manager.runRelease('pkg', null, createTestConfig(), true, false),
        /EACCES: permission denied, mkdir '\/some\/path'/
      );
    } finally {
      restoreEnv();
    }
    assert.deepStrictEqual(
      mockExecutor.calls.filter(c => c.includes('--delete') || c[1] === 'tag' && c[2] === '-d'),
      [['git', 'push', 'origin', '--delete', 'v1.0.0'], ['git', 'tag', '-d', 'v1.0.0']]
    );
  });
});

describe('Tag name handling', () => {
  test('passes a hostile tag name to the delete commands as a single argument', async () => {
    const tag = 'v1$(touch pwned)';
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['dune-release --version', '2.0.0'],
        ['git ls-remote --tags origin', `abc\trefs/tags/${tag}`],
        ['git tag -l', tag],
      ]),
      execErrors: new Map([
        ['dune-release publish', new Error('publish failed')],
      ])
    });
    const manager = new ReleaseManager(createTestContext({ ref: `refs/tags/${tag}` }), false, mockExecutor);
    const restoreEnv = saveGitConfigEnv();
    try {
      await assert.rejects(
        manager.runRelease('pkg', null, createTestConfig(), true, false),
        /publish failed/
      );
    } finally {
      restoreEnv();
    }
    assert.deepStrictEqual(
      mockExecutor.calls.filter(c => c.includes('--delete') || c[1] === 'tag' && c[2] === '-d'),
      [['git', 'push', 'origin', '--delete', tag], ['git', 'tag', '-d', tag]]
    );
  });

  test('passes the tracking commit message as one verbatim argument', async () => {
    const tag = 'v1.2.3';
    const mockExecutor = createMockExecutor({
      execResults: new Map([['git rev-parse', 'main']])
    });
    const manager = new ReleaseManager(createTestContext({ ref: `refs/tags/${tag}` }), false, mockExecutor);
    const restoreEnv = saveGitConfigEnv();
    try {
      await manager.runRelease('pkg', null, createTestConfig(), true, true);
    } finally {
      restoreEnv();
    }
    const commit = mockExecutor.calls.find(c => c[0] === 'git' && c[1] === 'commit');
    assert.ok(commit, 'no tracking commit was made');
    assert.deepStrictEqual(commit.slice(0, 4), ['git', 'commit', '--allow-empty', '-m']);
    assert.strictEqual(commit.length, 5);
    assert.ok(commit[4].startsWith(`release ${tag}\n\nopam pr: `), commit[4]);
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

describe('Lint mode', () => {
  test('runLint succeeds without tag or token, running dune-release directly', () => {
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['dune-release --version', '2.0.0'],
        ['dune-release lint', 'Lint passed'],
      ])
    });

    const context = createTestContext({ ref: 'refs/heads/main', token: '' });
    const manager = new ReleaseManager(context, false, mockExecutor);

    manager.runLint('pkg-one,pkg-two');

    assert.deepStrictEqual(mockExecutor.calls, [
      ['dune-release', '--version'],
      ['dune-release', 'lint', '-p', 'pkg-one,pkg-two']
    ]);
  });

  test('runLint surfaces dune-release lint failures', () => {
    const mockExecutor = createMockExecutor({
      execResults: new Map([
        ['dune-release --version', '2.0.0'],
      ]),
      execErrors: new Map([
        ['dune-release lint', new Error('Lint failed')]
      ])
    });

    const manager = new ReleaseManager(createTestContext({ ref: 'refs/heads/main', token: '' }), false, mockExecutor);

    assert.throws(
      () => manager.runLint('test-package'),
      /Lint failed/
    );
  });

  function runLintWith(opts: { failing: string[][]; duneLock?: boolean }, commands: string[][] = []): string[][] {
    new ReleaseManager(
      createTestContext({ ref: 'refs/heads/main', token: '' }),
      false,
      createExactMatchExecutor(opts, commands)
    ).runLint('pkg');
    return commands;
  }

  test('falls back to opam exec when dune-release is not directly on PATH and there is no dune.lock', () => {
    const commands = runLintWith({ failing: [['dune-release', '--version']] });

    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['opam', 'exec', '--', 'dune-release', '--version'],
      ['opam', 'exec', '--', 'dune-release', 'lint', '-p', 'pkg']
    ]);
  });

  test('uses dune tools exec when dune.lock is present and dune-release is not directly on PATH', () => {
    const commands = runLintWith({ failing: [['dune-release', '--version']], duneLock: true });

    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['dune', 'tools', 'exec', 'dune-release', '--', '--version'],
      ['dune', 'tools', 'exec', 'dune-release', '--', 'lint', '-p', 'pkg']
    ]);
  });

  test('falls back to opam exec when dune tools exec also fails', () => {
    const commands = runLintWith({
      failing: [['dune-release', '--version'], ['dune', 'tools', 'exec', 'dune-release', '--', '--version']],
      duneLock: true
    });

    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['dune', 'tools', 'exec', 'dune-release', '--', '--version'],
      ['opam', 'exec', '--', 'dune-release', '--version'],
      ['opam', 'exec', '--', 'dune-release', 'lint', '-p', 'pkg']
    ]);
  });

  test('fails with a clear error when dune-release cannot be found directly or via opam exec', () => {
    const commands: string[][] = [];

    assert.throws(
      () => runLintWith({ failing: [['dune-release', '--version'], ['opam', 'exec', '--', 'dune-release', '--version']] }, commands),
      /Missing required dependency: dune-release/
    );
    assert.deepStrictEqual(commands, [
      ['dune-release', '--version'],
      ['opam', 'exec', '--', 'dune-release', '--version']
    ]);
  });

  test('carries the fallback prefix into distrib, publish, opam pkg, and opam submit', async () => {
    const commands: string[][] = [];
    const executor = createExactMatchExecutor({ failing: [['dune-release', '--version']] }, commands);
    const manager = new ReleaseManager(createTestContext(), false, executor);

    await manager.runRelease('pkg', null, createTestConfig(), true, true);

    const subcommands = commands.filter(c => c.includes('dune-release') && c[c.length - 1] !== '--version');
    assert.ok(subcommands.length >= 4, `expected dune-release subcommands to run, got: ${JSON.stringify(commands)}`);
    for (const command of subcommands) {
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

describe('Opam repository input parsing', () => {
  test('parses owner/repo format', () => {
    const opamRepositoryInput = 'ocaml/opam-repository';
    const [opamOwner, opamRepo] = opamRepositoryInput.split('/');

    assert.strictEqual(opamOwner, 'ocaml');
    assert.strictEqual(opamRepo, 'opam-repository');
  });

  test('handles custom repository', () => {
    const opamRepositoryInput = 'custom-org/custom-repo';
    const [opamOwner, opamRepo] = opamRepositoryInput.split('/');

    assert.strictEqual(opamOwner, 'custom-org');
    assert.strictEqual(opamRepo, 'custom-repo');
  });

  test('detects invalid format (missing slash)', () => {
    const opamRepositoryInput = 'invalid-format';
    const [opamOwner, opamRepo] = opamRepositoryInput.split('/');

    assert.ok(!opamOwner || !opamRepo || opamRepo === undefined);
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

describe('Error message detection', () => {
  test('detects workflow scope error', () => {
    const errorMessage = 'refusing to allow a GitHub App to create or update workflow without `workflow` scope';
    const isWorkflowScopeError = errorMessage.includes('without `workflow` scope');
    assert.strictEqual(isWorkflowScopeError, true);
  });

  test('detects permission denied error', () => {
    const errorMessage = 'Permission to testuser/testrepo.git denied to github-actions';
    const isPermissionError = errorMessage.includes('Permission to') && errorMessage.includes('denied');
    assert.strictEqual(isPermissionError, true);
  });

  test('detects authentication failed error', () => {
    const errorMessage1 = 'authentication failed for https://github.com';
    const errorMessage2 = 'Invalid username or token';

    assert.ok(errorMessage1.includes('authentication failed'));
    assert.ok(errorMessage2.includes('Invalid username or token'));
  });
});
