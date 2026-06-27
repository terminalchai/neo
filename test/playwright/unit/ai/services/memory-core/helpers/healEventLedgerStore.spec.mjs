import {test, expect} from '@playwright/test';
import Neo            from '../../../../../../../src/Neo.mjs';
import * as core      from '../../../../../../../src/core/_export.mjs';
import fs             from 'fs/promises';
import os             from 'os';
import path           from 'path';
import {
    getHealLedgerFilePath,
    appendHealEvent,
    readHealLedger,
    pruneHealLedger,
    summarizeHealLedger,
    queryHealLedger
} from '../../../../../../../ai/services/memory-core/helpers/healEventLedgerStore.mjs';

async function tmpDir() {
    return await fs.mkdtemp(path.join(os.tmpdir(), 'heal-ledger-'));
}

test.describe('healEventLedgerStore — durable append-only heal ledger', () => {
    test('append → read round-trips in append order (oldest → newest)', async () => {
        const dir = await tmpDir();
        await appendHealEvent({type: 'heal', collection: 'c1', status: 'healed', at: 100}, {dir});
        await appendHealEvent({type: 'freeze', collection: 'c2', status: 'contained', at: 200}, {dir});

        const events = await readHealLedger({dir});
        expect(events.map(e => e.collection)).toEqual(['c1', 'c2']);
        expect(events[1]).toMatchObject({type: 'freeze', status: 'contained', at: 200});
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('a missing ledger reads as [] (nothing healed yet)', async () => {
        const dir = await tmpDir();
        expect(await readHealLedger({dir})).toEqual([]);
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('a corrupt line is skipped, the rest still read (fail-safe)', async () => {
        const dir = await tmpDir();
        await appendHealEvent({type: 'heal', collection: 'c1', status: 'healed', at: 1}, {dir});
        await fs.appendFile(getHealLedgerFilePath(dir), '{ not json\n', 'utf8');
        await appendHealEvent({type: 'heal', collection: 'c2', status: 'healed', at: 2}, {dir});

        const events = await readHealLedger({dir});
        expect(events.map(e => e.collection)).toEqual(['c1', 'c2']); // corrupt middle line dropped
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('append stamps `at` from the injected clock when absent', async () => {
        const dir = await tmpDir();
        await appendHealEvent({type: 'unfreeze', collection: 'c1', status: 'unfrozen'}, {dir, now: 777});
        expect((await readHealLedger({dir}))[0].at).toBe(777);
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('append guards required args', async () => {
        const dir = await tmpDir();
        await expect(appendHealEvent(null, {dir})).rejects.toThrow(/entry object is required/);
        await expect(appendHealEvent({type: 'heal'}, {})).rejects.toThrow(/dir is required/);
        await fs.rm(dir, {recursive: true, force: true});
    });
});

test.describe('pruneHealLedger — bounded retention (the weeks-bar)', () => {
    test('is a no-op when under the cap', async () => {
        const dir = await tmpDir();
        await appendHealEvent({type: 'heal', collection: 'c1', status: 'healed', at: 1}, {dir});
        expect(await pruneHealLedger({dir, maxEvents: 10})).toEqual({kept: 1, dropped: 0});
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('caps point-in-time records to the most-recent maxEvents (time-ordered)', async () => {
        const dir = await tmpDir();
        for (let i = 0; i < 6; i++) await appendHealEvent({type: 'heal', collection: 'c', status: 'healed', at: i}, {dir});

        expect(await pruneHealLedger({dir, maxEvents: 3})).toEqual({kept: 3, dropped: 3});
        expect((await readHealLedger({dir})).map(e => e.at)).toEqual([3, 4, 5]); // newest 3, rewritten in time order
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('RETAINS a still-in-effect freeze older than the recent window — no silent un-freeze', async () => {
        const dir = await tmpDir();
        await appendHealEvent({type: 'freeze', collection: 'frozen-old', status: 'contained', at: 0}, {dir}); // still frozen
        for (let i = 1; i <= 5; i++) await appendHealEvent({type: 'heal', collection: 'c', status: 'healed', at: i}, {dir});

        // maxEvents=3 ⇒ the recent window is at:3,4,5; a naive cap would DROP the at:0 freeze and silently un-freeze it.
        await pruneHealLedger({dir, maxEvents: 3});
        const events = await readHealLedger({dir});

        expect(summarizeHealLedger(events).currentlyFrozen).toEqual(['frozen-old']); // fold stays correct post-prune
        expect(events.some(e => e.type === 'freeze' && e.collection === 'frozen-old')).toBe(true);
        await fs.rm(dir, {recursive: true, force: true});
    });

    test('drops a freeze whose unfreeze already landed (no longer state-bearing)', async () => {
        const dir = await tmpDir();
        await appendHealEvent({type: 'freeze',   collection: 'recovered', status: 'contained', at: 0}, {dir});
        await appendHealEvent({type: 'unfreeze', collection: 'recovered', status: 'unfrozen',  at: 1}, {dir});
        for (let i = 2; i <= 6; i++) await appendHealEvent({type: 'heal', collection: 'c', status: 'healed', at: i}, {dir});

        await pruneHealLedger({dir, maxEvents: 3});
        expect(summarizeHealLedger(await readHealLedger({dir})).currentlyFrozen).toEqual([]); // not frozen ⇒ prunable
        await fs.rm(dir, {recursive: true, force: true});
    });
});

test.describe('summarizeHealLedger — the queryable status surface', () => {
    test('counts by status and by type + reports the latest timestamp', () => {
        const summary = summarizeHealLedger([
            {type: 'heal',   collection: 'c1', status: 'healed', at: 10},
            {type: 'heal',   collection: 'c2', status: 'failed', at: 20},
            {type: 'freeze', collection: 'c3', status: 'contained', at: 30}
        ]);

        expect(summary.total).toBe(3);
        expect(summary.byStatus).toEqual({healed: 1, failed: 1, contained: 1});
        expect(summary.byType).toEqual({heal: 2, freeze: 1});
        expect(summary.lastEventAt).toBe(30);
    });

    test('folds freeze/unfreeze into the currently-frozen set (last transition wins)', () => {
        const summary = summarizeHealLedger([
            {type: 'freeze',   collection: 'c1', status: 'contained', at: 1},
            {type: 'freeze',   collection: 'c2', status: 'contained', at: 2},
            {type: 'unfreeze', collection: 'c1', status: 'unfrozen',  at: 3}, // c1 recovered
            {type: 'freeze',   collection: 'c3', status: 'contained', at: 4}
        ]);

        expect(summary.currentlyFrozen).toEqual(['c2', 'c3']); // c1 unfrozen, sorted
    });

    test('folds the frozen-set in TIME order, not append order (out-of-order / concurrent safe)', () => {
        // Append order ≠ time order: the at:2 freeze is appended LAST but the at:3 unfreeze is the latest by time.
        const outOfOrder = [
            {type: 'freeze',   collection: 'c1', status: 'contained', at: 1},
            {type: 'unfreeze', collection: 'c1', status: 'unfrozen',  at: 3}, // latest transition by TIME
            {type: 'freeze',   collection: 'c1', status: 'contained', at: 2}  // arrived last in append order, but older
        ];

        // Append-order "last wins" would re-freeze c1 (wrong); time-order honors the at:3 unfreeze ⇒ not frozen.
        expect(summarizeHealLedger(outOfOrder).currentlyFrozen).toEqual([]);
    });

    test('empty / garbage input yields safe defaults', () => {
        expect(summarizeHealLedger([])).toEqual({total: 0, byStatus: {}, byType: {}, currentlyFrozen: [], lastEventAt: null});
        expect(summarizeHealLedger(undefined).total).toBe(0);
        const withGarbage = summarizeHealLedger([null, {type: 'heal', status: 'healed', at: 5}, 'nope']);
        expect(withGarbage.total).toBe(3);          // counts rows
        expect(withGarbage.byStatus).toEqual({healed: 1}); // but only valid objects contribute
    });
});

test.describe('queryHealLedger — the filtered "what happened" surface', () => {
    const sample = [
        {type: 'heal',     collection: 'c1', status: 'healed',    at: 10},
        {type: 'freeze',   collection: 'c2', status: 'contained', at: 20},
        {type: 'heal',     collection: 'c1', status: 'failed',    at: 30},
        {type: 'unfreeze', collection: 'c2', status: 'unfrozen',  at: 40}
    ];

    test('returns newest-first by `at`', () => {
        expect(queryHealLedger(sample).map(e => e.at)).toEqual([40, 30, 20, 10]);
    });

    test('time window (sinceMs / untilMs, inclusive)', () => {
        expect(queryHealLedger(sample, {sinceMs: 20, untilMs: 30}).map(e => e.at)).toEqual([30, 20]);
    });

    test('filters by type / collection / status', () => {
        expect(queryHealLedger(sample, {types: ['freeze', 'unfreeze']}).map(e => e.type)).toEqual(['unfreeze', 'freeze']);
        expect(queryHealLedger(sample, {collections: ['c1']}).map(e => e.at)).toEqual([30, 10]);
        expect(queryHealLedger(sample, {statuses: ['failed']}).map(e => e.at)).toEqual([30]);
    });

    test('combined filters intersect', () => {
        expect(queryHealLedger(sample, {collections: ['c2'], types: ['freeze']}).map(e => e.at)).toEqual([20]);
    });

    test('limit caps the result newest-first', () => {
        expect(queryHealLedger(sample, {limit: 2}).map(e => e.at)).toEqual([40, 30]);
        expect(queryHealLedger(sample, {limit: 0})).toEqual([]);
    });

    test('drops non-objects, and excludes untimed events when a time bound is requested', () => {
        const withGarbage = [null, 'nope', {type: 'heal', status: 'healed'} /* no at */, {type: 'heal', status: 'healed', at: 50}];
        expect(queryHealLedger(withGarbage).length).toBe(2);                          // both objects, no time bound
        expect(queryHealLedger(withGarbage, {sinceMs: 0}).map(e => e.at)).toEqual([50]); // untimed excluded under a bound
        expect(queryHealLedger(undefined)).toEqual([]);
    });
});
