import {getDueTask as getSummaryDueTask}             from './summary.mjs';
import {getDueTask as getBackupDueTask}              from './backup.mjs';
import {getDueTask as getDreamDueTask}               from './dream.mjs';
import {getDueTask as getGoldenPathDueTask}          from './goldenPath.mjs';
import {getDueTask as getPrimaryDevSyncDueTask}      from './primaryDevSync.mjs';
import {getDueTask as getSwarmHeartbeatDueTask}      from './swarmHeartbeat.mjs';

/**
 * Coordinator-descriptor registry for the Orchestrator scheduling pipeline.
 *
 * Each descriptor maps a logical scheduling lane to:
 *   - `taskName`         — stable identity for state, lease, and health-record keying
 *   - `executionKind`    — dispatch discriminator for `Orchestrator#execute(winner)` (HOW-dispatched)
 *   - `maintenanceClass` — backpressure-policy bucket for `pickNextCandidate` (backpressure bucket)
 *   - `deploymentScope`  — deployment-eligibility axis for `filterDeploymentEligibility` (WHERE-eligible):
 *                          `'local-only'` (never in cloud) | `'cloud-safe'` (anywhere; default) |
 *                          `'cloud-only'` (cloud only). ORTHOGONAL to `executionKind` (HOW) and
 *                          `maintenanceClass` (backpressure) — do not overload those. The picker's
 *                          deployment gate reads this against `policyContext.deploymentMode`, whose
 *                          value is the SAME `AiConfig.orchestrator.deploymentMode` SSOT that
 *                          `Orchestrator.resolveDeploymentEnabled`/`resolveCloudOnlyEnabled` read, so
 *                          the picker-filter and the descriptor's own `enables.*` daemon-getter gate
 *                          (where one exists) stay consistent-by-construction. Absent → `'cloud-safe'`.
 *   - `backpressure`     — interaction rule with concurrent heavy maintenance
 *   - `dependencies`     — task names that must NOT be running before this one starts
 *   - `getDueTask`       — pure-function trigger projection (no I/O, no state writes)
 *
 * The `getDueTask` closure adapts the uniform `context` passed by the collector to each
 * scheduling module's specific destructure shape. This adapter lives inside the descriptor
 * so the collector can remain pure iteration rather than branch on task-specific shapes.
 *
 * Continuous tasks (`chroma`, `bridgeDaemon`, `mlx`) are intentionally NOT in this registry
 * — they are supervisor-restart-cooldown tasks handled directly in `Orchestrator#poll()`
 * before the cadence-driven pipeline runs. They have no cadence trigger, no due-check, and
 * no backpressure interaction. Forcing them into the descriptor model would require a
 * `maintenanceClass: 'continuous'` discriminator the picker would just bypass — pure ceremony.
 *
 * @see Orchestrator#poll
 * @see collectDueCandidates
 * @see pickNextCandidate
 */
export const TASK_REGISTRY = Object.freeze([
    {
        taskName        : 'summary',
        executionKind   : 'supervised-child-process',
        maintenanceClass: 'continuous',
        deploymentScope : 'cloud-safe',
        backpressure    : 'none',
        dependencies    : [],
        getDueTask({db, state, now, intervals, hooks}) {
            return getSummaryDueTask({
                db,
                state,
                now,
                summarySweepIntervalMs: intervals.summarySweep,
                log                   : hooks.log
            });
        }
    },
    {
        taskName        : 'kbSync',
        executionKind   : 'supervised-child-process',
        maintenanceClass: 'heavy',
        // 'cloud-safe', NOT 'local-only': KB-sync is a cloud-CAPABLE lane that merely defaults off
        // in cloud. Its `localOnly.kbSyncEnabled` override (consumed via `enables.kbSync` below)
        // lets a cloud operator opt it back in. `deploymentScope` is a STATIC field — it cannot see
        // that override; tagging this 'local-only' would HARD-drop kbSync in cloud even when the
        // operator re-enabled it, drifting the static picker-gate from the override-aware getter.
        // The override-aware suppression already lives in `enables.kbSync`; the picker gate is for
        // lanes that must NEVER run in cloud regardless of config (see swarm-heartbeat).
        deploymentScope : 'cloud-safe',
        backpressure    : 'exclusive-heavy',
        dependencies    : [],
        getDueTask({state, now, intervals, enables}) {
            if (!enables.kbSync) return null;
            const lastRunAt  = state.kbSync?.lastRunAt ?? 0;
            const intervalMs = intervals.kbSync;
            if (intervalMs > 0 && now - lastRunAt >= intervalMs) {
                return {
                    taskName: 'kbSync',
                    source  : 'periodic-sync',
                    reason  : `periodic-sync:${intervalMs}`
                };
            }
            return null;
        }
    },
    {
        taskName        : 'backup',
        executionKind   : 'supervised-child-process',
        maintenanceClass: 'heavy',
        deploymentScope : 'cloud-safe',
        backpressure    : 'exclusive-heavy',
        dependencies    : [],
        getDueTask({state, now, intervals}) {
            return getBackupDueTask({
                state,
                now,
                backupIntervalMs: intervals.backup
            });
        }
    },
    {
        taskName        : 'primary-dev-sync',
        executionKind   : 'service-runner',
        maintenanceClass: 'continuous',
        // 'cloud-safe', NOT 'local-only': same rationale as kbSync. The lane is `resolveDeploymentEnabled`-
        // gated (defaults off in cloud) but cloud-RE-ENABLABLE via `localOnly.primaryDevSyncEnabled`,
        // consumed through `enables.primaryDevSync` below. A static 'local-only' would drift from that
        // override-aware getter. The override-aware off-in-cloud suppression already lives in the getter.
        deploymentScope : 'cloud-safe',
        backpressure    : 'none',
        dependencies    : [],
        getDueTask({state, now, intervals, enables}) {
            return getPrimaryDevSyncDueTask({
                state,
                now,
                intervalMs: intervals.primaryDevSync,
                enabled   : enables.primaryDevSync
            });
        }
    },
    {
        taskName        : 'dream',
        executionKind   : 'in-process-async',
        maintenanceClass: 'graph-dependent',
        deploymentScope : 'cloud-safe',
        backpressure    : 'after-heavy',
        dependencies    : [],
        getDueTask({state, now, intervals}) {
            return getDreamDueTask({
                state                 : state.dream ?? {},
                now,
                dreamIntervalMs       : intervals.dream,
                dreamOverflowThreshold: intervals.dreamOverflowThreshold
            });
        }
    },
    {
        taskName        : 'golden-path',
        executionKind   : 'in-process-async',
        maintenanceClass: 'graph-dependent',
        // 'cloud-safe': the golden-path lane itself runs under any deployment profile (no
        // `resolveDeploymentEnabled` lane gate). Only the `goldenPathRepoEnrichmentEnabled` SUB-flag is
        // local-defaulted, and that toggles enrichment BEHAVIOR inside the lane, not lane eligibility.
        deploymentScope : 'cloud-safe',
        backpressure    : 'after-heavy',
        dependencies    : ['dream'],
        getDueTask({state, now, intervals}) {
            return getGoldenPathDueTask({
                state               : state['golden-path'] ?? {},
                now,
                goldenPathIntervalMs: intervals.goldenPath
            });
        }
    },
    {
        taskName        : 'swarm-heartbeat',
        executionKind   : 'in-process-async',
        maintenanceClass: 'lightweight-signal',
        // 'local-only': the swarm-heartbeat pulse drives local wake-substrate delivery (local adapters
        // / desktop wake dispatch) that has no tenant-cloud execution path — it must NEVER fire in a
        // tenant-cloud poll. This is the orchestrator's "local logic must not fire in cloud" gate: with
        // one Orchestrator polling N tenant repos in cloud, `filterDeploymentEligibility` drops this
        // descriptor before candidacy. Consistent with its
        // `resolveDeploymentEnabled('swarmHeartbeatEnabled')` getter (consumed via `enables.swarmHeartbeat`
        // below), which is also false in cloud — both read the one `deploymentMode` SSOT, so the picker
        // gate and the daemon getter agree by construction.
        deploymentScope : 'local-only',
        backpressure    : 'none',
        dependencies    : [],
        getDueTask({state, now, intervals, enables, hooks}) {
            if (!enables.swarmHeartbeat) return null;
            if (hooks.swarmHeartbeatInitFailed) return null;
            return getSwarmHeartbeatDueTask({
                state                   : state['swarm-heartbeat'] ?? {},
                now,
                swarmHeartbeatIntervalMs: intervals.swarmHeartbeat
            });
        }
    }
]);
