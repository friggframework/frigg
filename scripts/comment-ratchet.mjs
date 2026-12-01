#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASELINE = '.comment-ratchet.json';
const JS_EXT = /\.(js|mjs|cjs|jsx|ts|tsx)$/;
const PY_EXT = /\.py$/;
const DEFAULT_EXCLUDE = [
  '(^|/)node_modules/',
  '(^|/)(dist|build|coverage|vendor|\\.next)/',
  '\\.min\\.',
  '\\.d\\.ts$',
  '(^|/)generated/',
  '(^|/)comment-ratchet\\.mjs$',
];
const DIRECTIVE =
  /^(eslint|@ts-|prettier-|istanbul|c8 |v8 |webpack|@vite|#region|#endregion|biome-|deno-|@jsx|@flow|@license|@preserve|<reference|\/ *<reference|noinspection|cspell|spell-checker|jscpd|[#@] *sourceMappingURL|type: *ignore|type:|noqa|pragma|pylint|mypy|ruff|fmt:|isort|flake8|nosec|-\*-|coding[:=]|!)/;

function isExempt(text, startLine, kind) {
  const body = text.replace(/^(\/\/|\/\*|#)/, '').trim();
  if (kind === 'block' && text.startsWith('/**')) return true;
  if (DIRECTIVE.test(body)) return true;
  if (startLine <= 5 && /copyright|licen[sc]e|spdx/i.test(text)) return true;
  return false;
}

const REGEX_PREV = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_WORDS = /(?:^|[^\w$.])(return|typeof|case|do|else|in|of|void|delete|throw|new|await|yield)$/;

export function countJs(src) {
  let i = 0;
  let line = 1;
  let count = 0;
  let lastSig = '';
  let tail = '';
  const tpl = [];
  const n = src.length;
  const add = (text, start, kind) => {
    if (!isExempt(text, start, kind)) count += text.split('\n').length;
  };
  const skipString = (q) => {
    i++;
    while (i < n && src[i] !== q) {
      if (src[i] === '\\') i++;
      if (src[i] === '\n') {
        line++;
        if (q !== '`') break;
      }
      i++;
    }
    i++;
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === '/' && d === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      add(src.slice(i, stop), line, 'line');
      i = stop;
    } else if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      const text = src.slice(i, stop);
      add(text, line, 'block');
      line += text.split('\n').length - 1;
      i = stop;
    } else if (c === '"' || c === "'") {
      skipString(c);
      lastSig = 'x';
      tail = 'x';
    } else if (c === '`') {
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\\') i++;
        else if (src[i] === '$' && src[i + 1] === '{') {
          tpl.push(0);
          i += 2;
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      if (src[i] === '`') i++;
      lastSig = 'x';
      tail = 'x';
    } else if (c === '{' && tpl.length) {
      tpl[tpl.length - 1]++;
      lastSig = c;
      tail = c;
      i++;
    } else if (c === '}' && tpl.length) {
      if (tpl[tpl.length - 1] === 0) {
        tpl.pop();
        i++;
        while (i < n && src[i] !== '`') {
          if (src[i] === '\\') i++;
          else if (src[i] === '$' && src[i + 1] === '{') {
            tpl.push(0);
            i += 2;
            break;
          }
          if (src[i] === '\n') line++;
          i++;
        }
        if (src[i] === '`') i++;
        lastSig = 'x';
        tail = 'x';
      } else {
        tpl[tpl.length - 1]--;
        lastSig = c;
        tail = c;
        i++;
      }
    } else if (c === '/' && (lastSig === '' || REGEX_PREV.has(lastSig) || REGEX_WORDS.test(tail))) {
      i++;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') i++;
        else if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) break;
        i++;
      }
      i++;
      lastSig = 'x';
      tail = 'x';
    } else {
      if (!/\s/.test(c)) {
        lastSig = c;
        tail = (tail + c).slice(-12);
      } else if (tail && !tail.endsWith(' ')) {
        tail = (tail + ' ').slice(-12);
        tail = tail.trimEnd();
      }
      i++;
    }
  }
  return count;
}

export function countPy(src) {
  let i = 0;
  let line = 1;
  let count = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === '#') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      if (!isExempt(src.slice(i, stop), line, 'line')) count++;
      i = stop;
    } else if (c === '"' || c === "'") {
      const triple = src.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      i += q.length;
      while (i < n && !src.startsWith(q, i)) {
        if (src[i] === '\\') i++;
        if (src[i] === '\n') {
          line++;
          if (!triple) break;
        }
        i++;
      }
      i += q.length;
    } else {
      i++;
    }
  }
  return count;
}

function loadBaseline() {
  if (!existsSync(BASELINE)) return { exclude: [], files: {} };
  return JSON.parse(readFileSync(BASELINE, 'utf8'));
}

function scan(extraExclude) {
  const exclude = [...DEFAULT_EXCLUDE, ...extraExclude].map((p) => new RegExp(p));
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\0')
    .filter((f) => (JS_EXT.test(f) || PY_EXT.test(f)) && !exclude.some((re) => re.test(f)));
  const counts = {};
  for (const f of files) {
    let src;
    try {
      src = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const c = PY_EXT.test(f) ? countPy(src) : countJs(src);
    if (c > 0) counts[f] = c;
  }
  return counts;
}

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

function main() {
  const mode = process.argv[2] || '--check';
  const base = loadBaseline();
  const current = scan(base.exclude || []);
  if (mode === '--json') {
    process.stdout.write(JSON.stringify(current));
    return;
  }
  if (mode === '--report') {
    console.log(`${sum(current)} comment lines in ${Object.keys(current).length} files`);
    return;
  }
  const grew = Object.entries(current).filter(([f, c]) => c > (base.files[f] || 0));
  if (mode === '--init' || mode === '--update') {
    if (mode === '--update' && grew.length) {
      for (const [f, c] of grew) console.error(`  ${f}: ${base.files[f] || 0} -> ${c}`);
      console.error('comment-ratchet: refusing to raise the baseline. Remove the new comments first.');
      process.exit(1);
    }
    const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => (a < b ? -1 : 1)));
    writeFileSync(BASELINE, JSON.stringify({ exclude: base.exclude || [], total: sum(current), files: sorted }, null, 2) + '\n');
    console.log(`comment-ratchet: baseline written, ${sum(current)} comment lines remain`);
    return;
  }
  if (grew.length) {
    console.error('comment-ratchet: comments were added. Move decisions to an ADR, delete the rest.');
    for (const [f, c] of grew) console.error(`  ${f}: allowed ${base.files[f] || 0}, found ${c}`);
    process.exit(1);
  }
  const now = sum(current);
  const was = base.total ?? sum(base.files);
  console.log(`comment-ratchet: ok, ${now} comment lines remain` + (now < was ? ` (baseline ${was}; run --update to lock in)` : ''));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
