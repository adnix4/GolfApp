#!/usr/bin/env node
/**
 * Vercel "Ignored Build Step" (vercel.json `ignoreCommand`).
 * Exit 0 = skip the build, exit 1 = build.
 *
 * WHY: the weekly routine's draft security PR (deps/security-*) may carry a
 * release younger than the 72h cooldown (the CRITICAL-advisory exception, see
 * scripts/update-plan.js). Vercel builds every pushed branch with `npm ci`,
 * which would run that release's install scripts with the project's preview
 * environment before the user approved anything. CI holds the same drafts
 * (ci.yml, approval-gate); this holds Vercel.
 *
 * APPROVING: after marking the PR ready, push an empty commit whose message
 * contains [vercel-build]:
 *   git commit --allow-empty -m "Approve security fixes [vercel-build]" && git push
 * That commit builds, so the required Vercel check passes on the PR's latest
 * commit. The routine never writes that marker.
 *
 * WHERE IT RUNS: the Vercel project's Root Directory is apps/web, and Vercel
 * runs ignoreCommand from there. So vercel.json finds this file through
 * `git rev-parse --show-toplevel` rather than a relative path. If the file is
 * still missing, the command itself skips deps/security-* (a crash here
 * would exit 1, which Vercel treats as "build").
 */
'use strict';

const { execFileSync } = require('node:child_process');

const HELD = /^deps\/security-/;
const MARKER = /\[vercel-build\]/;

/** { skip, why } for a branch and the message of the commit being deployed. */
function decide(ref, message) {
  if (!HELD.test(ref || '')) return { skip: false, why: `${ref || '(unknown branch)'} builds normally` };
  if (MARKER.test(message || '')) return { skip: false, why: `${ref}: approved ([vercel-build] in the commit message)` };
  return { skip: true, why: `${ref} is a security branch awaiting approval: after approving, push a commit with [vercel-build]` };
}

function main() {
  const ref = process.env.VERCEL_GIT_COMMIT_REF || '';
  try {
    let message = process.env.VERCEL_GIT_COMMIT_MESSAGE;
    if (message == null && HELD.test(ref)) {
      try { message = execFileSync('git', ['log', '-1', '--format=%B'], { encoding: 'utf8' }); } catch { message = ''; }
    }
    const d = decide(ref, message);
    console.log((d.skip ? 'Skipping build: ' : 'Building: ') + d.why);
    process.exitCode = d.skip ? 0 : 1;
  } catch (err) {
    // Fail closed for a held branch, open for everything else.
    console.log('vercel-ignore error: ' + (err.message || err));
    process.exitCode = HELD.test(ref) ? 0 : 1;
  }
}

if (require.main === module) main();
module.exports = { decide };
