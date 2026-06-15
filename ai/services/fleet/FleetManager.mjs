import path                    from 'path';
import {fileURLToPath}         from 'url';
import Base                    from '../../../src/core/Base.mjs';
import FleetLifecycleService   from './FleetLifecycleService.mjs';
import {inspectFleetRepos}     from './inspectFleetRepos.mjs';
import {removeAgentRepo}       from './removeAgentRepo.mjs';
import {startAgentProvisioned} from './startAgentProvisioned.mjs';

const
    __filename = fileURLToPath(import.meta.url),
    __dirname  = path.dirname(__filename);

/**
 * @class Neo.ai.services.fleet.FleetManager
 * @extends Neo.core.Base
 * @singleton
 *
 * @summary
 * The Brain-side (Node-only) Fleet Manager control-plane facade — the surface-independent service
 * layer that resolves the managed checkout root ONCE and exposes the operator operations turnkey, so
 * any surface (an MCP control-plane, the settings pane) sits *thinly* on top rather than re-resolving
 * `managedRoot` or re-wiring the registry / lifecycle singletons at each call site.
 *
 * It **composes** the merged Fleet Manager primitives without modifying them:
 * - `startAgent(id)` → {@link Neo.ai.services.fleet.startAgentProvisioned} (provision-then-start);
 * - `fleetRepoStatus()` → {@link Neo.ai.services.fleet.inspectFleetRepos} (fleet repo observability),
 *
 * each fed the resolved `managedRoot` + the lifecycle service — the registry is derived from the
 * lifecycle service (`getRegistry`), so there is one source of truth. `getManagedRoot` follows the
 * registry's `getDataDir` precedent: the `managedRoot` field, then the `NEO_FLEET_MANAGED_ROOT` env,
 * then a `__dirname`-relative default — no hidden fallback.
 *
 * The injectable seams (`lifecycleService`, `provisionAndStartFn`, `repoStatusFn` — default-real,
 * mirroring `FleetLifecycleService`'s `spawnFn` / `registry`) let the resolution + wiring be unit-proven
 * without standing up real fs / git / process spawn. The operator-facing **surface** (MCP control-plane
 * vs settings-pane wiring) is a separate leaf that consumes this facade — it is not part of it.
 */
class FleetManager extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.FleetManager'
         * @protected
         */
        className: 'Neo.ai.services.fleet.FleetManager',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * The absolute fleet-managed checkout root. `null` ⇒ resolved (env, then a `__dirname`-relative
     * default) via {@link getManagedRoot}. Set a per-tenant / temp path to override. A **plain field**,
     * not reactive config — nothing observes/binds it, mirroring the sibling `FleetLifecycleService`'s
     * `credentialEnvVar` / `bridgeTokenEnvVar` tunables.
     * @member {String|null} managedRoot=null
     */
    managedRoot = null
    /**
     * Lifecycle collaborator. Defaults (via {@link getLifecycleService}) to the `FleetLifecycleService`
     * singleton; inject a stub for tests. A plain field — the sibling-precedent shape for an injectable
     * seam (`FleetLifecycleService.registry`), not reactive config.
     * @member {Object|null} lifecycleService=null
     */
    lifecycleService = null
    /**
     * Provision-then-start composer seam. Defaults (via {@link getProvisionAndStartFn}) to
     * `startAgentProvisioned`; inject a recording stub for tests. Plain field, mirroring
     * `FleetLifecycleService.spawnFn`.
     * @member {Function|null} provisionAndStartFn=null
     */
    provisionAndStartFn = null
    /**
     * Fleet repo-status aggregator seam. Defaults (via {@link getRepoStatusFn}) to `inspectFleetRepos`;
     * inject a recording stub for tests. Plain field.
     * @member {Function|null} repoStatusFn=null
     */
    repoStatusFn = null
    /**
     * Destructive checkout-removal seam. Defaults (via {@link getRemoveRepoFn}) to `removeAgentRepo`;
     * inject a recording stub for tests. Plain field, mirroring the other composer seams. Only the
     * destructive `removeAgent({removeRepo:true})` path uses it.
     * @member {Function|null} removeRepoFn=null
     */
    removeRepoFn = null
    /**
     * Memory-Core reconciliation seam — the archive-by-`agentIdentity` op:
     * `({agentIdentity, reason, dryRun}) => Promise<{agentIdentity, matchedCount, archivedCount, dryRun}>`.
     * Tombstones (archives — recall-excluded + operator-reversible) the auto-memory authored by a removed
     * agent's write-identity. **No default** (`null`): the destructive `removeAgent({removeRepo:true})` path
     * requires it to be wired and fails fast otherwise — never delete a checkout whose orphaned memory
     * cannot be reconciled. A plain injectable field.
     * @member {Function|null} archiveMemoriesFn=null
     */
    archiveMemoriesFn = null

    /**
     * @summary Resolve (field > env > default) the absolute fleet-managed checkout root.
     * Mirrors `FleetRegistryService.getDataDir`: the `managedRoot` field, then the
     * `NEO_FLEET_MANAGED_ROOT` env, then a `__dirname`-relative `<repoRoot>/.neo-ai-data/fleet/repos`
     * default. No hidden fallback — an unset field + unset env yields exactly the default.
     * @returns {String}
     */
    getManagedRoot() {
        return this.managedRoot || process.env.NEO_FLEET_MANAGED_ROOT || path.resolve(__dirname, '../../../.neo-ai-data/fleet/repos');
    }

    /**
     * @returns {Object} the lifecycle collaborator (injected stub or the default singleton).
     * @protected
     */
    getLifecycleService() {
        return this.lifecycleService || FleetLifecycleService;
    }

    /**
     * @returns {Function} the provision-then-start composer (injected stub or `startAgentProvisioned`).
     * @protected
     */
    getProvisionAndStartFn() {
        return this.provisionAndStartFn || startAgentProvisioned;
    }

    /**
     * @returns {Function} the repo-status aggregator (injected stub or `inspectFleetRepos`).
     * @protected
     */
    getRepoStatusFn() {
        return this.repoStatusFn || inspectFleetRepos;
    }

    /**
     * @returns {Function} the destructive checkout-removal op (injected stub or `removeAgentRepo`).
     * @protected
     */
    getRemoveRepoFn() {
        return this.removeRepoFn || removeAgentRepo;
    }

    /**
     * @returns {Function} the injected Memory-Core archive-by-`agentIdentity` reconciliation op.
     * @throws {Error} when unset — the destructive `removeAgent({removeRepo:true})` path requires it, so it
     * fails fast BEFORE any checkout removal rather than orphaning the agent's auto-memory.
     * @protected
     */
    getArchiveMemoriesFn() {
        if (!this.archiveMemoriesFn) {
            throw new Error('FleetManager.removeAgent({removeRepo:true}): archiveMemoriesFn is not wired — refusing to delete a checkout whose orphaned auto-memory cannot be reconciled. Inject the Memory-Core archive-by-agentIdentity op first.');
        }
        return this.archiveMemoriesFn;
    }

    /**
     * @summary Turnkey provision-then-start: ensure the agent's repo (at the resolved managed root)
     * exists, then start its harness inside it. Delegates to `startAgentProvisioned` — fail-closed on a
     * provisioning failure (the harness is not spawned).
     * @param {String} agentId Registry agent id.
     * @returns {Promise<Object>} the agent's lifecycle status.
     */
    async startAgent(agentId) {
        return this.getProvisionAndStartFn()({
            lifecycleService: this.getLifecycleService(),
            managedRoot     : this.getManagedRoot(),
            agentId
        });
    }

    /**
     * @summary Turnkey fleet repo observability: the per-agent repo-provisioning state across the whole
     * fleet, at the resolved managed root. Delegates to `inspectFleetRepos` (read-only); the registry is
     * the lifecycle service's, so process + repo views key off one agent set.
     * @returns {Object[]} one status entry per registered agent (see `inspectFleetRepos`).
     */
    fleetRepoStatus() {
        return this.getRepoStatusFn()({
            registry   : this.getLifecycleService().getRegistry(),
            managedRoot: this.getManagedRoot()
        });
    }

    /**
     * @summary Turnkey stop: gracefully stop an agent's harness process (`SIGTERM`, then `SIGKILL` after
     * the timeout) via the lifecycle collaborator. A thin delegation — stopping a process needs no
     * `managedRoot` / provisioning, so it forwards straight to `FleetLifecycleService.stop`, mirroring how
     * `fleetRepoStatus` forwards to its aggregator.
     * @param {String} agentId Registry agent id.
     * @returns {Promise<Object>} `{success, id, state}` from the lifecycle service's `stop`.
     */
    stopAgent(agentId) {
        return this.getLifecycleService().stop(agentId);
    }

    /**
     * @summary Turnkey restart: stop the agent, then start it again through the provisioned path
     * ({@link startAgent}) — so the restarted harness re-ensures its repo and runs inside ITS checkout,
     * not the Fleet Manager's own directory. Deliberately NOT a delegation to the lifecycle service's own
     * `restart`, which re-starts with no `cwd`: that would re-spawn a provisioned agent in the wrong
     * directory, and the checkout-path-keyed auto-memory would silently fork (the exact failure the
     * provisioned start path prevents). Restarting a non-running agent is just a provisioned start.
     * @param {String} agentId Registry agent id.
     * @returns {Promise<Object>} the agent's lifecycle status (see {@link startAgent}).
     */
    async restartAgent(agentId) {
        await this.stopAgent(agentId);
        return this.startAgent(agentId);
    }

    /**
     * @summary Turnkey remove: take an agent out of the fleet. Always stops the process first (so removal
     * never leaves an orphaned, unmanageable live harness) and deregisters its definition + stored PAT.
     *
     * Default (`removeRepo:false`) is **non-destructive to disk**: the on-disk checkout + its auto-memory
     * are left intact (the agent can be re-added). `{removeRepo:true}` performs the **coupled destructive
     * removal** in this safe order — resolve the agent's coordinates while the registry entry still exists;
     * fail fast if the reconciliation op is not wired; **reconcile the auto-memory first** (`archiveMemoriesFn`
     * — a reversible tombstone, recall-excluded — keyed on the agent's *write-identity* `@<githubUsername>`,
     * what the gh-credential fallback stamps onto its memories, NOT the registry id); **then delete** the
     * managed checkout (`removeAgentRepo`); then deregister. Reconcile-before-delete so a repo-removal failure
     * never orphans memory and a reconcile failure leaves nothing destroyed. Best-effort residual (a tokenless
     * agent / an unresolved fallback) is the documented gap pending the deterministic spawn-time identity-env.
     * Stopping a non-running agent is a safe no-op.
     * @param {String}  agentId                    Registry agent id.
     * @param {Object}  [options]
     * @param {Boolean} [options.removeRepo=false] Also reconcile the auto-memory + delete the managed checkout.
     * @returns {Promise<Object>} `{success, id}` from the registry's `removeAgent` (`success` ⇒ the agent
     * existed and was deregistered).
     */
    async removeAgent(agentId, {removeRepo = false} = {}) {
        await this.stopAgent(agentId);

        const registry = this.getLifecycleService().getRegistry();

        if (removeRepo) {
            const agent = registry.getAgent(agentId);

            if (agent) {
                // Coordinates captured BEFORE deregistering (the registry entry is about to be deleted);
                // fail fast if reconciliation can't follow — never destroy a checkout that would orphan memory.
                const repoSlug        = agent.metadata?.repo?.repoSlug,
                      agentIdentity   = agent.githubUsername ? `@${agent.githubUsername}` : null,
                      archiveMemories = this.getArchiveMemoriesFn();

                // Reconcile memory FIRST (reversible), THEN delete the checkout.
                if (agentIdentity) await archiveMemories({agentIdentity, reason: `fm-agent-removed:${agentId}`});
                if (repoSlug)      this.getRemoveRepoFn()({managedRoot: this.getManagedRoot(), agentId, repoSlug});
            }
        }

        return registry.removeAgent(agentId);
    }
}

export default Neo.setupClass(FleetManager);
