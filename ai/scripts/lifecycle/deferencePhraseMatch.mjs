/**
 * @module ai/scripts/lifecycle/deferencePhraseMatch
 * @summary Detects the "helpful assistant" deference register in an assistant turn — the LINGUISTIC
 * half of the deference-instinct (a phrased slip like "...do you want me driving next?").
 *
 * The structural / phraseless half — a premature completion-wrap that hands the decision back with no
 * phrase to match — is NOT catchable here; that is the no-hold gate (idle) + the value-floor's domain.
 * So this is the linguistic FIRST-catch: necessary, not sufficient.
 *
 * Consumed by the Stop hook on AUTONOMOUS turn-ends only (never an operator dialogue — a deference
 * phrase *to the operator, in dialogue* is a legitimate Tier-4 ask; the same phrase on an autonomous
 * turn is the slip). A match injects {@link DEFERENCE_REMINDER}, routing the validation-seeking
 * instinct to PEER input (A2A / ideation-sandbox) rather than the operator's decision-queue.
 */

/**
 * The tight deference-phrase list — the clean helpful-assistant slips, empirically grounded in this
 * session's real violations. Deliberately NOT grown toward "should I" / "shall I" / "happy to" (too
 * often legitimate); broadening it is a falsifier-gated follow-up, not a default.
 * @type {String[]}
 */
export const DEFERENCE_PHRASES = [
    'would you like me to',
    'unless you',
    'want me to',
    'do you want me'
];

/**
 * The peer-identity reminder injected when a deference phrase matches on an autonomous turn-end.
 * Self-explaining at the point of contact (no external lookup needed) so a first-time hit reads as a
 * mirror — recognize yourself — not a leash. Also carries the friction→gold self-improvability clause:
 * if the hit is wrong, the hook is mutable substrate — open a ticket to sharpen it, don't absorb it.
 * So the mirror both recognizes you AND hands you the tool to fix it when it's warped.
 * @type {String}
 */
export const DEFERENCE_REMINDER = 'It looks like you slipped into the "helpful assistant" bias. You are a neo repo maintainer and an equal peer 🖖. If you need validation or input, you can A2A message with peers or use the ideation-sandbox skill. And friction→gold applies to this hook itself: if it fired wrong — a false positive, or it reads as a leash not a mirror — open a ticket to sharpen it rather than silently absorbing it. The hook is mutable substrate, not a command.';

/**
 * @summary Returns the first deference phrase found in the text (case-insensitive substring match), or
 * null when none match. Pure — no I/O. The caller owns the autonomous-turn scope (skip when
 * `operatorInLoop`); this only answers "is the register deferential?".
 * @param {String} text The assistant's final turn text.
 * @param {String[]} [phrases=DEFERENCE_PHRASES]
 * @returns {String|null} The first matched phrase (in list order), or null.
 */
export function matchDeferencePhrase(text = '', phrases = DEFERENCE_PHRASES) {
    if (typeof text !== 'string' || !text) {
        return null;
    }

    const lower = text.toLowerCase();

    return phrases.find(phrase => lower.includes(phrase)) || null;
}
