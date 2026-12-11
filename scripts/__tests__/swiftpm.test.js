'use strict';
// Run: npm run test:scripts  (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  codeView, podspecLines, declaresLinkage, podDependencies, classifyModule, trunkDependencies, summarize,
} = require('../lib/swiftpm');

const base = {
  kind: 'expo', name: 'expo-x', hasSources: true, pureSwift: false, hasManifest: false,
  hasArtifacts: false, hasSpmConfig: false, declaresLinkage: false, jsiHeaders: false,
};
const verdict = (over) => classifyModule({ ...base, ...over });

test('codeView blanks string contents so a quoted # or end is not code', () => {
  assert.equal(codeView(`s.name = "a#b end"`), `s.name = "       "`);
  assert.equal(codeView(`x = 'it\\'s' # c`), `x = '     ' # c`, 'an escaped quote does not close the string');
});

test('podspecLines: comments stripped, if/unless and modifiers mark lines conditional, test_spec skipped', () => {
  const spec = [
    "Pod::Spec.new do |s|",
    "  s.dependency 'Always' # comment 'Ignored'",
    "  if podfile_properties['x'] == 'true'",
    "    s.dependency 'InIf'",
    "  else",
    "    s.dependency 'InElse'",
    "  end",
    "  s.dependency 'Modifier' if enabled?",
    "  s.subspec 'Core' do |core|",
    "    unless spm_enabled?",
    "      core.dependency 'Stripe/Core', '1.0'",
    "    end",
    "    core.dependency 'React-Core'",
    "  end",
    "  s.test_spec 'Tests' do |t|",
    "    t.dependency 'OnlyInTests'",
    "    t.frameworks = 'XCTest'",
    "  end",
    "  s.dependency 'After'",
    "end",
  ].join('\n');
  assert.deepEqual(podDependencies(spec), [
    { name: 'Always', conditional: false },
    { name: 'InIf', conditional: true },
    { name: 'InElse', conditional: true },
    { name: 'Modifier', conditional: true },
    { name: 'Stripe', conditional: true },
    { name: 'React-Core', conditional: false },
    { name: 'After', conditional: false },
  ]);
  assert.equal(declaresLinkage(spec), false, 'a test_spec framework is the test host\'s, not the module\'s');
  assert.ok(podspecLines(spec).every((l) => !l.text.includes('#')));
});

test('declaresLinkage matches frameworks / weak_frameworks / libraries, ios. prefix too', () => {
  assert.equal(declaresLinkage("  s.frameworks = 'UIKit'"), true);
  assert.equal(declaresLinkage("  s.ios.weak_frameworks = 'X'"), true);
  assert.equal(declaresLinkage("  s.libraries = 'sqlite3'"), true);
  assert.equal(declaresLinkage("  # s.frameworks = 'UIKit'"), false);
  assert.equal(declaresLinkage("  s.source_files = 'frameworks/**'"), false);
});

test('classifyModule, Expo modules: artifact, then manifest, then pure Swift, else blocked', () => {
  assert.equal(verdict({ hasArtifacts: true, hasManifest: true }).route, 'precompiled');
  assert.equal(verdict({ hasManifest: true }).route, 'own Package.swift');
  assert.equal(verdict({ pureSwift: true }).route, 'generated package');
  assert.equal(verdict({ pureSwift: true, declaresLinkage: true }).status, 'blocked');
  assert.match(verdict({ hasSpmConfig: true }).reason, /ships no artifact/);
  assert.match(verdict({}).reason, /mixed Swift\/Objective-C with no Package.swift/);
  assert.match(verdict({ hasSources: false }).reason, /no ios\/ or apple\//);
  assert.equal(verdict({ name: 'expo-modules-jsi', jsiHeaders: true }).route, 'built by the app build phase');
  assert.equal(verdict({ name: 'expo-modules-jsi', hasArtifacts: true }).status, 'blocked', 'JSI is never linked precompiled');
});

test('classifyModule, community modules: manifest, else scaffold if pure Swift, else blocked', () => {
  const c = (over) => classifyModule({ ...base, kind: 'community', ...over });
  assert.equal(c({ hasManifest: true }).status, 'ready');
  assert.equal(c({ pureSwift: true }).status, 'scaffold');
  assert.equal(c({ hasArtifacts: true }).status, 'blocked', 'Expo artifacts are not a route for community modules');
  assert.match(c({}).reason, /cannot be scaffolded/);
});

test('trunkDependencies: local pods dropped, conditional only when every use is guarded', () => {
  const modules = [
    { name: 'a', dependencies: [{ name: 'Reach', conditional: false }, { name: 'React-Core', conditional: false }] },
    { name: 'b', dependencies: [{ name: 'Reach', conditional: true }, { name: 'Flag', conditional: true }] },
  ];
  assert.deepEqual(trunkDependencies(modules, ['React-Core']), [
    { name: 'Flag', conditional: true, usedBy: ['b'] },
    { name: 'Reach', conditional: false, usedBy: ['a', 'b'] },
  ]);
});

test('summarize: counts and the one-line summary', () => {
  const row = (name, status) => ({ name, verdict: { status } });
  const s = summarize([row('a', 'ready'), row('b', 'blocked'), row('c', 'scaffold'), row('d', 'ready')]);
  assert.equal(s.ready, 2);
  assert.equal(s.total, 4);
  assert.equal(s.line, 'iOS SwiftPM readiness: 2/4 native modules ready; 1 scaffold-only; blocked: b.');
  assert.equal(summarize([row('a', 'ready')]).line, 'iOS SwiftPM readiness: 1/1 native modules ready.');
});
