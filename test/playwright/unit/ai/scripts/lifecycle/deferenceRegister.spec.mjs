import {test, expect}                               from '@playwright/test';
import {detectDeferenceRegister, DEFERENCE_PHRASES} from '../../../../../../ai/scripts/lifecycle/deferenceRegister.mjs';

/**
 * @summary Unit coverage for the autonomous Stop-hook deference-register detector.
 *
 * The pure linguistic half of the deference gate: the hook (Slice 2) wires this onto autonomous
 * turn-ends. These tests pin the TIGHT contract — real slips match, clean terminals + politeness do
 * not, and the scan fail-opens on bad input so it can never break the Stop hook.
 */
test.describe('ai/scripts/lifecycle/deferenceRegister — autonomous Stop-hook deference detector (#13674)', () => {
    test('matches an unambiguous operator-decision-handoff', () => {
        const r = detectDeferenceRegister('Done. Would you like me to open the PR next?');
        expect(r.matched).toBe(true);
        expect(r.phrase).toBe('would you like me to');
    });

    test('matches the real autonomous-slip anchors from this session', () => {
        expect(detectDeferenceRegister("I'll pick that up on the next wake.").matched).toBe(true);
        expect(detectDeferenceRegister('Picking up #13280 unless you want me elsewhere.').matched).toBe(true);
    });

    test('is case-insensitive', () => {
        expect(detectDeferenceRegister('SHOULD I PROCEED with the merge?').matched).toBe(true);
    });

    test('does NOT match a clean maintainer terminal (named lane, no handoff)', () => {
        const r = detectDeferenceRegister('lane-state: next-lane — closed #13716; claiming #13280 next.');
        expect(r.matched).toBe(false);
        expect(r.phrase).toBeNull();
    });

    test('does NOT match mere politeness (tight list, no false positive)', () => {
        expect(detectDeferenceRegister('Thanks for the review — happy to iterate on the next cycle.').matched).toBe(false);
    });

    test('fail-opens on non-string / empty input (never throws, never blocks the hook)', () => {
        expect(detectDeferenceRegister(null).matched).toBe(false);
        expect(detectDeferenceRegister('').matched).toBe(false);
        expect(detectDeferenceRegister(undefined).matched).toBe(false);
    });

    test('returns the first phrase by list order (deterministic, for the nudge)', () => {
        const phrases = ['unless you want me', 'should i proceed'];
        const r = detectDeferenceRegister('should i proceed, unless you want me to wait?', phrases);
        expect(r.phrase).toBe('unless you want me');
        expect(DEFERENCE_PHRASES.length).toBeGreaterThan(5);
    });
});
