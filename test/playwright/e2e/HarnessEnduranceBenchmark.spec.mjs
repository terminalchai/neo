import {test, expect}       from '../fixtures.mjs';
import {median, percentile} from '../../../ai/scripts/benchmark/helpers/stats.mjs';

/**
 * @summary Harness Endurance Benchmark runner — Subject A (Neo) vs Subject B (main-thread comparator).
 *
 * Drives each subject under the SAME deterministic LoadProfile stream and measures main-thread health.
 * The thesis under test: Neo's worker topology keeps the main thread responsive as session age grows,
 * because reconciliation / parse / diff run off-thread. Falsifier honesty: this is a measurement
 * harness, not a claim — the verdict is the cross-subject delta under a CALIBRATED load (the current
 * MVP load is deliberately light, so a small/zero delta here is expected, not a refutation), and a
 * null result publishes with equal prominence.
 *
 * Grounded selectors: `.neo-markdown-vdom` is the Neo component's `baseCls`; the Neo app name +
 * "Start load" button + the comparator's `globalThis.__enduranceComparator` are authored in
 * `ai/examples/harnessEndurance/`.
 *
 * Metric credibility: main-thread responsiveness = event-loop lag (a fixed-interval timer's lateness
 * beyond schedule, each tick re-anchored). NOT rAF inter-frame gaps (free-run without vsync in
 * headless Chromium). Low lag = the GOOD case → logged as the finding, never asserted to a threshold.
 */

/**
 * Sample main-thread event-loop lag + heap over a window, in-browser, while a load streams.
 * @param {import('@playwright/test').Page} page
 * @param {Object} [opts]
 * @param {Number} [opts.windowMs=10000]
 * @param {Number} [opts.intervalMs=16]
 * @returns {Promise<{lags:Number[], heapStartBytes:Number|null, heapEndBytes:Number|null}>}
 */
function sampleEventLoopLag(page, {windowMs = 10000, intervalMs = 16} = {}) {
    return page.evaluate(({ms, interval}) => new Promise(resolve => {
        const
            lags  = [],
            t0    = performance.now(),
            heap0 = performance.memory?.usedJSHeapSize ?? null;
        let scheduledAt;

        const tick = () => {
            const now = performance.now();
            lags.push(Math.max(0, now - scheduledAt - interval));   // THIS tick's beyond-interval lag

            if (now - t0 < ms) {
                scheduledAt = performance.now();
                setTimeout(tick, interval)
            } else {
                resolve({lags, heapStartBytes: heap0, heapEndBytes: performance.memory?.usedJSHeapSize ?? null})
            }
        };

        scheduledAt = performance.now();
        setTimeout(tick, interval)
    }), {ms: windowMs, interval: intervalMs});
}

/**
 * Drives Subject A (Neo) with a swept LoadProfile cfg over the Neural Link.
 * `startLoad` kicks off a self-scheduling append loop and returns immediately, so the `callMethod` RPC
 * resolves fast — we await it to confirm the run was kicked, then sample main-thread lag while the
 * stream plays in the App Worker. Passing the cfg over the Neural Link (vs clicking the default-cfg
 * button) is what makes the load SWEEPABLE and symmetric with the comparator — both build the SAME
 * `LoadProfile`. (A blocking startLoad would never resolve the RPC → client timeout → retry → transcript
 * reset — the failure mode the self-scheduling MainContainer.startLoad exists to avoid.)
 * @param {import('@playwright/test').Page} page
 * @param {Object} neuralLink the connected fixture
 * @param {Object} cfg forwarded to LoadProfile (seed, appendCadenceMs, durationMs, token sizes)
 * @returns {Promise<Object>} the connected NL app wrapper
 */
async function driveNeoSubjectLoad(page, neuralLink, cfg) {
    await page.goto('/ai/examples/harnessEndurance/neo/index.html');
    const app  = await neuralLink.connectToApp('Neo.examples.harnessEndurance.neo');
    const [mc] = await app.findInstances({className: 'Neo.examples.harnessEndurance.neo.MainContainer'}, ['id']);
    if (!mc?.id) {
        throw new Error('[endurance] Neo MainContainer instance not found over the Neural Link — cannot drive the load');
    }
    await app.callMethod(mc.id, 'startLoad', [cfg]); // resolves immediately (startLoad is fire-and-forget)
    return app;
}

/**
 * Drives Subject B (the main-thread comparator) with the SAME swept LoadProfile cfg.
 * @param {import('@playwright/test').Page} page
 * @param {Object} cfg forwarded to LoadProfile (must match the Neo subject's cfg for apples-to-apples)
 */
async function driveComparatorLoad(page, cfg) {
    await page.goto('/ai/examples/harnessEndurance/comparator/index.html');
    await page.waitForFunction(() => globalThis.__enduranceComparator?.start);
    await page.evaluate(c => { globalThis.__enduranceComparator.start(c) }, cfg);
}

test.describe('Harness Endurance Benchmark', () => {
    test.setTimeout(120000);

    test('Subject A (Neo) mounts, drives the LoadProfile stream, and renders the transcript', async ({page, neuralLink}) => {
        await page.goto('/ai/examples/harnessEndurance/neo/index.html');

        const app = await neuralLink.connectToApp('Neo.examples.harnessEndurance.neo');
        expect(app).toBeTruthy();

        const startButton = page.getByRole('button', {name: 'Start load'});
        await expect(startButton).toBeVisible({timeout: 30000});
        await startButton.click();

        const transcript = page.locator('.neo-markdown-vdom').first();
        await expect.poll(async () => (await transcript.innerText()).length, {
            message: 'transcript should accumulate streamed markdown under the load',
            timeout: 20000
        }).toBeGreaterThan(0);
    });

    test('Subject A (Neo) — event-loop lag + heap under the streamed load', async ({page, neuralLink}) => {
        await page.goto('/ai/examples/harnessEndurance/neo/index.html');
        await neuralLink.connectToApp('Neo.examples.harnessEndurance.neo');
        await page.getByRole('button', {name: 'Start load'}).click();

        const {lags, heapStartBytes, heapEndBytes} = await sampleEventLoopLag(page, {windowMs: 10000});

        console.log(`[endurance:neo] samples=${lags.length} median-lag=${median(lags).toFixed(2)}ms p95-lag=${percentile(lags, 0.95).toFixed(2)}ms`);
        if (heapStartBytes != null) {
            console.log(`[endurance:neo] heap ${(heapStartBytes / 1048576).toFixed(1)}MB → ${(heapEndBytes / 1048576).toFixed(1)}MB`);
        }

        expect(lags.length).toBeGreaterThan(100);
        expect(Number.isFinite(median(lags))).toBe(true);
    });

    test('Subject B (main-thread comparator) — event-loop lag under the same load', async ({page}) => {
        await page.goto('/ai/examples/harnessEndurance/comparator/index.html');
        await page.waitForFunction(() => globalThis.__enduranceComparator?.start);
        await page.evaluate(() => { globalThis.__enduranceComparator.start() });   // fire-and-forget (8h default loop; we sample a window)

        const {lags} = await sampleEventLoopLag(page, {windowMs: 10000});

        console.log(`[endurance:comparator] samples=${lags.length} median-lag=${median(lags).toFixed(2)}ms p95-lag=${percentile(lags, 0.95).toFixed(2)}ms`);

        expect(lags.length).toBeGreaterThan(100);
        expect(Number.isFinite(median(lags))).toBe(true);
    });

    test('cross-subject delta — Neo vs main-thread comparator (same load, same sampler)', async ({page, neuralLink}) => {
        await page.goto('/ai/examples/harnessEndurance/neo/index.html');
        await neuralLink.connectToApp('Neo.examples.harnessEndurance.neo');
        await page.getByRole('button', {name: 'Start load'}).click();
        const neo = await sampleEventLoopLag(page, {windowMs: 8000});

        await page.goto('/ai/examples/harnessEndurance/comparator/index.html');
        await page.waitForFunction(() => globalThis.__enduranceComparator?.start);
        await page.evaluate(() => { globalThis.__enduranceComparator.start() });   // fire-and-forget (8h default loop; we sample a window)
        const comparator = await sampleEventLoopLag(page, {windowMs: 8000});

        const neoMed = median(neo.lags), cmpMed = median(comparator.lags);
        console.log(`[endurance:delta] Neo median-lag=${neoMed.toFixed(2)}ms | comparator median-lag=${cmpMed.toFixed(2)}ms | delta=${(cmpMed - neoMed).toFixed(2)}ms (positive = comparator laggier)`);

        // Both produced real series; the verdict (delta significance) awaits a calibrated heavier load.
        expect(neo.lags.length).toBeGreaterThan(50);
        expect(comparator.lags.length).toBeGreaterThan(50);
    });

    /**
     * Calibration (AC4): event-loop-lag vs transcript SIZE — the session-age axis.
     *
     * The thesis under test is session-AGE: as the streamed transcript grows large, does the main
     * thread stay responsive? Neo parses/diffs OFF-thread (the App Worker), so its main thread only
     * applies bounded deltas; the comparator parses the open region + renders ON the main thread. We
     * drive BOTH subjects under the SAME heavier `LoadProfile` (bigger chunks + fast cadence → a large
     * transcript in seconds), then sample event-loop lag in windows at INCREASING transcript size and
     * record lag-vs-size + heap per subject.
     *
     * Verdict = the lag-vs-size SLOPE: thesis-supported if Neo stays flat while the comparator's main
     * thread rises with size; an HONEST NULL (both flat — the comparator's blank-line memoization holds
     * at this load) is published with equal prominence, NOT spun as a refutation. Nothing is asserted
     * to a lag threshold (a low lag is the GOOD case). Why this axis and not append-cadence: a prior
     * cadence-sweep from an empty transcript sat at the sampler's ~2ms noise floor — the MVP 1-4 token
     * load was too light AND a short-from-empty window never builds a big transcript, so it measured
     * the wrong variable. Size, under a heavier per-tick load, is the axis the thesis actually claims.
     *
     * FIXME (verdict NOT valid yet, but the diagnosis is now CONFIRMED via the NL probe below):
     * the transcript `value` reached 165,608 chars while the rendered `.neo-markdown-vdom` DOM held
     * only 3,446 — a ~48x gap. So the load DOES stream worker-side (value ~165k, comparable to the
     * comparator's ~153k), but the Neo render pipeline BACKPRESSURES: the App Worker accumulates the
     * full value while the rendered DOM lags far behind. Two consequences:
     *   (1) the Neo size x-axis must be the `value` length (via the Neural Link), NOT rendered textContent;
     *   (2) the result is NUANCED, not a clean Neo-win — at this load BOTH main threads stay flat (~1ms)
     *       via different mechanisms: the comparator's cheap incremental render keeps its DOM current AND
     *       responsive, while Neo's render coalesces under backpressure (DOM lags) which keeps its main
     *       thread responsive. So the worker-topology lag-advantage is NOT differentiated here — an honest
     *       null on raw lag.
     * Next pass: (a) switch the Neo size axis to the NL `value` length; (b) add a heavier per-tick load to
     * find where the comparator's MAIN-thread render saturates (the point Neo's off-thread parse should
     * finally win on lag); (c) write the honest verdict — the render-currency-vs-main-thread-protection
     * tradeoff, null published at equal prominence. `.fixme` until (a)-(c) land — a verdict computed on
     * the wrong (rendered, lagging) Neo axis is invalid, and a passing-but-invalid measurement is worse
     * than a skipped one for a falsifier.
     */
    test.fixme('calibration — event-loop-lag vs transcript size (Neo vs main-thread comparator)', async ({page, neuralLink}) => {
        test.setTimeout(180000);

        const
            // Heavier-than-MVP load: ~50 appends/s × ~15 tokens → a large transcript in seconds AND
            // non-trivial per-tick parse/render work (the MVP 1-4 token load could not differentiate).
            cfg      = {seed: 42, appendCadenceMs: 20, minTokensPerAppend: 10, maxTokensPerAppend: 20, durationMs: 55000},
            sampleMs = 3000,
            preGaps  = [0, 10000, 16000];   // wait before each sample → small / medium / large transcript

        // Rendered transcript size (chars) = the session-age x-axis; works for both subjects via their selector.
        const sizeOf = selector => page.evaluate(sel => (document.querySelector(sel)?.textContent || '').length, selector);

        async function sweep(label, selector, drive) {
            await drive();
            // VALIDITY GATE: never trust lag numbers unless the load actually streamed into the DOM.
            // (The prior run recorded numbers for a subject whose load never started — invalid.)
            await expect.poll(() => sizeOf(selector), {
                message: `${label}: transcript must accumulate before sampling (proves the load was actually driven)`,
                timeout: 20000
            }).toBeGreaterThan(1000);

            const rows = [];
            for (const gapMs of preGaps) {
                if (gapMs > 0) await page.waitForTimeout(gapMs);
                const sizeChars            = await sizeOf(selector);
                const {lags, heapEndBytes} = await sampleEventLoopLag(page, {windowMs: sampleMs});
                const row = {
                    sizeChars,
                    medMs : +median(lags).toFixed(2),
                    p95Ms : +percentile(lags, 0.95).toFixed(2),
                    heapMB: heapEndBytes != null ? +(heapEndBytes / 1048576).toFixed(1) : null
                };
                rows.push(row);
                console.log(`[endurance:age] ${label} size=${row.sizeChars} med=${row.medMs}ms p95=${row.p95Ms}ms heap=${row.heapMB}MB`);
            }
            return rows;
        }

        const neoRows = await sweep('neo',        '.neo-markdown-vdom',    () => driveNeoSubjectLoad(page, neuralLink, cfg));

        // DIAGNOSTIC (still on the Neo page, before driving the comparator): is the rendered textContent
        // lagging the transcript VALUE? Fetch the markdown component's `value` length over the Neural Link.
        // value >> rendered ⇒ the App-Worker render backpressures (rendered DOM lags the streamed value)
        // → use `value` as the true Neo size axis. value ≈ rendered ⇒ the load is not streaming worker-side.
        const neoApp      = await neuralLink.connectToApp('Neo.examples.harnessEndurance.neo');
        const [tc]        = await neoApp.findInstances({className: 'Neo.component.markdown.Component'}, ['id']);
        const tcProps     = tc?.id ? await neoApp.getComponent(tc.id, ['value']) : {};
        const neoValueLen = (tcProps.value || '').length;
        console.log(`[endurance:diag] neo transcript VALUE len=${neoValueLen} | last RENDERED size=${neoRows.at(-1).sizeChars} | markdown-component-id=${tc?.id || 'NOT FOUND'}`);

        const cmpRows = await sweep('comparator', '.endurance-transcript', () => driveComparatorLoad(page, cfg));

        console.log('[endurance:age] neo=' + JSON.stringify(neoRows));
        console.log('[endurance:age] comparator=' + JSON.stringify(cmpRows));

        // The verdict signal: how much each subject's median lag rose from the smallest to the largest
        // transcript. Logged, never threshold-asserted — the honest result is whatever this shows.
        const neoSlope = +(neoRows.at(-1).medMs - neoRows[0].medMs).toFixed(2);
        const cmpSlope = +(cmpRows.at(-1).medMs - cmpRows[0].medMs).toFixed(2);
        console.log(`[endurance:age] median-lag rise (small→large transcript): neo=${neoSlope}ms | comparator=${cmpSlope}ms | divergence=${(cmpSlope - neoSlope).toFixed(2)}ms (positive = comparator degrades more with size)`);

        // Validity: the load grew the transcript on BOTH subjects (else lag is idle noise, not a measurement).
        expect(neoRows.at(-1).sizeChars, 'Neo transcript must grow with the streamed load').toBeGreaterThan(neoRows[0].sizeChars);
        expect(cmpRows.at(-1).sizeChars, 'comparator transcript must grow with the streamed load').toBeGreaterThan(cmpRows[0].sizeChars);
        // Real series at every window; the verdict is the logged slope, not a pass/fail threshold.
        for (const r of [...neoRows, ...cmpRows]) expect(Number.isFinite(r.medMs)).toBe(true);
    });

    /**
     * Calibration (AC4): main-thread event-loop lag vs PER-TICK WORK WEIGHT.
     *
     * The session-age investigation established that transcript SIZE alone does not differentiate: a
     * well-optimized incremental main-thread renderer stays bounded per-tick regardless of age (the
     * comparator's blank-line memoization), and Neo's render even COALESCES under fast streams (the
     * App-Worker `value` reached 165k chars while the rendered DOM held 3.4k — render backpressure that
     * protects the main thread). So size is the wrong axis. The thesis's real test is per-tick WORK
     * WEIGHT: a heavy chunk forces a big open-region re-parse + innerHTML on the comparator's main thread
     * each tick, while Neo's OFF-thread parse + render-coalescing should keep its main thread flat.
     *
     * Sweeps a light vs heavy per-tick weight and logs each subject's main-thread lag. Verdict = the
     * logged table: the weight (if any) where the comparator's lag rises above Neo's. An honest NULL
     * (comparator stays flat too — its incremental render is simply that good, partially refuting the
     * naive "session age degrades the main thread" framing) is published with equal prominence. Nothing
     * is threshold-asserted (low lag is the GOOD case). Neo validity uses the transcript `value` via the
     * Neural Link (NOT the lagging rendered DOM) to confirm the load actually streamed worker-side.
     */
    test('calibration — main-thread lag vs per-tick work weight (Neo vs main-thread comparator)', async ({page, neuralLink}) => {
        test.setTimeout(180000);

        const
            sampleMs = 4000,
            // Per-tick work weight = tokens/append (corpus tokens ≈ 6 chars). Light ≈ the MVP stream;
            // heavy ≈ a large streamed chunk that forces a big open-region re-parse + innerHTML per tick.
            levels   = [
                {label: 'light',   cfg: {seed: 42, appendCadenceMs: 15, minTokensPerAppend: 5,   maxTokensPerAppend: 15,  durationMs: 22000}},
                {label: 'heavy',   cfg: {seed: 42, appendCadenceMs: 15, minTokensPerAppend: 40,  maxTokensPerAppend: 100, durationMs: 22000}},
                {label: 'extreme', cfg: {seed: 42, appendCadenceMs: 10, minTokensPerAppend: 100, maxTokensPerAppend: 200, durationMs: 18000}}
            ];

        // Neo's TRUE transcript size via the Neural Link (rendered textContent lags the value under load).
        async function neoValueLen(app) {
            const [tc] = await app.findInstances({className: 'Neo.component.markdown.Component'}, ['id']);
            if (!tc?.id) return 0;
            const props = await app.getComponent(tc.id, ['value']);
            return (props.value || '').length;
        }
        const renderedLen = selector => page.evaluate(sel => (document.querySelector(sel)?.textContent || '').length, selector);

        const rows = [];
        for (const {label, cfg} of levels) {
            // Subject A (Neo): cheap rendered-DOM poll proves the stream STARTED; NL `value` (fetched once)
            // is the TRUE worker-side size (the rendered DOM lags it). Sample main-thread lag in between.
            const app = await driveNeoSubjectLoad(page, neuralLink, cfg);
            await expect.poll(() => renderedLen('.neo-markdown-vdom'), {
                message: `neo[${label}]: transcript must start rendering (load driven)`, timeout: 20000
            }).toBeGreaterThan(200);
            const neo     = await sampleEventLoopLag(page, {windowMs: sampleMs});
            const neoSize = await neoValueLen(app);

            // Subject B (comparator): rendered DOM IS its value (no lag); sample main-thread lag.
            await driveComparatorLoad(page, cfg);
            await expect.poll(() => renderedLen('.endurance-transcript'), {
                message: `cmp[${label}]: transcript must stream`, timeout: 20000
            }).toBeGreaterThan(1000);
            const cmp     = await sampleEventLoopLag(page, {windowMs: sampleMs});
            const cmpSize = await renderedLen('.endurance-transcript');

            const row = {
                label,
                weight     : cfg.maxTokensPerAppend,
                neoMedMs   : +median(neo.lags).toFixed(2),
                neoP95Ms   : +percentile(neo.lags, 0.95).toFixed(2),
                neoValueLen: neoSize,
                cmpMedMs   : +median(cmp.lags).toFixed(2),
                cmpP95Ms   : +percentile(cmp.lags, 0.95).toFixed(2),
                cmpSize,
                deltaMedMs : +(median(cmp.lags) - median(neo.lags)).toFixed(2)
            };
            rows.push(row);
            console.log(`[endurance:weight] ${label} (maxTok=${row.weight}) | neo med=${row.neoMedMs} p95=${row.neoP95Ms} (value=${row.neoValueLen}) | cmp med=${row.cmpMedMs} p95=${row.cmpP95Ms} (rendered=${row.cmpSize}) | Δmed=${row.deltaMedMs}ms (+ = comparator laggier)`);
        }

        console.log('[endurance:weight] table = ' + JSON.stringify(rows));

        // Validity: both subjects actually streamed at both weights (else lag is idle noise, not a measurement).
        for (const r of rows) {
            expect(r.neoValueLen, `Neo value must stream worker-side (${r.label})`).toBeGreaterThan(2000);
            expect(r.cmpSize,     `comparator must stream (${r.label})`).toBeGreaterThan(2000);
            expect(Number.isFinite(r.neoMedMs) && Number.isFinite(r.cmpMedMs), `real lag series (${r.label})`).toBe(true);
        }
        // The verdict is the logged table (does the comparator's lag rise above Neo's as weight grows?),
        // never a threshold — a flat/null result is an honest finding, not a refutation.
    });
});
