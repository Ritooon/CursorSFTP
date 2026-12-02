import * as assert from 'assert';
import { expandBraces, IgnoreMatcher, compileSegment } from '../../src/core/ignore';

describe('IgnoreMatcher', () => {
  const m = new IgnoreMatcher(['.git', 'node_modules/', '*.log', 'dist/**', '/config/local.php', 'build', 'docs/*.tmp', '**/cache/**']);

  it('ignores a bare name at any depth, with everything below it', () => {
    assert.ok(m.isIgnored('.git'));
    assert.ok(m.isIgnored('.git/config'));
    assert.ok(m.isIgnored('node_modules/a/index.js'));
    assert.ok(m.isIgnored('packages/x/node_modules/a.js'));
    assert.ok(m.isIgnored('src/build/out.js'));
  });

  it('matches wildcard names at any depth', () => {
    assert.ok(m.isIgnored('debug.log'));
    assert.ok(m.isIgnored('logs/today/app.log'));
    assert.ok(!m.isIgnored('app.log.txt'));
  });

  it('anchors patterns that contain a slash at the root', () => {
    assert.ok(m.isIgnored('dist/app.js'));
    assert.ok(m.isIgnored('dist/a/b/c.js'));
    assert.ok(!m.isIgnored('src/dist/app.js'));
    assert.ok(m.isIgnored('config/local.php'));
    assert.ok(!m.isIgnored('config/prod.php'));
    assert.ok(m.isIgnored('docs/a.tmp'));
    assert.ok(!m.isIgnored('docs/sub/a.tmp'));
    assert.ok(m.isIgnored('a/b/cache/x.bin'));
    assert.ok(m.isIgnored('cache/x.bin'));
  });

  it('does not ignore unrelated paths', () => {
    assert.ok(!m.isIgnored('src/index.ts'));
    assert.ok(!m.isIgnored('.gitignore'));
    assert.ok(!m.isIgnored('my_node_modules/x'));
  });

  it('skips empty, comment and negated patterns', () => {
    const empty = new IgnoreMatcher(['', '  ', '# comment', '!keep']);
    assert.ok(!empty.isIgnored('keep'));
    assert.ok(!empty.isIgnored('# comment'));
  });

  it('accepts Windows separators in patterns', () => {
    assert.ok(new IgnoreMatcher(['config\\local.php']).isIgnored('config/local.php'));
  });
});

describe('glob helpers', () => {
  it('supports ?, character classes and braces', () => {
    assert.ok(compileSegment('file?.txt').test('file1.txt'));
    assert.ok(!compileSegment('file?.txt').test('file10.txt'));
    assert.ok(compileSegment('[ab].js').test('a.js'));
    assert.ok(!compileSegment('[!ab].js').test('a.js'));
    assert.ok(compileSegment('v[0-9].txt').test('v7.txt'));
    assert.ok(!compileSegment('v[0-9].txt').test('vx.txt'));
    assert.ok(compileSegment('*.min.*').test('app.min.js'));
    assert.ok(compileSegment('*').test(''));
    assert.deepStrictEqual(expandBraces('*.{png,jpg}'), ['*.png', '*.jpg']);
    const m = new IgnoreMatcher(['*.{png,jpg}', '{build,out}/**']);
    assert.ok(m.isIgnored('img/x.jpg'));
    assert.ok(!m.isIgnored('img/x.gif'));
    assert.ok(m.isIgnored('out/a.js'));
    assert.ok(!m.isIgnored('src/out.js'));
  });

  it('escapes regular-expression characters', () => {
    assert.ok(compileSegment('a+b(1).txt').test('a+b(1).txt'));
    assert.ok(!compileSegment('a.txt').test('abtxt'));
  });

  it('handles "**" in the middle of a pattern', () => {
    const m = new IgnoreMatcher(['src/**/secret.txt']);
    assert.ok(m.isIgnored('src/secret.txt'));
    assert.ok(m.isIgnored('src/a/b/secret.txt'));
    assert.ok(!m.isIgnored('lib/a/secret.txt'));
  });

  it('stays fast on pathological input', () => {
    const m = new IgnoreMatcher(['**/a/**/a/**/a/**/b', '*a*a*a*a*a*a*b']);
    const start = Date.now();
    assert.ok(!m.isIgnored('a/'.repeat(300) + 'c'));
    assert.ok(!m.isIgnored('a'.repeat(200)));
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  });
});
