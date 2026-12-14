/**
 * THE GUARANTEE: a Zoom RTMS capture never opens a browser and never joins the meeting.
 *
 * Zoom streams the meeting's audio to us server-side, so a capture pod has nothing to join. The
 * whole promise rests on ONE line in index.ts — `if (rtms) return await startRtmsSession(...)` —
 * placed above the only `launchBrowser(` call there is. Delete the `return`, move the branch
 * below the launch, or wire the browser into the RTMS path, and a bot walks into a customer's
 * Zoom call. Before this file, every other test still passed when that happened.
 *
 * Two properties, checked two different ways:
 *
 *   1. ORDER + RETURN, in index.ts's source — the branch returns, and it sits above the launch.
 *   2. IMPORT GRAPH, from rtms-session.ts outward — nothing the RTMS path can reach imports
 *      capture-bridge, so the browser cannot start from inside the capture either.
 *
 * WHAT THIS DOES NOT PROVE: that main() behaves this way at runtime. A behavioural test would have
 * to dial Zoom — `pickMediaUrl` refuses any host that is not `zoom.us`, by design — so it cannot be
 * pointed at a local socket, and ESM bindings cannot be replaced without a loader hook. Property 2
 * closes the gap that matters most: a browser launched from somewhere other than index.ts.
 *
 * Run: npx tsx src/rtms-no-browser.test.ts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f: string): string => readFileSync(path.join(HERE, f), 'utf8');

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
  if (!cond) failed++;
};

console.log('\nrtms-no-browser — a Zoom RTMS capture opens no browser\n');

// ── 1) index.ts: the branch returns, and it comes first ──────────────────────────────────────────
const index = read('index.ts');

// Strip comments first. The file explains the branch in prose directly above it, and a prose
// mention of `launchBrowser` would otherwise read as a call site and make this test lie.
const code = index
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((l) => l.replace(/\/\/.*$/, ''))
  .join('\n');

// The platform test is as load-bearing as the session test: a Zoom pod spawned ahead of its
// meeting has no session yet, and `rtms` alone would let it fall through and open a browser.
const branch = /if\s*\(\s*rtms\s*\|\|\s*isRtmsOnly\s*\([^)]*\)\s*\)\s*return\b/.exec(code);
check('the RTMS branch RETURNS for a session OR a Zoom spawn — it never falls through', branch !== null,
  'expected `if (rtms || isRtmsOnly(inv.platform)) return ...` in index.ts');

const launches = [...code.matchAll(/\blaunchBrowser\s*\(/g)];
check('there is exactly one launchBrowser call site to guard', launches.length === 1,
  `found ${launches.length}`);

if (branch && launches.length === 1) {
  check('the RTMS branch sits ABOVE the browser launch',
    branch.index < launches[0]!.index,
    `branch at ${branch.index}, launch at ${launches[0]!.index}`);
}

// The Zoom pod runs a slim image with no browser and no ML runtime. That is only safe because it
// returns before a pipeline is built: a pipeline constructs mixed-pipeline's ChunkedTranscriber,
// which asks @huggingface/transformers for a model and only THEN loads onnxruntime — which the
// slim image does not carry. Move a builder above the branch and every Zoom meeting dies at the
// model load, mid-call, on a capture that is never retried.
const builds = [...code.matchAll(/\b(?:createBotPipeline|createLivePipeline|createTranscribe)\s*\(/g)];
check('control — index.ts does build a pipeline (so the check can detect one)', builds.length > 0,
  'found no pipeline builder call at all');
if (branch) {
  const early = builds.filter((m) => m.index! < branch.index).map((m) => m[0]);
  check('the RTMS branch sits ABOVE every pipeline build', early.length === 0,
    `built before the branch: ${early.join(', ')}`);
}

// The config read must also precede the branch, or `rtms` is whatever it was last time.
const cfg = /rtmsConfigFromEnv\s*\(/.exec(code);
check('the RTMS settings are read before the branch tests them',
  cfg !== null && branch !== null && cfg.index < branch.index);

// ── 2) the reachable code never LAUNCHES a browser ──────────────────────────────────────────────
// Walk every local import from rtms-session.ts and check that nothing in that closure CALLS the
// two functions that start a browser. The check is on calls, not on imports: `speaker-activity`
// legitimately imports `rmsOf` (root-mean-square of a buffer, pure maths) from `capture-bridge`,
// and the RTMS path has always used that writer — index.ts builds it and passes it in. Flagging
// the IMPORT would mean flagging a shared maths helper; flagging the CALL is the real property.
const BROWSER_CALLS = [/\blaunchBrowser\s*\(/, /\bstartCaptureBridge\s*\(/];
// Same walk, second property: nothing the RTMS path reaches may CONSTRUCT a transcription
// pipeline. pipeline.ts is skipped for the same reason capture-bridge is — it DEFINES them.
const PIPELINE_CALLS = [/\bcreateBotPipeline\s*\(/, /\bcreateLivePipeline\s*\(/, /\bcreateTranscribe\s*\(/];

function localImports(source: string): string[] {
  return [...source.matchAll(/from\s+'(\.\/[^']+)'/g)].map((m) => m[1]!);
}

const seen = new Set<string>();
const launchers: string[] = [];
const builders: string[] = [];
const queue = ['./rtms-session.js'];
while (queue.length > 0) {
  const spec = queue.shift()!;
  const file = spec.replace(/^\.\//, '').replace(/\.js$/, '.ts');
  if (seen.has(file)) continue;
  seen.add(file);
  let source: string;
  try {
    source = read(file);
  } catch {
    continue; // a package import, not a file in this directory
  }
  // capture-bridge DEFINES them; reaching its definition is not calling it from the RTMS path.
  if (!file.includes('capture-bridge')) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
    if (BROWSER_CALLS.some((re) => re.test(code))) launchers.push(file);
  }
  if (!file.includes('pipeline')) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
    if (PIPELINE_CALLS.some((re) => re.test(code))) builders.push(file);
  }
  for (const dep of localImports(source)) queue.push(dep);
}

check('nothing reachable from rtms-session LAUNCHES a browser',
  launchers.length === 0, launchers.join(', '));
check('nothing reachable from rtms-session BUILDS a transcription pipeline',
  builders.length === 0, builders.join(', '));
check('the walk actually visited the RTMS modules (not an empty closure)',
  seen.has('rtms-session.ts') && seen.has('rtms-capture.ts'),
  [...seen].join(', '));

// Control: index.ts DOES launch one, so the detector can find a launch at all.
check('control — index.ts does launch a browser (so the check can detect one)',
  BROWSER_CALLS.some((re) => re.test(index)));

// ── 4) the Dockerfile's LAST stage must stay `runtime` ──────────────────────────────────────────
// `docker build` with no --target builds the LAST stage in the file. Three places build this
// Dockerfile without one — including the workflow that publishes the production bot image — so if
// the slim RTMS stage is ever left at the bottom, every Meet/Teams/Jitsi/LiveKit bot ships with no
// browser in it and fails the moment it tries to open a page. This caught exactly that.
const stages = [...read('../Dockerfile').matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1]!);
check('the Dockerfile still ENDS with the `runtime` stage (docker builds the last one by default)',
  stages.length > 0 && stages[stages.length - 1] === 'runtime',
  `stages in order: ${stages.join(' -> ')}`);

console.log('');
if (failed) {
  console.error(`❌ rtms-no-browser: ${failed} check(s) FAILED — a Zoom RTMS capture may open a browser or load a model.\n`);
  process.exit(1);
}
console.log('✅ rtms-no-browser: all checks passed.\n');
