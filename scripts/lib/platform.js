'use strict';
/**
 * Pure helpers for scripts/check-platform-versions.js: finding the version pins
 * that no package manager tracks (GitHub Actions refs, container image tags,
 * the Node and .NET toolchains, CLIs installed inside workflows) and choosing
 * what each should move to under the 72h cooldown.
 *
 * No I/O here: callers pass in file text and dated release lists, so every
 * rule is covered by scripts/__tests__/platform.test.js.
 */

/** Numeric parts of "v4", "4.4.0", "10.0.404", "16-3.6", "8.8.4-alpine"; null if none. */
function numsOf(s) {
  const m = String(s ?? '').match(/\d+/g);
  return m ? m.map(Number) : null;
}

/** Compare number arrays; a shorter array is padded with zeros ("v4" == "4.0.0"). */
function cmpNums(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * `uses: owner/repo[/path]@ref` lines in a workflow. Local (./) and docker://
 * actions are skipped: they have no release train to compare against.
 */
function parseActionRefs(text) {
  const out = [];
  const re = /^\s*-?\s*uses:\s*['"]?([\w.-]+)\/([\w.-]+)((?:\/[\w.-]+)*)@([\w.-]+)['"]?/gm;
  let m;
  while ((m = re.exec(text))) {
    out.push({ owner: m[1], repo: m[2], subpath: m[3] || '', ref: m[4], action: `${m[1]}/${m[2]}${m[3] || ''}` });
  }
  return out;
}

/** Image references: Dockerfile `FROM` lines, or compose `image:` keys. */
function parseImageRefs(text, kind) {
  const re = kind === 'dockerfile'
    ? /^\s*FROM\s+(?:--platform=\S+\s+)?([^\s#]+)/gim
    : /^\s*image:\s*['"]?([^\s'"#]+)/gm;
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    if (/^\$|\{/.test(m[1])) continue; // build-arg / templated reference
    if (m[1].toLowerCase() === 'scratch') continue;
    out.push(splitImage(m[1]));
  }
  return out;
}

/**
 * "redis:7-alpine" -> { registry:'docker.io', repo:'library/redis', name:'redis', tag:'7-alpine' }.
 * An untagged reference has tag null: it floats on `latest`, which no cooldown can govern.
 */
function splitImage(ref) {
  let rest = ref;
  let digest = null;
  const at = rest.indexOf('@');
  if (at >= 0) { digest = rest.slice(at + 1); rest = rest.slice(0, at); }
  let tag = null;
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  const parts = rest.split('/');
  let registry = 'docker.io';
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === 'localhost')) registry = parts.shift();
  let repo = parts.join('/');
  if (registry === 'docker.io' && parts.length === 1) repo = 'library/' + repo;
  return { ref, registry, repo, name: rest, tag, digest };
}

/**
 * The "shape" of a tag: its literal text with every digit run as a slot.
 * "16-3.4" -> /^(\d+)-(\d+)\.(\d+)$/, "8.8-alpine" -> /^(\d+)\.(\d+)-alpine$/.
 * Only tags of the same shape are compared, so "7-alpine" is never "upgraded"
 * to "7-bookworm" or "7.4.9-alpine3.21".
 */
function tagShape(tag) {
  if (!tag || !/\d/.test(tag)) return null;
  const pattern = tag.split(/(\d+)/).map((p, i) => (i % 2 ? '(\\d+)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  const re = new RegExp('^' + pattern + '$');
  // The longest literal fragment narrows a registry tag search ("-alpine").
  const literal = tag.split(/\d+/).sort((a, b) => b.length - a.length)[0] || '';
  return { re, literal };
}

/**
 * Choose targets from dated releases, under the cooldown.
 *   current   number[] (a floating "v4" is [4]: every 4.x.y is "in line")
 *   entries   [{ label, nums, hours }]: hours null = unknown = never mature
 *   lineDepth how many leading numbers define "the same line" (1 = major)
 * Returns {
 *   inLine:        newest mature entry above current on the same line (apply-safe),
 *   inLineNewest:  newest entry above current on the line, mature or not,
 *   beyond:        newest mature entry on a NEWER line (a major: report, never auto-apply),
 *   beyondNewest:  newest entry on a newer line, mature or not,
 * } each null when there is none.
 */
function pickTargets(current, entries, cooldownHours, lineDepth = 1) {
  const line = (n) => n.slice(0, lineDepth);
  const curLine = line(current);
  const above = entries
    .filter((e) => e.nums && cmpNums(e.nums, current) > 0)
    .sort((a, b) => cmpNums(b.nums, a.nums));
  const mature = (e) => e.hours != null && e.hours >= cooldownHours;
  const sameLine = above.filter((e) => cmpNums(line(e.nums), curLine) === 0);
  const newer = above.filter((e) => cmpNums(line(e.nums), curLine) > 0);
  return {
    inLine: sameLine.find(mature) || null,
    inLineNewest: sameLine[0] || null,
    beyond: newer.find(mature) || null,
    beyondNewest: newer[0] || null,
  };
}

/** Release tag -> entry, or null for anything that isn't a plain version tag. */
function releaseEntry(tag, date, now = Date.now()) {
  if (!/^v?\d+(\.\d+){0,3}$/.test(tag)) return null;
  const t = Date.parse(date);
  return { label: tag, nums: numsOf(tag), hours: Number.isNaN(t) ? null : (now - t) / 3_600_000 };
}

/** Hours since an ISO date, or null. */
function hoursFrom(date, now = Date.now()) {
  const t = Date.parse(date);
  return Number.isNaN(t) ? null : (now - t) / 3_600_000;
}

/**
 * Replace `from` with `to` where it appears as a whole token (not as a prefix
 * of a longer version: "@v4" must not match "@v4.4.0"). Returns { text, count }.
 */
function replaceToken(text, from, to) {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?<![\\w./-])' + esc + '(?![\\w.-])', 'g');
  let count = 0;
  const out = text.replace(re, () => { count++; return to; });
  return { text: out, count };
}

module.exports = {
  numsOf, cmpNums, parseActionRefs, parseImageRefs, splitImage, tagShape,
  pickTargets, releaseEntry, hoursFrom, replaceToken,
};
