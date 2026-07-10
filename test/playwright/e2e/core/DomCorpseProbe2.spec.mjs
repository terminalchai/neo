import { test, expect } from '../../fixtures.mjs';

/**
 * Probe 2 (ticket-ref-ok: investigation probe for #14911): at corpse-time in the REAL dock flow,
 * split the fault between the worker-side vnode tree and main-thread delta application by reading
 * the holder's vnode through the Neural Link after the post-pin refresh:
 *
 * - rail id PRESENT in the worker vnode  -> the removal update never executed / was merged away
 *   (in-flight child-update bookkeeping suspect strengthens)
 * - rail id ABSENT but rail DOM lingers  -> the removeNode delta was lost in transit/application.
 *
 * Pure observation: logs the discriminator, asserts only the corpse's known shape.
 *
 * Run: NEO_E2E_PORT=8093 npx playwright test DomCorpseProbe2 -c test/playwright/playwright.config.e2e.mjs --workers=1
 */
test.describe('#14911 probe 2 — worker vnode vs main-thread DOM at corpse-time', () => {
    test.setTimeout(90000);
    test.use({ viewport: { width: 1600, height: 900 } });

    test('discriminate worker-tree staleness vs delta-application loss', async ({ page, neuralLink }) => {
        // Falsifier channel: a getVnode throw inside the App Worker surfaces as a swallowed
        // rejection -> browser console error. Capture everything error-shaped.
        const consoleErrors = [];
        page.on('console', msg => {
            const text = msg.text();
            if (msg.type() === 'error' || /not found|Uncaught|getVnode/i.test(text)) {
                consoleErrors.push(text)
            }
        });

        await page.goto('/examples/dashboard/dock/');
        page.on('pageerror', err => console.error('BROWSER JS ERROR:', err));
        await page.waitForTimeout(2500);

        const app      = await neuralLink.connectToApp('Neo.examples.dashboard.dock');
        const holders  = await app.findInstances({ className: 'Neo.examples.dashboard.dock.MainContainer' }, ['id']);
        const holderId = Array.isArray(holders) ? holders[0]?.id : holders?.id;

        const commit = await app.callMethod(holderId, 'applyDockZoneOperation', [
            { autoHidden: true, itemId: 'inspector', operation: 'setItemAutoHidden' }
        ]);
        await app.callMethod(holderId, 'onDockZoneDocumentChange', [commit.document]);
        await page.waitForTimeout(1000);

        const railTab = page.locator('.neo-dashboard-dock-rail-tab', { hasText: 'Inspector' }).first();
        await expect(railTab).toBeVisible({ timeout: 10000 });
        await railTab.click();
        await page.waitForTimeout(600);

        const overlay = page.locator('.neo-dashboard-dock-reveal-overlay:not(.neo-dashboard-dock-reveal-overlay-hidden)');
        await expect(overlay).toBeVisible({ timeout: 10000 });
        await overlay.locator('.neo-dashboard-dock-reveal-pin').first().click();
        await page.waitForTimeout(1800); // let the deferred refresh + any updates settle

        // --- the discriminator ---
        const holderProps = await app.getComponent(holderId, ['vnode', 'needsVdomUpdate', 'isVdomUpdating']);
        const vnodeJson   = JSON.stringify(holderProps?.vnode || {});

        const railInVnode    = vnodeJson.includes('neo-dashboard-dock-rail');
        const overlayInVnode = vnodeJson.includes('neo-dashboard-dock-reveal-overlay');
        const railInDom      = await page.evaluate(() => document.querySelectorAll('.neo-dashboard-dock-edge-rail').length);
        const railDomId      = await page.evaluate(() => document.querySelector('.neo-dashboard-dock-edge-rail')?.id || null);

        console.log('[probe2] rail in worker vnode:', railInVnode,
            '| overlay in worker vnode:', overlayInVnode,
            '| rail DOM nodes:', railInDom,
            '| rail DOM id:', railDomId,
            '| holder needsVdomUpdate:', holderProps?.needsVdomUpdate,
            '| holder isVdomUpdating:', holderProps?.isVdomUpdating,
            '| vnode bytes:', vnodeJson.length);

        const corpseAncestry = await page.evaluate(() => {
            let node = document.querySelector('.neo-dashboard-dock-edge-rail'),
                path = [];
            while (node && node !== document.body && path.length < 12) {
                path.push(`${node.tagName.toLowerCase()}#${node.id || '-'}`);
                node = node.parentElement
            }
            return path.join(' < ')
        });
        console.log('[probe2] corpse DOM ancestry:', corpseAncestry);

        // Discriminator A: are the corpse's wrapper ancestors alive in the worker, and does the
        // viewport's REAL child list match the holder's item list?
        const domTopChildren = await page.evaluate(() =>
            [...(document.getElementById('neo-viewport-1')?.children || [])].map(node => node.id));
        const holderItems = await app.callMethod(holderId, 'getReference', []).catch(() => null) === null
            ? (await app.getComponent(holderId, ['itemCount']))
            : null;
        const wrapperAlive = await app.getComponent('neo-container-9', ['id']).catch(err => ({error: String(err).slice(0, 120)}));

        console.log('[probe2][A] viewport DOM children:', JSON.stringify(domTopChildren));
        console.log('[probe2][A] holder itemCount:', JSON.stringify(holderItems));
        console.log('[probe2][A] container-9 worker read:', JSON.stringify(wrapperAlive).slice(0, 200));

        const getVnodeErrors = consoleErrors.filter(text => /getVnode|Component not found/i.test(text));

        console.log('[probe2] console errors during cycle:', consoleErrors.length,
            '| getVnode-class:', getVnodeErrors.length);
        getVnodeErrors.slice(0, 3).forEach(text => console.log('[probe2][getVnode-err]', text.slice(0, 200)));
        consoleErrors.slice(0, 5).forEach(text => console.log('[probe2][console-err]', text.slice(0, 160)));

        // The corpse's known shape must be present for the discriminator to mean anything.
        expect(railInDom, 'probe precondition: the DOM corpse must reproduce').toBeGreaterThan(0)
    });

    test('discriminator F — pure programmatic tuck+pin (no clicks, no reveal): does the corpse survive?', async ({ page, neuralLink }) => {
        await page.goto('/examples/dashboard/dock/');
        await page.waitForTimeout(2500);

        const app      = await neuralLink.connectToApp('Neo.examples.dashboard.dock');
        const holders  = await app.findInstances({ className: 'Neo.examples.dashboard.dock.MainContainer' }, ['id']);
        const holderId = Array.isArray(holders) ? holders[0]?.id : holders?.id;

        const commitOp = async descriptor => {
            const result = await app.callMethod(holderId, 'applyDockZoneOperation', [descriptor]);
            await app.callMethod(holderId, 'onDockZoneDocumentChange', [result.document]);
            return result
        };

        // Tuck (refresh #1 — rail mounts), then pin (refresh #2 — rail must go). No pointer, no reveal.
        await commitOp({ autoHidden: true, itemId: 'inspector', operation: 'setItemAutoHidden' });
        await page.waitForTimeout(1000);
        expect(await page.evaluate(() => document.querySelectorAll('.neo-dashboard-dock-rail-tab').length),
            'the rail must mount on tuck').toBeGreaterThan(0);

        await commitOp({ itemId: 'inspector', operation: 'setItemPinned', pinned: true });
        await page.waitForTimeout(1500);

        const railDom = await page.evaluate(() => document.querySelectorAll('.neo-dashboard-dock-edge-rail').length);

        console.log('[probe2][F] rail DOM after programmatic tuck+pin:', railDom,
            '(0 = corpse needs the interaction path; >0 = corpse lives in the projection/refresh content)');

        // Observation test: log the discriminator either way, pass unconditionally.
        expect(true).toBe(true)
    });

    test('variant G — reveal+pin driven through rail instance methods in one burst (the race, no pointer)', async ({ page, neuralLink }) => {
        // Collision telemetry: logVdomUpdateCollisions prints yield decisions from the app worker.
        const collisionLog = [];
        page.on('console', msg => {
            const text = msg.text();
            /vdom (child|parent) update conflict/.test(text) && collisionLog.push(text.slice(0, 180))
        });

        await page.goto('/examples/dashboard/dock/');
        await page.waitForTimeout(2500);

        const app      = await neuralLink.connectToApp('Neo.examples.dashboard.dock');
        const holders  = await app.findInstances({ className: 'Neo.examples.dashboard.dock.MainContainer' }, ['id']);
        const holderId = Array.isArray(holders) ? holders[0]?.id : holders?.id;

        const commit = await app.callMethod(holderId, 'applyDockZoneOperation', [
            { autoHidden: true, itemId: 'inspector', operation: 'setItemAutoHidden' }
        ]);
        await app.callMethod(holderId, 'onDockZoneDocumentChange', [commit.document]);
        await page.waitForTimeout(1000);

        const rails  = await app.findInstances({ ntype: 'dashboard-dock-rail' }, ['id']);
        const railId = Array.isArray(rails) ? rails[0]?.id : rails?.id;
        expect(railId, 'the rail must exist after the tuck').toBeTruthy();

        // The click burst, sans pointer: reveal (overlay updates queue) then pin IMMEDIATELY —
        // the pin's refresh races the reveal/dismiss updates exactly like the native flow.
        await app.callMethod(railId, 'onTabClick', [{ component: { dockItemId: 'inspector' } }]);
        await app.callMethod(railId, 'onRevealPinRequested', [{ itemId: 'inspector' }]);
        await page.waitForTimeout(1500);

        const railDom = await page.evaluate(() => document.querySelectorAll('.neo-dashboard-dock-edge-rail').length);
        const model   = (await app.getComponent(holderId, ['dockModel'])).dockModel;

        console.log('[probe2][G] rail DOM after method-driven reveal+pin burst:', railDom,
            '| worker pinned:', model?.items?.inspector?.pinned,
            '(>0 = RACE CAPTURED without pointer; 0 = the native pointer path itself is load-bearing)');

        console.log('[probe2][G] collision log entries:', collisionLog.length);
        collisionLog.slice(0, 10).forEach(line => console.log('[probe2][G][collision]', line));

        expect(true).toBe(true)
    });
});
