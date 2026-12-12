/**
 * @file The semantic-release plugin that caps a major release at the upstream major version.
 */

import { createRequire } from 'node:module';
import SemanticReleaseError from '@semantic-release/error';
import { analyzeCommits as commitAnalyser } from '@semantic-release/commit-analyzer';
// eslint-disable-next-line e18e/ban-dependencies -- semver is the parser that matches npm's version semantics; verkit is not a drop-in replacement
import semver from 'semver';
import { GitHubClient } from './github.js';
import { assertRepo, customCommitAnalyzerConfig } from './plugin-config.js';
import type { PeerVersionPluginConfig } from './plugin-config.js';
import type {
  AnalyzeCommitsContext,
  BaseContext,
  VerifyConditionsContext,
} from 'semantic-release';

export type { PeerVersionPluginConfig } from './plugin-config.js';
export type {
  AddChannelContext,
  AnalyzeCommitsContext,
  BaseContext,
  PrepareContext,
  PublishContext,
  VerifyConditionsContext,
  VerifyReleaseContext,
} from 'semantic-release';

const require = createRequire(import.meta.url);

/**
 * Fetches up to the last 100 releases of the repository and returns the tag
 * of the highest semantic version among them (for example "v1.2.3" or
 * "1.3.0-beta.1"). Tags that are not valid semver are ignored.
 * @param pluginConfig - The plugin configuration.
 * @returns The highest semver-valid release tag.
 * @throws {SemanticReleaseError} If the releases cannot be fetched or read
 * (see {@link GitHubClient.listReleaseTags}), or none of the latest 100
 * releases has a valid semver tag.
 * @example
 * ```ts
 * const tag = await getLatestSemverTag({ repo: 'cli/cli' }); // e.g. 'v2.40.0'
 * ```
 */
async function getLatestSemverTag(
  pluginConfig: PeerVersionPluginConfig,
): Promise<string> {
  const tags = await new GitHubClient({
    token: pluginConfig.githubToken,
  }).listReleaseTags(pluginConfig.repo);
  const latest = tags
    .filter((tag) => semver.valid(tag) !== null)
    .toSorted(semver.rcompare)
    .at(0);
  if (latest === undefined) {
    throw new SemanticReleaseError(
      `No valid semver release tags found among the latest 100 releases for ${pluginConfig.repo}. Unable to determine the latest version.`,
    );
  }
  return latest;
}

/**
 * Semantic-release `verifyConditions` step. Finds the latest semantic version
 * tag in the upstream repository `pluginConfig.repo`, so that a release fails early
 * when GitHub cannot be reached or the repository has no semver release. Its
 * major version is the cap that `analyzeCommits` enforces.
 * The `githubToken` is only needed for private repositories or to avoid rate
 * limits.
 * @param pluginConfig - The plugin configuration.
 * @param context - The semantic-release context.
 * @throws {SemanticReleaseError} If `repo` is not configured, or the latest
 * tag cannot be determined.
 * @example
 * ```ts
 * await verifyConditions({ repo: 'cli/cli' }, context); // logs the major cap
 * ```
 */
export async function verifyConditions(
  pluginConfig: PeerVersionPluginConfig,
  context: VerifyConditionsContext,
): Promise<void> {
  assertRepo(pluginConfig.repo);
  context.logger.log(`Checking latest semver tag in ${pluginConfig.repo}…`);
  const latestTag = await getLatestSemverTag(pluginConfig);
  const cap = semver.major(latestTag);
  context.logger.log(`Latest tag is "${latestTag}" → major cap = ${cap}.`);
}

/**
 * The configuration for the underlying commit analyzer: the user's own, or the
 * `conventionalcommits` preset when none was given.
 * @param pluginConfig - The plugin configuration.
 * @param logger - The semantic-release logger.
 * @returns The configuration to hand to the commit analyzer.
 * @example
 * ```ts
 * analyzerConfigOf({ repo: 'o/r' }, context.logger); // { config: '<conventionalcommits preset>' }
 * ```
 */
function analyzerConfigOf(
  pluginConfig: PeerVersionPluginConfig,
  logger: BaseContext['logger'],
): object | string {
  const custom = customCommitAnalyzerConfig(pluginConfig);
  if (custom !== undefined) {
    logger.log('Using provided commitAnalyzerConfig for base analyzer.');
    return custom;
  }
  logger.log(
    'No specific commitAnalyzerConfig provided, defaulting to { preset: "conventionalcommits" } for base analyzer.',
  );
  return {
    config: require.resolve('conventional-changelog-conventionalcommits'),
  };
}

/**
 * Semantic-release `analyzeCommits` step. Delegates to the standard commit
 * analyzer, then blocks a `major` release whose new major version would exceed
 * the major version of the latest release in the upstream repository
 * `pluginConfig.repo`. Any other release type is returned untouched.
 * @param pluginConfig - The plugin configuration.
 * @param context - The semantic-release context.
 * @returns The release type (`major`, `minor`, `patch`), or null when no
 * release is warranted.
 * @throws {SemanticReleaseError} If the next major version would exceed the
 * upstream major version, or the upstream cap cannot be determined.
 * @example
 * ```ts
 * const releaseType = await analyzeCommits({ repo: 'cli/cli' }, context); // 'minor'
 * ```
 */
export async function analyzeCommitsStep(
  pluginConfig: PeerVersionPluginConfig,
  context: AnalyzeCommitsContext,
): Promise<string | null> {
  assertRepo(pluginConfig.repo);
  const releaseType = await commitAnalyser(
    analyzerConfigOf(pluginConfig, context.logger),
    context,
  );

  if (releaseType !== 'major') {
    context.logger.log(
      `Release type is "${releaseType}" — no major bump, cap check not applicable.`,
    );
    return releaseType;
  }

  context.logger.log(
    `Determining major version cap from upstream releases for ${pluginConfig.repo} (in analyzeCommits).`,
  );
  const latestTag = await getLatestSemverTag(pluginConfig);
  const cap = semver.major(latestTag);
  context.logger.log(
    `Latest upstream release tag is "${latestTag}" → upstream major cap = ${cap}.`,
  );

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- semantic-release passes an empty lastRelease before the first release
  const next = semver.inc(context.lastRelease?.version ?? '0.0.0', 'major');
  if (next === null) {
    context.logger.log(
      'Could not compute next major version; skipping cap check.',
    );
    return releaseType;
  }
  const nextMajor = semver.major(next);
  if (nextMajor > cap) {
    throw new SemanticReleaseError(
      `Blocked: next major version ${nextMajor} would exceed upstream major version cap of ${cap} (derived from upstream repo: ${pluginConfig.repo}).`,
    );
  }
  context.logger.log(
    `Next major version ${nextMajor} is within or equal to upstream major version cap ${cap}; proceeding.`,
  );
  return releaseType;
}

export default { verifyConditions, analyzeCommits: analyzeCommitsStep } as const;
