// npm run audit: fails on any high or critical advisory in production dependencies, except those
// listed below. Each allowance says why and when it goes; review the list at every Expo SDK upgrade.
import { execSync } from 'node:child_process';

/**
 * Installed paths whose advisories are accepted for now. Only fixable by a major Expo SDK upgrade
 * (the advisories name expo@51 / expo-router@58 as the "fix", which are downgrades). Build tooling
 * and the app's router: none of it runs on the API server.
 */
const ALLOWED = [
  'node_modules/expo/', // expo itself (flagged via @expo/*), @expo/cli and its own zod copy: the dev and build CLI
  'node_modules/@expo/',
  // GHSA-rwwr-mcmf-whxp (plist recursion in its binary parser, fixed in 5.0.1): reached through
  // @expo/config-plugins > xcode > simple-plist, which require() plist 3; 5.x is ESM-only. Runs only at
  // iOS prebuild, on the app's own plist files. expo-sharing and expo-splash-screen are flagged for their
  // config plugins. Goes when Expo moves xcode/simple-plist onto plist 5.0.1+.
  'node_modules/plist',
  'node_modules/simple-plist',
  'node_modules/xcode',
  'node_modules/expo-sharing',
  'node_modules/expo-splash-screen',
  'node_modules/expo-router',
  'node_modules/query-string', // via expo-router
  'node_modules/decode-uri-component', // via query-string
  // GHSA-2756-j7rr-9464 (unzipper Zip Slip, fixed in 0.12.4): exceljs 4.4.0, the latest, still pins
  // unzipper ^0.10. The bug is in extracting to disk; exceljs only stream-parses (unzip.Parse) in its
  // streaming reader, which we don't use. Goes when exceljs moves to unzipper 0.12.4+.
  'node_modules/exceljs',
  'node_modules/unzipper',
  // domutils <=4.0.2 (GHSA-42h4-gpjh-8xhf and others: CPU or stack use on deeply nested documents):
  // react-native-svg 15, the latest, still requires css-select ^5 > domutils ^3; the fixed domutils 4.1 and
  // css-select 7 are ESM-only. It parses only the app's own SVG strings, on the device, never on the
  // server. Goes when react-native-svg moves to css-select 7+.
  'node_modules/css-select',
  'node_modules/domutils',
];

let report;
try {
  // Through the shell, so Windows finds npm.cmd.
  report = execSync('npm audit --omit=dev --json', { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
} catch (err) {
  // npm audit exits non-zero when it finds anything; the JSON is still on stdout.
  report = err.stdout;
}
const { vulnerabilities = {} } = JSON.parse(report);
const serious = Object.entries(vulnerabilities).filter(([, v]) => v.severity === 'high' || v.severity === 'critical');
const blocking = serious.filter(([, v]) => !(v.nodes ?? []).every((n) => ALLOWED.some((a) => n === a.replace(/\/$/, '') || n.startsWith(a))));

for (const [name, v] of serious) console.log(`${blocking.some(([n]) => n === name) ? 'BLOCKS ' : 'allowed'}  ${v.severity.padEnd(8)} ${name}  (${(v.nodes ?? []).join(', ')})`);
if (blocking.length) {
  console.error(`\n${blocking.length} high or critical advisories in production dependencies. Fix them (npm audit fix), or, if only a major upgrade fixes one that never runs on the server, add it to tools/audit.mjs with the reason.`);
  process.exit(1);
}
console.log(`\nNo blocking advisories (${serious.length} allowed).`);
