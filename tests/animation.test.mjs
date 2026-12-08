/**
 * Animation performance contracts for the self-contained HTML app.
 *
 * Timing benchmarks are deliberately not asserted here: wall-clock thresholds
 * make CI results depend on the host. Instead, this suite checks the structural
 * properties that keep work bounded:
 *
 *   - high-frequency callers can schedule at most one unit of work per frame;
 *   - SVG animation timelines live on profile groups, not every painted path;
 *   - reduced-motion and pause states stop those groups in one place;
 *   - decorative legend swatches never animate; and
 *   - resize has one coalescing entry point.
 */
import fs from 'node:fs';
import { TEMPLATE, buildModule, templateSource, check, eq, report } from './_extract.mjs';

const html = fs.readFileSync(TEMPLATE, 'utf8');
const src = templateSource();
const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] || '';
const cleanCss = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Flat CSS rules, including rules nested inside media queries and keyframes. */
function cssRules(text) {
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map((s) => s.trim()),
    body: m[2].trim(),
  }));
}

function hasClass(selector, name) {
  return new RegExp('\\.' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])').test(selector);
}

function rulesForClass(rules, name) {
  return rules.filter((rule) => rule.selectors.some((selector) => hasClass(selector, name)));
}

/** Bodies of at-rules selected by their header, with balanced nested braces. */
function atRuleBodies(text, header) {
  const out = [];
  const re = new RegExp(header.source, header.flags.includes('g') ? header.flags : header.flags + 'g');
  for (const match of text.matchAll(re)) {
    const open = text.indexOf('{', match.index + match[0].length);
    if (open < 0) continue;
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}' && --depth === 0) {
        out.push(text.slice(open + 1, i));
        break;
      }
    }
  }
  return out;
}

const rules = cssRules(cleanCss);
const animationProperty = /\banimation(?:-[a-z-]+)?\s*:/i;

// ---------------------------------------------------------------- frame gate
// A deterministic fake browser clock. buildModule puts it in the same lexical
// scope as frameGate, so no real timers or global monkey-patching are involved.
const FAKE_RAF = `
  var nextFrameId = 1;
  var frameQueue = new Map();
  var cancelledFrames = 0;
  function requestAnimationFrame(callback){
    var id = nextFrameId++;
    frameQueue.set(id, callback);
    return id;
  }
  function cancelAnimationFrame(id){
    if(frameQueue.delete(id)) cancelledFrames++;
  }
  function pendingFrames(){ return frameQueue.size; }
  function cancelledCount(){ return cancelledFrames; }
  function runFrames(){
    var batch = Array.from(frameQueue.values());
    frameQueue.clear();
    batch.forEach(function(callback){ callback(16.67); });
    return batch.length;
  }
  function resetFrames(){ frameQueue.clear(); cancelledFrames = 0; nextFrameId = 1; }
`;

let clock = null;
try {
  clock = buildModule(['frameGate'], {
    prelude: FAKE_RAF,
    exports: ['pendingFrames', 'cancelledCount', 'runFrames', 'resetFrames'],
  });
  check('frameGate is defined', typeof clock.frameGate === 'function');
} catch (error) {
  check('frameGate is defined', false, error.message);
}

if (clock) {
  let calls = 0;
  let gate = null;
  try {
    gate = clock.frameGate(() => { calls++; });
  } catch (error) {
    check('frameGate constructs a scheduler', false, error.message);
  }

  if (gate) {
    check('frameGate returns a callable scheduler', typeof gate === 'function');
    check('frameGate exposes cancel()', typeof gate.cancel === 'function');
    check('frameGate exposes flush()', typeof gate.flush === 'function');

    if (typeof gate === 'function' && typeof gate.cancel === 'function' && typeof gate.flush === 'function') {
      clock.resetFrames(); calls = 0;
      gate(); gate(); gate();
      eq('repeated scheduling queues one frame', clock.pendingFrames(), 1);
      eq('coalesced work waits for the frame', calls, 0);
      eq('one fake frame callback runs', clock.runFrames(), 1);
      eq('coalesced work runs once', calls, 1);
      gate(); clock.runFrames();
      eq('the scheduler can be reused after a frame', calls, 2);

      clock.resetFrames(); calls = 0;
      gate(); gate.cancel();
      eq('cancel removes the pending frame', clock.pendingFrames(), 0);
      eq('cancel calls cancelAnimationFrame', clock.cancelledCount(), 1);
      clock.runFrames();
      eq('cancelled work never runs', calls, 0);
      gate(); clock.runFrames();
      eq('the scheduler can be reused after cancel', calls, 1);

      clock.resetFrames(); calls = 0;
      gate(); gate(); gate.flush();
      eq('flush runs pending work immediately once', calls, 1);
      eq('flush clears the pending frame', clock.pendingFrames(), 0);
      eq('flush cancels the browser callback', clock.cancelledCount(), 1);
      clock.runFrames();
      eq('the cancelled browser callback cannot duplicate flushed work', calls, 1);
      gate.flush();
      eq('flush is a no-op when nothing is pending', calls, 1);
    }
  }
}

// ---------------------------------------------------------- timeline owners
// These are SVG <g> profile classes. One group may contain many paths, so the
// browser schedules a small, data-independent number of animation timelines.
const GROUPS = {
  'wire-motion': 'flowdash',
  'focus-dash-motion': 'flowdash',
  'slug-motion': 'liquid',
};

for (const [name, keyframes] of Object.entries(GROUPS)) {
  const owned = rulesForClass(rules, name).some((rule) =>
    new RegExp('\\banimation(?:-name)?\\s*:[^;]*\\b' + keyframes + '\\b', 'i').test(rule.body));
  check(`.${name} owns the ${keyframes} timeline`, owned);
  check(`.${name} is assigned by the renderer`, src.includes(name));
}

// Paintable paths and decorative dots may inherit motion from a group, but
// must not allocate their own timelines or override group timing.
for (const name of ['wire', 'fwire', 'slug', 'dot']) {
  const owners = rulesForClass(rules, name)
    .filter((rule) => animationProperty.test(rule.body))
    .flatMap((rule) => rule.selectors.filter((selector) => hasClass(selector, name)));
  check(`.${name} does not own animation declarations`, owners.length === 0, owners.join(' | '));
}

check('legend swatches remain styled but decorative',
  rulesForClass(rules, 'dot').some((rule) => rule.selectors.some((selector) => /\.legend\s+\.dot\b/.test(selector))));

// ------------------------------------------------ reduced motion and pauses
const reducedCss = atRuleBodies(cleanCss,
  /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i).join('\n');
const reducedRules = cssRules(reducedCss);
for (const name of Object.keys(GROUPS)) {
  const disabled = rulesForClass(reducedRules, name)
    .some((rule) => /\banimation\s*:\s*none\b/i.test(rule.body));
  check(`reduced motion disables .${name}`, disabled);
}

const pausedRules = rules.filter((rule) => /\banimation-play-state\s*:\s*paused\b/i.test(rule.body));
for (const name of ['wire-motion', 'slug-motion']) {
  const pausedBelowFocus = pausedRules.some((rule) => rule.selectors.some((selector) =>
    /body\.focused\s+#wires\b/.test(selector) && hasClass(selector, name)));
  check(`Focus pauses map .${name}`, pausedBelowFocus);
}
for (const name of Object.keys(GROUPS)) {
  const pausedForInteraction = pausedRules.some((rule) => rule.selectors.some((selector) =>
    /body\.motion-paused\b/.test(selector) && hasClass(selector, name)));
  check(`motion-paused stops .${name}`, pausedForInteraction);
}

// --------------------------------------------------------------- resize gate
const resizeListeners = [...src.matchAll(/window\.addEventListener\(\s*(['"])resize\1/g)];
eq('the app registers one window resize listener', resizeListeners.length, 1);

process.exit(report('animation performance') ? 0 : 1);
