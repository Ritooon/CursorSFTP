/**
 * Matches relative POSIX paths against `CursorSFTP.ignore` patterns.
 *
 * Rules (a small, documented subset of .gitignore):
 * - a pattern without `/` (other than a trailing one) is compared to every path segment,
 *   so `node_modules` or `*.log` match at any depth;
 * - a pattern containing `/` is anchored at the workspace folder root (a leading `/` is optional);
 * - a trailing `/` is accepted and ignored;
 * - when a directory matches, everything below it is ignored too;
 * - wildcards: `*` (anything but `/`), `**` (any number of segments), `?`, `[abc]`, `[a-z]`, `[!abc]`, `{a,b}`.
 *
 * Patterns are split into segments and `**` is handled by a dynamic-programming match,
 * and no regular expression is built from user input, so matching time stays small whatever the pattern.
 */
type Segment = SegmentMatcher | '**';

const MAX_BRACE_EXPANSIONS = 64;

export class IgnoreMatcher {
  private readonly segmentPatterns: SegmentMatcher[] = [];
  private readonly pathPatterns: Segment[][] = [];

  constructor(patterns: readonly string[]) {
    for (const raw of patterns) {
      let pattern = raw.trim().replace(/\\/g, '/');
      if (!pattern || pattern.startsWith('!') || pattern.startsWith('#')) {
        continue;
      }
      pattern = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
      for (const expanded of expandBraces(pattern)) {
        if (!expanded) {
          continue;
        }
        if (expanded.includes('/')) {
          const segments = expanded.replace(/^\/+/, '').split('/').filter((s) => s.length > 0);
          if (segments.length > 0) {
            this.pathPatterns.push(segments.map((s) => (s === '**' ? '**' : compileSegment(s))));
          }
        } else if (expanded === '**') {
          this.pathPatterns.push(['**']);
        } else {
          this.segmentPatterns.push(compileSegment(expanded));
        }
      }
    }
  }

  /** True when the relative path, or one of its parent directories, is ignored. */
  isIgnored(relPosix: string): boolean {
    const segments = relPosix.split('/').filter((s) => s.length > 0);
    if (segments.some((segment) => this.segmentPatterns.some((re) => re.test(segment)))) {
      return true;
    }
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i);
      if (this.pathPatterns.some((pattern) => matchSegments(pattern, prefix))) {
        return true;
      }
    }
    return false;
  }
}

/** Expands `{a,b}` groups (not nested) into separate patterns. */
export function expandBraces(pattern: string): string[] {
  const results: string[] = [];
  const queue = [pattern];
  while (queue.length > 0 && results.length < MAX_BRACE_EXPANSIONS) {
    const current = queue.shift() as string;
    const open = current.indexOf('{');
    const close = open === -1 ? -1 : current.indexOf('}', open);
    if (open === -1 || close === -1) {
      results.push(current);
      continue;
    }
    const before = current.slice(0, open);
    const after = current.slice(close + 1);
    for (const option of current.slice(open + 1, close).split(',')) {
      queue.push(before + option + after);
    }
  }
  return results;
}

type Token = { kind: 'star' } | { kind: 'any' } | { kind: 'char'; value: string } | { kind: 'class'; chars: string; negate: boolean };

/** A compiled glob for a single path segment (no `/`). */
export interface SegmentMatcher {
  test(segment: string): boolean;
}

/**
 * Compiles one path segment glob. Matching uses the classic two-pointer wildcard
 * algorithm (backtracking only to the last `*`), which is O(n·m) in the worst case,
 * unlike a regular expression with several `*`.
 */
export function compileSegment(glob: string): SegmentMatcher {
  const tokens: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (tokens[tokens.length - 1]?.kind !== 'star') {
        tokens.push({ kind: 'star' });
      }
    } else if (c === '?') {
      tokens.push({ kind: 'any' });
    } else if (c === '[' && glob.indexOf(']', i + 2) !== -1) {
      const end = glob.indexOf(']', i + 2);
      let chars = glob.slice(i + 1, end);
      const negate = chars.startsWith('!') || chars.startsWith('^');
      if (negate) {
        chars = chars.slice(1);
      }
      tokens.push({ kind: 'class', chars: expandRanges(chars), negate });
      i = end;
    } else {
      tokens.push({ kind: 'char', value: c });
    }
  }
  return { test: (segment: string) => matchTokens(tokens, segment) };
}

function expandRanges(chars: string): string {
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    if (chars[i + 1] === '-' && i + 2 < chars.length) {
      const from = chars.charCodeAt(i);
      const to = chars.charCodeAt(i + 2);
      for (let code = from; code <= to && code - from < 256; code++) {
        out += String.fromCharCode(code);
      }
      i += 2;
    } else {
      out += chars[i];
    }
  }
  return out;
}

function tokenMatches(token: Token, c: string): boolean {
  switch (token.kind) {
    case 'any':
      return true;
    case 'char':
      return token.value === c;
    case 'class':
      return token.chars.includes(c) !== token.negate;
    default:
      return false;
  }
}

function matchTokens(tokens: Token[], text: string): boolean {
  let t = 0;
  let s = 0;
  let starToken = -1;
  let starText = 0;
  while (s < text.length) {
    const token = tokens[t];
    if (token && token.kind !== 'star' && tokenMatches(token, text[s])) {
      t++;
      s++;
    } else if (token?.kind === 'star') {
      starToken = t++;
      starText = s;
    } else if (starToken !== -1) {
      t = starToken + 1;
      s = ++starText;
    } else {
      return false;
    }
  }
  while (tokens[t]?.kind === 'star') {
    t++;
  }
  return t === tokens.length;
}

/** Matches path segments against pattern segments, where `**` stands for zero or more segments. */
function matchSegments(pattern: Segment[], path: string[]): boolean {
  // reachable[j] === true when pattern[0..i) can match path[0..j).
  let reachable = new Array<boolean>(path.length + 1).fill(false);
  reachable[0] = true;
  for (const segment of pattern) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    if (segment === '**') {
      let any = false;
      for (let j = 0; j <= path.length; j++) {
        any = any || reachable[j];
        next[j] = any;
      }
    } else {
      for (let j = 0; j < path.length; j++) {
        if (reachable[j] && segment.test(path[j])) {
          next[j + 1] = true;
        }
      }
    }
    reachable = next;
  }
  return reachable[path.length];
}
