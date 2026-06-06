/**
 * Pure policy picker for the Orchestrator scheduling pipeline.
 *
 * Takes the collector's due-candidates array and applies a sequence of policy filters,
 * then selects at most one winner per poll cycle. Each filter is a pure function
 * `Array<candidate> → Array<candidate>`; the pipeline composes them in priority order.
 *
 * Stage order (matters — earlier stages narrow the candidate set before later stages):
 *   1. `filterDeploymentEligibility`    — drop candidates whose `deploymentScope` is ineligible for
 *                                         the current `policyContext.deploymentMode` (FIRST: the most
 *                                         fundamental hard gate — a deployment-ineligible task is not
 *                                         a candidate at all, regardless of running/dependency state)
 *   2. `filterAlreadyRunning`           — drop candidates whose task is already in `runningTasks`
 *   3. `filterExclusiveHeavyConflict`   — drop heavy candidates if another heavy is running
 *   4. `filterUnmetDependencies`        — drop candidates whose `dependencies` are in `runningTasks`
 *   5. `selectFirstCandidate`           — pick the first remaining (registry-order priority)
 *
 * **NO state mutation.** This module reads `runningTasks` + `policyContext` but never
 * writes to `TaskStateService`, `HealthService`, or lease state. Caller is responsible
 * for state transitions when the winner actually executes.
 *
 * **Continuous tasks (chroma, bridgeDaemon, mlx) are NOT handled here** — those are
 * supervisor-restart-cooldown tasks handled directly in `Orchestrator#poll()` before
 * this pipeline runs. See `registry.mjs` head comment for the design rationale.
 *
 * @param {Object} options
 * @param {Array<Object>} options.candidates Due candidates from `collectDueCandidates`.
 * @param {Set<String>|Array<String>} options.runningTasks Task names currently running
 *   (per `TaskStateService.getRunning()` or equivalent).
 * @param {Object} options.policyContext Additional policy state read by the filter stages.
 *   - `deploymentMode` ({@link filterDeploymentEligibility}) — `'cloud'` | `'local'` cloud-truth
 *     from `AiConfig.orchestrator.deploymentMode`, passed by the caller (`Orchestrator#poll`).
 *     The SAME `deploymentMode` SSOT that `Orchestrator.resolveDeploymentEnabled` /
 *     `resolveCloudOnlyEnabled` read, so the picker-filter and the daemon-getters cannot drift.
 *   - `runningHeavyTasks` ({@link filterExclusiveHeavyConflict}) — Set of running heavy task names.
 * @returns {Object|null} The winning candidate, or null if no candidate survives the pipeline.
 */
export function pickNextCandidate({candidates, runningTasks, policyContext = {}}) {
    const runningSet = runningTasks instanceof Set ? runningTasks : new Set(runningTasks);

    const stages = [
        candidates => filterDeploymentEligibility(candidates, policyContext),
        candidates => filterAlreadyRunning(candidates, runningSet),
        candidates => filterExclusiveHeavyConflict(candidates, policyContext),
        candidates => filterUnmetDependencies(candidates, runningSet)
    ];

    let remaining = candidates;
    for (const stage of stages) {
        remaining = stage(remaining);
        if (remaining.length === 0) return null;
    }

    return selectFirstCandidate(remaining);
}

/**
 * Deployment-eligibility hard gate — the orchestrator's "local logic must not fire in cloud"
 * boundary. Drops candidates whose `descriptor.deploymentScope` is ineligible for the current
 * deployment profile, BEFORE any running/heavy/dependency stage runs.
 *
 * Symmetric, mirroring `Orchestrator.resolveDeploymentEnabled` / `resolveCloudOnlyEnabled`:
 *   - cloud poll (`deploymentMode === 'cloud'`)  → drop `'local-only'` (keep `cloud-safe`/`cloud-only`)
 *   - local poll (anything else)                  → drop `'cloud-only'`  (keep `cloud-safe`/`local-only`)
 *
 * `'cloud-safe'` (the descriptor default for an absent `deploymentScope`) always passes.
 *
 * **Hazard boundary:** with one Orchestrator polling N tenant repos in cloud,
 * `deploymentMode === 'cloud'` drops every `'local-only'` descriptor before candidacy, so a local-only
 * task (e.g. swarm-heartbeat via local adapters) can NEVER fire in a tenant-cloud poll.
 *
 * **PURE — no config read.** The cloud-truth arrives via `policyContext.deploymentMode`; the caller
 * (`Orchestrator#poll`) reads `AiConfig.orchestrator.deploymentMode` (the same SSOT the daemon getters
 * `resolveDeploymentEnabled`/`resolveCloudOnlyEnabled` read) and passes it in. A parallel config-read
 * here would re-derive a value that already has one source of truth and let the two drift. An absent
 * `policyContext.deploymentMode` is treated as non-cloud (local), so the gate fails safe toward the
 * maintainer-checkout profile rather than silently behaving as cloud.
 *
 * @param {Array<Object>} candidates
 * @param {Object} policyContext
 * @param {String} [policyContext.deploymentMode] `'cloud'` | `'local'` (or undefined → local).
 * @returns {Array<Object>}
 */
function filterDeploymentEligibility(candidates, policyContext) {
    const isCloud = policyContext.deploymentMode === 'cloud';
    return candidates.filter(candidate => {
        const scope = candidate.descriptor.deploymentScope ?? 'cloud-safe';
        return isCloud ? scope !== 'local-only'   // cloud poll: drop local-only
                       : scope !== 'cloud-only';  // local poll: drop cloud-only
    });
}

/**
 * Drops candidates whose task is already in the running set.
 * Same-task back-to-back execution is prevented by the per-task `lastRunAt` cooldown
 * that the descriptor's `getDueTask` already enforces; this filter handles the case
 * where a long-running task's poll-cycle overlap surfaces the same candidate twice.
 */
function filterAlreadyRunning(candidates, runningSet) {
    return candidates.filter(candidate => !runningSet.has(candidate.taskName));
}

/**
 * Heavy-class candidates (`maintenanceClass: 'heavy'`) require exclusive heavy access.
 * If ANY task with `maintenanceClass: 'heavy'` is already running, drop all heavy
 * candidates from this poll cycle.
 *
 * The caller must pre-compute `runningHeavyTasks` (a Set of currently-running task names
 * whose descriptors carry `maintenanceClass: 'heavy'`) and pass it via `policyContext`.
 * The picker cannot derive this from `runningSet` alone because running tasks are just
 * names — they have no descriptor metadata. The caller owns the registry lookup.
 *
 * Lightweight, continuous, and graph-dependent candidates are unaffected by this filter.
 */
function filterExclusiveHeavyConflict(candidates, policyContext) {
    const runningHeavy = policyContext.runningHeavyTasks;
    if (!runningHeavy || runningHeavy.size === 0) return candidates;

    return candidates.filter(candidate => candidate.descriptor.maintenanceClass !== 'heavy');
}

/**
 * Drops candidates whose declared `dependencies` (other task names) are currently running.
 * Example: `golden-path` declares `dependencies: ['dream']` so it waits until dream
 * finishes before scheduling its own pass.
 *
 * Dependencies are static per descriptor; same-poll handoffs (a dependency started AND
 * its dependent both due in the same poll) are handled by the caller — the picker only
 * sees the running set at pipeline-entry time. Caller may re-collect after starting a
 * dependency to allow same-poll handoff.
 */
function filterUnmetDependencies(candidates, runningSet) {
    return candidates.filter(candidate => {
        const deps = candidate.descriptor.dependencies || [];
        return deps.every(dep => !runningSet.has(dep));
    });
}

/**
 * Selects the first candidate from the filtered list. Registry order is the priority:
 * earlier descriptors win ties. Adjust `TASK_REGISTRY` order to change priority.
 */
function selectFirstCandidate(candidates) {
    return candidates[0] ?? null;
}
