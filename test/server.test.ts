import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, describe, it } from 'node:test';

import { serveStatic, storyUrlFor, type StaticServer } from '../src/server.ts';

const root = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'storybook-static',
);

describe('serveStatic', () => {
  let server: StaticServer;

  before(async () => {
    server = await serveStatic(root);
  });
  after(async () => {
    await server.close();
  });

  it('serves the preview with an HTML content type', async () => {
    const response = await fetch(`${server.url}/iframe.html`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await response.text(), /storybook-root/);
  });

  it('serves the story index as JSON', async () => {
    const response = await fetch(`${server.url}/index.json`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    const body = (await response.json()) as { v: number };
    assert.equal(body.v, 5);
  });

  it('lets the browser keep a content-hashed build file, which cannot change under its name', async () => {
    // Written beside the fixture for this check: the names a real build hashes, in the
    // shapes Vite and the webpack era produce.
    const hashed = await mkdtemp(path.join(tmpdir(), 'diopsis-hashed-'));
    temporaries.push(hashed);
    for (const name of ['assets/preview-DRdCfBXp.js', 'assets/theme-CxHqR8k2.css', 'main.e1f4e5ac.aaa.js']) {
      await mkdir(path.dirname(path.join(hashed, name)), { recursive: true });
      await writeFile(path.join(hashed, name), 'x');
    }
    const hashedServer = await serveStatic(hashed);
    try {
      for (const name of ['assets/preview-DRdCfBXp.js', 'assets/theme-CxHqR8k2.css', 'main.e1f4e5ac.aaa.js']) {
        const response = await fetch(`${hashedServer.url}/${name}`);
        assert.equal(response.headers.get('cache-control'), 'max-age=31536000, immutable', name);
      }
    } finally {
      await hashedServer.close();
    }
  });

  it('revalidates a file whose name a later build can reuse, hashed builds included', async () => {
    // The forever claim is made by the file's name, not the server's lifetime: the entry
    // documents and the story index are served under names a rebuild reuses.
    for (const name of ['iframe.html', 'index.json']) {
      const response = await fetch(`${server.url}/${name}`);
      assert.equal(response.headers.get('cache-control'), 'no-cache', name);
    }
  });

  it('starts every run on a fresh port, so a rebuilt Storybook is never served from a cache', async () => {
    const other = await serveStatic(root);
    try {
      assert.notEqual(other.port, server.port);
    } finally {
      await other.close();
    }
  });

  it('404s on a path that is not there', async () => {
    assert.equal((await fetch(`${server.url}/nope.html`)).status, 404);
  });

  it('refuses to serve outside the build directory', async () => {
    const response = await fetch(`${server.url}/../../../package.json`);
    assert.ok(response.status === 403 || response.status === 404, `got ${response.status}`);
  });

  it('refuses an encoded traversal too', async () => {
    const response = await fetch(`${server.url}/%2e%2e%2f%2e%2e%2fpackage.json`);
    assert.ok(response.status === 403 || response.status === 404, `got ${response.status}`);
  });

  it('picks a free port when asked for any', () => {
    assert.ok(server.port > 0);
  });
});

describe('storyUrlFor', () => {
  it('addresses the preview directly, without the manager UI', () => {
    assert.equal(
      storyUrlFor('http://127.0.0.1:1234', 'button--primary'),
      'http://127.0.0.1:1234/iframe.html?viewMode=story&id=button--primary',
    );
  });

  it('tolerates a trailing slash on the base', () => {
    assert.equal(
      storyUrlFor('http://127.0.0.1:1234/', 'a--b'),
      'http://127.0.0.1:1234/iframe.html?viewMode=story&id=a--b',
    );
  });

  it('encodes the story id', () => {
    assert.match(storyUrlFor('http://x', 'a b&c'), /id=a%20b%26c$/);
  });
});

const temporaries: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('serveStatic error handling', () => {
  let errorServer: StaticServer;

  before(async () => {
    errorServer = await serveStatic(root);
  });
  after(async () => {
    await errorServer.close();
  });

  it('answers 400, not 500, on a malformed percent-escape', async () => {
    const response = await fetch(`${errorServer.url}/%zz`);
    assert.equal(response.status, 400);
  });

  it('ends with 500 instead of crashing when the file cannot be read', async (t) => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return t.skip('root can read a mode-000 file');
    }
    // Windows has no read-permission bits for chmod to take away.
    if (process.platform === 'win32') return t.skip('file modes do not deny reads on Windows');
    const dir = await mkdtemp(path.join(tmpdir(), 'diopsis-server-'));
    temporaries.push(dir);
    // stat succeeds without read permission; opening the stream then fails, which is the
    // window an unhandled stream error used to crash the process in.
    await writeFile(path.join(dir, 'denied.png'), 'x');
    await chmod(path.join(dir, 'denied.png'), 0o000);
    const server = await serveStatic(dir);
    try {
      const response = await fetch(`${server.url}/denied.png`);
      assert.equal(response.status, 500);
    } finally {
      await server.close();
    }
  });
});

describe('storyUrlFor with globals', () => {
  it('appends the globals parameter in the format the preview reads', () => {
    assert.equal(
      storyUrlFor('http://127.0.0.1:1234', 'button--primary', { theme: 'dark' }),
      'http://127.0.0.1:1234/iframe.html?viewMode=story&id=button--primary&globals=theme:dark',
    );
  });

  it('joins pairs with ; and each key and value with :', () => {
    assert.equal(
      storyUrlFor('http://x', 'a--b', { direction: 'rtl', locale: 'ar' }),
      'http://x/iframe.html?viewMode=story&id=a--b&globals=direction:rtl;locale:ar',
    );
  });

  it('percent-encodes keys and values, never the separators', () => {
    assert.equal(
      storyUrlFor('http://x', 'a--b', { 'a key': 'a value&more' }),
      'http://x/iframe.html?viewMode=story&id=a--b&globals=a%20key:a%20value%26more',
    );
  });

  it('omits the parameter entirely when there are no globals', () => {
    assert.equal(
      storyUrlFor('http://x', 'a--b', {}),
      'http://x/iframe.html?viewMode=story&id=a--b',
    );
  });
});
