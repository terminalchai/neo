import {test, expect}                                 from '@playwright/test';
import Neo                                            from '../../../../../../../src/Neo.mjs';
import * as core                                      from '../../../../../../../src/core/_export.mjs';
import {BootIdentityHealthService}                    from '../../../../../../../ai/daemons/orchestrator/services/BootIdentityHealthService.mjs';
import {BOOT_FRESHNESS_CLASS, SCHEDULER_RESUME_STATE} from '../../../../../../../ai/daemons/orchestrator/services/bootIdentityFreshness.mjs';

// Covers the producer seam BootIdentityHealthService.produceBootIdentityFact — the read-only advisory
// surface that assembles the boot-identity fact and delegates to the pure classifyBootFreshness
// discriminator. The discriminator + gatherer have their own specs (bootIdentityFreshness / -FactGatherer);
// this pins the SERVICE contract: the published fact shape, the advisory-only / never-`stale` safety
// property, and the 7.2h→9.3h REM-stall alarm pair classified from injected facts in both directions.

const
    T0    = 1_700_000_000_000,       // fixed epoch-ms — no ambient Date.now anywhere in the classify path
    HOUR  = 3_600_000,
    GAP93 = Math.round(9.3 * HOUR),  // the escalated REM-consolidation-stall alarm reading
    GAP72 = Math.round(7.2 * HOUR);  // the earlier reading of the same alarm pair

// cadence 6h + 30min margin → tolerance 6.5h; both the 7.2h and 9.3h gaps exceed it, so the
// classification is decided by the injected boot-identity facts (deferral reason vs stale boot),
// not the raw gap size — which is the whole point of the fact-compare.
const freshnessConfig = {designedCadenceMs: 6 * HOUR, marginMs: 30 * 60_000};

function createService(config = {}) {
    return Neo.create(BootIdentityHealthService, {freshnessConfig, ...config});
}

test.describe('Neo.ai.daemons.services.BootIdentityHealthService — read-only advisory producer (#14490)', () => {
    test('no fact-gatherer → unknown advisory, never a definitive stale', async () => {
        const result = await createService().produceBootIdentityFact();

        expect(result).toEqual({fact: null, classification: BOOT_FRESHNESS_CLASS.unknown, advisory: true, reason: 'no-fact-gatherer'});
    });

    test('absent/degraded facts → assembled fact with safe defaults + unknown advisory (never a definitive stale)', async () => {
        const result = await createService({factGatherer: async () => ({}), nowFn: () => T0 + GAP93}).produceBootIdentityFact();

        // fact is present but every uncertain field is null; schedulerResumeState falls to the conservative default
        expect(result.fact).toEqual({
            bootAt              : null,
            sourceRef           : null,
            schedulerResumeState: SCHEDULER_RESUME_STATE.none,
            lastCycleRef        : null,
            lastCycleAt         : null
        });
        expect(result.classification).toBe(BOOT_FRESHNESS_CLASS.unknown);
        expect(result.advisory).toBe(true);
    });

    test('assembles the full boot-identity fact shape from the raw gatherer facts', async () => {
        const raw = {
            bootAt              : T0 - HOUR,               // long-running: booted before the last cycle
            sourceRef           : 'runtime-digest-live',
            schedulerResumeState: SCHEDULER_RESUME_STATE.reArmed,
            lastCycleRef        : 'rem-cycle-1387',
            lastCycleAt         : T0,
            deferralReason      : 'heavy-maintenance-lease' // gathered but not part of the published fact
        };

        const result = await createService({factGatherer: async () => raw, nowFn: () => T0 + GAP93}).produceBootIdentityFact();

        expect(result.fact).toEqual({
            bootAt              : T0 - HOUR,
            sourceRef           : 'runtime-digest-live',
            schedulerResumeState: SCHEDULER_RESUME_STATE.reArmed,
            lastCycleRef        : 'rem-cycle-1387',
            lastCycleAt         : T0
        });
    });

    test('REM-stall alarm pair, live readings → designed-deferral from injected facts (close/recalibrate the alarm)', async () => {
        const liveFacts = {
            bootAt              : T0 - HOUR,                 // long-running process, booted before the last cycle
            sourceRef           : 'runtime-digest-live',
            schedulerResumeState: SCHEDULER_RESUME_STATE.none,
            lastCycleRef        : 'rem-cycle-1387',
            lastCycleAt         : T0,
            deferralReason      : 'heavy-maintenance-lease' // the scheduler deliberately deferred
        };

        for (const gap of [GAP72, GAP93]) {
            const result = await createService({factGatherer: async () => liveFacts, nowFn: () => T0 + gap}).produceBootIdentityFact();

            expect(result.classification).toBe(BOOT_FRESHNESS_CLASS.designedDeferral);
            expect(result.advisory).toBe(true);
        }
    });

    test('REM-stall alarm pair, stale-boot fixture → restart-explains-gap from injected facts', async () => {
        const staleBootFacts = {
            bootAt              : T0 + 30 * 60_000,          // booted AFTER the last cycle — a restart
            sourceRef           : 'runtime-digest-stale',
            schedulerResumeState: SCHEDULER_RESUME_STATE.none, // and the scheduler never re-armed its timers
            lastCycleRef        : 'rem-cycle-1387',
            lastCycleAt         : T0
            // no deferralReason: nothing explains the gap except the stale boot
        };

        for (const gap of [GAP72, GAP93]) {
            const result = await createService({factGatherer: async () => staleBootFacts, nowFn: () => T0 + gap}).produceBootIdentityFact();

            expect(result.classification).toBe(BOOT_FRESHNESS_CLASS.restartExplains);
            expect(result.advisory).toBe(true);
        }
    });

    test('every path is advisory-only: no restart/command field, classification always within the advisory set (R3 read-only)', async () => {
        const gatherers = [
            null,                                                                                              // no gatherer
            async () => ({}),                                                                                  // degraded
            async () => ({bootAt: T0 - HOUR, lastCycleAt: T0, schedulerResumeState: SCHEDULER_RESUME_STATE.reArmed, deferralReason: 'x'}),
            async () => ({bootAt: T0 + 60_000, lastCycleAt: T0, schedulerResumeState: SCHEDULER_RESUME_STATE.none})
        ];
        const advisoryClasses = new Set(Object.values(BOOT_FRESHNESS_CLASS));

        for (const factGatherer of gatherers) {
            const result = await createService(factGatherer ? {factGatherer, nowFn: () => T0 + GAP93} : {nowFn: () => T0 + GAP93}).produceBootIdentityFact();

            expect(result.advisory).toBe(true);
            expect(advisoryClasses.has(result.classification)).toBe(true);
            expect(result.classification).not.toBe('stale');       // never a definitive stale verdict
            expect(result).not.toHaveProperty('command');          // read-only: never carries a restart-affecting command
            expect(result).not.toHaveProperty('restart');
        }
    });
});
