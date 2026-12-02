import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import { RawSettings, validateSettings } from '../../src/core/config';
import { HostKeyMismatchError, MissingSecretError, UnknownHostKeyError } from '../../src/core/errors';
import { ConnectionState, Credentials, SessionHost, SftpSession } from '../../src/core/session';
import { fingerprintOf } from '../../src/core/sftpConnection';
import { generateKeyPair, TestSftpServer } from '../helpers/sftpServer';

const PASSWORD = 'correct horse battery staple';

interface Harness {
  session: SftpSession;
  host: SessionHost;
  logs: string[];
  states: ConnectionState[];
  trusted: Map<string, string>;
  confirmations: string[];
}

describe('SftpSession against a real SFTP server', function () {
  this.timeout(30_000);
  let server: TestSftpServer;
  let local: string;
  let remote: string;
  let serverFingerprint: string;
  const sessions: SftpSession[] = [];

  function write(rel: string, content: string): string {
    const file = path.join(local, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  async function restartServer(options: Partial<ConstructorParameters<typeof TestSftpServer>[0]>): Promise<void> {
    await server.close();
    server = new TestSftpServer({ root: remote, username: 'deploy', password: PASSWORD, ...options });
    await server.listen();
    const parsed = utils.parseKey(server.hostKey.public);
    if (parsed instanceof Error || Array.isArray(parsed)) {
      throw new Error('cannot parse host key');
    }
    serverFingerprint = fingerprintOf(parsed.getPublicSSH());
  }

  function remoteFile(rel: string): string {
    return path.join(remote, ...rel.split('/'));
  }

  function makeSession(overrides: Partial<RawSettings> = {}, opts: { password?: string | null; trust?: boolean; confirm?: boolean; passphrase?: string } = {}): Harness {
    const raw: RawSettings = {
      host: '127.0.0.1',
      port: server.port,
      username: 'deploy',
      remotePath: '/srv/site',
      uploadMode: 'onSave',
      ignore: ['.git', 'node_modules', '*.log'],
      connectTimeout: 5,
      ...overrides,
    };
    const logs: string[] = [];
    const states: ConnectionState[] = [];
    const trusted = new Map<string, string>();
    const confirmations: string[] = [];
    if (opts.trust !== false) {
      trusted.set(`127.0.0.1:${server.port}`, serverFingerprint);
    }
    const password = opts.password === undefined ? PASSWORD : opts.password;
    const host: SessionHost = {
      rootPath: local,
      getSettings: () => validateSettings(raw, { homeDir: os.homedir(), workspaceFolder: local }),
      getCredentials: async (need, interactive) => {
        const c: Credentials = {};
        if (need.password) {
          if (password === null) {
            if (!interactive) {
              throw new MissingSecretError('password');
            }
          } else {
            c.password = password;
          }
        }
        if (need.passphrase) {
          c.passphrase = opts.passphrase;
        }
        return c;
      },
      checkHostKey: (h, p, fp, expected) => {
        const ref = expected ?? trusted.get(`${h}:${p}`);
        if (!ref) {
          return { status: 'unknown' };
        }
        return ref === fp ? { status: 'trusted' } : { status: 'mismatch', expected: ref };
      },
      confirmHostKey: async (h, p, fp) => {
        confirmations.push(fp);
        if (opts.confirm) {
          trusted.set(`${h}:${p}`, fp);
        }
        return !!opts.confirm;
      },
      registerSecrets: () => undefined,
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    };
    const session = new SftpSession(host);
    session.onStateChange((s) => states.push(s));
    sessions.push(session);
    return { session, host, logs, states, trusted, confirmations };
  }

  before(async () => {
    serverFingerprint = '';
  });

  beforeEach(async () => {
    local = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-local-'));
    remote = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-remote-'));
    server = new TestSftpServer({ root: remote, username: 'deploy', password: PASSWORD, readOnlyPrefix: '/readonly' });
    await server.listen();
    const parsed = utils.parseKey(server.hostKey.public);
    if (parsed instanceof Error || Array.isArray(parsed)) {
      throw new Error('cannot parse host key');
    }
    serverFingerprint = fingerprintOf(parsed.getPublicSSH());
  });

  afterEach(async () => {
    sessions.splice(0).forEach((s) => s.dispose());
    await server.close();
    fs.rmSync(local, { recursive: true, force: true });
    fs.rmSync(remote, { recursive: true, force: true });
  });

  it('tests the connection and reports the state transitions', async () => {
    const h = makeSession();
    const result = await h.session.testConnection();
    assert.strictEqual(result.target, `deploy@127.0.0.1:${server.port}:/srv/site`);
    assert.strictEqual(result.remoteRootExists, false);
    assert.strictEqual(h.session.state, 'connected');
    assert.deepStrictEqual(h.states, ['connecting', 'connected']);
    await h.session.disconnect();
    assert.strictEqual(h.session.state, 'disconnected');
  });

  it('uploads a nested file, creating the remote folders', async () => {
    const h = makeSession();
    const file = write('src/app/main.js', 'console.log(1)');
    assert.strictEqual(await h.session.uploadFile(file, { interactive: false, force: false }), 'uploaded');
    assert.strictEqual(fs.readFileSync(remoteFile('srv/site/src/app/main.js'), 'utf8'), 'console.log(1)');
  });

  it('does not upload an unchanged file twice, but does after a change', async () => {
    const h = makeSession();
    const file = write('a.txt', 'one');
    assert.strictEqual(await h.session.uploadFile(file, { interactive: false, force: false }), 'uploaded');
    assert.strictEqual(await h.session.uploadFile(file, { interactive: false, force: false }), 'unchanged');
    const opensBefore = server.opens.length;
    fs.writeFileSync(file, 'two!');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.strictEqual(await h.session.uploadFile(file, { interactive: false, force: false }), 'uploaded');
    assert.strictEqual(server.opens.length, opensBefore + 1);
    assert.strictEqual(fs.readFileSync(remoteFile('srv/site/a.txt'), 'utf8'), 'two!');
  });

  it('refuses ignored files and files outside the workspace folder', async () => {
    const h = makeSession();
    const ignored = write('node_modules/x/index.js', 'x');
    const log = write('debug.log', 'x');
    const outside = path.join(os.tmpdir(), 'outside-sftp-test.txt');
    fs.writeFileSync(outside, 'x');
    try {
      assert.strictEqual(await h.session.uploadFile(ignored, { interactive: false, force: true }), 'ignored');
      assert.strictEqual(await h.session.uploadFile(log, { interactive: false, force: true }), 'ignored');
      assert.strictEqual(await h.session.uploadFile(outside, { interactive: false, force: true }), 'outside');
      assert.strictEqual(server.connections, 0, 'no connection should be opened for nothing');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('de-duplicates repeated saves and never runs two transfers at once', async () => {
    const h = makeSession();
    const file = write('page.html', '<p>v1</p>');
    const done: string[] = [];
    const errors: unknown[] = [];
    for (let i = 0; i < 10; i++) {
      h.session.enqueueFile(file, (r) => done.push(r), (e) => errors.push(e));
    }
    await new Promise((r) => setTimeout(r, 50));
    while (h.session.pendingUploads > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepStrictEqual(errors, []);
    assert.ok(done.length <= 2, `expected at most 2 jobs, got ${done.length}`);
    assert.strictEqual(done.filter((d) => d === 'uploaded').length, 1);
    assert.strictEqual(server.connections, 1);
  });

  it('uploads the whole workspace, skipping ignored paths, with progress', async () => {
    const h = makeSession();
    write('index.html', 'home');
    write('css/site.css', 'body{}');
    write('deep/a/b/c.txt', 'c');
    write('.git/HEAD', 'ref');
    write('node_modules/lib/x.js', 'x');
    write('logs/app.log', 'log');
    const progress: number[] = [];
    const result = await h.session.uploadWorkspace(undefined, (p) => progress.push(p.done));
    assert.strictEqual(result.total, 3);
    assert.strictEqual(result.uploaded, 3);
    assert.deepStrictEqual(result.failed, []);
    assert.strictEqual(result.cancelled, false);
    assert.strictEqual(fs.readFileSync(remoteFile('srv/site/deep/a/b/c.txt'), 'utf8'), 'c');
    assert.ok(!fs.existsSync(remoteFile('srv/site/.git')));
    assert.ok(!fs.existsSync(remoteFile('srv/site/node_modules')));
    assert.ok(!fs.existsSync(remoteFile('srv/site/logs/app.log')));
    assert.strictEqual(progress[progress.length - 1], 3);
  });

  it('collects per-file failures and goes on with the other files', async () => {
    const h = makeSession({ remotePath: '/readonly-not' });
    fs.mkdirSync(path.join(remote, 'readonly-not'));
    write('ok.txt', 'ok');
    // A directory named like the target file makes the remote OPEN fail for that file only.
    fs.mkdirSync(path.join(remote, 'readonly-not', 'blocked.txt'));
    write('blocked.txt', 'x');
    const result = await h.session.uploadWorkspace(undefined, () => undefined);
    assert.deepStrictEqual({ ...result, failed: result.failed.map((f) => f.path) }, { total: 2, uploaded: 1, failed: ['blocked.txt'], skippedLinks: [], cancelled: false });
    assert.strictEqual(result.uploaded, 1);
    assert.strictEqual(result.failed.length, 1);
    assert.strictEqual(result.failed[0].path, 'blocked.txt');
    assert.strictEqual(result.aborted, undefined);
  });

  it('reports a permission error in plain words', async () => {
    const h = makeSession({ remotePath: '/readonly/site' });
    const file = write('a.txt', 'x');
    await assert.rejects(h.session.uploadFile(file, { interactive: false, force: true }), (err: { code?: unknown }) => err.code === 3);
  });

  it('can cancel a workspace upload', async () => {
    await restartServer({ writeDelayMs: 30 });
    const h = makeSession();
    for (let i = 0; i < 20; i++) {
      write(`f${String(i).padStart(2, '0')}.txt`, 'x'.repeat(100));
    }
    const controller = new AbortController();
    const result = await h.session.uploadWorkspace(
      undefined,
      (p) => {
        if (p.done === 3) {
          controller.abort();
        }
      },
      controller.signal,
    );
    assert.strictEqual(result.cancelled, true);
    assert.ok(result.uploaded >= 3 && result.uploaded < 20, `uploaded ${result.uploaded}`);
  });

  it('reconnects once when the connection drops during a transfer', async () => {
    const h = makeSession();
    const file = write('a.txt', 'payload');
    await h.session.testConnection();
    server.dropNextWrite = true;
    assert.strictEqual(await h.session.uploadFile(file, { interactive: false, force: true }), 'uploaded');
    assert.strictEqual(server.connections, 2);
    assert.strictEqual(fs.readFileSync(remoteFile('srv/site/a.txt'), 'utf8'), 'payload');
    assert.ok(h.logs.some((l) => l.includes('nouvelle tentative')));
  });

  it('goes back to "disconnected" when the server closes the connection', async () => {
    const h = makeSession();
    await h.session.testConnection();
    server.dropAll();
    for (let i = 0; i < 50 && h.session.state !== 'disconnected'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(h.session.state, 'disconnected');
  });

  it('reports a wrong password as an authentication error and sets the error state', async () => {
    const h = makeSession({}, { password: 'wrong' });
    await assert.rejects(h.session.testConnection(), (err: { level?: unknown }) => err.level === 'client-authentication');
    assert.strictEqual(h.session.state, 'error');
    assert.match(h.session.lastError ?? '', /Authentification refusée/);
    assert.ok(!h.logs.join('\n').includes('wrong'), 'the password must never be logged');
    assert.ok(!h.logs.join('\n').includes(PASSWORD));
  });

  it('asks for the password only for interactive operations', async () => {
    const h = makeSession({}, { password: null });
    const file = write('a.txt', 'x');
    await assert.rejects(h.session.uploadFile(file, { interactive: false, force: true }), MissingSecretError);
    assert.strictEqual(server.connections, 0);
  });

  it('refuses unknown servers on automatic uploads and asks on interactive ones', async () => {
    const h = makeSession({}, { trust: false, confirm: true });
    const file = write('a.txt', 'x');
    await assert.rejects(h.session.uploadFile(file, { interactive: false, force: true }), UnknownHostKeyError);
    assert.deepStrictEqual(h.confirmations, []);
    assert.strictEqual(await h.session.uploadFile(file, { interactive: true, force: true }), 'uploaded');
    assert.deepStrictEqual(h.confirmations, [serverFingerprint]);
  });

  it('refuses a server whose key does not match the configured fingerprint', async () => {
    const h = makeSession({ hostFingerprint: 'SHA256:' + 'A'.repeat(43) }, { trust: false });
    await assert.rejects(h.session.testConnection(), HostKeyMismatchError);
    assert.strictEqual(h.session.state, 'error');
  });

  it('accepts the configured fingerprint', async () => {
    const h = makeSession({ hostFingerprint: serverFingerprint }, { trust: false });
    const result = await h.session.testConnection();
    assert.ok(result.target.includes('/srv/site'));
  });

  it('authenticates with an encrypted private key and its passphrase', async () => {
    const keys = generateKeyPair({ passphrase: 'key-pass', cipher: 'aes256-ctr', rounds: 4 });
    await restartServer({ password: undefined, authorizedKey: keys.public });
    const keyFile = path.join(local, 'id_test');
    fs.writeFileSync(keyFile, keys.private);
    const h = makeSession({ privateKeyPath: keyFile, ignore: ['id_test'] }, { password: null, passphrase: 'key-pass' });
    const file = write('a.txt', 'with key');
    assert.strictEqual(await h.session.uploadFile(file, { interactive: false, force: true }), 'uploaded');
    assert.strictEqual(fs.readFileSync(remoteFile('srv/site/a.txt'), 'utf8'), 'with key');
  });

  it('reports a missing private key file as a settings problem', async () => {
    const h = makeSession({ privateKeyPath: path.join(local, 'missing_key') });
    const file = write('a.txt', 'x');
    await assert.rejects(h.session.uploadFile(file, { interactive: false, force: true }), /Clé SSH introuvable/);
  });

  it('reports network errors in plain words', async () => {
    const h = makeSession({ port: 1 });
    await assert.rejects(h.session.testConnection());
    assert.strictEqual(h.session.state, 'error');
    assert.match(h.session.lastError ?? '', /refusée|injoignable|perdue/);
  });

  it('stops everything on dispose', async () => {
    const h = makeSession();
    await h.session.testConnection();
    h.session.dispose();
    const file = write('a.txt', 'x');
    assert.strictEqual(h.session.enqueueFile(file, () => undefined, () => undefined), false);
  });
});
