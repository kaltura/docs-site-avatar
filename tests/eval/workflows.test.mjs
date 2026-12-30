import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.AGENTIC_PARTNER_ID ||= 'test-partner';
process.env.AGENTIC_ADMIN_SECRET ||= 'test-secret';
const { VERIFY_WAIT_DEFAULT_MIN, listSourceFiles } = await import('../../server/provision.mjs');
const { parseNav } = await import('./site-data.mjs');

const wf = (name) => readFileSync(fileURLToPath(new URL(`../../.github/workflows/${name}`, import.meta.url)), 'utf8');
const redeploy = wf('redeploy.yml');
const evalWf = wf('eval.yml');

test('redeploy.yml: runs nightly and on a site-updated dispatch, not only on a provision.mjs push', () => {
  assert.match(redeploy, /^ {2}schedule:\n {4}- cron: '[^']+'$/m);
  assert.match(redeploy, /^ {2}repository_dispatch:\n {4}types: \[site-updated\]$/m);
});

test('both workflows gate push and manual runs on production, and run docs syncs unattended', () => {
  // Docs syncs (schedule, repository_dispatch) have nobody to approve them. They use the
  // reviewer-free `production-nightly`; every other trigger keeps the `production` gate.
  const env = /^ {4}environment: \$\{\{ contains\(fromJSON\('\["schedule","repository_dispatch"\]'\), (github\.[\w.]+)\) && 'production-nightly' \|\| 'production' \}\}$/m;
  assert.equal(redeploy.match(env)?.[1], 'github.event_name');
  assert.equal(evalWf.match(env)?.[1], 'github.event.workflow_run.event');
});

test('redeploy.yml: only the unattended events get --knowledge-only', () => {
  const m = redeploy.match(/^ {10}KNOWLEDGE_ONLY_FLAG: \$\{\{ contains\(fromJSON\('(\[[^']+\])'\), github\.event_name\) && '--knowledge-only' \|\| '' \}\}$/m);
  assert.deepEqual(JSON.parse(m?.[1] ?? 'null'), ['schedule', 'repository_dispatch']);
  assert.match(redeploy, /\$\{REBUILD_FLAG\} \$\{KNOWLEDGE_ONLY_FLAG\}/);
});

test('redeploy.yml: no cross-repo token or secret beyond the two production secrets', () => {
  const secrets = [...redeploy.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(secrets)].sort(), ['AGENTIC_ADMIN_SECRET', 'AGENTIC_PARTNER_ID']);
});

test('eval.yml: verifies the knowledge base before the eval runs', () => {
  const verify = evalWf.indexOf('server/provision.mjs --verify-knowledge');
  const run = evalWf.indexOf('node tests/eval/run.mjs');
  assert.ok(verify > 0, 'verify step present');
  assert.ok(verify < run, 'verify step runs first');
});

test('eval.yml: the eval job timeout holds the verify wait plus the eval run', () => {
  const job = evalWf.slice(evalWf.indexOf('  eval:'));
  const timeout = Number(job.match(/^ {4}timeout-minutes: (\d+)$/m)?.[1]);
  assert.ok(timeout >= VERIFY_WAIT_DEFAULT_MIN + 45, `timeout-minutes ${timeout} must cover the ${VERIFY_WAIT_DEFAULT_MIN} min verify wait plus the eval`);
});

test('nightly and dispatched redeploys skip the eval when the knowledge base was not rebuilt', () => {
  assert.match(redeploy, /schedule\|repository_dispatch\) \[ "\$KB_REBUILT" = "true" \] \|\| needed=false/);
  assert.match(redeploy, /name: eval-needed/);
  // The gate has no environment, so a skipped eval needs no approval; the eval job waits on it.
  const gate = evalWf.slice(evalWf.indexOf('  gate:'), evalWf.indexOf('  eval:'));
  assert.doesNotMatch(gate, /environment:/);
  assert.match(evalWf, /needs: gate\n\s+if: \$\{\{ needs\.gate\.outputs\.run == 'true' \}\}/);
});

// A `${{ }}` expression inside a run: script is pasted into the shell text before it runs, which
// is a script-injection risk. Pass the value through `env:` and read the shell variable instead.
function runScriptExpressions(text) {
  const lines = text.split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:- )?run:\s*(.*)$/);
    if (!m) continue;
    const indent = m[1].length;
    const parent = lines.slice(0, i).reverse().find((l) => l.trim() && l.match(/^\s*/)[0].length < indent);
    if (/^\s*outputs:/.test(parent || '')) continue; // a job output that happens to be named run
    const body = /^[|>]/.test(m[2]) ? [] : [m[2]];
    while (i + 1 < lines.length && (lines[i + 1].trim() === '' || lines[i + 1].match(/^\s*/)[0].length > indent)) body.push(lines[++i]);
    found.push(...body.filter((l) => l.includes('${{')).map((l) => l.trim()));
  }
  return found;
}

test('no workflow puts a ${{ }} expression inside a run: script', () => {
  const files = ['ci.yml', 'eval.yml', 'redeploy.yml', 'security.yml'];
  for (const f of files) assert.deepEqual(runScriptExpressions(wf(f)), [], f);
  assert.deepEqual(runScriptExpressions('steps:\n  - run: echo ${{ github.event_name }}'), ['echo ${{ github.event_name }}'], 'the check itself catches a one-line run');
  assert.deepEqual(runScriptExpressions('steps:\n  - run: |\n      echo "${{ github.actor }}"\n  - run: echo ok'), ['echo "${{ github.actor }}"'], 'and a block run');
});

test('the site checkout is read as data: nav.js is parsed, never run', () => {
  assert.deepEqual(parseNav('// generated\nmodule.exports = [\n  { "group": "A", "pages": [] }\n];\n'), [{ group: 'A', pages: [] }]);
  assert.throws(() => parseNav('globalThis.ran = true; module.exports = [];'), /generated/);
  assert.throws(() => parseNav('module.exports = [process.env];\n'));
});

test('a symbolic link in the site checkout fails the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'site-'));
  mkdirSync(join(dir, 'src', 'guides'), { recursive: true });
  writeFileSync(join(dir, 'src', 'index.md'), '# Home');
  assert.deepEqual(await listSourceFiles(dir), ['index.md']);
  symlinkSync('/etc/hosts', join(dir, 'src', 'guides', 'page.md'));
  await assert.rejects(listSourceFiles(dir), /symbolic link/);
});
