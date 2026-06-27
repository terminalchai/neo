import {appendFile, mkdir, readFile, rename, stat, writeFile} from 'fs/promises';
import path                                                   from 'path';

/**
 * @module ai/services/memory-core/helpers/healEventLedgerStore
 * @summary Durable append-only ledger for autonomous self-heal events — the observability sink for the
 * data-recovery actuator (the dispatch outcomes), the accepted-loss settlements, and the freeze →
 * auto-unfreeze cycle. Under the zero-operator-ack mandate the immune system never blocks on a human, so the
 * ledger is how an operator (when present) reviews what the system healed, froze, or contained — asynchronously,
 * never as a gate. `summarizeHealLedger` folds the append-only stream into a queryable status surface
 * (counts + the currently-frozen set) without a second source of truth. Mirrors the `acceptedLossAuditStore`
 * JSONL shape: I/O at the edge only, deterministic content.
 */

const HEAL_LEDGER_FILENAME = 'heal-events.jsonl';

/**
 * Event types the ledger recognises for the folded status surface. `freeze` adds a collection to the
 * currently-frozen set; `unfreeze` removes it; everything else is a point-in-time heal/containment record.
 * @type {{FREEZE: String, UNFREEZE: String}}
 */
export const HEAL_LEDGER_FROZEN_TRANSITIONS = Object.freeze({FREEZE: 'freeze', UNFREEZE: 'unfreeze'});

/**
 * Cap on retained point-in-time events after a prune. Generous observability headroom while keeping the
 * folded status surface O(bounded), not O(weeks-of-growth). State-bearing freezes (currently-frozen) are
 * retained ON TOP of this cap, so the count can briefly exceed it by the (small) frozen-set size.
 * @type {Number}
 */
export const MAX_HEAL_LEDGER_EVENTS = 2000;
/**
 * Byte high-water that triggers an amortized prune on append. Set well above {@link MAX_HEAL_LEDGER_EVENTS}'
 * footprint so a prune reduces the file far below the trigger (the next prune is then many appends away —
 * amortized-O(1) appends). Stat-gated (O(1)), not line-counted (O(n)).
 * @type {Number}
 */
const HEAL_LEDGER_PRUNE_TRIGGER_BYTES = 2 * 1024 * 1024;

/**
 * @summary The JSONL ledger path within a state directory.
 * @param {String} dir
 * @returns {String}
 */
export function getHealLedgerFilePath(dir) {
    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError('getHealLedgerFilePath: dir is required');
    }
    return path.join(dir, HEAL_LEDGER_FILENAME);
}

/**
 * @summary Appends one heal-event entry to the durable JSONL ledger (creating the dir if needed). Stamps
 * `at` from the injected clock when absent so every entry is time-ordered.
 * @param {Object} entry A JSON-serializable heal event (`{type, collection, status, detail, at?}`).
 * @param {Object} options
 * @param {String} options.dir The durable state directory.
 * @param {Number} [options.now] Epoch ms used to stamp `at` when the entry omits it.
 * @returns {Promise<String>} The ledger file path written to.
 * @throws {TypeError} when `entry` is not an object or `dir` is missing/empty.
 */
export async function appendHealEvent(entry, {dir, now} = {}) {
    if (!entry || typeof entry !== 'object') {
        throw new TypeError('appendHealEvent: entry object is required');
    }
    if (typeof dir !== 'string' || dir.length === 0) {
        throw new TypeError('appendHealEvent: dir is required');
    }

    const stamped = {...entry, at: Number.isFinite(entry.at) ? entry.at : (Number.isFinite(now) ? now : null)};

    await mkdir(dir, {recursive: true});
    const filePath = getHealLedgerFilePath(dir);
    await appendFile(filePath, `${JSON.stringify(stamped)}\n`, 'utf8');

    // Self-bound (the weeks-bar): an observability sink must cap its own growth — it cannot rely on a consumer
    // to prune. `stat` is O(1), so appends stay amortized-O(1); the O(n) prune fires only when the file crosses
    // the byte high-water. Best-effort: a prune failure must NEVER fail the append (the event is already durable).
    try {
        if ((await stat(filePath)).size > HEAL_LEDGER_PRUNE_TRIGGER_BYTES) {
            await pruneHealLedger({dir});
        }
    } catch (error) {
        // prune is best-effort; the append already succeeded — observability must not break the recovery loop
    }

    return filePath;
}

/**
 * @summary Reads all heal-event entries (oldest → newest). A missing ledger returns `[]` (nothing healed yet);
 * a corrupt line is skipped rather than crashing the read (fail-safe — observability must never break the loop).
 * @param {Object} options
 * @param {String} options.dir The durable state directory.
 * @returns {Promise<Object[]>} The parsed events in append order.
 */
export async function readHealLedger({dir} = {}) {
    let text;

    try {
        text = await readFile(getHealLedgerFilePath(dir), 'utf8');
    } catch (error) {
        return []; // ENOENT or any unreadable ledger → nothing recorded yet
    }

    const events = [];
    for (const line of text.split('\n')) {
        if (!line) continue;
        try {
            events.push(JSON.parse(line));
        } catch (error) {
            // skip a corrupt line — a partial write must not break the whole status surface
        }
    }
    return events;
}

/**
 * @summary Bounds the append-only ledger so it cannot grow without limit over the weeks-bar — an observability
 * sink must self-bound (it cannot rely on a consumer to prune; the unbounded-growth class of the orchestrator
 * log). Retains the most-recent `maxEvents` events PLUS every `freeze` whose collection is STILL in the
 * currently-frozen set: those freezes are STATE-bearing — dropping a still-in-effect one would silently
 * un-freeze the collection in {@link summarizeHealLedger}'s fold (a correctness bug, not just lost history).
 * Rewrites atomically (tmp + rename) in `at`-order so a crash mid-prune cannot corrupt the ledger and the
 * append-order≡time-order contract holds. Fail-safe by caller: a parse error in `readHealLedger` already
 * degrades to `[]`, so a corrupt ledger prunes to nothing rather than crashing the loop.
 * @param {Object} options
 * @param {String} options.dir The durable state directory.
 * @param {Number} [options.maxEvents=MAX_HEAL_LEDGER_EVENTS] Cap on retained point-in-time events.
 * @returns {Promise<{kept: Number, dropped: Number}>} Counts after the prune (a no-op returns `dropped: 0`).
 */
export async function pruneHealLedger({dir, maxEvents = MAX_HEAL_LEDGER_EVENTS} = {}) {
    const events = await readHealLedger({dir});

    if (events.length <= maxEvents) {
        return {kept: events.length, dropped: 0};
    }

    const atOf = event => Number.isFinite(event?.at) ? event.at : -Infinity,
          // The currently-frozen set folded from the FULL stream — its freezes must survive the prune.
          frozen     = new Set(summarizeHealLedger(events).currentlyFrozen),
          // Most-recent `maxEvents` by time (same object refs as `events`, so the Set dedup below is by identity).
          recent     = [...events].sort((a, b) => atOf(b) - atOf(a)).slice(0, maxEvents),
          keptSet    = new Set(recent);

    for (const event of events) {
        if (event?.type === HEAL_LEDGER_FROZEN_TRANSITIONS.FREEZE &&
            typeof event.collection === 'string' && frozen.has(event.collection)) {
            keptSet.add(event); // force-keep a state-bearing freeze even if older than the recent window
        }
    }

    const kept     = [...keptSet].sort((a, b) => atOf(a) - atOf(b)),
          filePath = getHealLedgerFilePath(dir),
          tmpPath  = `${filePath}.tmp`;

    await writeFile(tmpPath, kept.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8');
    await rename(tmpPath, filePath); // atomic swap — a crash mid-write leaves the original ledger intact

    return {kept: kept.length, dropped: events.length - kept.length};
}

/**
 * @summary Folds a heal-event stream into the queryable immune-system status surface: totals, counts by
 * status and by type, the currently-frozen set (freeze adds, unfreeze removes — last transition wins), and the
 * latest event timestamp. Pure — no I/O; the caller reads the ledger then summarizes.
 * @param {Object[]} [events=[]] The heal events (as read from the ledger).
 * @returns {Object} `{total, byStatus, byType, currentlyFrozen, lastEventAt}`.
 */
export function summarizeHealLedger(events = []) {
    const atOf = event => Number.isFinite(event?.at) ? event.at : -Infinity,
          // Fold the frozen-set in TIME order, not append order — backfill / out-of-order / concurrent producers
          // must not flip "last transition wins" the wrong way. Stable sort keeps untimed events (at=-Infinity)
          // ahead of timed ones, so any timed transition overrides an untimed one.
          rows     = (Array.isArray(events) ? events : []).slice().sort((a, b) => atOf(a) - atOf(b)),
          byStatus = {},
          byType   = {},
          frozen   = new Set();

    let lastEventAt = null;

    for (const event of rows) {
        if (!event || typeof event !== 'object') continue;

        const status = typeof event.status === 'string' ? event.status : 'unknown',
              type   = typeof event.type   === 'string' ? event.type   : 'unknown';

        byStatus[status] = (byStatus[status] ?? 0) + 1;
        byType[type]     = (byType[type] ?? 0) + 1;

        if (typeof event.collection === 'string' && event.collection.length > 0) {
            if (type === HEAL_LEDGER_FROZEN_TRANSITIONS.FREEZE) {
                frozen.add(event.collection);
            } else if (type === HEAL_LEDGER_FROZEN_TRANSITIONS.UNFREEZE) {
                frozen.delete(event.collection);
            }
        }

        if (Number.isFinite(event.at) && (lastEventAt === null || event.at > lastEventAt)) {
            lastEventAt = event.at;
        }
    }

    return {
        total          : rows.length,
        byStatus,
        byType,
        currentlyFrozen: [...frozen].sort(),
        lastEventAt
    };
}

/**
 * @summary Filters a heal-event stream into a queryable view — the "what happened" surface that complements
 * `summarizeHealLedger`'s folded counts. Pure: restrict by an optional inclusive time window, event types,
 * collections, and statuses; returns newest-first (by `at`), capped at `limit`. A non-object entry, or one
 * outside a requested time window, is dropped; an untimed event is excluded when a time bound is requested.
 * @param {Object[]} [events=[]] The heal events (as read from the ledger).
 * @param {Object} [options]
 * @param {Number} [options.sinceMs] Lower bound (inclusive) on `at`.
 * @param {Number} [options.untilMs] Upper bound (inclusive) on `at`.
 * @param {String[]} [options.types] Restrict to these event types (e.g. `['freeze', 'unfreeze']`).
 * @param {String[]} [options.collections] Restrict to these collections.
 * @param {String[]} [options.statuses] Restrict to these statuses (e.g. `['failed']`).
 * @param {Number} [options.limit] Max events returned (newest-first); omitted → all matches.
 * @returns {Object[]} The matching events, newest-first.
 */
export function queryHealLedger(events = [], {sinceMs, untilMs, types, collections, statuses, limit} = {}) {
    const rows      = Array.isArray(events) ? events : [],
          typeSet   = Array.isArray(types)       && types.length       ? new Set(types)       : null,
          collSet   = Array.isArray(collections) && collections.length ? new Set(collections) : null,
          statusSet = Array.isArray(statuses)    && statuses.length    ? new Set(statuses)    : null;

    const filtered = rows.filter(event => {
        if (!event || typeof event !== 'object')                                            return false;
        if (Number.isFinite(sinceMs) && !(Number.isFinite(event.at) && event.at >= sinceMs)) return false;
        if (Number.isFinite(untilMs) && !(Number.isFinite(event.at) && event.at <= untilMs)) return false;
        if (typeSet   && !typeSet.has(event.type))         return false;
        if (collSet   && !collSet.has(event.collection))   return false;
        if (statusSet && !statusSet.has(event.status))     return false;
        return true;
    });

    // Newest-first by `at`; untimed events (-Infinity) sink to the end (Array.sort is stable in V8).
    filtered.sort((a, b) => (Number.isFinite(b.at) ? b.at : -Infinity) - (Number.isFinite(a.at) ? a.at : -Infinity));

    return Number.isFinite(limit) && limit >= 0 ? filtered.slice(0, limit) : filtered;
}
