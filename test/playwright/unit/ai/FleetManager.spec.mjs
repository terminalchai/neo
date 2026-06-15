import {setup} from '../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'FleetManagerTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}          from '@playwright/test';

import Neo                     from '../../../../src/Neo.mjs';
import * as core               from '../../../../src/core/_export.mjs';
import FleetManager            from '../../../../ai/services/fleet/FleetManager.mjs';
import {inspectFleetRepos}     from '../../../../ai/services/fleet/inspectFleetRepos.mjs';
import {removeAgentRepo}       from '../../../../ai/services/fleet/removeAgentRepo.mjs';
import {startAgentProvisioned} from '../../../../ai/services/fleet/startAgentProvisioned.mjs';
import path                    from 'path';

const ENV_KEY = 'NEO_FLEET_MANAGED_ROOT';
let savedEnv;

/** Reset the singleton's injectable plain fields between serial cases. */
function reset() {
    FleetManager.managedRoot         = null;
    FleetManager.lifecycleService    = null;
    FleetManager.provisionAndStartFn = null;
    FleetManager.repoStatusFn        = null;
    FleetManager.removeRepoFn        = null;
    FleetManager.archiveMemoriesFn   = null;
}

// Singleton-stateful service → serial, with env + injected-field reset per case.
test.describe.configure({mode: 'serial'});

test.describe('Neo.ai.services.fleet.FleetManager', () => {
    test.beforeEach(() => { savedEnv = process.env[ENV_KEY]; delete process.env[ENV_KEY]; reset(); });
    test.afterEach(()  => {
        if (savedEnv === undefined) delete process.env[ENV_KEY]; else process.env[ENV_KEY] = savedEnv;
        reset();
    });

    test('getManagedRoot: the managedRoot field wins over env + default', () => {
        FleetManager.managedRoot = '/explicit/root';
        process.env[ENV_KEY]     = '/env/root';
        expect(FleetManager.getManagedRoot()).toBe('/explicit/root');
    });

    test('getManagedRoot: env wins when no managedRoot field is set', () => {
        process.env[ENV_KEY] = '/env/root';
        expect(FleetManager.getManagedRoot()).toBe('/env/root');
    });

    test('getManagedRoot: a __dirname-relative default when neither the managedRoot field nor env is set (no hidden fallback)', () => {
        const root = FleetManager.getManagedRoot();
        expect(path.isAbsolute(root)).toBe(true);
        expect(root.endsWith(path.join('.neo-ai-data', 'fleet', 'repos'))).toBe(true);
    });

    test('startAgent provisions+starts via the composer with the resolved root + lifecycle service', async () => {
        const lifecycle = {getRegistry: () => ({}), isRunning: () => false, status: () => ({}), start: () => ({})},
              calls     = [];

        FleetManager.managedRoot         = '/managed/root';
        FleetManager.lifecycleService    = lifecycle;
        FleetManager.provisionAndStartFn = async args => { calls.push(args); return {state: 'running'}; };

        const status = await FleetManager.startAgent('agent-a');

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({lifecycleService: lifecycle, managedRoot: '/managed/root', agentId: 'agent-a'});
        expect(status.state).toBe('running');
    });

    test('fleetRepoStatus inspects via the aggregator with the resolved root + the lifecycle registry', () => {
        const registry  = {marker: 'reg'},
              lifecycle = {getRegistry: () => registry},
              calls     = [];

        FleetManager.managedRoot      = '/managed/root';
        FleetManager.lifecycleService = lifecycle;
        FleetManager.repoStatusFn     = args => { calls.push(args); return [{agentId: 'a'}]; };

        const result = FleetManager.fleetRepoStatus();

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({registry, managedRoot: '/managed/root'});
        expect(result).toEqual([{agentId: 'a'}]);
    });

    test('stopAgent delegates to the lifecycle service stop with the agent id', async () => {
        const calls     = [],
              lifecycle = {stop: id => { calls.push(id); return Promise.resolve({success: true, id, state: 'stopped'}); }};

        FleetManager.lifecycleService = lifecycle;

        const result = await FleetManager.stopAgent('agent-a');

        expect(calls).toEqual(['agent-a']);
        expect(result).toMatchObject({success: true, id: 'agent-a', state: 'stopped'});
    });

    test('restartAgent stops then re-starts via the PROVISIONED path (preserving the repo cwd)', async () => {
        const order     = [],
              lifecycle = {stop: id => { order.push(`stop:${id}`); return Promise.resolve({success: true, id, state: 'stopped'}); }};

        FleetManager.managedRoot         = '/managed/root';
        FleetManager.lifecycleService    = lifecycle;
        FleetManager.provisionAndStartFn = async args => { order.push(`provisionStart:${args.agentId}`); return {state: 'running'}; };

        const status = await FleetManager.restartAgent('agent-a');

        // stop runs BEFORE the provisioned start, and the start goes through the provision-then-start
        // composer (NOT lifecycleService.restart, which the stub deliberately omits) → the restarted
        // agent re-runs in its provisioned checkout, not the Fleet Manager's dir.
        expect(order).toEqual(['stop:agent-a', 'provisionStart:agent-a']);
        expect(status.state).toBe('running');
    });

    test('removeAgent stops the process THEN deregisters via the registry', async () => {
        const order     = [],
              registry  = {removeAgent: id => { order.push(`deregister:${id}`); return {success: true, id}; }},
              lifecycle = {
                  stop       : id => { order.push(`stop:${id}`); return Promise.resolve({success: true, id, state: 'stopped'}); },
                  getRegistry: () => registry
              };

        FleetManager.lifecycleService = lifecycle;

        const result = await FleetManager.removeAgent('agent-a');

        // stop precedes deregister — a running agent is never deregistered while live.
        expect(order).toEqual(['stop:agent-a', 'deregister:agent-a']);
        expect(result).toEqual({success: true, id: 'agent-a'});
    });

    test('removeAgent on a non-running agent: stop is a safe no-op, deregister still proceeds', async () => {
        const order     = [],
              registry  = {removeAgent: id => { order.push(`deregister:${id}`); return {success: false, id}; }},
              // a non-running agent: stop resolves {success:false} without an exit — removal must still deregister.
              lifecycle = {
                  stop       : id => { order.push(`stop:${id}`); return Promise.resolve({success: false, id, state: 'stopped'}); },
                  getRegistry: () => registry
              };

        FleetManager.lifecycleService = lifecycle;

        const result = await FleetManager.removeAgent('absent-agent');

        // stop's {success:false} (not running) does NOT short-circuit removal; deregister still runs.
        expect(order).toEqual(['stop:absent-agent', 'deregister:absent-agent']);
        expect(result).toEqual({success: false, id: 'absent-agent'});
    });

    test('removeAgent({removeRepo:true}) reconciles memory by WRITE-identity, THEN deletes the checkout, THEN deregisters', async () => {
        const order     = [],
              agent     = {id: 'agent-a', githubUsername: 'octocat', metadata: {repo: {repoSlug: 'neomjs/neo'}}},
              registry  = {
                  getAgent   : id => (id === 'agent-a' ? agent : null),
                  removeAgent: id => { order.push(`deregister:${id}`); return {success: true, id}; }
              },
              lifecycle = {
                  stop       : id => { order.push(`stop:${id}`); return Promise.resolve({success: true, id, state: 'stopped'}); },
                  getRegistry: () => registry
              };

        FleetManager.managedRoot       = '/managed/root';
        FleetManager.lifecycleService  = lifecycle;
        FleetManager.removeRepoFn      = args => { order.push(`removeRepo:${args.agentId}:${args.repoSlug}@${args.managedRoot}`); return {removed: true}; };
        FleetManager.archiveMemoriesFn = args => { order.push(`archive:${args.agentIdentity}:${args.reason}`); return Promise.resolve({agentIdentity: args.agentIdentity, matchedCount: 3, archivedCount: 3, dryRun: false}); };

        const result = await FleetManager.removeAgent('agent-a', {removeRepo: true});

        // stop → reconcile memory FIRST (keyed on @<githubUsername>, NOT the registry id) → delete the
        // checkout (resolved managedRoot + repoSlug) → deregister.
        expect(order).toEqual([
            'stop:agent-a',
            'archive:@octocat:fm-agent-removed:agent-a',
            'removeRepo:agent-a:neomjs/neo@/managed/root',
            'deregister:agent-a'
        ]);
        expect(result).toEqual({success: true, id: 'agent-a'});
    });

    test('removeAgent({removeRepo:true}) fails fast when archiveMemoriesFn is unwired — BEFORE any destructive step', async () => {
        const order     = [],
              agent     = {id: 'agent-a', githubUsername: 'octocat', metadata: {repo: {repoSlug: 'neomjs/neo'}}},
              registry  = {
                  getAgent   : () => agent,
                  removeAgent: id => { order.push(`deregister:${id}`); return {success: true, id}; }
              },
              lifecycle = {
                  stop       : id => { order.push(`stop:${id}`); return Promise.resolve({success: true, id, state: 'stopped'}); },
                  getRegistry: () => registry
              };

        FleetManager.lifecycleService = lifecycle;
        FleetManager.removeRepoFn     = args => { order.push(`removeRepo:${args.agentId}`); return {removed: true}; };
        // archiveMemoriesFn deliberately left unwired (null) → must throw before removeRepo / deregister.

        await expect(FleetManager.removeAgent('agent-a', {removeRepo: true})).rejects.toThrow(/archiveMemoriesFn is not wired/);

        // stopped, but NOTHING destructive ran — no checkout removal, no deregister (fail-closed).
        expect(order).toEqual(['stop:agent-a']);
    });

    test('removeAgent({removeRepo:false}) stays non-destructive — no archive, no checkout removal', async () => {
        const order     = [],
              registry  = {
                  getAgent   : () => ({id: 'agent-a', githubUsername: 'octocat', metadata: {repo: {repoSlug: 'neomjs/neo'}}}),
                  removeAgent: id => { order.push(`deregister:${id}`); return {success: true, id}; }
              },
              lifecycle = {
                  stop       : id => { order.push(`stop:${id}`); return Promise.resolve({success: true, id, state: 'stopped'}); },
                  getRegistry: () => registry
              };

        FleetManager.lifecycleService  = lifecycle;
        FleetManager.removeRepoFn      = () => { order.push('removeRepo'); return {removed: true}; };
        FleetManager.archiveMemoriesFn = () => { order.push('archive'); return Promise.resolve({}); };

        await FleetManager.removeAgent('agent-a'); // default removeRepo:false

        // non-destructive default: stop + deregister only; the repo + memory seams are never invoked.
        expect(order).toEqual(['stop:agent-a', 'deregister:agent-a']);
    });

    test('seams default to the real composers (a no-injection construction wires them)', () => {
        expect(FleetManager.getProvisionAndStartFn()).toBe(startAgentProvisioned);
        expect(FleetManager.getRepoStatusFn()).toBe(inspectFleetRepos);
        expect(FleetManager.getRemoveRepoFn()).toBe(removeAgentRepo);
    });
});
