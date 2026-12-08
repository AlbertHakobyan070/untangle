/**
 * The highlighter round-trip test (HANDOFF section 8.4).
 *
 * `hl()` used to escape a line and then run four regexes over its own output.
 * `class` is a keyword in TypeScript, Python and Java, so the keyword pass
 * rewrote the `class` inside the `<span class="tok-s">` the string pass had
 * just inserted, and every line containing a string rendered as debris. The
 * number pass had the same flaw against the `39` in `&#39;`.
 *
 * The invariant that catches all of it: strip the tags back out of hl()'s
 * output, unescape the entities, and you must get the input back EXACTLY. A
 * highlighter that corrupts its own markup cannot satisfy that.
 */
import { buildModule, check, eq, report } from './_extract.mjs';

const M = buildModule(['esc', 'hl'], { vars: ['KW'] });

/** Undo hl(): drop the spans, then the entities. Order matters. */
function plain(html) {
  return html
    .replace(/<span class="tok-[a-z]">/g, '').replace(/<\/span>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

const CASES = [
  ['typescript', 'const x = "hello";'],
  ['typescript', '<div align="center" class="row">text</div>'],
  ['typescript', 'export class Foo extends Bar { }'],
  ['typescript', 'const s = "a class of its own"; // class'],
  ['typescript', "const t = 'it\\'s escaped';"],
  ['typescript', 'const u = `template ${x} literal`;'],
  ['typescript', 'const n = 39; const e = "&#39;";'],
  ['typescript', 'const bad = "unterminated'],
  ['typescript', 'return <Foo bar={baz} qux="1" />;'],
  ['python', '@decorator\ndef f(x=1):  # comment with "quotes"\n    return {"k": v}'],
  ['python', "s = 'single' + \"double\"  # both"],
  ['sql', 'select * from t where a = 1 -- comment'],
  ['bash', 'if [ -f "$x" ]; then echo 1; fi  # done'],
  ['java', 'public class A implements B { private int n = 3; }'],
  ['text', 'plain text with <angle> & ampersand'],
  ['javascript', 'a && b || c < d > e'],
  ['javascript', ''],
  ['javascript', 'x\n\ny']
];

for (const [lang, code] of CASES) {
  const out = M.hl(code, lang);
  const label = `${lang}: ${JSON.stringify(code.slice(0, 44))}`;
  eq('round-trip ' + label, plain(out), code);
  check('no nested span ' + label, !/<span[^>]*<span/.test(out), out.slice(0, 120));
  check('no stray tag ' + label,
    !/<span class="tok-[a-z]">(?![^<]*<\/span>)/.test(out.replace(/\n/g, '')), out.slice(0, 120));
  // Every emitted tag must be one of ours and balanced.
  const opens = (out.match(/<span/g) || []).length, closes = (out.match(/<\/span>/g) || []).length;
  eq('balanced spans ' + label, opens, closes);
}

// The specific historical failures, asserted by shape rather than by round-trip.
const jsx = M.hl('<div align="center" class="row">x</div>', 'typescript');
check('JSX attribute value stays one string token',
  jsx.includes('<span class="tok-s">&quot;center&quot;</span>'), jsx);
check('the `class` inside generated markup was never re-tokenised',
  !/class=<span/.test(jsx), jsx);
const ent = M.hl('const e = "&#39;";', 'typescript');
check('the 39 inside an escaped entity is not a number token',
  !/&#<span class="tok-n">39<\/span>;/.test(ent), ent);

// A regex literal containing a quote is coloured as a string — a known and
// documented limitation of every line-based highlighter. It must still
// round-trip exactly; only the colour is wrong.
const rx = M.hl('const r = /a"b/;', 'javascript');
eq('regex-with-quote still round-trips', plain(rx), 'const r = /a"b/;');

// esc() itself, since hl() leans on it for every gap between tokens.
eq('esc covers all five', M.esc('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
eq('esc of null', M.esc(null), '');

process.exit(report('highlighter') ? 0 : 1);
