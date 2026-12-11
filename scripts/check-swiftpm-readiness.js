#!/usr/bin/env node
/**
 * iOS SwiftPM readiness report: which of the mobile app's autolinked native
 * modules could be built with Swift Package Manager instead of CocoaPods, and
 * which dependencies still come from CocoaPods trunk (read-only since
 * 2026-12-02). Informational: it never fails CI.
 *
 * The module list is Expo's own autolinking output (the same commands
 * `expo prebuild` runs), so it includes transitive Expo modules. The verdicts
 * and their sources are documented in scripts/lib/swiftpm.js.
 *
 * USAGE
 *   npm run check-swiftpm                 # table for apps/mobile
 *   npm run check-swiftpm -- --json       # machine-readable
 *   npm run check-swiftpm -- --app=apps/admin
 *
 * Exit codes: 0 report printed (whatever it says); 2 the check could not run.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  RN_AUTOGEN_MARKER, declaresLinkage, podDependencies, classifyModule, trunkDependencies, summarize,
} = require('./lib/swiftpm');

const repoRoot = path.resolve(__dirname, '..');
const SOURCE_DIRS = ['ios', 'apple'];
const IGNORED_DIR_RX = /^(Tests?|__tests__|node_modules|build|\.build)$/;
const NON_SWIFT_RX = /\.(m|mm|c|cpp|cc)$/;

/** Runs expo-modules-autolinking the way @expo/cli does, from the app directory. */
function autolinking(appDir, args) {
  const out = execFileSync(process.execPath, [
    '--no-warnings', '--eval', "require('expo/bin/autolinking')", 'expo-modules-autolinking', ...args,
  ], { cwd: appDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out);
}

function packageRoot(dir) {
  let d = dir;
  while (d && path.dirname(d) !== d) {
    if (fs.existsSync(path.join(d, 'package.json'))) return d;
    d = path.dirname(d);
  }
  return dir;
}

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory()) { if (!IGNORED_DIR_RX.test(e.name)) walk(path.join(dir, e.name), out); }
    else out.push(path.join(dir, e.name));
  }
  return out;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

// Pods React Native generates into the app's build folder at install time, so no
// podspec for them exists under node_modules (react-native/scripts/cocoapods/
// utils.rb REACT_NATIVE_GENERATED_PODS; React-Codegen is the pre-0.75 name).
const RN_GENERATED_PODS = ['ReactCodegen', 'React-Codegen', 'ReactAppDependencyProvider'];

/** A hand-written Package.swift at the root or in ios/ (React Native's two layouts). */
function hasOwnManifest(root) {
  return ['', 'ios'].some((sub) => {
    const text = readText(path.join(root, sub, 'Package.swift'));
    return text != null && !text.includes(RN_AUTOGEN_MARKER);
  });
}

/** Both flavors present as an expanded XCFramework or a tarball (Expo's npm layout). */
function hasArtifacts(root) {
  return ['debug', 'release'].every((flavor) => {
    const dir = path.join(root, 'prebuilds', 'output', flavor, 'xcframeworks');
    try { return fs.readdirSync(dir).some((f) => /\.(xcframework|tar\.gz)$/.test(f)); } catch { return false; }
  });
}

/**
 * specs: the podspec files autolinking actually links for this module. A package
 * can ship others (expo-modules-core's ExpoModulesWorkletsAdapter only links when
 * react-native-worklets is installed), and their dependencies are not the app's.
 */
function moduleFacts(kind, name, version, root, specs) {
  const sourceDir = SOURCE_DIRS.map((d) => path.join(root, d)).find((d) => fs.existsSync(d));
  const files = sourceDir ? walk(sourceDir) : [];
  const texts = specs.map(readText).filter(Boolean);
  const facts = {
    kind, name, version, root,
    hasSources: !!sourceDir,
    pureSwift: !files.some((f) => NON_SWIFT_RX.test(f)),
    hasManifest: hasOwnManifest(root),
    hasArtifacts: hasArtifacts(root),
    hasSpmConfig: fs.existsSync(path.join(root, 'spm.config.json')),
    declaresLinkage: texts.some(declaresLinkage),
    jsiHeaders: fs.existsSync(path.join(root, 'prebuilds', 'output', 'headers')),
    dependencies: texts.flatMap(podDependencies),
    pods: specs.map((f) => path.basename(f, '.podspec')),
  };
  return { ...facts, verdict: classifyModule(facts) };
}

/** Every podspec React Native ships (React-Core, Yoga, third-party-podspecs, …). */
function reactNativePods(rnRoot) {
  return walk(rnRoot).filter((f) => f.endsWith('.podspec')).map((f) => path.basename(f, '.podspec'));
}

/** Gathers the report for one app directory. Throws if autolinking cannot run. */
function collect(appDir = path.join(repoRoot, 'apps', 'mobile')) {
  const expo = autolinking(appDir, ['resolve', '--platform', 'apple', '--json']);
  const rn = autolinking(appDir, ['react-native-config', '--json', '--platform', 'ios']);
  const expoModules = Array.isArray(expo) ? expo : expo.modules || [];

  const rows = [];
  for (const m of expoModules) {
    const pods = m.pods || [];
    if (!pods.length) continue;
    const specs = pods.map((p) => path.join(p.podspecDir, p.podName + '.podspec')).filter((f) => fs.existsSync(f));
    rows.push(moduleFacts('expo', m.packageName, m.packageVersion, packageRoot(pods[0].podspecDir), specs));
  }
  const expoNames = new Set(rows.map((r) => r.name));
  for (const [name, dep] of Object.entries(rn.dependencies || {})) {
    if (expoNames.has(name) || !dep.platforms || !dep.platforms.ios) continue;
    const podspec = dep.platforms.ios.podspecPath;
    const version = (JSON.parse(readText(path.join(dep.root, 'package.json')) || '{}')).version;
    rows.push(moduleFacts('community', name, version, dep.root, podspec && fs.existsSync(podspec) ? [podspec] : []));
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));

  const rnRoot = rn.reactNativePath;
  const rnVersion = rnRoot ? (JSON.parse(readText(path.join(rnRoot, 'package.json')) || '{}')).version : null;
  const reactNative = {
    version: rnVersion,
    ready: !!rnRoot && fs.existsSync(path.join(rnRoot, 'scripts', 'setup-apple-spm.js')),
  };
  const localPods = new Set([
    ...rows.flatMap((r) => r.pods),
    ...expoModules.flatMap((m) => (m.pods || []).map((p) => p.podName)),
    ...(rnRoot ? reactNativePods(rnRoot) : []),
    ...RN_GENERATED_PODS,
  ]);
  const trunk = trunkDependencies(rows, localPods);
  return { app: path.relative(repoRoot, appDir).split(path.sep).join('/') || '.', reactNative, modules: rows, trunk, summary: summarize(rows) };
}

function printReport(r) {
  const s = r.summary;
  console.log(`\n=== iOS SwiftPM readiness — ${r.app} ===\n`);
  console.log(`React Native ${r.reactNative.version || '?'}: ${r.reactNative.ready
    ? 'ready (prebuilt XCFrameworks via setup-apple-spm.js)'
    : 'NOT ready (no setup-apple-spm.js; SwiftPM needs React Native 0.88+)'}`);
  console.log(`${s.ready}/${s.total} autolinked native modules ready` +
    (s.scaffold.length ? `, ${s.scaffold.length} scaffold-only` : '') +
    (s.blocked.length ? `, ${s.blocked.length} blocked` : '') + '.\n');
  const groups = [
    ['✗ Blocked', 'blocked'],
    ['~ Scaffold-only (React Native can generate a Package.swift; preview, not for production)', 'scaffold'],
    ['✓ Ready', 'ready'],
  ];
  for (const [title, status] of groups) {
    const list = r.modules.filter((m) => m.verdict.status === status);
    if (!list.length) continue;
    console.log(title + ':');
    for (const m of list) {
      const what = status === 'ready' ? m.verdict.route : m.verdict.reason;
      console.log(`    ${m.name}${m.version ? ' ' + m.version : ''}${m.kind === 'community' ? ' [community]' : ''} — ${what}`);
    }
    console.log('');
  }
  const always = r.trunk.filter((t) => !t.conditional);
  const guarded = r.trunk.filter((t) => t.conditional);
  if (r.trunk.length) {
    console.log('CocoaPods trunk dependencies (no new releases there since 2026-12-02):');
    for (const t of always) console.log(`    ${t.name} — used by ${t.usedBy.join(', ')}`);
    if (guarded.length) {
      console.log(`    Only inside a podspec if/unless (a build flag or fallback): ${guarded.map((t) => t.name).join(', ')}`);
    }
    console.log('');
  }
  console.log('An approximation of Expo\'s SwiftPM plugin and React Native\'s autolinker (see');
  console.log('scripts/lib/swiftpm.js). The authoritative check is an EAS iOS build (no Mac');
  console.log('needed) with SwiftPM on: the default from SDK 59 (ios.useCocoaPods: true opts out).\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const appArg = (args.find((a) => a.startsWith('--app=')) || '').slice('--app='.length);
  const appDir = path.resolve(repoRoot, appArg || 'apps/mobile');
  try {
    const report = collect(appDir);
    if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
  } catch (err) {
    console.error('check-swiftpm-readiness: could not run Expo autolinking in ' + appDir + ': ' + (err.stderr || err.message || err));
    process.exitCode = 2;
  }
}

module.exports = { collect };
