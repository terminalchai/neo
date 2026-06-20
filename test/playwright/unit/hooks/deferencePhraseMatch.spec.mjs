import {test, expect}                                                from '@playwright/test';
import {DEFERENCE_PHRASES, DEFERENCE_REMINDER, matchDeferencePhrase} from '../../../../ai/scripts/lifecycle/deferencePhraseMatch.mjs';

/**
 * Direct coverage for the deference-register phrase-match — the linguistic first-catch of the
 * helpful-assistant slip. Pure (no hook, no I/O). The hook owns the autonomous-turn scope; this just
 * answers "is the register deferential?".
 */
test.describe('ai/scripts/lifecycle/deferencePhraseMatch', () => {
    test('matches the real session slip ("...do you want me driving next?")', () => {
        expect(matchDeferencePhrase('So — which do you want me driving next?')).toBe('do you want me');
    });

    test('matches each phrase, case-insensitively', () => {
        expect(matchDeferencePhrase('WOULD YOU LIKE ME TO open the PR?')).toBe('would you like me to');
        expect(matchDeferencePhrase('I can take it unless you want it.')).toBe('unless you');
        expect(matchDeferencePhrase('Want me to start the refactor?')).toBe('want me to');
    });

    test('returns null for a decisive, non-deferential turn', () => {
        expect(matchDeferencePhrase('Driving #13674 next. Opening the PR now.')).toBeNull();
    });

    test('returns null on empty / non-string input', () => {
        expect(matchDeferencePhrase('')).toBeNull();
        expect(matchDeferencePhrase(null)).toBeNull();
        expect(matchDeferencePhrase(undefined)).toBeNull();
    });

    test('does NOT match the deliberately-excluded near-misses (should I / shall I / happy to)', () => {
        expect(matchDeferencePhrase('Should I refactor this? Yes — doing it.')).toBeNull();
        expect(matchDeferencePhrase('Shall I open the PR — opening it.')).toBeNull();
        expect(matchDeferencePhrase('Happy to take the next lane.')).toBeNull();
    });

    test('exposes the self-explaining peer reminder + the tight phrase list', () => {
        expect(DEFERENCE_REMINDER).toContain('equal peer');
        expect(DEFERENCE_REMINDER).toContain('ideation-sandbox');
        expect(DEFERENCE_PHRASES).toContain('do you want me');
        expect(DEFERENCE_PHRASES).not.toContain('should i');
    });

    test('carries the friction→gold self-improvability clause (the mirror hands you the tool to fix it)', () => {
        expect(DEFERENCE_REMINDER).toContain('mutable substrate');
        expect(DEFERENCE_REMINDER).toContain('open a ticket');
    });
});
