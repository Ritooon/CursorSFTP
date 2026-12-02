import * as assert from 'assert';
import * as path from 'path';
import { remoteParentDirs, toRelativePosix, toRemotePath } from '../../src/core/paths';

describe('toRelativePosix', () => {
  it('returns POSIX relative paths for nested files (POSIX)', () => {
    assert.strictEqual(toRelativePosix('/w/site', '/w/site/a/b/c.txt', path.posix), 'a/b/c.txt');
    assert.strictEqual(toRelativePosix('/w/site', '/w/site/file', path.posix), 'file');
  });

  it('returns POSIX relative paths for nested files (Windows)', () => {
    assert.strictEqual(toRelativePosix('C:\\w\\site', 'C:\\w\\site\\a\\b\\c.txt', path.win32), 'a/b/c.txt');
    assert.strictEqual(toRelativePosix('C:\\w\\site', 'c:\\W\\Site\\x.txt', path.win32), 'x.txt');
  });

  it('refuses files outside the workspace folder, and the folder itself', () => {
    assert.strictEqual(toRelativePosix('/w/site', '/w/other/x', path.posix), undefined);
    assert.strictEqual(toRelativePosix('/w/site', '/w/site-2/x', path.posix), undefined);
    assert.strictEqual(toRelativePosix('/w/site', '/w/site', path.posix), undefined);
    assert.strictEqual(toRelativePosix('C:\\w\\site', 'D:\\w\\site\\x', path.win32), undefined);
  });

  it('keeps names that merely start with two dots', () => {
    assert.strictEqual(toRelativePosix('/w/site', '/w/site/..hidden', path.posix), '..hidden');
  });
});

describe('toRemotePath', () => {
  it('joins the remote root and the relative path', () => {
    assert.strictEqual(toRemotePath('/var/www', 'a/b.txt'), '/var/www/a/b.txt');
    assert.strictEqual(toRemotePath('/', 'a/b.txt'), '/a/b.txt');
  });

  it('refuses anything that could escape the remote root', () => {
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', 'a\\b', './x']) {
      assert.throws(() => toRemotePath('/var/www', bad), /invalide/, bad);
    }
  });
});

describe('remoteParentDirs', () => {
  it('lists the root ancestors then the sub-folders, shallowest first', () => {
    assert.deepStrictEqual(remoteParentDirs('/var/www', 'a/b/c.txt'), ['/var', '/var/www', '/var/www/a', '/var/www/a/b']);
    assert.deepStrictEqual(remoteParentDirs('/var/www', 'c.txt'), ['/var', '/var/www']);
    assert.deepStrictEqual(remoteParentDirs('/', 'a/c.txt'), ['/a']);
  });
});
