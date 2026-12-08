/**
 * The checks that have to run after ANY edit to templates/lego-app.html.
 *
 * These encode traps 9 through 13 from the handoff, all of which cost real
 * debugging time and none of which any other test would notice:
 *
 *   - the script must PARSE (it is never loaded by a bundler, so a syntax error
 *     ships silently and the page just does nothing);
 *   - no NUL bytes — they are valid inside a JS string literal, so nine spaces
 *     once became U+0000 in computePorts' keys and everything still "worked";
 *   - no unexpected non-ASCII — `Carbon`'s --hl-ink was once `#241००` with
 *     Devanagari zeros: valid JS, invalid CSS, silently ignored;
 *   - every element id the script asks for must exist in the markup, and every
 *     overlay inside .stage must be listed in the pointerdown guard, or its
 *     controls are dead in exactly the way the legend's once were;
 *   - Canvas nodes must delay pointer capture until an actual drag, otherwise
 *     the browser retargets their click to .stage and inspection never opens.
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { TEMPLATE, templateSource, grabFn, check, eq, report } from './_extract.mjs';

const html = fs.readFileSync(TEMPLATE, 'utf8');
const bytes = fs.readFileSync(TEMPLATE);
const src = templateSource();

check('the app script parses', (() => {
  try { new vm.Script(src); return true; } catch (e) { return e.message; }
})() === true, (() => { try { new vm.Script(src); return ''; } catch (e) { return e.message; } })());

eq('no NUL bytes', bytes.filter(b => b === 0).length, 0);

// Deliberate non-ASCII: box drawing in the section rules, the relationship
// glyphs, and a handful of typographic characters. Anything else is a mistake.
const ALLOWED = new Set([...'─═—·…↗⠿⇢≡≈⧗▸◂←→▤⇧▷↓▾&minus;']);
const stray = [...new Set([...html].filter(c => c.charCodeAt(0) > 127))].filter(c => !ALLOWED.has(c));
check('no unexpected non-ASCII characters', stray.length === 0,
  stray.map(c => `${c} (U+${c.charCodeAt(0).toString(16)})`).join(' '));

// Non-ASCII must never appear inside a CSS value — that is the class of bug
// where a look-alike digit makes a colour silently invalid.
// `content:'…'` is exempt: a glyph there is the point (the drag grip's braille
// dots). Everywhere else a non-ASCII character in a value is the Devanagari-zero
// class of bug, so quoted strings are stripped before looking.
const cssBlock = html.match(/<style>([\s\S]*?)<\/style>/)[1];
const badCss = cssBlock.split('\n')
  .map((l, i) => [i + 1, l])
  .filter(([, l]) => !/^\s*(\/\*|\*)/.test(l))
  .map(([n, l]) => [n, l.replace(/content\s*:\s*(['"]).*?\1/g, 'content:X')])
  .filter(([, l]) => /:[^;{]*[^\x00-\x7F]/.test(l));
check('no non-ASCII inside a CSS declaration', badCss.length === 0,
  badCss.map(([n, l]) => `line ${n}: ${l.trim().slice(0, 60)}`).join(' | '));

// ── every getElementById target exists in the markup ────────────────────────
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
// Only literal lookups: `getElementById('L' + n)` builds a code-drawer line id
// at runtime and has no markup counterpart.
const wanted = [...new Set([...src.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map(m => m[1]))];
const missing = wanted.filter(id => !ids.has(id) && id !== 'payload');
check('every getElementById target exists', missing.length === 0, missing.join(', '));
check('the payload script tag exists', /id="payload"/.test(html));

// ── every querySelector class used for structure exists in the CSS ──────────
const cssClasses = new Set([...cssBlock.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(m => m[1]));
for (const cls of ['fcard', 'fwire', 'fportg', 'fporthit', 'fport', 'fportline', 'fbadge',
  'focus-svg', 'focus-ports', 'focus-plane', 'frank', 'frank-lbl', 'node', 'wire', 'slug']) {
  check(`.${cls} is styled`, cssClasses.has(cls));
}

// ── trap 12: overlays inside .stage must be in the pointerdown guard ────────
const guard = src.match(/ev\.target\.closest\('([^']*legend[^']*)'\)/);
check('the stage pointerdown guard is still there', !!guard);
if (guard) {
  for (const sel of ['.legend', '.hintbar', '.focus', '.focusveil']) {
    check(`${sel} is in the pointerdown guard`, guard[1].includes(sel), guard[1]);
  }
}

// ── trap 13: Canvas nodes must remain inspectable as well as draggable ──────
{
  const buildSrc = grabFn(src, 'build');
  check('map nodes expose button semantics',
    /d\.tabIndex\s*=\s*0/.test(buildSrc) && /setAttribute\('role','button'\)/.test(buildSrc));
  check('map nodes can be inspected from the keyboard',
    /addEventListener\('keydown'[\s\S]*?ev\.key==='Enter'[\s\S]*?ev\.key===' '[\s\S]*?pickNode\(n\)/.test(buildSrc));

  const pointerDown = src.match(/stage\.addEventListener\('pointerdown',[\s\S]*?\n\}\);/);
  const pointerMove = src.match(/stage\.addEventListener\('pointermove',[\s\S]*?\n\}\);/);
  const canvasNodeBranch = pointerDown && pointerDown[0].slice(
    pointerDown[0].indexOf("if(nd && mode==='canvas')"),
    pointerDown[0].indexOf('if(nd) return;'));
  check('Canvas node pointerdown does not capture the click',
    !!canvasNodeBranch && /dragNode\s*=/.test(canvasNodeBranch) && !/grab\(ev\)/.test(canvasNodeBranch),
    canvasNodeBranch || 'Canvas node pointerdown branch missing');
  check('Canvas node capture begins only after the drag threshold',
    !!pointerMove && /if\(!dragNode\.moved\)[\s\S]*?Math\.abs\(dx\)<=2[\s\S]*?dragNode\.moved=true[\s\S]*?grab\(ev\)/.test(pointerMove[0]),
    pointerMove ? pointerMove[0].slice(0, 500) : 'pointermove handler missing');
}

// ── first-open presentation defaults ───────────────────────────────────────
// Stored preferences still win, but a map with no saved state should open in
// the polished configuration used by the reviewer demo.
check('first open uses Material Mint with gradients and source-kind colours',
  /var theme = \{preset:'Material Mint', vars:\{\}, css:'', shape:'Soft', gradient:true\};/.test(src)
  && /var colorMode = 'source';/.test(src));
check('first open enables full glow and liquid flow in map and Focus views',
  /var wiresOver = false, glowLevel = 2, animMode = 2;/.test(src)
  && /var focusOn = false, focusAnim = 2, focusEdit = false;/.test(src));
check('absent stored edge preferences preserve first-open defaults',
  /if\(ep\.over != null\) wiresOver =/.test(src)
  && /if\(ep\.glow != null\) glowLevel =/.test(src)
  && /if\(ep\.anim != null\) animMode =/.test(src));

// ── the staged overlays are ordered so the joints sit above the cards ───────
const z = name => {
  const m = cssBlock.match(new RegExp('\\.' + name + '\\{[^}]*z-index:(\\d+)'));
  return m ? Number(m[1]) : null;
};
eq('the wire layer sits under the cards', z('focus-svg') < z('fcard'), true);
eq('the joint layer sits above the cards', z('focus-ports') > z('fcard'), true);

// ── the theme presets are well formed ──────────────────────────────────────
const presets = {};
new vm.Script(src.match(/var PRESETS = \{[\s\S]*?\nvar BUILTIN/)[0].replace(/\nvar BUILTIN/, ''))
  .runInNewContext(presets);
const names = Object.keys(presets.PRESETS);
check('all three new dark presets are present',
  ['Dracula', 'Material Mint', 'Midnight Sorbet'].every(n => names.includes(n)), names.join(', '));
for (const [name, vars] of Object.entries(presets.PRESETS)) {
  for (const [k, v] of Object.entries(vars)) {
    check(`${name} ${k} is a valid CSS colour or length`,
      /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,/%]+\)|var\(--[\w-]+\)|[\d.]+px|color-mix\(.+\))$/i.test(String(v)),
      `${k}: ${v}`);
    check(`${name} ${k} is pure ASCII`, !/[^\x00-\x7F]/.test(String(v)), `${k}: ${v}`);
  }
}
// A light preset that forgets a code token inherits a dark-theme colour and
// renders it on a white background. --tok-f was doing exactly that.
for (const name of ['Daylight', 'Mist', 'Solar', 'Light', 'Paper', 'Ultra']) {
  const v = presets.PRESETS[name];
  for (const tok of ['--tok-k', '--tok-s', '--tok-c', '--tok-n', '--tok-f', '--tok-d']) {
    check(`light preset ${name} restates ${tok}`, tok in v);
  }
}

// ── lanes mode must not reserve a column for a lane it does not draw ────────
// The standard lane vocabulary is emitted whole whether or not a repo fills all
// of it, and the band/header pass already skips empty lanes. The layout pass did
// not: it advanced x once per lane regardless, so a map with two empty lanes in
// the middle rendered as two halves separated by 744px of nothing. layout()
// builds real DOM, so this pins the guard's presence and position instead.
{
  const layoutSrc = grabFn(src, 'layout');
  const lanes = layoutSrc.slice(0, layoutSrc.indexOf('} else {'));
  check('lanes mode skips empty lanes', /if\(!col\.length\) return;/.test(lanes), lanes.slice(0, 200));
  check('the skip precedes the column advance',
    lanes.indexOf('if(!col.length) return;') < lanes.indexOf('x += NW + LANE_GAP'),
    'the guard must come before x advances, or the gap is reserved anyway');
  check('the band pass still skips empty lanes too',
    /var members = NODES\.filter[\s\S]{0,120}?if\(!members\.length\) return;/.test(layoutSrc));
}

process.exit(report('template') ? 0 : 1);
