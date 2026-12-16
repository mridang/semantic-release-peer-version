/**
 * @file Tests for the plugin steps.
 */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
// noinspection ES6PreferShortImport
import plugin, { analyzeCommits, verifyConditions } from '../src/index.js';
import { GitHubClient } from '../src/github.js';
import { commit, stepContext } from './utils/context.js';

/** The message when no release tag is valid semver. */
const NO_VALID_TAGS = /No valid semver release tags/u;
/** The log line that names the default commit preset. */
const DEFAULT_PRESET_NOTICE =
  /defaulting to \{ preset: "conventionalcommits" \}/u;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('plugin steps with the GitHub client stubbed', () => {
  const upstream = (tags: readonly string[]) =>
    jest
      .spyOn(GitHubClient.prototype, 'listReleaseTags')
      .mockResolvedValue(tags);

  it('exports the steps as the default export', () => {
    expect(plugin).toEqual({ verifyConditions, analyzeCommits });
  });

  describe('verifyConditions', () => {
    const make = () => stepContext();

    it('requires a repo', async () => {
      const { context } = make();

      await expect(verifyConditions({ repo: '' }, context)).rejects.toThrow(
        'Missing required config "repo".',
      );
    });

    it('refuses a repo that is not owner/name', async () => {
      await expect(
        verifyConditions({ repo: 'o/r?x=1' }, make().context),
      ).rejects.toMatchObject({ code: 'EINVALIDREPO' });
    });

    it('takes the major of the highest semver tag, ignoring other tags', async () => {
      const list = upstream(['v1.2.0', 'latest', 'v3.1.0', 'v2.0.0']);
      const { context, lines } = make();

      await verifyConditions({ repo: 'o/r', githubToken: 'T' }, context);

      expect(list).toHaveBeenCalledWith('o/r');
      expect(lines).toContain('Latest tag is "v3.1.0" → major cap = 3.');
    });

    it('fails when no release has a semver tag', async () => {
      upstream(['latest', 'nightly']);
      const { context } = make();

      await expect(verifyConditions({ repo: 'o/r' }, context)).rejects.toThrow(
        'No valid semver release tags found among the latest 100 releases for o/r. Unable to determine the latest version.',
      );
    });

    it('fails when there are no releases at all', async () => {
      upstream([]);

      await expect(
        verifyConditions({ repo: 'o/r' }, make().context),
      ).rejects.toThrow(NO_VALID_TAGS);
    });
  });

  describe('analyzeCommits', () => {
    const defaultRelease = { version: '1.0.0' };
    const make = (
      header: string,
      lastRelease: Readonly<Record<string, unknown>> = defaultRelease,
    ) =>
      stepContext({
        lastRelease,
        commits: [commit(header)],
      });

    it('requires a valid repo even when no major bump is checked', async () => {
      const { context } = make('chore: tidy');

      await expect(analyzeCommits({ repo: '' }, context)).rejects.toThrow(
        'Missing required config "repo".',
      );
      await expect(
        analyzeCommits({ repo: 'o/r/../x' }, context),
      ).rejects.toMatchObject({ code: 'EINVALIDREPO' });
    });

    it('returns null without calling GitHub when there is nothing to release', async () => {
      const list = upstream(['v1.0.0']);
      const { context, lines } = make('chore: tidy');

      expect(await analyzeCommits({ repo: 'o/r' }, context)).toBeNull();
      expect(list).not.toHaveBeenCalled();
      expect(lines).toContain(
        'Release type is "null" — no major bump, cap check not applicable.',
      );
    });

    it.each([
      ['minor', 'feat: add'],
      ['patch', 'fix: update README'],
    ])('does not call GitHub for a %s bump', async (releaseType, header) => {
      const list = upstream(['v1.0.0']);

      expect(await analyzeCommits({ repo: 'o/r' }, make(header).context)).toBe(
        releaseType,
      );
      expect(list).not.toHaveBeenCalled();
    });

    it('allows a major bump up to the upstream major', async () => {
      upstream(['v2.4.0', 'v1.0.0']);
      const { context, lines } = make('feat!: break');

      expect(await analyzeCommits({ repo: 'o/r' }, context)).toBe('major');
      expect(lines).toContain(
        'Next major version 2 is within or equal to upstream major version cap 2; proceeding.',
      );
    });

    it('blocks a major bump beyond the upstream major', async () => {
      upstream(['v1.9.0']);

      await expect(
        analyzeCommits({ repo: 'o/r' }, make('feat!: break').context),
      ).rejects.toThrow(
        'Blocked: next major version 2 would exceed upstream major version cap of 1 (derived from upstream repo: o/r).',
      );
    });

    it('treats a missing last release as 0.0.0', async () => {
      upstream(['v1.0.0']);

      expect(
        await analyzeCommits({ repo: 'o/r' }, make('feat!: break', {}).context),
      ).toBe('major');
    });

    it('skips the cap check when the next major cannot be computed', async () => {
      upstream(['v1.0.0']);
      const { context, lines } = make('feat!: break', { version: 'garbage' });

      expect(await analyzeCommits({ repo: 'o/r' }, context)).toBe('major');
      expect(lines).toContain(
        'Could not compute next major version; skipping cap check.',
      );
    });

    it('analyses with the commit analyzer configuration it is given', async () => {
      const list = upstream(['v9.0.0']);
      const { context, lines } = make('feat!: brk');

      // The angular preset does not read `!` as a breaking change.
      const result = await analyzeCommits(
        { repo: 'o/r', commitAnalyzerConfig: { preset: 'angular' } },
        context,
      );

      expect(result).toBeNull();
      expect(list).not.toHaveBeenCalled();
      expect(lines).toContain(
        'Using provided commitAnalyzerConfig for base analyzer.',
      );
    });

    it('passes a configuration that is not an object on, as before', async () => {
      const list = upstream(['v9.0.0']);
      const { context, lines } = make('feat!: brk');

      // The analyzer ignores a string and uses its own angular default.
      const result = await analyzeCommits(
        { repo: 'o/r', commitAnalyzerConfig: 'angular' },
        context,
      );

      expect(result).toBeNull();
      expect(list).not.toHaveBeenCalled();
      expect(lines).toContain(
        'Using provided commitAnalyzerConfig for base analyzer.',
      );
    });

    it.each([undefined, {}, null])(
      'defaults to the conventionalcommits preset for %p',
      async (commitAnalyzerConfig) => {
        upstream(['v9.0.0']);
        const { context, lines } = make('feat!: brk');

        // The conventionalcommits preset reads `!` as a breaking change.
        const result = await analyzeCommits(
          { repo: 'o/r', commitAnalyzerConfig },
          context,
        );

        expect(result).toBe('major');
        expect(lines[0]).toMatch(DEFAULT_PRESET_NOTICE);
      },
    );
  });
});
