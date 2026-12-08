/**
 * Pull named top-level declarations out of templates/lego-app.html.
 *
 * The template is one file: markup, CSS and an IIFE that touches the DOM at
 * module scope, so it cannot simply be imported. But the parts worth testing —
 * the highlighter and the layout geometry — are pure functions that only
 * happen to live inside it. This lifts them out by name so they can be run in
 * Node, which is the difference between a test suite and a paragraph in a
 * handoff describing a probe someone once pasted into a console.
 *
 * Extraction is by brace matching, skipping strings and comments so a `}`
 * inside a string literal cannot end a function early.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE = path.join(HERE, '..', 'templates', 'lego-app.html');

export function templateSource(file = TEMPLATE) {
  const html = fs.readFileSync(file, 'utf8');
  const m = html.match(/<script>\n"use strict";\n([\s\S]*?)\n<\/script>/);
  if (!m) throw new Error('could not find the app script block in ' + file);
  return m[1];
}

/**
 * Index just past the block that opens at `open` (which must be a brace).
 *
 * Regex literals have to be recognised, not just strings: `esc()` is
 * `.replace(/[&<>"']/g, …)`, and a scanner that treats the `"` inside that
 * character class as the start of a string desynchronises for the rest of the
 * file. Whether a `/` opens a regex or divides is decided the usual way — by
 * what the last significant character was.
 */
function matchBrace(src, open) {
  let depth = 0, prev = '';
  const REGEX_OK = /[([{;,=:!&|?+\-*%~^<>]$|\b(return|typeof|case|in|of|new|delete|void|do|else)$/;
  for (let i = open; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { const e = src.indexOf('\n', i); if (e < 0) break; i = e; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2) + 1; continue; }
    if (c === '/' && REGEX_OK.test(prev)) {
      let cls = false;
      for (i++; i < src.length; i++) {
        const d = src[i];
        if (d === '\\') { i++; continue; }
        if (d === '[') cls = true;
        else if (d === ']') cls = false;
        else if (d === '/' && !cls) break;
        else if (d === '\n') break;            // not a regex after all; bail out
      }
      prev = '/';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') { i++; continue; }
        if (src[i] === c) break;
      }
      prev = 'x';                              // a literal is a value, like an identifier
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i + 1; }
    if (!/\s/.test(c)) prev = (prev + c).slice(-8);
  }
  throw new Error('unbalanced braces from offset ' + open);
}

/** Source text of `function <name>(…){…}`. */
export function grabFn(src, name) {
  const re = new RegExp('(^|\\n)function ' + name + '\\s*\\(');
  const m = re.exec(src);
  if (!m) throw new Error('no such function in the template: ' + name);
  const start = m.index + m[1].length;
  return src.slice(start, matchBrace(src, src.indexOf('{', start)));
}

/**
 * Source text of one declared variable, re-emitted as its own statement.
 *
 * Handles `var NAME = …;` and the comma-continued form the template uses —
 * `var FCW = 208, FBANDTOP = 34;` — by reading the initialiser up to the next
 * top-level comma or semicolon rather than to the end of the line.
 */
export function grabVar(src, name) {
  const re = new RegExp('(?:^|\\n)var (?:[^\\n;]*?,\\s*)?' + name + '\\s*=\\s*', 'm');
  const m = re.exec(src);
  if (!m) throw new Error('no such var in the template: ' + name);
  let i = m.index + m[0].length;
  const from = i;
  const stack = [];
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length; i++) { if (src[i] === '\\') { i++; continue; } if (src[i] === c) break; }
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); if (e < 0) break; i = e; continue; }
    if ('([{'.includes(c)) { stack.push(c); continue; }
    if (')]}'.includes(c)) { stack.pop(); continue; }
    if (!stack.length) {
      if (c === ',' || c === ';') break;
      // A bare newline ends a simple initialiser; a continued one is bracketed.
      if (c === '\n') break;
    }
  }
  return `var ${name} = ${src.slice(from, i).trim()};`;
}

/**
 * Build a module exposing the named functions and vars lifted from the
 * template. `prelude` supplies whatever module-level state they close over;
 * `exports` names anything defined in the prelude that should also come out.
 */
export function buildModule(names, { vars = [], prelude = '', exports = [], src = templateSource() } = {}) {
  const parts = [];
  for (const v of vars) parts.push(grabVar(src, v));
  parts.push(prelude);
  for (const n of names) parts.push(grabFn(src, n));
  parts.push('return {' + names.concat(vars, exports).join(', ') + '};');
  // eslint-disable-next-line no-new-func
  return new Function(parts.join('\n\n'))();
}

// ── the world's smallest test harness ───────────────────────────────────────
let pass = 0, fail = 0;
const failures = [];
export function check(name, cond, detail) {
  if (cond) { pass++; return true; }
  fail++; failures.push(name + (detail ? '  — ' + detail : ''));
  return false;
}
export function eq(name, got, want) {
  return check(name, Object.is(got, want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
export function report(title) {
  console.log(`\n${title}: ${pass} passed, ${fail} failed`);
  for (const f of failures) console.log('  FAIL  ' + f);
  return fail === 0;
}
