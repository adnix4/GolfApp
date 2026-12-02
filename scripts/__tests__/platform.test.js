'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  numsOf, cmpNums, parseActionRefs, parseImageRefs, splitImage, tagShape,
  pickTargets, releaseEntry, replaceToken,
} = require('../lib/platform');

const COOL = 72;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const e = (label, hours) => ({ label, nums: numsOf(label), hours });

test('parseActionRefs: owner/repo[/path]@ref, skipping local and docker actions', () => {
  const yml = [
    '      - uses: actions/checkout@v4',
    '        uses: docker/build-push-action@v7.4.0 # pinned',
    "      - uses: 'github/codeql-action/init@v3.28.0'",
    '      - uses: ./.github/actions/local',
    '      - uses: docker://alpine:3.20',
  ].join('\n');
  const refs = parseActionRefs(yml);
  assert.deepEqual(refs.map((r) => `${r.action}@${r.ref}`), [
    'actions/checkout@v4',
    'docker/build-push-action@v7.4.0',
    'github/codeql-action/init@v3.28.0',
  ]);
  assert.equal(refs[2].repo, 'codeql-action');
});

test('parseImageRefs / splitImage: registries, official images, untagged', () => {
  const dockerfile = 'FROM mcr.microsoft.com/dotnet/sdk:10.0.404 AS build\nFROM --platform=linux/amd64 node:24-alpine\nFROM build AS x\nFROM scratch';
  const imgs = parseImageRefs(dockerfile, 'dockerfile');
  assert.equal(imgs[0].registry, 'mcr.microsoft.com');
  assert.equal(imgs[0].repo, 'dotnet/sdk');
  assert.equal(imgs[0].tag, '10.0.404');
  assert.equal(imgs[1].repo, 'library/node');
  assert.equal(imgs[1].tag, '24-alpine');
  const compose = "    image: postgis/postgis:16-3.6\n    image: dpage/pgadmin4\n    image: 'redis:8.12.0-alpine'";
  const c = parseImageRefs(compose, 'compose');
  assert.deepEqual(c.map((i) => [i.repo, i.tag]), [['postgis/postgis', '16-3.6'], ['dpage/pgadmin4', null], ['library/redis', '8.12.0-alpine']]);
  assert.equal(splitImage('localhost:5000/app:1.2.3').registry, 'localhost:5000');
  assert.equal(splitImage('redis@sha256:abc').digest, 'sha256:abc');
});

test('tagShape only matches tags of the same form', () => {
  const s = tagShape('8.12.0-alpine');
  assert.ok(s.re.test('8.12.1-alpine'));
  assert.ok(!s.re.test('8.12.1-alpine3.23'));
  assert.ok(!s.re.test('8.12.1'));
  assert.equal(s.literal, '-alpine');
  const pg = tagShape('16-3.4');
  assert.ok(pg.re.test('18-3.6'));
  assert.ok(!pg.re.test('18-3.6-alpine'));
  assert.ok(!pg.re.test('18-3.7.0rc3'));
  assert.equal(tagShape('latest'), null);
});

test('pickTargets: newest MATURE on the line; a newer line is reported separately', () => {
  const entries = [e('v4.3.0', 900), e('v4.4.0', 100), e('v4.5.0', 10), e('v7.0.1', 200), e('v8.0.0', 5)];
  const p = pickTargets(numsOf('v4'), entries, COOL);
  assert.equal(p.inLine.label, 'v4.4.0');       // v4.5.0 is fresh: not chosen
  assert.equal(p.inLineNewest.label, 'v4.5.0');
  assert.equal(p.beyond.label, 'v7.0.1');       // v8 is fresh
  assert.equal(p.beyondNewest.label, 'v8.0.0');
});

test('pickTargets: unknown age never counts as mature; nothing newer means null', () => {
  const p = pickTargets([24, 22, 3], [e('24.23.0', null), e('24.22.3', 500)], COOL);
  assert.equal(p.inLine, null);
  assert.equal(p.inLineNewest.label, '24.23.0');
  assert.equal(p.beyond, null);
});

test('pickTargets: lineDepth 2 keeps .NET on its channel', () => {
  const p = pickTargets([10, 0, 14], [e('10.0.15', 500), e('11.0.0', 500)], COOL, 2);
  assert.equal(p.inLine.label, '10.0.15');
  assert.equal(p.beyond.label, '11.0.0');
});

test('pickTargets: PostGIS stays on its PostgreSQL major in line', () => {
  const p = pickTargets(numsOf('16-3.4'), [e('16-3.6', 800), e('16-3.7', 30), e('18-3.6', 800)], COOL);
  assert.equal(p.inLine.label, '16-3.6');
  assert.equal(p.beyond.label, '18-3.6');
});

test('releaseEntry ignores non-version tags', () => {
  assert.equal(releaseEntry('v3.2.2-node20', '2026-01-01T00:00:00Z', NOW), null);
  assert.equal(releaseEntry('latest', '2026-01-01T00:00:00Z', NOW), null);
  assert.equal(releaseEntry('v7.0.1', '2026-11-28T12:00:00Z', NOW).hours, 72);
  assert.ok(cmpNums([4], [4, 0, 0]) === 0);
});

test('replaceToken: whole tokens only, never a prefix of a longer version', () => {
  const yml = 'uses: actions/checkout@v4\nuses: actions/checkout@v4.4.0\nuses: xactions/checkout@v4';
  const r = replaceToken(yml, 'actions/checkout@v4', 'actions/checkout@v7.0.1');
  assert.equal(r.count, 1);
  assert.equal(r.text, 'uses: actions/checkout@v7.0.1\nuses: actions/checkout@v4.4.0\nuses: xactions/checkout@v4');
});
