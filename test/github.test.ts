/**
 * @file Tests for the GitHub client and the request helper.
 */

import { readFile } from 'node:fs/promises';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { MockAgent } from 'undici';
import { GitHubClient, request } from '../src/github.js';
import { messageOf } from '../src/utils/error.js';
import { isRecord } from '../src/utils/object.js';
import { startTunnelProxy } from './utils/proxy.js';
import { listen, startFaultyProxy } from './utils/server.js';
import type { RequestOptions } from '../src/github.js';

/** The message for a repository that is missing or private. */
const REPO_NOT_FOUND_MESSAGE = /The repository was not found or it is private/u;
/** The message for a token without repository scope. */
const MISSING_REPO_SCOPE = /does not have 'repo' scope access to it/u;
/** The message for rejected credentials. */
const AUTH_FAILED_MESSAGE = /Authentication failed/u;
/** The message for a forbidden request made with a token. */
const FORBIDDEN_WITH_TOKEN =
  /Access forbidden. The provided GitHub token might lack/u;
/** The message for a forbidden request made without a token. */
const FORBIDDEN_WITHOUT_TOKEN =
  /Access forbidden. No GitHub token was provided/u;
/** The advice shown when throttled without a token. */
const THROTTLED_WITHOUT_TOKEN = /throttling.*Providing a GitHub token/u;
/** The advice shown when throttled with a token. */
const THROTTLED_RETRY_LATER = /throttling.*Try again later/u;
/** The advice shown for an unknown repository. */
const CHECK_REPOSITORY_URL = /Please check repository URL/u;
/** The message for a response that is not the expected shape. */
const INVALID_RESPONSE_FORMAT =
  /^Invalid response format received from GitHub API when fetching releases for o\/r\./u;
/** The suffix that quotes GitHub's own rate limit message. */
const RATE_LIMIT_SAID =
  /GitHub said: API rate limit exceeded for 1\.2\.3\.4\.$/u;
/** The message for a failed call to the GitHub API. */
const NETWORK_ERROR_GITHUB = /^Network error calling api\.github\.com/u;
/** A loopback connection failure, as the network layer reports it. */
const NETWORK_ERROR_LOOPBACK = /Network error calling 127\.0\.0\.1/u;
/** A request that ran past its deadline. */
const TIMEOUT_MESSAGE = /aborted due to timeout/u;
/** A connection the peer closed before the response. */
const OTHER_SIDE_CLOSED = /other side closed/u;
/** A request to a host that does not resolve. */
const NETWORK_ERROR_INVALID_HOST = /Network error calling something\.invalid/u;

// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the checked-in fixture file is a flat map of strings and the repository has no schema library to validate it with
const insecureUrls = JSON.parse(
  await readFile(
    new URL('fixtures/insecure-urls.json', import.meta.url),
    'utf8',
  ),
) as Record<string, string>;
const API = 'https://api.github.com';
const PATH = '/repos/o/r/releases?per_page=100';

interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/**
 * A mock agent that answers the releases request with the given replies in
 * order, the last one repeating. Nothing else is reachable.
 * @param replies - What to answer with.
 * @returns The agent, and the headers of each request it received.
 * @example
 * ```ts
 * const { agent, seen } = mockReleases({ body: [{ tag_name: 'v1.0.0' }] });
 * ```
 */
const mockReleases = (...replies: readonly Reply[]) => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const seen: Record<string, unknown>[] = [];
  const pool = agent.get(API);
  for (const [index, reply] of replies.entries()) {
    const scope = pool
      .intercept({ path: PATH, method: 'GET' })
      .reply((options) => {
        seen.push(isRecord(options.headers) ? { ...options.headers } : {});
        return {
          statusCode: reply.status ?? 200,
          data:
            typeof reply.body === 'string'
              ? reply.body
              : JSON.stringify(reply.body ?? []),
          responseOptions: { headers: reply.headers ?? {} },
        };
      });
    if (index === replies.length - 1) {
      scope.persist();
    } else {
      scope.times(1);
    }
  }
  return { agent, seen };
};

const thrownBy = async (
  promise: Promise<unknown>,
): Promise<Error | undefined> => {
  try {
    await promise;
  } catch (error: unknown) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return undefined;
};

const failure = async (client: GitHubClient, repo = 'o/r'): Promise<string> => {
  try {
    await client.listReleaseTags(repo);
    return 'resolved';
  } catch (error: unknown) {
    return messageOf(error);
  }
};

describe('GitHubClient.listReleaseTags', () => {
  it('lists the tag names, asking for the latest 100 releases', async () => {
    const { agent, seen } = mockReleases({
      body: [{ tag_name: 'v1.0.0' }, { tag_name: 'v2.0.0' }],
    });

    await expect(
      new GitHubClient({ agent }).listReleaseTags('o/r'),
    ).resolves.toEqual(['v1.0.0', 'v2.0.0']);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      accept: 'application/vnd.github+json',
      'user-agent': 'semantic-release-peer-version',
      'x-github-api-version': '2022-11-28',
    });
  });

  it('reads the tag names out of a full releases response', async () => {
    const release = (
      id: number,
      tag: string,
      flags: { draft: boolean; prerelease: boolean },
    ) => ({
      url: `${API}/repos/o/r/releases/${id}`,
      html_url: `https://github.com/o/r/releases/tag/${tag}`,
      id,
      author: { login: 'octocat', id: 1, type: 'User' },
      node_id: `RE_${id}`,
      tag_name: tag,
      target_commitish: 'trunk',
      name: `Release ${tag}`,
      ...flags,
      immutable: false,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      published_at: flags.draft ? null : '2026-01-01T00:00:00Z',
      assets: [{ id: 2, name: 'checksums.txt', size: 128 }],
      tarball_url: null,
      zipball_url: null,
      body: null,
      reactions: { total_count: 3 },
      mentions_count: 1,
    });
    const { agent } = mockReleases({
      body: [
        release(3, 'v2.1.0', { draft: true, prerelease: false }),
        release(2, 'v2.0.0-rc.1', { draft: false, prerelease: true }),
        release(1, 'v1.9.0', { draft: false, prerelease: false }),
      ],
    });

    await expect(
      new GitHubClient({ agent }).listReleaseTags('o/r'),
    ).resolves.toEqual(['v2.1.0', 'v2.0.0-rc.1', 'v1.9.0']);
  });

  it('sends the token as a bearer credential when one is given', async () => {
    const { agent, seen } = mockReleases({});

    await new GitHubClient({ token: 'TOKEN', agent }).listReleaseTags('o/r');

    expect(seen[0]?.authorization).toBe('Bearer TOKEN');
  });

  it.each([
    [404, undefined, REPO_NOT_FOUND_MESSAGE],
    [404, 'TOKEN', MISSING_REPO_SCOPE],
    [401, 'TOKEN', AUTH_FAILED_MESSAGE],
    [403, 'TOKEN', FORBIDDEN_WITH_TOKEN],
    [403, undefined, FORBIDDEN_WITHOUT_TOKEN],
  ])('explains HTTP %s (token: %s)', async (status, token, message) => {
    const { agent } = mockReleases({ status, body: {} });

    const text = await failure(new GitHubClient({ token, agent }));

    expect(text).toMatch(
      new RegExp(
        String.raw`^Failed to fetch releases from o/r \(${status}\)\. `,
        'u',
      ),
    );
    expect(text).toMatch(message);
  });

  it('explains throttling and server errors once the retries have run out', async () => {
    const cases: readonly (readonly [number, string | undefined])[] = [
      [429, undefined],
      [429, 'TOKEN'],
      [500, undefined],
    ];
    const texts = await Promise.all(
      cases.map(async ([status, token]) => {
        const { agent, seen } = mockReleases({ status });
        const text = await failure(new GitHubClient({ token, agent }));
        return { text, calls: seen.length };
      }),
    );

    expect(texts.map((t) => t.calls)).toEqual([4, 4, 4]);
    expect(texts[0]?.text).toMatch(THROTTLED_WITHOUT_TOKEN);
    expect(texts[1]?.text).toMatch(THROTTLED_RETRY_LATER);
    expect(texts[2]?.text).toMatch(CHECK_REPOSITORY_URL);
  }, 20_000);

  it.each([
    ['an object', { tag_name: 'v1.0.0' }],
    ['a list with an item that has no tag', [{ tag_name: 'v1.0.0' }, {}]],
    ['a list with a non-string tag', [{ tag_name: 1 }]],
    ['a list of non-objects', ['v1.0.0']],
    ['text that is not JSON', 'not json'],
    ['an empty body', ''],
  ])('rejects %s as an invalid response', async (_name, body) => {
    const { agent } = mockReleases({ body });

    expect(await failure(new GitHubClient({ agent }))).toMatch(
      INVALID_RESPONSE_FORMAT,
    );
  });

  it('refuses a repo that is not owner/name without sending anything', async () => {
    const { agent, seen } = mockReleases({});
    const client = new GitHubClient({ token: 'TOKEN', agent });

    for (const repo of ['o/r?per_page=1', 'o/r/../../x', 'o']) {
      await expect(client.listReleaseTags(repo)).rejects.toMatchObject({
        code: 'EINVALIDREPO',
      });
    }
    expect(seen).toHaveLength(0);
  });

  it('retries a server error and returns the later success', async () => {
    const { agent, seen } = mockReleases(
      { status: 503, body: 'busy' },
      { body: [{ tag_name: 'v3.0.0' }] },
    );

    await expect(
      new GitHubClient({ agent }).listReleaseTags('o/r'),
    ).resolves.toEqual(['v3.0.0']);
    expect(seen).toHaveLength(2);
  });

  it('does not retry a client error', async () => {
    const { agent, seen } = mockReleases({ status: 404, body: {} });

    await failure(new GitHubClient({ agent }));

    expect(seen).toHaveLength(1);
  });
});

describe('GitHubClient failure messages', () => {
  it('names the rate limit and does not blame a token that was not sent', async () => {
    const { agent } = mockReleases({
      status: 403,
      body: { message: 'API rate limit exceeded for 1.2.3.4.' },
    });

    const text = await failure(new GitHubClient({ agent }));

    expect(text).toContain('No GitHub token was provided');
    expect(text).not.toContain('might lack required scopes');
    expect(text).toMatch(RATE_LIMIT_SAID);
  });

  it('does not suggest a token when one was used', async () => {
    const { agent } = mockReleases({
      status: 403,
      body: { message: 'API rate limit exceeded' },
    });

    expect(
      await failure(new GitHubClient({ token: 'TOKEN', agent })),
    ).toContain('rate limit was exceeded. Try again later.');
  });

  it("cuts GitHub's own message short", async () => {
    const { agent } = mockReleases({
      status: 404,
      body: { message: 'x'.repeat(100_000) },
    });

    const text = await failure(new GitHubClient({ agent }));

    expect(text.endsWith(`${'x'.repeat(2000)}... (truncated)`)).toBe(true);
    expect(text.length).toBeLessThan(2600);
  });

  it('keeps the token out of an error the server echoes', async () => {
    const { agent } = mockReleases({
      status: 404,
      body: { message: 'no such repo for Bearer SECRET-TOKEN' },
    });

    const text = await failure(
      new GitHubClient({ token: 'SECRET-TOKEN', agent }),
    );

    expect(text).toContain('GitHub said: no such repo for Bearer [redacted]');
    expect(text).not.toContain('SECRET-TOKEN');
  });

  it('keeps a token that is not a legal header value out of the error', async () => {
    // The header is refused before any connection is made.
    const client = new GitHubClient({ token: 'SEC RET\nX: y' });

    const text = await failure(client);

    expect(text).toMatch(NETWORK_ERROR_GITHUB);
    expect(text).not.toContain('SEC RET');
  });

  it('reports a redirect it does not follow, without the query', async () => {
    const { agent } = mockReleases({
      status: 301,
      headers: {
        location: 'https://other.example/repos/n/r/releases?access=1',
      },
    });

    const error = await thrownBy(
      new GitHubClient({ token: 'T', agent }).listReleaseTags('o/r'),
    );

    expect(error).toMatchObject({ code: 'EREDIRECT' });
    const message = messageOf(error);
    expect(message).toContain(
      'answered 301 with a redirect to https://other.example/repos/n/r/releases, which is not followed',
    );
    expect(message).not.toContain('access=1');
  });

  it('refuses a malformed proxy setting without printing it', async () => {
    const saved = { ...process.env };
    process.env.HTTPS_PROXY = insecureUrls.proxyWithCredentials;
    try {
      const error = await thrownBy(new GitHubClient({}).listReleaseTags('o/r'));

      expect(error).toMatchObject({ code: 'EPROXY' });
      const shown = [
        String(error),
        inspect(error, { depth: 10, showHidden: true }),
        JSON.stringify(error, Object.getOwnPropertyNames(error)),
      ].join('\n');
      expect(shown).not.toContain('PW-SECRET');
      expect(shown).toContain('HTTPS_PROXY');
    } finally {
      // eslint-disable-next-line require-atomic-updates -- restores the environment after the awaited work
      process.env = saved;
    }
  });
});

const stops: (() => Promise<void>)[] = [];
const saved = { ...process.env };

const serve = async (
  handler: Parameters<typeof listen>[0],
): ReturnType<typeof listen> => {
  const server = await listen(handler);
  stops.push(server.close);
  return server;
};

const through = (proxyUrl: string, noProxy = ''): void => {
  process.env.HTTP_PROXY = proxyUrl;
  process.env.NO_PROXY = noProxy;
  delete process.env.http_proxy;
  delete process.env.no_proxy;
};

afterEach(async () => {
  process.env = { ...saved };
  await Promise.all(stops.splice(0).map(async (stop) => stop()));
});

const fast: RequestOptions = { minTimeout: 1 };

describe('request over a real socket', () => {
  it('sends the default headers once, whatever the case of an override', async () => {
    const headers: unknown[] = [];
    const { url } = await serve((req, res) => {
      headers.push(req.headers);
      res.end('{}');
    });

    await request(
      `${url}/a`,
      { headers: { Accept: 'text/plain', 'X-Extra': '1' } },
      fast,
    );

    expect(headers[0]).toMatchObject({
      accept: 'text/plain',
      'user-agent': 'semantic-release-peer-version',
      'x-extra': '1',
    });
  });

  it('honours Retry-After before retrying', async () => {
    const { url, seen } = await serve((_req, res) => {
      const first = seen.length === 1;
      res.writeHead(first ? 503 : 200, first ? { 'Retry-After': '1' } : {});
      res.end(first ? 'busy' : '{"ok":1}');
    });
    const started = Date.now();

    const result = await request(`${url}/a`, {}, { retries: 1 });

    expect(result).toMatchObject({ status: 200, body: { ok: 1 } });
    expect(seen).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('caps a long Retry-After at a quarter of the deadline', async () => {
    const { url, seen } = await serve((_req, res) => {
      const first = seen.length === 1;
      res.writeHead(first ? 429 : 200, first ? { 'Retry-After': '20' } : {});
      res.end('{}');
    });
    const started = Date.now();

    await request(`${url}/a`, {}, { retries: 1, deadlineMs: 4000 });

    const took = Date.now() - started;
    expect(seen).toHaveLength(2);
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(3000);
  });

  it('falls back to back-off for a Retry-After date in the past', async () => {
    const { url, seen } = await serve((_req, res) => {
      const first = seen.length === 1;
      res.writeHead(
        first ? 503 : 200,
        first ? { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' } : {},
      );
      res.end('{}');
    });

    await request(`${url}/a`, {}, { retries: 1, minTimeout: 1 });

    expect(seen).toHaveLength(2);
  });

  it('cancels a wait for the next attempt when the deadline passes', async () => {
    // The wait before a retry is capped at a quarter of the deadline: 100 ms.
    const waitMs = 100;
    const pending = new Set<ReturnType<typeof setTimeout>>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const setSpy = jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((handler, ms, ...rest) => {
        const timer: ReturnType<typeof setTimeout> = realSet(
          () => {
            pending.delete(timer);
            Reflect.apply(handler, undefined, rest);
          },
          ms,
          ...rest,
        );
        if (ms === waitMs) {
          pending.add(timer);
        }
        return timer;
      });
    const clearSpy = jest
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation((timer) => {
        if (typeof timer === 'object') {
          pending.delete(timer);
        }
        realClear(timer);
      });
    try {
      const { url } = await serve((_req, res) => {
        res.writeHead(503, { 'Retry-After': '3600' }).end('busy');
      });

      await expect(
        request(`${url}/a`, {}, { retries: 10, deadlineMs: 400 }),
      ).rejects.toThrow(NETWORK_ERROR_LOOPBACK);

      expect(pending.size).toBe(0);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('retries an attempt that stalls, as a dropped connection is', async () => {
    const { url, seen } = await serve((_req, res) => {
      if (seen.length > 1) {
        res.end('{"ok":1}');
      }
    });

    const result = await request(
      `${url}/a`,
      {},
      { retries: 1, attemptTimeoutMs: 1000, minTimeout: 1 },
    );

    expect(result).toMatchObject({ status: 200, body: { ok: 1 } });
    expect(seen).toHaveLength(2);
  }, 15_000);

  it('gives up with one request per attempt when every attempt stalls', async () => {
    const { url, seen } = await serve(() => undefined);

    await expect(
      request(
        `${url}/a`,
        {},
        { retries: 1, attemptTimeoutMs: 1000, minTimeout: 1 },
      ),
    ).rejects.toThrow(NETWORK_ERROR_LOOPBACK);
    expect(seen).toHaveLength(2);
  }, 15_000);

  it('stops at the deadline', async () => {
    const { url } = await serve(() => undefined);
    const started = Date.now();

    await expect(request(`${url}/a`, {}, { deadlineMs: 1000 })).rejects.toThrow(
      TIMEOUT_MESSAGE,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  }, 15_000);

  it('sends exactly retries + 1 whole requests when the body is always cut short', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.write('{"par');
      setTimeout(() => res.socket?.destroy(), 10);
    });

    await expect(
      request(`${url}/a`, {}, { retries: 2, minTimeout: 1 }),
    ).rejects.toThrow(OTHER_SIDE_CLOSED);
    expect(seen).toEqual(['GET /a', 'GET /a', 'GET /a']);
  }, 15_000);
});

describe('request body and proxy over a real socket', () => {
  it('sends the whole request again, never a Range resume, when the body is cut once', async () => {
    const { url, seen } = await serve((_req, res) => {
      if (seen.length === 1) {
        res.writeHead(200, { 'Content-Length': '100' });
        res.write('{"par');
        setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      res.end('{"ok":1}');
    });

    const result = await request(`${url}/a`, {}, { retries: 2, minTimeout: 1 });

    expect(result).toMatchObject({ status: 200, body: { ok: 1 } });
    expect(seen).toEqual(['GET /a', 'GET /a']);
  });

  it('does not read, or repeat a request for, a body larger than the cap', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(200);
      res.end(Buffer.alloc(33 * 1024 * 1024, 97));
    });

    await expect(
      request(`${url}/a`, {}, { retries: 2, minTimeout: 1 }),
    ).rejects.toThrow(NETWORK_ERROR_LOOPBACK);
    expect(seen).toHaveLength(1);
  });

  it('names the code when a closed local port refuses the connection, without leaking the URL', async () => {
    const server = await listen(() => undefined);
    await server.close();

    const error = await thrownBy(
      request(
        `http://localhost:${server.port}/a?token=SECRET`,
        { headers: { Authorization: 'Bearer SECRET' } },
        fast,
      ),
    );

    const shown = String(error);
    expect(shown).toContain('ECONNREFUSED');
    expect(shown).not.toContain('SECRET');
  });

  it('goes through the proxy named by the environment', async () => {
    const target = await serve((_req, res) => res.end('{"direct":1}'));
    const proxy = await startTunnelProxy(target.port);
    stops.push(proxy.close);
    through(proxy.url);
    const result = await request(insecureUrls.tunnelledTarget, {});

    expect(result.body).toEqual({ direct: 1 });
    expect(proxy.tunnelled).toEqual(['something.invalid:80']);
  });

  it('skips the proxy for hosts listed in NO_PROXY', async () => {
    const target = await serve((_req, res) => res.end('{"direct":1}'));
    const proxy = await startTunnelProxy(target.port);
    stops.push(proxy.close);
    through(proxy.url, '127.0.0.1');

    const result = await request(`${target.url}/a`, {});

    expect(result.body).toEqual({ direct: 1 });
    expect(proxy.tunnelled).toHaveLength(0);
  });

  it.each(['reset', 'stall'] as const)(
    'gives up at the deadline when the proxy accepts CONNECT and then %ss, and stays idle',
    async (mode) => {
      const proxy = await startFaultyProxy(mode);
      stops.push(proxy.close);
      through(proxy.url);
      const started = Date.now();

      await expect(
        request(
          insecureUrls.tunnelledTarget,
          {},
          { retries: 1, deadlineMs: 1500, minTimeout: 1 },
        ),
      ).rejects.toThrow(NETWORK_ERROR_INVALID_HOST);

      expect(Date.now() - started).toBeLessThan(4000);
      const connects = proxy.connects();
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      expect(proxy.connects()).toBe(connects);
    },
    15_000,
  );
});

describe('request redirects over a real socket', () => {
  it('are not followed unless asked for, and the target is shown without its query', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(302, { Location: '/elsewhere?token=SECRET' });
      res.end();
    });

    const result = await request(`${url}/a`, {});

    expect(result).toMatchObject({
      status: 302,
      ok: false,
      location: `${url}/elsewhere`,
    });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(seen).toEqual(['GET /a']);
  });

  it('are followed on the same origin when asked for, credentials included', async () => {
    const headers: unknown[] = [];
    const { url, seen } = await serve((req, res) => {
      headers.push(req.headers.authorization);
      if (seen.length === 1) {
        res.writeHead(301, { Location: '/b?x=1' }).end();
        return;
      }
      res.end('{"ok":1}');
    });

    const result = await request(
      `${url}/a`,
      { headers: { Authorization: 'Bearer T' } },
      { followRedirects: true },
    );

    expect(result).toMatchObject({ status: 200, body: { ok: 1 } });
    expect(seen).toEqual(['GET /a', 'GET /b?x=1']);
    expect(headers).toEqual(['Bearer T', 'Bearer T']);
  });

  it('are not followed to another origin, so the credentials stay put', async () => {
    const other = await serve((_req, res) => res.end('{"leak":1}'));
    const { url } = await serve((_req, res) => {
      res.writeHead(302, { Location: `${other.url}/x?token=SECRET` }).end();
    });

    const result = await request(
      `${url}/a`,
      { headers: { Authorization: 'Bearer T' } },
      { followRedirects: true },
    );

    expect(result).toMatchObject({
      status: 302,
      location: `${other.url}/x`,
    });
    expect(other.seen).toHaveLength(0);
  });

  it('are not followed from https to http', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://x.test')
      .intercept({ path: '/a', method: 'GET' })
      .reply(301, '', {
        headers: { location: insecureUrls.downgradeLocation },
      });

    const result = await request(
      'https://x.test/a',
      {},
      { agent, followRedirects: true },
    );

    expect(result).toMatchObject({
      status: 301,
      location: insecureUrls.downgradeLocationShown,
    });
  });

  it('stop after three hops and report the last redirect', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(301, { Location: '/again' }).end();
    });

    const result = await request(`${url}/a`, {}, { followRedirects: true });

    expect(result).toMatchObject({ status: 301, location: `${url}/again` });
    expect(seen).toHaveLength(4);
  });

  it('are not followed for a POST', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(307, { Location: '/b' }).end();
    });

    const result = await request(
      `${url}/a`,
      { method: 'POST', body: 'a=1' },
      { followRedirects: true },
    );

    expect(result.status).toBe(307);
    expect(seen).toEqual(['POST /a']);
  });

  it('are not followed without a usable location', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(302).end();
    });

    const result = await request(`${url}/a`, {}, { followRedirects: true });

    expect(result).toMatchObject({ status: 302 });
    expect(result.location).toBeUndefined();
    expect(seen).toHaveLength(1);
  });
});

describe('request with a mock agent', () => {
  const URL_A = 'https://x.test/a';
  const via = (replies: readonly [number, string][]): MockAgent => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get('https://x.test');
    for (const [index, [status, data]] of replies.entries()) {
      const scope = pool
        .intercept({ path: '/a', method: 'GET' })
        .reply(status, data);
      if (index === replies.length - 1) {
        scope.persist();
      } else {
        scope.times(1);
      }
    }
    return agent;
  };

  it('decodes a JSON body, falls back to text, and returns undefined for none', async () => {
    expect(
      await request(URL_A, {}, { agent: via([[200, '{"ok":1}']]) }),
    ).toEqual({ status: 200, ok: true, body: { ok: 1 } });
    expect(
      await request(URL_A, {}, { agent: via([[502, '<html>bad</html>']]) }),
    ).toMatchObject({ status: 502, ok: false, body: '<html>bad</html>' });
    const empty = await request(URL_A, {}, { agent: via([[200, '']]) });
    expect(empty.body).toBeUndefined();
  });

  it('does not retry unless asked to', async () => {
    const result = await request(URL_A, {}, { agent: via([[503, 'x']]) });
    expect(result.status).toBe(503);
  });

  it('returns the last response once the retries are used up', async () => {
    const result = await request(
      URL_A,
      {},
      { agent: via([[503, 'down']]), retries: 2, minTimeout: 1 },
    );

    expect(result).toMatchObject({ status: 503, ok: false, body: 'down' });
  });

  it('never retries a POST without retryPost, whatever retries says', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://x.test')
      .intercept({ path: '/a', method: 'POST' })
      .reply(503, 'x')
      .persist();

    const result = await request(
      URL_A,
      { method: 'POST' },
      { agent, retries: 3, minTimeout: 1 },
    );

    expect(result.status).toBe(503);
  });
});
