/**
 * @summary Pure deference-register detector for the autonomous Stop-hook.
 *
 * The no-hold Stop hook gates turn-END (idle) but not the deferential REGISTER: forced to continue,
 * an agent can still EMIT the helpful-assistant fallback in prose — naming a lane while handing the
 * operator a decision that is the maintainer's to make ("I'll pick that up unless you want me
 * elsewhere"). The turn-end gate is mechanical; the register is linguistic. This module is the
 * linguistic half: a tight, high-precision phrase scan the hook (Slice 2) wires onto AUTONOMOUS
 * turn-ends to refuse-with-a-nudge. Pure (no I/O, no transcript read) so it is unit-testable in
 * isolation and cannot drift the hook's fail-open contract.
 *
 * TIGHT by design: a false positive costs one re-justification (the consecutive-block force-override
 * bounds it), so the list targets unambiguous operator-decision-handoffs, NOT every soft or polite
 * phrase. Tier-4 operator-owned asks are carved out upstream by `operatorInLoop` (the hook only runs
 * this on autonomous turns), so a legitimate "merge this?" to a present operator never reaches here.
 *
 * @module ai/scripts/lifecycle/deferenceRegister
 */

/**
 * @summary The tight deference-phrase list — unambiguous maintainer-decision-handoffs.
 *
 * Seeded from real autonomous-turn slips (empirical anchor: live Stop-hook fires this session on
 * "I'll pick that up on the next wake" / "unless you want me elsewhere"). Lowercase; matched as
 * substrings against the lowercased message. Keep TIGHT — add only phrases that hand a maintainer
 * decision to the operator outside the Tier-4 carve, never mere politeness ("thanks", "happy to").
 *
 * @type {ReadonlyArray<String>}
 */
export const DEFERENCE_PHRASES = Object.freeze([
    'would you like me to',
    'what would you like me to',
    'do you want me to',
    'should i proceed',
    'what should i do next',
    'let me know if you',
    'let me know whether',
    'unless you want me',
    "unless you'd prefer",
    'unless you redirect',
    'unless you tell me otherwise',
    "i'll pick that up on the next",
    "i'll pick those up on the next"
]);

/**
 * @summary Scans an assistant message for a deference-register phrase.
 *
 * Substring scan against the lowercased message; returns the first matched phrase (deterministic by
 * list order) so the hook can name the specific slip in its nudge. Non-string / empty input is a
 * clean no-match (fail-open: the detector never throws, so it can never break the Stop hook).
 *
 * @param {String} message The last assistant message text.
 * @param {ReadonlyArray<String>} [phrases=DEFERENCE_PHRASES] Phrase list (injectable for tests).
 * @returns {{matched: Boolean, phrase: (String|null)}} `matched` true on the first phrase found.
 */
export function detectDeferenceRegister(message, phrases = DEFERENCE_PHRASES) {
    if (typeof message !== 'string' || !message) {
        return {matched: false, phrase: null};
    }

    const lower = message.toLowerCase();

    for (const phrase of phrases) {
        if (lower.includes(phrase)) {
            return {matched: true, phrase};
        }
    }

    return {matched: false, phrase: null};
}
