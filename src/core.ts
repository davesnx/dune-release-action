import * as core from '@actions/core';
import { execFileSync } from 'child_process';
import Fs from 'fs';
import Path from 'path';
import OS from 'os';
import * as github from '@actions/github';
import { validateChangelog, formatVersionChangelog } from '../lib/changelog';

export interface ReleaseConfig {
  user: string;
  remote: string;
  local: string;
}

export interface OpamRepository {
  owner: string;
  repo: string;
}

export interface GitHubContext {
  tag: string;
  repository: string;
  workspace: string;
  token: string;
}

export interface Executor {
  exec(file: string, args: string[], options?: { silent?: boolean }): string;
  fileExists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, content: string, options?: { mode?: number }): void;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  unlinkSync(path: string): void;
}

export const defaultExecutor: Executor = {
  exec(file: string, args: string[], options: { silent?: boolean } = {}): string {
    const result = execFileSync(file, args, {
      encoding: 'utf-8',
      stdio: options.silent ? 'pipe' : ['ignore', 'inherit', 'inherit']
    });
    if (result === null || result === undefined) {
      return '';
    }
    return result.toString().trim();
  },
  fileExists(path: string): boolean {
    return Fs.existsSync(path);
  },
  readFile(path: string): string {
    return Fs.readFileSync(path, 'utf-8');
  },
  writeFile(path: string, content: string, options?: { mode?: number }): void {
    Fs.writeFileSync(path, content, options);
  },
  mkdirSync(path: string, options?: { recursive?: boolean }): void {
    Fs.mkdirSync(path, options);
  },
  unlinkSync(path: string): void {
    Fs.unlinkSync(path);
  }
};

export function addGitConfigEnv(env: NodeJS.ProcessEnv, entries: Array<[string, string]>): void {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  let count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  for (const [key, value] of entries) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  env.GIT_CONFIG_COUNT = String(count);
}

export function composeOpamPrMessage(preamble: string, changelog: string | null): string {
  const changes = changelog?.trim();
  return changes ? `${preamble.trim()}\n\n${changes}` : preamble.trim();
}

export function parsePackagesInput(packagesInput: string): string {
  const normalizedInput = packagesInput.trim();
  let packagesArray: string[];

  if (normalizedInput.startsWith('[') && normalizedInput.endsWith(']')) {
    packagesArray = JSON.parse(normalizedInput);
  } else if (normalizedInput.includes('\n')) {
    packagesArray = normalizedInput.split('\n');
  } else if (normalizedInput.includes(',')) {
    packagesArray = normalizedInput.split(',');
  } else {
    packagesArray = [normalizedInput];
  }

  const packages = packagesArray.map(pkg => pkg.trim()).filter(pkg => pkg.length > 0).join(',');
  if (!packages) {
    throw new Error('No valid packages were provided');
  }

  return packages;
}

export type ReleaseMode =
  | { kind: 'dry-run' }
  | { kind: 'release'; github: 'publish' | 'draft' | 'skip'; opam: boolean };

export type ReleaseOptions = {
  packages: string;
  changelogPath: string | null;
  duneConfig: ReleaseConfig;
  opamRepository: OpamRepository;
  mode: ReleaseMode;
  includeSubmodules: boolean;
  buildDir?: string;
  publishMessage?: string;
  preamble?: string;
};

export function releaseMode(input: { dryRun: boolean; draft: boolean; toGithubReleases: boolean; toOpamRepository: boolean }): ReleaseMode {
  if (input.dryRun) {
    return { kind: 'dry-run' };
  }
  const github = !input.toGithubReleases ? 'skip' : input.draft ? 'draft' : 'publish';
  return { kind: 'release', github, opam: input.draft ? false : input.toOpamRepository };
}

const hasTargets = (mode: ReleaseMode): boolean =>
  mode.kind === 'release' && (mode.github !== 'skip' || mode.opam);

export function findDuneRelease(executor: Executor, workspace: string): string[] {
  core.startGroup('Checking dependencies');
  try {
    const usesDunePkg = executor.fileExists(Path.join(workspace, 'dune.lock'));
    const candidates = [
      ['dune-release'],
      ...(usesDunePkg ? [['dune', 'tools', 'exec', 'dune-release', '--']] : []),
      ['opam', 'exec', '--', 'dune-release']
    ];

    for (const prefix of candidates) {
      try {
        const version = executor.exec(prefix[0], [...prefix.slice(1), '--version'], { silent: true });
        core.info(`using "${prefix.join(' ')}": ${version}`);
        return prefix;
      } catch (error: any) {
        core.debug(`"${prefix.join(' ')} --version" failed, trying the next option`);
      }
    }
  } finally {
    core.endGroup();
  }
  throw new Error(
    'Missing required dependency: dune-release. Install it (opam install dune-release), ' +
    'install it as a dune dev tool (dune tools install dune-release), or put dune-release or opam on PATH.'
  );
}

export class ReleaseManager {
  private context: GitHubContext;
  private verbose: boolean;
  private executor: Executor;
  private gitCredentialsConfigured: boolean = false;
  private tokenFileWritten: boolean = false;
  private duneReleasePrefix: string[] = ['dune-release'];

  constructor(context: GitHubContext, verbose: boolean = false, executor: Executor = defaultExecutor) {
    this.context = context;
    this.verbose = verbose;
    this.executor = executor;
  }

  private info(message: string): void {
    if (this.verbose) {
      core.info(message);
    }
  }

  private exec(file: string, args: string[], options: { silent?: boolean } = {}): string {
    const command = [file, ...args].join(' ');
    if (!options.silent) {
      this.info(`> ${this.redact(command)}`);
    }

    try {
      return this.executor.exec(file, args, { silent: options.silent });
    } catch (error: any) {
      const message = this.redact(`Command failed: ${command}\n${error.message}`);
      core.error(message);
      throw new Error(message);
    }
  }

  private redact(text: string): string {
    const token = this.context.token;
    return token ? text.split(token).join('***') : text;
  }

  private configureGit(): void {
    if (this.gitCredentialsConfigured) {
      return;
    }
    const gitConfig = `https://x-access-token:${this.context.token}@github.com/`;
    addGitConfigEnv(process.env, [
      ['user.name', 'GitHub Actions'],
      ['user.email', 'actions@github.com'],
      [`url.${gitConfig}.insteadOf`, 'https://github.com/'],
      [`url.${gitConfig}.insteadOf`, 'git@github.com:']
    ]);
    this.gitCredentialsConfigured = true;
  }

  private tokenFilePath(): string {
    return Path.join(OS.homedir(), '.config', 'dune', 'github.token');
  }

  private removeTokenFile(): void {
    if (!this.tokenFileWritten) {
      return;
    }
    const tokenPath = this.tokenFilePath();
    try {
      if (this.executor.fileExists(tokenPath)) {
        this.executor.unlinkSync(tokenPath);
      }
    } catch (error: any) {
      core.warning(`Could not remove GitHub token file: ${this.redact(error.message)}`);
    }
  }

  private authenticate(): void {
    this.configureGit();
    process.env.DUNE_RELEASE_DELEGATE = 'github-dune-release';
    process.env.GITHUB_TOKEN = this.context.token;

    const tokenPath = this.tokenFilePath();
    if (this.executor.fileExists(tokenPath)) {
      this.executor.unlinkSync(tokenPath);
    }
    this.tokenFileWritten = true;
    this.executor.writeFile(tokenPath, this.context.token, { mode: 0o600 });
    this.info(`GitHub token file created at ${tokenPath}`);
  }

  private setupDuneReleaseConfig(config: ReleaseConfig): void {
    core.startGroup('Setting up dune-release configuration');

    try {
      const configDir = Path.join(OS.homedir(), '.config', 'dune');
      this.executor.mkdirSync(configDir, { recursive: true });

      const configContent = `user: ${config.user}\nremote: ${config.remote}\nlocal: ${config.local}\n`;

      this.executor.writeFile(Path.join(configDir, 'release.yml'), configContent);
      this.info('dune-release configuration created');
    } catch (error: any) {
      core.error(`Failed to setup dune-release configuration: ${error.message}`);
      throw new Error(`Could not setup dune-release configuration: ${error.message}`);
    }

    core.endGroup();
  }

  private cloneOpamRepository(localPath: string, opamRepository: OpamRepository): void {
    core.startGroup('Cloning opam-repository');

    const upstreamUrl = `https://github.com/${opamRepository.owner}/${opamRepository.repo}.git`;
    this.exec('git', ['clone', '--depth', '1', upstreamUrl, localPath]);
    this.info(`Cloned ${upstreamUrl} to ${localPath}`);

    core.endGroup();
  }

  private runDuneRelease(command: string, args: string[] = []): void {
    const [file, ...prefixArgs] = this.duneReleasePrefix;
    this.exec(file, [...prefixArgs, command, ...args]);
  }

  private deleteTag(): void {
    const tagName = this.context.tag;
    this.info(`Attempting to delete tag ${tagName}`);

    this.configureGit();

    try {
      const remoteTags = this.exec('git', ['ls-remote', '--tags', 'origin'], { silent: true });
      const remoteRef = `refs/tags/${tagName}`;
      const remoteTagExists = remoteTags.split('\n').some(line => line.split('\t')[1]?.trim() === remoteRef);

      if (remoteTagExists) {
        this.exec('git', ['push', 'origin', '--delete', tagName]);
        this.info(`Remote tag ${tagName} deleted`);
      } else {
        this.info(`Remote tag ${tagName} does not exist, skipping deletion`);
      }
    } catch (error: any) {
      core.warning(`Could not delete remote tag ${tagName}: ${error.message}`);
    }

    try {
      const localTags = this.exec('git', ['tag', '-l'], { silent: true });
      const localTagExists = localTags.split('\n').includes(tagName);

      if (localTagExists) {
        this.exec('git', ['tag', '-d', tagName], { silent: true });
        this.info(`Local tag ${tagName} deleted`);
      } else {
        this.info(`Local tag ${tagName} does not exist, skipping deletion`);
      }
    } catch (error: any) {
      core.warning(`Could not delete local tag ${tagName}: ${error.message}`);
    }

    core.error(`Tag ${tagName} has been deleted. Please fix the issues and create a new tag.`);
  }

  private prepare(mode: ReleaseMode): void {
    this.duneReleasePrefix = findDuneRelease(this.executor, this.context.workspace);
    core.setOutput('version', this.context.tag);

    if (mode.kind === 'dry-run') {
      core.notice('DRY RUN MODE - No releases will be published, no PRs submitted');
    } else if (!hasTargets(mode)) {
      core.warning('Both GitHub releases and opam submission are disabled - running validation only');
    } else {
      if (mode.github === 'skip') {
        core.warning('GitHub releases disabled - will not publish to GitHub');
      }
      if (!mode.opam && mode.github === 'publish') {
        core.warning('opam submission disabled - will not submit to opam-repository');
      }
    }

    this.info(`Starting release for version ${this.context.tag}`);
  }

  private prepareChangelog(changelogPath: string | null): string | null {
    if (!changelogPath) {
      core.info('No changelog specified - skipping changelog validation and processing');
      return null;
    }

    core.startGroup('Validating changelog');
    try {
      if (!this.executor.fileExists(changelogPath)) {
        core.warning(`Changelog file not found: ${changelogPath}`);
        core.warning('Proceeding without changelog - release will succeed but no changelog will be included');
        return null;
      }

      const version = this.context.tag;
      const validation = validateChangelog(changelogPath, version);
      validation.warnings.forEach(warning => core.warning(warning));

      if (!validation.valid || !validation.entry) {
        validation.errors.forEach(error => core.error(error));
        throw new Error('Changelog validation failed. Please fix the issues and try again.');
      }

      const changelogFilename = Path.basename(changelogPath, Path.extname(changelogPath));
      const versionChangelogPath = Path.join(
        Path.dirname(Path.resolve(changelogPath)),
        `${changelogFilename}-${version}${Path.extname(changelogPath)}`
      );

      const content = formatVersionChangelog(validation.entry, version);
      this.executor.writeFile(versionChangelogPath, content);
      core.info(`Created version-specific changelog at: ${versionChangelogPath}`);
      core.info(`Changelog content (${content.length} chars):`);
      this.info(content.substring(0, 200) + (content.length > 200 ? '...' : ''));
      return versionChangelogPath;
    } finally {
      core.endGroup();
    }
  }

  private lintPackages(packages: string): void {
    core.startGroup('Linting opam files');
    this.runDuneRelease('lint', ['-p', packages]);
    core.endGroup();
  }

  private distrib(options: ReleaseOptions): void {
    core.startGroup('Distributing release archive');
    const args = ['-p', options.packages, '--skip-tests', '--skip-lint'];
    if (options.includeSubmodules) {
      args.push('--include-submodules');
    }
    if (options.buildDir) {
      args.push(`--build-dir=${options.buildDir}`);
    }
    this.runDuneRelease('distrib', args);
    core.endGroup();
  }

  private githubReleaseUrl(mode: ReleaseMode): string {
    const base = `https://github.com/${this.context.repository}/releases`;
    return mode.kind === 'release' && mode.github === 'draft' ? base : `${base}/tag/${this.context.tag}`;
  }

  private opamPrUrl(options: ReleaseOptions): string {
    const { packages, opamRepository, duneConfig } = options;
    const branch = `release-${packages.replace(/,/g, '-')}-${this.context.tag}`;
    return `https://github.com/${opamRepository.owner}/${opamRepository.repo}/compare/master...${duneConfig.user}:${opamRepository.repo}:${branch}`;
  }

  private publishToGithub(options: ReleaseOptions, changelog: string | null): void {
    const { mode } = options;
    const url = this.githubReleaseUrl(mode);

    if (mode.kind === 'dry-run') {
      core.startGroup('Publishing to GitHub (dry-run)');
      core.info('DRY RUN: Would publish to GitHub');
      core.info(`DRY RUN: Release URL would be: ${url}`);
      core.endGroup();
    } else if (mode.github === 'skip') {
      core.startGroup('Publishing to GitHub (skipped)');
      core.warning('Skipping GitHub release publication');
      core.endGroup();
    } else {
      core.startGroup('Publishing to GitHub');
      const args = ['--yes'];
      if (changelog) {
        args.push(`--change-log=${changelog}`);
      }
      if (options.buildDir) {
        args.push(`--build-dir=${options.buildDir}`);
      }
      if (options.publishMessage) {
        args.push(`--message=${options.publishMessage}`);
      }
      if (mode.github === 'draft') {
        args.push('--draft');
      }
      this.runDuneRelease('publish', args);
      core.setOutput('github-release-url', url);
      core.endGroup();
    }
  }

  private packageOpam(options: ReleaseOptions, changelog: string | null): void {
    core.startGroup(`Packaging opam release for ${options.packages}`);
    const args = ['pkg', '-p', options.packages, '--yes'];
    if (changelog) {
      args.push(`--change-log=${changelog}`);
    }
    if (options.buildDir) {
      args.push(`--build-dir=${options.buildDir}`);
    }
    this.runDuneRelease('opam', args);
    core.endGroup();
  }

  private submitToOpam(options: ReleaseOptions, changelog: string | null): void {
    const { mode, opamRepository } = options;
    const url = this.opamPrUrl(options);

    if (mode.kind === 'dry-run') {
      core.startGroup('Submitting to opam repository (dry-run)');
      core.info('DRY RUN: Would submit to opam repository');
      core.info(`DRY RUN: PR URL would be: ${url}`);
      core.endGroup();
    } else if (!mode.opam) {
      core.startGroup('Submitting to opam repository (skipped)');
      core.warning('Skipping submission to opam-repository');
      core.endGroup();
    } else {
      this.cloneOpamRepository(options.duneConfig.local, opamRepository);
      core.startGroup('Submitting to opam repository');
      const args = ['submit', '-p', options.packages, '--yes'];
      if (changelog) {
        args.push(`--change-log=${changelog}`);
      }
      if (options.buildDir) {
        args.push(`--build-dir=${options.buildDir}`);
      }
      if (options.preamble) {
        let changelogContent: string | null = null;
        if (changelog) {
          try {
            changelogContent = this.executor.readFile(changelog);
          } catch (error: any) {
            core.warning(`Could not read changelog for opam PR message, using preamble only: ${error.message}`);
          }
        }
        args.push(`--message=${composeOpamPrMessage(options.preamble, changelogContent)}`);
      }
      args.push(`--opam-repo=${opamRepository.owner}/${opamRepository.repo}`);
      args.push(`--remote-repo=git@github.com:${options.duneConfig.user}/${opamRepository.repo}`);
      this.runDuneRelease('opam', args);
      core.setOutput('opam-pr-url', url);
      core.endGroup();
    }
  }

  private reportSuccess(options: ReleaseOptions): void {
    const { mode } = options;
    const tag = this.context.tag;
    const githubUrl = this.githubReleaseUrl(mode);
    const opamUrl = this.opamPrUrl(options);

    if (mode.kind === 'dry-run') {
      core.notice(`DRY RUN completed for ${tag} - validation passed!`);
      core.notice(`GitHub release URL (if published): ${githubUrl}`);
      core.notice(`Opam PR URL (if submitted): ${opamUrl}`);
      return;
    }

    core.notice(`Release ${tag} completed successfully!`);
    if (mode.github !== 'skip') {
      core.notice(mode.github === 'draft' ? `Draft GitHub release created, review and publish it from: ${githubUrl}` : `GitHub release: ${githubUrl}`);
    }
    if (mode.opam) {
      core.notice(`Opam PR: ${opamUrl}`);
    }
  }

  async runRelease(options: ReleaseOptions): Promise<void> {
    const { mode } = options;
    let changelog: string | null = null;

    try {
      this.prepare(mode);
      changelog = this.prepareChangelog(options.changelogPath);
      this.lintPackages(options.packages);
      this.setupDuneReleaseConfig(options.duneConfig);
      this.distrib(options);
      if (hasTargets(mode)) {
        this.authenticate();
      }
      this.publishToGithub(options, changelog);
      this.packageOpam(options, changelog);
      this.submitToOpam(options, changelog);
      this.reportSuccess(options);
    } catch (error: any) {
      core.error(`Release failed: ${error.message || error.toString()}`);

      if (mode.kind === 'dry-run') {
        core.warning('DRY RUN: Skipping tag deletion on failure');
      } else if (hasTargets(mode)) {
        this.deleteTag();
      } else {
        core.warning('Validation mode: Skipping tag deletion on failure');
      }
      throw error;
    } finally {
      this.removeTokenFile();
      if (changelog && this.executor.fileExists(changelog)) {
        try {
          this.executor.unlinkSync(changelog);
          this.info(`Cleaned up temporary changelog: ${changelog}`);
        } catch (error: any) {
          core.warning(`Could not clean up temporary changelog: ${error.message}`);
        }
      }
    }
  }
}

export const DEFAULT_CHANGELOG_PATH = './CHANGES.md';

const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export function tagFromRef(ref: string): string {
  if (!ref.startsWith('refs/tags/')) {
    throw new Error(`This action must be run on a git tag. Current ref: ${ref}\nFor branch and pull request validation, use davesnx/dune-release-action/lint.`);
  }
  const tag = ref.slice('refs/tags/'.length);
  if (!TAG_PATTERN.test(tag)) {
    throw new Error(`Invalid tag name ${JSON.stringify(tag)}. The tag is used as the opam version. Allowed characters: letters, digits, '.', '_', '+' and '-', starting with a letter or digit.`);
  }
  return tag;
}

type GetInput = (name: string, options?: core.InputOptions) => string;

type Input = {
  packages: string;
  changelogPath: string | null;
  token: string;
  verbose: boolean;
  toOpamRepository: boolean;
  toGithubReleases: boolean;
  includeSubmodules: boolean;
  opamRepository: OpamRepository;
  buildDir: string | undefined;
  publishMessage: string | undefined;
  preamble: string | undefined;
  dryRun: boolean;
  draft: boolean;
};

function booleanInput(getInput: GetInput, name: string, defaultValue: boolean): boolean {
  const value = getInput(name).trim();
  if (value === '') {
    return defaultValue;
  }
  if (['true', 'True', 'TRUE'].includes(value)) {
    return true;
  }
  if (['false', 'False', 'FALSE'].includes(value)) {
    return false;
  }
  throw new Error(`Invalid boolean input ${name}: ${JSON.stringify(value)}. Expected true or false.`);
}

export function parseInput(getInput: GetInput = core.getInput): Input {
  const packages = parsePackagesInput(getInput('packages', { required: true }));

  const changelogPath = getInput('changelog').trim() || DEFAULT_CHANGELOG_PATH;

  const token = getInput('github-token', { required: true });
  core.setSecret(token);

  const toOpamRepository = booleanInput(getInput, 'to-opam-repository', true);
  const toGithubReleases = booleanInput(getInput, 'to-github-releases', true);
  const verbose = booleanInput(getInput, 'verbose', false);
  const includeSubmodules = booleanInput(getInput, 'include-submodules', false);
  const dryRun = booleanInput(getInput, 'dry-run', false);
  const draft = booleanInput(getInput, 'draft', false);

  const opamRepositoryInput = getInput('opam-repository') || 'ocaml/opam-repository';
  const buildDir = getInput('build-dir') || undefined;
  const publishMessage = getInput('publish-message') || undefined;
  const preamble = getInput('pr-preamble-message') || undefined;

  const [opamOwner, opamRepo] = opamRepositoryInput.split('/');
  if (!opamOwner || !opamRepo) {
    throw new Error(`Invalid opam-repository format: ${opamRepositoryInput}. Expected: owner/repo`);
  }
  const opamRepository: OpamRepository = { owner: opamOwner, repo: opamRepo };

  return { packages, verbose, changelogPath, token, toOpamRepository, toGithubReleases, includeSubmodules, opamRepository, buildDir, publishMessage, preamble, dryRun, draft };
}

export async function resolveUser(getAuthenticatedLogin: () => Promise<string>, fallbackOwner: string): Promise<string> {
  try {
    return await getAuthenticatedLogin();
  } catch (authError: any) {
    if (!fallbackOwner) {
      throw authError;
    }
    core.warning(`Could not get authenticated user (this is normal with GITHUB_TOKEN). Using repository owner: ${fallbackOwner}`);
    return fallbackOwner;
  }
}

export async function runReleaseAction(): Promise<void> {
  try {
    const input = parseInput();
    const { packages, verbose, changelogPath, token, includeSubmodules, opamRepository, buildDir, publishMessage, preamble } = input;

    const testRefOverride = process.env.TEST_OVERRIDE_GITHUB_REF || '';
    const ref = testRefOverride || process.env.GITHUB_REF || github.context.ref;
    const tag = tagFromRef(ref);

    if (testRefOverride && verbose) {
      core.warning(`Using TEST_OVERRIDE_GITHUB_REF: ${testRefOverride}`);
    }

    if (input.draft && input.toOpamRepository) {
      core.warning('Draft mode: the opam-repository PR will not be opened. Publish the draft GitHub release first, then submit to opam.');
    }
    const mode = releaseMode(input);

    const octokit = github.getOctokit(token);
    const effectiveUser = await resolveUser(
      async () => (await octokit.rest.users.getAuthenticated()).data.login,
      github.context.repo.owner
    );
    const opamRepoFork = `${effectiveUser}/${opamRepository.repo}`;

    const context: GitHubContext = {
      tag,
      repository: process.env.GITHUB_REPOSITORY || `${github.context.repo.owner}/${github.context.repo.repo}`,
      workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
      token
    };

    const duneConfig: ReleaseConfig = {
      user: effectiveUser,
      remote: `git@github.com:${opamRepoFork}`,
      local: Fs.mkdtempSync(Path.join(process.env.RUNNER_TEMP || OS.tmpdir(), 'opam-repository-'))
    };

    if (verbose) {
      core.info('=== OCaml Dune Release Action ===');
      core.info(`Packages: ${packages}`);
      core.info(`Changelog: ${changelogPath}`);
      core.info(`User: ${effectiveUser}`);
      core.info(`Opam fork: ${opamRepoFork}`);
      core.info(`Opam repository: ${opamRepository.owner}/${opamRepository.repo}`);
      core.info(`Publish to GitHub: ${input.toGithubReleases}`);
      core.info(`Submit to opam: ${input.toOpamRepository}`);
      core.info(`Include submodules: ${includeSubmodules}`);
      core.info(`Dry run: ${input.dryRun}`);
      core.info(`Draft: ${input.draft}`);
      if (buildDir) core.info(`Build directory: ${buildDir}`);
      if (publishMessage) core.info(`Publish message: ${publishMessage}`);
      if (preamble) core.info(`Opam PR preamble: ${preamble}`);
      core.info('================================');
    }

    await new ReleaseManager(context, verbose).runRelease({
      packages, changelogPath, duneConfig, opamRepository, mode, includeSubmodules, buildDir, publishMessage, preamble
    });

    core.setOutput('release-status', 'success');
  } catch (error: any) {
    core.setFailed(error.message);
    core.setOutput('release-status', 'failed');
    process.exit(1);
  }
}

export async function runLintAction(): Promise<void> {
  try {
    const packages = parsePackagesInput(core.getInput('packages', { required: true }));
    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    const [file, ...prefixArgs] = findDuneRelease(defaultExecutor, workspace);
    const args = [...prefixArgs, 'lint', '-p', packages];
    const command = [file, ...args].join(' ');

    core.startGroup('Linting opam files');
    try {
      defaultExecutor.exec(file, args);
    } catch (error: any) {
      throw new Error(`Command failed: ${command}\n${error.message}`);
    } finally {
      core.endGroup();
    }

    core.setOutput('lint-status', 'success');
  } catch (error: any) {
    core.setFailed(error.message);
    core.setOutput('lint-status', 'failed');
    process.exit(1);
  }
}
