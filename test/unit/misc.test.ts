import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateKeyPair } from '../helpers/sftpServer';
import {
  CancelledError,
  describeError,
  HostKeyMismatchError,
  isConnectionLost,
  MissingSecretError,
} from '../../src/core/errors';
import { IgnoreMatcher } from '../../src/core/ignore';
import { redact } from '../../src/core/redact';
import { isEncryptedKey } from '../../src/core/session';
import { fingerprintOf } from '../../src/core/sftpConnection';
import { collectFiles, WalkCancelledError } from '../../src/core/walk';

describe('redact', () => {
  it('masks every occurrence of every secret', () => {
    assert.strictEqual(redact('pw=hunter2 again hunter2, pp=s3cr3t', ['hunter2', 's3cr3t']), 'pw=*** again ***, pp=***');
  });

  it('masks the longest secret first and ignores empty ones', () => {
    assert.strictEqual(redact('abcdef', ['abc', 'abcdef', '', undefined]), '***');
  });
});

describe('describeError', () => {
  const cases: [unknown, RegExp][] = [
    [Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' }), /Hôte introuvable/],
    [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), /refusée/],
    [Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' }), /Authentification refusée/],
    [new Error('Timed out while waiting for handshake'), /Délai de connexion/],
    [Object.assign(new Error('Permission denied'), { code: 3 }), /Permission refusée/],
    [Object.assign(new Error('No such file'), { code: 2 }), /introuvable/],
    [new Error('Encrypted private OpenSSH key detected, but no passphrase given'), /passphrase/],
    [new Error('No response from server'), /perdue/],
    [new CancelledError(), /annulée/],
    [new MissingSecretError('password'), /Définir le mot de passe/],
    [new HostKeyMismatchError('h', 22, 'SHA256:a', 'SHA256:b'), /a changé/],
    ['plain string', /plain string/],
  ];
  for (const [err, expected] of cases) {
    it(`describes ${err instanceof Error ? err.message || err.name : String(err)}`, () => {
      assert.match(describeError(err), expected);
    });
  }

  it('detects lost connections', () => {
    assert.ok(isConnectionLost(Object.assign(new Error('x'), { code: 'ECONNRESET' })));
    assert.ok(isConnectionLost(new Error('No response from server')));
    assert.ok(!isConnectionLost(Object.assign(new Error('Permission denied'), { code: 3 })));
  });
});

describe('fingerprintOf', () => {
  it('produces an OpenSSH SHA256 fingerprint', () => {
    const fp = fingerprintOf(Buffer.from('key'));
    assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
  });
});

describe('isEncryptedKey', () => {
  it('distinguishes encrypted and plain OpenSSH keys', () => {
    const plain = generateKeyPair();
    const encrypted = generateKeyPair({ passphrase: 'pp', cipher: 'aes256-cbc', rounds: 4 });
    assert.strictEqual(isEncryptedKey(Buffer.from(plain.private)), false);
    assert.strictEqual(isEncryptedKey(Buffer.from(encrypted.private)), true);
  });

  it('detects encrypted PEM keys', () => {
    assert.ok(isEncryptedKey(Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n')));
    assert.ok(!isEncryptedKey(Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n')));
  });
});

describe('collectFiles', () => {
  let root: string;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-walk-'));
    const files = ['index.html', 'css/site.css', 'js/lib/a.js', 'node_modules/x/index.js', '.git/HEAD', 'logs/debug.log', 'deep/a/b/c/d.txt'];
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), f);
    }
    fs.mkdirSync(path.join(root, 'empty'));
    try {
      fs.symlinkSync(os.tmpdir(), path.join(root, 'link-out'));
    } catch {
      // symlinks may be unavailable (Windows without privileges)
    }
  });

  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('lists nested files, skips ignored folders and symbolic links', async () => {
    const matcher = new IgnoreMatcher(['node_modules', '.git', '*.log']);
    const visited: string[] = [];
    const result = await collectFiles(root, {
      isIgnored: (rel) => {
        visited.push(rel);
        return matcher.isIgnored(rel);
      },
    });
    assert.deepStrictEqual(result.files, ['css/site.css', 'deep/a/b/c/d.txt', 'index.html', 'js/lib/a.js']);
    assert.ok(!visited.some((v) => v.startsWith('node_modules/')), 'ignored folders must not be entered');
    if (fs.existsSync(path.join(root, 'link-out'))) {
      assert.deepStrictEqual(result.skippedLinks, ['link-out']);
    }
  });

  it('can be cancelled', async () => {
    await assert.rejects(collectFiles(root, { isIgnored: () => false, isCancelled: () => true }), WalkCancelledError);
  });
});
