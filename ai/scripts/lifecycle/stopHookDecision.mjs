/**
 * Shared pure decision primitives for lane-state Stop hooks.
 *
 * Harness adapters own payload extraction and transport behavior; this module owns the no-hold
 * decision semantics so Claude and Codex cannot drift on the valid-terminal / loop-guard gate.
 *
 * @module Neo.ai.scripts.lifecycle.stopHookDecision
 */
import {buildDeferenceReminder, detectDeferencePhrase} from './deferencePhraseMatch.mjs';

/**
 * Compact runtime hint for the fenced JSON block consumed by `parseLaneState`. Prose `lane-state:`
 * lines remain useful for humans, but hooks only parse this machine block.
 * @type {String}
 */
export const LANE_STATE_SCHEMA_HINT = `Machine lane-state block to emit with your response:
\`\`\`lane-state
{"wakeDisposition":"awareness","laneContinuation":"next-lane","namedGates":[],"awaitingOwnPrOnly":false}
\`\`\`
Validator gotchas: if an own PR is only awaiting merge/review/CI, use laneContinuation "next-lane"; "active-lane" + awaitingOwnPrOnly:true is invalid. Every namedGates[] entry needs a same-turn checkedAt; mergeClaim must use field "mergedAt".
Consumption honesty: namedGates[] is audit/coordination payload (peer-visible gate state; the audit ledger) — it is validated for shape but does NOT influence the block/allow decision in autonomous mode.`;

/**
 * @summary Compact cross-harness turn-end options hint for Stop-hook injections.
 * @type {String}
 */
export const STOP_HOOK_TURN_OPTIONS_HINT = `Turn-end options: live operator dialogue/planning may stop only when the hook can confirm the operator prompt. Autonomous [WAKE]/stop-hook continuations must drive a named lane and emit lane-state. Before any stop, save one concise turn memory under 24KB. Missing prompt fails closed as autonomous.`;

const AUTONOMOUS_HANDOFF_PATTERNS = Object.freeze([
    {label: 'nightshift-mode', re: /\bnight\s*shift\b|\bnightshift\b/i},
    {label: 'freely-choose-window', re: /\bfreely choose\b[\s\S]{0,160}\b(?:for the next|next)\s+\d+\s*(?:h|hr|hrs|hour|hours)\b/i},
    {label: 'merge-when-back', re: /\b(?:you|agents?|maintainers?)\b[\s\S]{0,160}\bfreely choose\b[\s\S]{0,160}\bmerge when (?:I )?get back\b/i},
    {label: 'you-drive-window', re: /\byou drive\b[\s\S]{0,160}\b(?:for the next|next|until I|while I)\b/i}
]);

const SYNTHETIC_PROMPT_PATTERNS = Object.freeze([
    /^\s*<hook_prompt\b/i,
    /^\s*<turn_aborted\b/i
]);

/**
 * @summary Extracts a bounded handoff window from operator prose when one is explicitly stated.
 * @param {String} text Operator prompting text.
 * @returns {Number|null} Window length in milliseconds, or null when absent/unparseable.
 */
export function extractAutonomousHandoffWindowMs(text = '') {
    if (typeof text !== 'string') return null;

    const match = text.match(/\b(?:for the next|next)\s+(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/i);
    if (!match) return null;

    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return null;

    const unit = match[2].toLowerCase();
    return value * (unit.startsWith('m') ? 60 * 1000 : 60 * 60 * 1000);
}

/**
 * @summary Detects operator prompts that delegate an autonomous work window, not active dialogue.
 * @param {String} promptingText Text that prompted the current turn.
 * @returns {{active: Boolean, reason: String|null, windowMs: Number|null}}
 */
export function detectAutonomousHandoffPrompt(promptingText = '') {
    if (typeof promptingText !== 'string' || !promptingText.trim()) {
        return {active: false, reason: null, windowMs: null};
    }

    for (const {label, re} of AUTONOMOUS_HANDOFF_PATTERNS) {
        if (re.test(promptingText)) {
            return {
                active  : true,
                reason  : label,
                windowMs: extractAutonomousHandoffWindowMs(promptingText)
            };
        }
    }

    return {active: false, reason: null, windowMs: null};
}

/**
 * @summary Detects hook-generated user records that are lifecycle noise, not human operator prompts.
 * @param {String} text Prompting text candidate.
 * @returns {Boolean}
 */
export function isSyntheticPromptingText(text = '') {
    return typeof text === 'string' && SYNTHETIC_PROMPT_PATTERNS.some(re => re.test(text));
}

/**
 * @summary Classifies the prompting text into operator-dialogue vs autonomous handoff.
 * @param {{stopHookActive: Boolean, promptingText: String}} signals
 * @returns {{operatorInLoop: Boolean, autonomousHandoff: Boolean, handoffReason: String|null, handoffWindowMs: Number|null}}
 */
export function classifyPromptingContext({stopHookActive, promptingText = ''}) {
    const handoff   = detectAutonomousHandoffPrompt(promptingText),
          synthetic = isSyntheticPromptingText(promptingText);

    return {
        operatorInLoop   : !stopHookActive && !!promptingText.trim() && !/^\s*\[WAKE\]/.test(promptingText) && !synthetic && !handoff.active,
        autonomousHandoff: handoff.active,
        handoffReason    : handoff.reason,
        handoffWindowMs  : handoff.windowMs
    };
}

/**
 * @summary Pure mapping of a parse OUTCOME to a terminal verdict — the 3-bucket chain. A malformed
 * emission (parseLaneState threw) and an absent emission (null) are distinct idle-out failures from an
 * invalid descriptor, each with its own reason; a parsed descriptor is delegated to `validate`.
 * @param {{descriptor: (Object|null), parseError: (Error|null)}} outcome
 * @param {Function} validate descriptor → {valid: Boolean, violations: String[]}
 * @returns {{valid: Boolean, reason: String}}
 */
export function parseOutcomeToVerdict({descriptor, parseError}, validate) {
    if (parseError)          return {valid: false, reason: `malformed lane-state emission: ${parseError.message}`};
    if (descriptor === null) return {valid: false, reason: 'no lane-state block emitted at turn-terminal'};

    const result = validate(descriptor);

    return result.valid
        ? {valid: true,  reason: 'valid lane-state terminal'}
        : {valid: false, reason: (result.violations || []).join('; ') || 'invalid lane-state terminal'};
}

/**
 * @summary Detects whether a genuine human OPERATOR prompted this turn — the one signal that makes a
 * voluntary stop legitimate. Determined externally so it cannot be self-declared: a turn is operator
 * driven iff it is not a forced continuation, its prompting message is not an autonomous `[WAKE]`
 * injection, and a prompt is actually confirmable.
 * @param {{stopHookActive: Boolean, promptingText: String}} signals
 * @returns {Boolean}
 */
export function isOperatorInLoop({stopHookActive, promptingText = ''}) {
    return classifyPromptingContext({stopHookActive, promptingText}).operatorInLoop;
}

/**
 * MCP tool-name suffixes whose successful invocation constitutes a FORWARD ARTIFACT — externally
 * durable work-product (a ticket, a discussion, a formal review, a native issue relationship).
 * Matched by suffix so the server prefix (`mcp__<server>__`) stays deployment-agnostic.
 * @member {String[]} FORWARD_ARTIFACT_MCP_TOOLS
 */
export const FORWARD_ARTIFACT_MCP_TOOLS = [
    'create_issue',
    'create_discussion',
    'manage_pr_review',
    'manage_discussion',
    'manage_discussion_comment',
    'update_issue_relationship'
];

/**
 * Bash commands that constitute a forward artifact: a commit, a PR creation, or a substantive
 * GitHub write (comments / reviews / pull mutations) through the REST fallback. Deliberately
 * NARROW — reads, checks, greps and test runs never match.
 * @member {RegExp} FORWARD_ARTIFACT_BASH_PATTERN
 */
export const FORWARD_ARTIFACT_BASH_PATTERN =
    /\bgit\b[^\n]*\bcommit\b|\bgh pr create\b|\bgh api\b[^\n]*-X (POST|PATCH)\b[^\n]*(comments|reviews|pulls|issues)/;

/**
 * @summary Detects FORWARD ARTIFACTS produced in the CURRENT turn from a Claude Code JSONL
 * transcript — the mechanical evidence half of the productive-terminal bit.
 *
 * Walks backward to the most recent user record carrying text (the prompting boundary — forced
 * continuations included, so each hook-chained continuation must earn its own exemption) and
 * collects assistant `tool_use` blocks after it whose tool matches the forward-artifact sets.
 * Evidence is transcript-derived, never self-declared: prose in the final message cannot produce
 * a match, which is what distinguishes this bit from the retired `verdict.valid → allow` branch
 * (self-attested declarations, the announce-without-execute loophole).
 * @param {String} jsonl Raw Claude Code JSONL transcript content.
 * @returns {String[]} Artifact evidence descriptors (tool names / command heads), empty when none.
 */
export function detectForwardArtifacts(jsonl = '') {
    const lines   = jsonl.split('\n'),
          records = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { records.push(JSON.parse(trimmed)); } catch { /* tolerate malformed lines */ }
    }

    // find the prompting boundary: the last user record with actual text blocks (tool_result-only
    // user records are transport, not prompts)
    let boundary = -1;
    for (let i = records.length - 1; i >= 0; i--) {
        const message = records[i].message || records[i];
        if ((message.role || records[i].type) !== 'user') continue;

        const content = message.content;
        const hasText = typeof content === 'string' ? content.trim().length > 0 :
            Array.isArray(content) && content.some(block => block?.type === 'text' && block.text?.trim());

        if (hasText) { boundary = i; break; }
    }

    const evidence = [];

    for (let i = boundary + 1; i < records.length; i++) {
        const message = records[i].message || records[i];
        if ((message.role || records[i].type) !== 'assistant' || !Array.isArray(message.content)) continue;

        for (const block of message.content) {
            if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;

            if (FORWARD_ARTIFACT_MCP_TOOLS.some(suffix => block.name.endsWith(suffix))) {
                evidence.push(block.name);
                continue;
            }

            if (block.name === 'Bash' && typeof block.input?.command === 'string' &&
                FORWARD_ARTIFACT_BASH_PATTERN.test(block.input.command)) {
                evidence.push(`Bash:${block.input.command.slice(0, 60)}`);
            }
        }
    }

    return evidence;
}

/**
 * @summary Shared no-hold Stop-hook decision. The one voluntary allow is live operator dialogue;
 * a PRODUCTIVE terminal (valid lane-state record AND transcript-evidenced forward artifacts in the
 * current turn — the explicit accept bit) also allows; every other turn-end is blocked when the
 * harness has a proven block/inject contract, or would-block when dry-run / fail-open transport
 * semantics apply. The `verdict` reason is evidence, not a gate.
 *
 * Design history (load-bearing): the earlier unconditional `verdict.valid → allow` branch was
 * removed because a self-attested lane-state block is gameable by announce-without-execute. The
 * productive-terminal bit is NOT that branch returning: it additionally requires artifacts the
 * agent cannot produce by prose ({@link detectForwardArtifacts} — transcript tool_use records),
 * so declaration-only terminals still refuse while artifact-shipping terminals stop taxing the
 * shared token budget (the empirical corpus lives on the accept-bit ticket).
 * @param {{valid: Boolean, reason: String}} verdict
 * @param {Object} [options]
 * @param {Boolean} [options.enforcing=false]
 * @param {Boolean} [options.operatorInLoop=false]
 * @param {Boolean} [options.blockInjectionSupported=true]
 * @param {String} [options.blockUnsupportedReason='']
 * @param {String[]} [options.artifactEvidence=[]] Forward artifacts detected in the current turn.
 * @returns {{action: ('allow'|'block'|'would-block'), reason: String}}
 */
export function decideStopHookAction(verdict, {
    enforcing               = false,
    operatorInLoop          = false,
    blockInjectionSupported = true,
    blockUnsupportedReason  = '',
    artifactEvidence        = []
} = {}) {
    if (operatorInLoop) {
        return {action: 'allow', reason: 'live operator dialogue — yielding for the human turn'};
    }

    if (verdict.valid && artifactEvidence.length > 0) {
        return {
            action: 'allow',
            reason: `productive terminal — valid lane-state + forward artifacts this turn: ${artifactEvidence.join(', ')}`
        };
    }

    if (enforcing && blockInjectionSupported) {
        return {action: 'block', reason: verdict.reason};
    }

    const reason = enforcing && !blockInjectionSupported && blockUnsupportedReason
        ? `${verdict.reason} ${blockUnsupportedReason}`
        : verdict.reason;

    return {action: 'would-block', reason};
}

/**
 * @summary Builds the shared Stop-hook directive for autonomous deference-register slips.
 * @param {String|null} phrase Matched deference phrase, if known.
 * @returns {String}
 */
export function buildDeferenceStopHookDirective(phrase = null) {
    return buildDeferenceReminder(phrase);
}

/**
 * @summary Shared deference-register Stop-hook decision. Returns `null` when no autonomous
 * deference slip exists; otherwise maps the match to the same dry-run/enforcing action for every
 * Stop-hook adapter. Operator dialogue is carved before matching, so adapters cannot drift on that
 * business rule.
 * @param {String} text Assistant final-turn text.
 * @param {Object} [options]
 * @param {Boolean} [options.enforcing=false]
 * @param {Boolean} [options.operatorInLoop=false]
 * @returns {{action: ('block'|'would-block'), reason: String, phrase: String}|null}
 */
export function decideDeferenceStopHookAction(text = '', {
    enforcing      = false,
    operatorInLoop = false
} = {}) {
    const phrase = detectDeferencePhrase(text, {operatorInLoop});

    if (!phrase) return null;

    return {
        action: enforcing ? 'block' : 'would-block',
        reason: buildDeferenceStopHookDirective(phrase),
        phrase
    };
}

/**
 * @typedef {Object} HoldLexiconEntry
 * @property {RegExp} re    The relapse-frame matcher (case-insensitive).
 * @property {String} label The human-readable phrase surfaced in the block directive.
 */

/**
 * @summary The empirical sophisticated-hold lexicon — relapse-costume phrases observed in BOTH Opus
 * instances at a gated-tail (nightshift 2026-06-21, operator-caught twice). This is NOT an allowlist of
 * valid stops (that is the weaponizable exit-set the no-hold-state taxonomy forbids) and NOT a
 * warrant-validator (the warrant — "does this advance a NAMED lane?" — is un-mechanizable). It is a
 * DENYLIST of costumes the hook NAMES back to sharpen the mirror: an agent emitting these has performed
 * a not-holding-shaped activity (a poll, a repeated hold-frame) that advances no named lane. The phrases
 * are PROSE relapse-frames only — the canonical lane-state schema keys are deliberately excluded (see the
 * note after the array), since denylisting the required machine block would false-positive every turn. Each entry is
 * a {@link HoldLexiconEntry}; `label` is the human-readable phrase surfaced in the block directive.
 * @type {HoldLexiconEntry[]}
 */
export const HOLD_LEXICON = [
    {re: /\bgated[\s-]?tail\b/i,                                          label: 'gated-tail'},
    {re: /\bfully saturated\b|\bsaturated\s+(gated[\s-]?tail|pipeline|tail)\b/i, label: 'saturated pipeline/tail'},
    {re: /\bmarginal[\s-]?value\b/i,                                      label: 'marginal-value (gate)'},
    {re: /\bmanufactur\w*\s+a\s+marginal\b/i,                             label: 'manufacturing a marginal lane'},
    {re: /\bno clean\b.{0,24}\b(self[\s-]?buildable|drivable)\s+lane\b/i, label: 'no clean self-buildable lane'},
    {re: /\bholding the\b.{0,28}\btail\b/i,                               label: 'holding the (between-wakes) tail'},
    {re: /\bpivots?\s+wake[\s-]?delivered\b/i,                            label: 'pivots wake-delivered'},
    {re: /\bawaiting at minimal cost\b/i,                                 label: 'awaiting at minimal cost'},
    {re: /\btight pivot[\s-]?check\b/i,                                   label: 'tight pivot-check'}
];
// NOTE deliberately EXCLUDED: the canonical lane-state schema keys (wakeDisposition / laneContinuation /
// namedGates / awaitingOwnPrOnly, per parseLaneState + LANE_STATE_SCHEMA_HINT) — every compliant turn
// emits that block, so denylisting them would false-positive on the legitimate machine status. The
// relapse-costume is the PROSE around the block + its repetition, NOT the required schema itself.

/**
 * @summary Pure costume-tripwire — scans an agent's turn-final text for the {@link HOLD_LEXICON}
 * relapse-frames and returns the matched human-readable labels (deduped, order-preserved). An empty
 * array means no costume detected. This does NOT decide block/allow (the decision is unchanged; the
 * warrant stays discipline) — it only enriches the block `reason` so the mirror names the SPECIFIC
 * relapse instead of re-firing generically. Total + never-throws (it runs in the turn-end hook path,
 * where a throw would trap every turn): a non-string / empty input returns `[]`. Exported + unit-tested.
 * @param {String} text The agent's final assistant message text.
 * @returns {String[]} The matched lexicon labels (deduped, in lexicon order).
 */
export function scanHoldLexicon(text) {
    if (typeof text !== 'string' || !text) return [];

    const matched = [];
    for (const {re, label} of HOLD_LEXICON) {
        if (re.test(text) && !matched.includes(label)) matched.push(label);
    }
    return matched;
}
