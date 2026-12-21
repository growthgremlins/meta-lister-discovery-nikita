import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs, runDryRun, type DryRunOptions, type DryRunTestOnly } from '../scripts/dev/inventory-live-dryrun.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { listingPath, PHOTO_HOST, SimClock, startDealerWeb, testPageFetcherOptions, type DealerWeb } from './helpers/inventory-box.js';

/*
 * scripts/dev/inventory-live-dryrun.ts, the operator's one-off dry run against a real dealership website, checked here
 * WITHOUT any real site: its main function runs against the synthetic Dealer.com-style site of the box e2e
 * (test/helpers/inventory-box.ts) on loopback. The loopback allowances, the headless browser and the clock without
 * waits come in through the script's test-only option, which the command line cannot reach; the command line's own
 * rules (authorization flag, public https site only) are checked as they are.
 */

const CONFIG = 'docs/ops/inventory-configs/dealer-com.json';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(): Promise<{ web: DealerWeb; outDir: string; lines: string[]; options: DryRunOptions; testOnly: DryRunTestOnly }> {
  const web = await startDealerWeb({ refuseHeadless: false });
  cleanups.push(() => web.close());
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'meta-lister-dryrun-test-'));
  cleanups.push(() => rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const lines: string[] = [];
  return {
    web,
    outDir,
    lines,
    options: { site: `${web.site.origin}/`, configFile: CONFIG, photoHosts: [PHOTO_HOST], photoBudget: 40, secondRun: false, outDir },
    testOnly: {
      cloudFetcher: { allowLoopbackForTests: LOOPBACK_FOR_TESTS },
      pageFetcher: testPageFetcherOptions(true),
      allowTestHosts: true,
      clock: new SimClock(),
      progressEveryMs: 250,
      print: (line) => void lines.push(line),
    },
  };
}

describe('inventory live dry run: the command line', () => {
  const base = ['--site', 'https://www.example.com', '--config', CONFIG];

  it('refuses to start without the authorization flag, and reads every argument', () => {
    expect(() => parseArgs(base)).toThrow(/--i-am-authorized-to-read-this-site/);
    expect(() => parseArgs(['--config', CONFIG, '--i-am-authorized-to-read-this-site'])).toThrow('--site is required');
    expect(() => parseArgs([...base, '--i-am-authorized-to-read-this-site', '--allow-loopback'])).toThrow('unknown argument --allow-loopback');
    expect(() => parseArgs([...base, '--i-am-authorized-to-read-this-site', '--photo-budget', 'many'])).toThrow('--photo-budget needs a whole number');
    const parsed = parseArgs(
      [...base, '--i-am-authorized-to-read-this-site', '--photo-host', 'pictures.dealer.com', '--photo-host', 'images.example.com', '--photo-budget', '25', '--max-pages', '3', '--second-run'],
      new Date('2026-12-02T10:11:12.000Z'),
    );
    expect(parsed).toEqual({
      site: 'https://www.example.com',
      configFile: CONFIG,
      photoHosts: ['pictures.dealer.com', 'images.example.com'],
      photoBudget: 25,
      maxPages: 3,
      secondRun: true,
      outDir: path.join('00_COMMAND_CENTER', 'evidence', '2026-12-02-inventory-live-dryrun-10-11-12'),
    });
    expect(parseArgs([...base, '--i-am-authorized-to-read-this-site'])).toMatchObject({ photoBudget: 40, secondRun: false, photoHosts: [] });
  });

  it('without the test-only option, a loopback, private or plain-http site is refused before anything is started', async () => {
    const options: DryRunOptions = { site: 'https://127.0.0.1/', configFile: CONFIG, photoHosts: [], photoBudget: 40, secondRun: false, outDir: path.join(os.tmpdir(), 'never-written-dryrun') };
    await expect(runDryRun(options)).rejects.toThrow(/loopback/);
    await expect(runDryRun({ ...options, site: 'https://192.168.1.20/' })).rejects.toThrow(/private-network/);
    await expect(runDryRun({ ...options, site: 'https://localhost/' })).rejects.toThrow(/local or private-network name/);
    await expect(runDryRun({ ...options, site: 'http://www.example.com/' })).rejects.toThrow(/https/);
    await expect(runDryRun({ ...options, site: 'https://www.example.com/inventory' })).rejects.toThrow(/without a path/);
    expect(existsSync(options.outDir)).toBe(false);
  });
});

describe('inventory live dry run: against the loopback fixture site', () => {
  it('runs the preview, one sync, the planner and a second sync, and writes the numbers', async () => {
    const f = await fixture();
    const summary = await runDryRun({ ...f.options, secondRun: true }, f.testOnly);

    expect(summary.stoppedBecause).toBeNull();
    // The commit of the checkout the script runs in. A `git archive` copy of the code has none (issue #24): 'unknown'.
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
    if (head.status === 0) {
      expect(summary.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(summary.commit).toBe(head.stdout.trim());
    } else {
      expect(summary.commit).toBe('unknown');
    }
    expect(summary.rules).toEqual({ photoHosts: [PHOTO_HOST], photoFetchesPerRun: 40, minDelayMs: 2000, maxPages: null });
    expect(summary.preview).toMatchObject({ result: 'SUPPORTED', code: null, sampleVehicles: 60, wouldImport: 58, candidates: 2 });
    expect(summary.firstRun).toMatchObject({ state: 'SUCCEEDED', complete: true, errorCode: null, agentRequests: { document: 4, image: 40 } });
    expect(summary.firstRun!.counts).toMatchObject({ records: 60, created: 58, candidates: 2, pagesFetched: 3, photosDeferred: 47 });
    // 46 used vehicles with a mileage, 12 new ones without; the first 11 got their photos within the budget of 40.
    expect(summary.database).toMatchObject({
      vehicles: 58,
      byCondition: { USED: 46, NEW: 12 },
      withPrice: 58,
      withMileage: 46,
      withPhoto: 11,
      photosStored: 40,
      duplicateVins: [],
      // The fixture site is plain http; only https vehicle pages are stored.
      withSourceUrl: 0,
    });
    expect(summary.database!.candidates['MISSING_PRICE']).toMatchObject({ count: 1 });
    expect(summary.database!.candidates['MISSING_MILEAGE']).toMatchObject({ count: 1 });
    expect(summary.database!.candidates['MISSING_PRICE']!.examples[0]!.reason).toContain('MISSING_PRICE');
    // The planner: nine used vehicles with photos are queued; the rest wait for photos or (new ones) for a mileage.
    expect(summary.planner).toEqual({ byState: { QUEUED: 9, HELD: 49 }, holdCodes: { NO_ACTIVE_PHOTO: 47, MILEAGE_MISSING: 12 } });
    // The second run of the unchanged site: nothing created, only the deferred photos of 20 more vehicles.
    expect(summary.secondRun).toMatchObject({ state: 'SUCCEEDED', agentRequests: { document: 3, image: 40 } });
    expect(summary.secondRun!.counts).toMatchObject({ created: 0, updated: 20 });
    // Run 1's fourth document is the photo host's robots.txt (404: no rules); nothing failed on the way.
    expect(summary.agent.failures).toEqual({});
    expect(summary.agent.requests.image).toBe(80);
    expect(summary.agent.statuses['404']).toBe(2);
    expect(summary.agent.bytes).toBeGreaterThan(50_000);
    expect(summary.memory.nodePeakRssMib).toBeGreaterThan(50);

    // The files: the summary as returned, and one line per vehicle. No page body, no photo.
    expect(JSON.parse(readFileSync(path.join(f.outDir, 'summary.json'), 'utf8'))).toEqual(JSON.parse(JSON.stringify(summary)));
    const csv = readFileSync(path.join(f.outDir, 'vehicles.csv'), 'utf8').trimEnd().split('\n');
    expect(csv[0]).toBe('vin,stock,year,make,model,trim,condition,price_cents,mileage,photos,source_url');
    expect(csv).toHaveLength(59);
    const first = f.web.lot[0]!;
    expect(csv[1]).toBe(`${first.vin},${first.stock},${first.year},${first.make},${first.model},${first.trim},USED,${(first.price as number) * 100},${first.mileage},20,`);
    expect(f.lines.join('\n')).toContain('[1] Test this website');
    expect(f.lines.join('\n')).toContain('run 1: SUCCEEDED');
    expect(f.lines.join('\n')).toContain('duplicate VINs: none');
    // Everything the site saw came from a browser, robots.txt first.
    expect(f.web.site.requests[0]!.path).toBe('/robots.txt');
    expect([...f.web.site.requests, ...f.web.photos.requests].filter((r) => r.answered.startsWith('refused'))).toEqual([]);
  }, 180_000);

  it('--max-pages caps a short trial', async () => {
    const f = await fixture();
    const summary = await runDryRun({ ...f.options, maxPages: 1, photoBudget: 1 }, f.testOnly);
    expect(summary.rules.maxPages).toBe(1);
    expect(summary.firstRun, JSON.stringify(summary.firstRun)).toMatchObject({ complete: false });
    expect(summary.firstRun!.counts).toMatchObject({ records: 24, pagesFetched: 1, markedMissing: 0, markedGone: 0 });
    expect(summary.secondRun).toBeNull();
    expect(f.web.site.requests.filter((r) => r.path === listingPath(24))).toEqual([]);
  }, 180_000);

  it('stops at the first refusal by the site: the code is reported, no run is started, nothing is retried', async () => {
    const f = await fixture();
    f.web.site.fault((p) => p.startsWith('/all-inventory/'), 'challenge');
    const summary = await runDryRun({ ...f.options, secondRun: true }, f.testOnly);
    expect(summary.stoppedBecause).toMatch(/refused: CHALLENGE_PAGE/);
    expect(summary.preview).toMatchObject({ result: 'BLOCKED', code: 'CHALLENGE_PAGE' });
    expect(summary.firstRun).toBeNull();
    expect(summary.secondRun).toBeNull();
    expect(summary.database).toBeNull();
    expect(f.web.site.requests.filter((r) => r.answered === 'challenge')).toHaveLength(1);
    expect(f.web.photos.requests).toEqual([]);
    expect(existsSync(path.join(f.outDir, 'summary.json'))).toBe(true);
    expect(existsSync(path.join(f.outDir, 'vehicles.csv'))).toBe(false);
    expect(f.lines.join('\n')).toContain('STOPPED');

    // A refusal in the middle of the run (the test passed, then the site turns the browser away): stops after run 1.
    const g = await fixture();
    let listings = 0;
    g.web.site.fault((p) => p.startsWith('/all-inventory/') && ++listings > 4, 'denied');
    const second = await runDryRun({ ...g.options, secondRun: true }, g.testOnly);
    expect(second.preview).toMatchObject({ result: 'SUPPORTED' });
    expect(second.firstRun, JSON.stringify(second.firstRun)).toMatchObject({ state: 'PARTIAL', errorCode: 'ACCESS_DENIED' });
    expect(second.stoppedBecause).toMatch(/refused during the run: ACCESS_DENIED/);
    expect(second.secondRun).toBeNull();
    expect(g.web.site.requests.filter((r) => r.answered === 'denied')).toHaveLength(1);
  }, 180_000);
});
