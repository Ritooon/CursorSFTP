import * as assert from 'assert';
import * as path from 'path';
import { describeTarget, expandLocalPath, normalizeRemoteRoot, RawSettings, validateSettings } from '../../src/core/config';

const ctx = { homeDir: path.resolve('/home/alice'), workspaceFolder: path.resolve('/work/site') };
const base: RawSettings = { host: 'example.com', port: 22, username: 'alice', remotePath: '/var/www/site', uploadMode: 'onSave', ignore: ['.git'] };

function errorsOf(raw: RawSettings): string[] {
  const r = validateSettings(raw, ctx);
  return r.status === 'invalid' ? r.errors : [];
}

describe('validateSettings', () => {
  it('accepts a complete configuration', () => {
    const r = validateSettings(base, ctx);
    assert.strictEqual(r.status, 'valid');
    if (r.status === 'valid') {
      assert.strictEqual(r.settings.host, 'example.com');
      assert.strictEqual(r.settings.port, 22);
      assert.strictEqual(r.settings.remotePath, '/var/www/site');
      assert.strictEqual(r.settings.uploadMode, 'onSave');
      assert.deepStrictEqual(r.settings.ignore, ['.git']);
      assert.strictEqual(r.settings.connectTimeoutMs, 10_000);
      assert.strictEqual(r.settings.alwaysMaxBatchSize, 20);
      assert.strictEqual(r.settings.confirmWorkspaceUpload, true);
    }
  });

  it('reports "notConfigured" when nothing is set', () => {
    assert.strictEqual(validateSettings({ host: '', username: '', remotePath: '', port: 22 }, ctx).status, 'notConfigured');
    assert.strictEqual(validateSettings({}, ctx).status, 'notConfigured');
  });

  it('lists every missing field of an incomplete configuration', () => {
    const errors = errorsOf({ host: 'example.com' });
    assert.strictEqual(errors.length, 2);
    assert.ok(errors.some((e) => e.includes('CursorSFTP.username')));
    assert.ok(errors.some((e) => e.includes('CursorSFTP.remotePath')));
  });

  it('rejects a host with a protocol or spaces', () => {
    assert.ok(errorsOf({ ...base, host: 'sftp://example.com' })[0].includes('protocole'));
    assert.ok(errorsOf({ ...base, host: 'exa mple.com' })[0].includes('invalides'));
  });

  it('accepts IPv4 and IPv6 hosts', () => {
    assert.strictEqual(validateSettings({ ...base, host: '192.168.1.10' }, ctx).status, 'valid');
    assert.strictEqual(validateSettings({ ...base, host: '::1' }, ctx).status, 'valid');
  });

  it('validates the port range', () => {
    for (const port of [0, 65536, 22.5, 'abc', -1]) {
      assert.ok(errorsOf({ ...base, port })[0].includes('CursorSFTP.port'), `port ${port}`);
    }
    const r = validateSettings({ ...base, port: 2222 }, ctx);
    assert.ok(r.status === 'valid' && r.settings.port === 2222);
  });

  it('requires an absolute POSIX remote path and normalises it', () => {
    assert.ok(errorsOf({ ...base, remotePath: 'www/site' })[0].includes('absolu'));
    assert.ok(errorsOf({ ...base, remotePath: '/var\\www' })[0].includes('« / »'));
    const r = validateSettings({ ...base, remotePath: '/var/www//site/../site/' }, ctx);
    assert.ok(r.status === 'valid' && r.settings.remotePath === '/var/www/site');
    const root = validateSettings({ ...base, remotePath: '/' }, ctx);
    assert.ok(root.status === 'valid' && root.settings.remotePath === '/');
  });

  it('rejects unknown upload modes and negated ignore patterns', () => {
    assert.ok(errorsOf({ ...base, uploadMode: 'sometimes' })[0].includes('uploadMode'));
    assert.ok(errorsOf({ ...base, ignore: ['!keep.txt'] })[0].includes('négation'));
    assert.ok(errorsOf({ ...base, ignore: 'node_modules' })[0].includes('liste'));
    assert.ok(errorsOf({ ...base, ignore: [''] })[0].includes('vide'));
  });

  it('validates the host fingerprint format', () => {
    const fp = 'SHA256:' + 'A'.repeat(43);
    assert.strictEqual(validateSettings({ ...base, hostFingerprint: fp }, ctx).status, 'valid');
    assert.ok(errorsOf({ ...base, hostFingerprint: 'aa:bb:cc' })[0].includes('SHA256'));
  });

  it('expands the private key path', () => {
    const r = validateSettings({ ...base, privateKeyPath: '~/.ssh/id_ed25519' }, ctx);
    assert.ok(r.status === 'valid');
    if (r.status === 'valid') {
      assert.strictEqual(r.settings.privateKeyPath, path.join(ctx.homeDir, '.ssh', 'id_ed25519'));
    }
  });

  it('validates numeric options', () => {
    assert.ok(errorsOf({ ...base, connectTimeout: 0 })[0].includes('connectTimeout'));
    assert.ok(errorsOf({ ...base, alwaysMaxBatchSize: -3 })[0].includes('maxBatchSize'));
    const r = validateSettings({ ...base, connectTimeout: 30, alwaysMaxBatchSize: 5, confirmWorkspaceUpload: false }, ctx);
    assert.ok(r.status === 'valid' && r.settings.connectTimeoutMs === 30_000 && r.settings.alwaysMaxBatchSize === 5 && !r.settings.confirmWorkspaceUpload);
  });
});

describe('expandLocalPath', () => {
  it('handles ~, ${workspaceFolder} and relative paths', () => {
    assert.strictEqual(expandLocalPath('~', ctx), ctx.homeDir);
    assert.strictEqual(expandLocalPath('${workspaceFolder}/keys/id', ctx), path.join(ctx.workspaceFolder, 'keys', 'id'));
    assert.strictEqual(expandLocalPath('keys/id', ctx), path.join(ctx.workspaceFolder, 'keys', 'id'));
  });
});

describe('normalizeRemoteRoot / describeTarget', () => {
  it('normalises remote roots', () => {
    assert.strictEqual(normalizeRemoteRoot('/a/b/'), '/a/b');
    assert.strictEqual(normalizeRemoteRoot('/'), '/');
  });

  it('describes the target without secrets', () => {
    assert.strictEqual(describeTarget({ host: 'h', port: 22, username: 'u', remotePath: '/p' }), 'u@h:/p');
    assert.strictEqual(describeTarget({ host: 'h', port: 2222, username: 'u', remotePath: '/p' }), 'u@h:2222:/p');
  });
});
