/**
 * Reconnect the aiq flows.
 *
 * Every flow below was numbered like a journey but jumped to a component it had
 * never reached. The fix inserts the missing hop - and only ever a hop the map
 * ALREADY declares in `edges`, so nothing new is asserted about NVIDIA's code.
 * Every inserted step is marked `inferred: true` and says in its own detail that
 * it was added to close the sequence, so a reader can tell curated observation
 * from structural repair.
 */
import fs from 'node:fs';

const FILES = process.argv.slice(2);
if (!FILES.length) { console.error('usage: node fixflows.mjs <architecture.json...>'); process.exit(2); }

const S = (from, to, title, detail, files) => ({ from, to, kind: 'calls', title, detail, files, inferred: true });

/** flow id -> [{ before: <step n to insert in front of>, step }] */
const INSERTS = {
  'flow-deep-research-async': [
    { before: 2, step: S('chat-ui', 'fastapi-server', 'Question posted to the API',
      'The browser sends the question to the FastAPI server, which is what creates the job below. Added to close the sequence; the map already carries this edge.',
      ['aiq/api/main.py']) },
    { before: 7, step: S('chat-researcher', 'deep-researcher', 'Orchestrator hands off to deep research',
      'The orchestrator selected the deep_research branch in the previous step and invokes it here. Added to close the sequence; the map already carries this edge.',
      ['aiq/agents/chat_researcher.py']) },
    { before: 3, step: S("chat-ui", "event-store", 'Browser holds the SSE subscription',
      'The browser subscribed to the event store when the job started, which is what the terminal event below is delivered over. Added to close the sequence; the map already carries this edge.',
      ['aiq/api/events.py']) },
  ],
  'flow-knowledge-ingestion': [
    { before: 5, step: S('chat-ui', 'fastapi-server', 'Question posted to the API',
      'The browser sends the research question to the API. Added to close the sequence; the map already carries this edge.',
      ['aiq/api/main.py']) },
    { before: 5, step: S('fastapi-server', 'jobs-runner', 'API starts the job',
      'The request becomes a job for the runner. Added to close the sequence; the map already carries this edge.',
      ['aiq/jobs/runner.py']) },
    { before: 5, step: S('jobs-runner', 'chat-researcher', 'Runner invokes the orchestrator',
      'The runner hands the question to the orchestrator, which then calls the knowledge tool below. Added to close the sequence; the map already carries this edge.',
      ['aiq/jobs/runner.py']) },
  ],
  'flow-report-edit': [
    { before: 2, step: S('chat-ui', 'fastapi-server', 'Edit request posted to the API',
      'The browser sends the edit request to the API. Added to close the sequence; the map already carries this edge.',
      ['aiq/api/main.py']) },
    { before: 2, step: S('fastapi-server', 'jobs-runner', 'API starts the edit job',
      'The request becomes a job for the runner. Added to close the sequence; the map already carries this edge.',
      ['aiq/jobs/runner.py']) },
    { before: 2, step: S('jobs-runner', 'chat-researcher', 'Runner invokes the orchestrator',
      'The runner hands the edit to the orchestrator, which routes it to the rewriter below. Added to close the sequence; the map already carries this edge.',
      ['aiq/jobs/runner.py']) },
  ],
  'flow-content-encryption': [
    { before: 3, step: S('fastapi-server', 'jobs-runner', 'API starts a job under the cipher',
      'The job that will write encrypted output is started here, which is how the runner below comes to hold the cipher. Added to close the sequence; the map already carries this edge.',
      ['aiq/jobs/runner.py']) },
  ],
};

/**
 * `chat-ui -> content-crypto` is not an edge in this map: the only component
 * that touches the cipher is the runner. The step claimed a call that the
 * architecture does not contain, so it is corrected to the relationship that is
 * actually declared rather than propped up with an invented hop.
 */
const REWRITE = {
  'flow-content-encryption': [{ n: 4, from: 'jobs-runner',
    detail: 'Long-form output is decrypted through the same per-job cipher when it is read back. Re-pointed from chat-ui, which does not touch the cipher anywhere in this map.' }],
};

for (const file of FILES) {
  const o = JSON.parse(fs.readFileSync(file, 'utf8'));
  const edges = new Set((o.edges || []).map((e) => `${e.from}>${e.to}`));
  let added = 0, fixed = 0;

  for (const f of o.flows || []) {
    const rw = REWRITE[f.id] || [];
    for (const r of rw) {
      const s = (f.steps || []).find((x) => x.n === r.n);
      if (!s) throw new Error(`${f.id}: no step ${r.n} to rewrite`);
      if (r.from) s.from = r.from;
      s.detail = r.detail;
      fixed++;
    }

    const ins = INSERTS[f.id];
    if (!ins) continue;
    const seq = (f.steps || []).slice().sort((a, b) => a.n - b.n);
    const out = [];
    for (const s of seq) {
      for (const i of ins) {
        if (i.before !== s.n) continue;
        const key = `${i.step.from}>${i.step.to}`;
        if (!edges.has(key)) throw new Error(`${f.id}: refusing to insert ${key} - the map does not declare that edge`);
        out.push({ ...i.step });
        added++;
      }
      out.push(s);
    }
    out.forEach((s, i) => { s.n = i + 1; });
    f.steps = out;
  }

  fs.writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`);
  console.error(`${file}: ${added} steps inserted, ${fixed} re-pointed`);
}
