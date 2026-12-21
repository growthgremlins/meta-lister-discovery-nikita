import { readFileSync } from 'node:fs';
import { makeRelease, parseReleaseArgs, releaseReport, verifyRelease } from './make-release.js';
import { pilotAccountsCheck } from './pilot-accounts-check.js';

/**
 * `npm run release [-- --with-test-fixtures] [-- --allow-dirty] [-- --out <folder>] [-- --headed]
 * [-- --extension <built bridge dir> --extension-sha256 <sha> [-- --extension-build store-ui]] [-- --pilot-account <acc id> | -- --pilot-accounts <id,id[,id]>]`
 * builds the worker tarball, the cloud bundle and RELEASE.json (dev PC only). The last three add RELEASE.json's headed,
 * extension and pilot blocks (docs/ops/HEADED_WORKER.md); without them RELEASE.json keeps its old format.
 * `--extension-build store-ui` (D35) takes the built Market Lister Store 1.3.0 tree instead of the bridge and ships its
 * keyed copy (the bridge's extension id); without it the bridge path is unchanged.
 * `node --import tsx ops/release/cli.ts verify-release <name>.RELEASE.json` checks both artifacts' sha256, that the
 * cloud bundle is the commit RELEASE.json names and that every block matches the worker tarball's files. It only
 * reads. Exit 0 verified, 1 not verified, 2 usage.
 * `node --import tsx ops/release/cli.ts pilot-accounts-check <worker drop-in or RELEASE.json> <cloud pilot lines>`
 * (pil-4b) compares the worker's and the cloud's pilot accounts. It reads only the two pilot settings of each file and
 * prints only account ids. Exit 0 MATCH, 1 MISMATCH, 2 usage or unreadable file.
 */
const argv = process.argv.slice(2);
if (argv[0] === 'verify-release') {
  const manifest = argv[1];
  if (manifest === undefined || argv.length !== 2) {
    console.error('usage: cli.ts verify-release <name>.RELEASE.json');
    process.exit(2);
  }
  const result = await verifyRelease(manifest);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}
if (argv[0] === 'pilot-accounts-check') {
  if (argv.length !== 3) {
    console.error('usage: cli.ts pilot-accounts-check <worker drop-in or RELEASE.json> <cloud pilot lines>');
    process.exit(2);
  }
  let texts: [string, string];
  try {
    texts = [readFileSync(argv[1]!, 'utf8'), readFileSync(argv[2]!, 'utf8')];
  } catch {
    console.error('pilot-accounts-check: cannot read one of the two files');
    process.exit(2);
  }
  const result = pilotAccountsCheck(...texts);
  for (const line of result.lines) console.log(line);
  process.exit(result.ok ? 0 : 1);
}
const root = process.cwd();
for (const line of releaseReport(await makeRelease({ root, ...parseReleaseArgs(argv, root) }))) console.log(line);
