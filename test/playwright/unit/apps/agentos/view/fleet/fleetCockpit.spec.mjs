import {setup} from '../../../../../setup.mjs';

const appName = 'FleetCockpitLoadActivityTest';

setup({
    neoConfig: {
        allowVdomUpdatesInTests: true,
        useDomApiRenderer      : true
    },
    appConfig: {
        name: appName
    }
});

import {test, expect} from '@playwright/test';
import Neo            from '../../../../../../../src/Neo.mjs';
import * as core      from '../../../../../../../src/core/_export.mjs';
import Instance       from '../../../../../../../src/manager/Instance.mjs';

/**
 * Covers the fail-closed matrix for `FleetCockpit.loadActivity()` — the app-side consumption of the
 * read-observe `fleetActivity` bridge verb.
 *
 * `loadActivity`'s unit is its ROUTING decision: given the bridge's honest capability state, which
 * `adapterState` (+ event order) does it apply to the stream? The stream is a collaborator, so it is
 * mocked with a spy that records what `loadActivity` sets — this pins the routing precisely and in
 * isolation. That the REAL `ActivityStream` renders each `adapterState` (sample / live / stale) is
 * covered by `activityStream.spec.mjs`; here we prove `loadActivity` chooses the right one.
 */
test.describe('Fleet cockpit — activity feed binding (loadActivity, #14868)', () => {
    let FleetCockpit;

    const clearBridge = () => { delete globalThis.AgentOS };

    // a spy stream: `loadActivity` either assigns `adapterState` directly (stale) or calls `set({...})`
    // (live); both land on the same object so the resulting state is assertable.
    const makeStream = () => ({adapterState: 'sample', events: null, set(config) { Object.assign(this, config) }});

    /**
     * @param {Object|null} bridge The stubbed `registryBridge` (or null for "no bridge").
     * @returns {Promise<Object>} the spy stream after loadActivity routed to it.
     */
    const routeLoadActivity = async bridge => {
        bridge ? (globalThis.AgentOS = {fleet: {registryBridge: bridge}}) : clearBridge();

        const stream  = makeStream(),
              cockpit = {getReference: reference => reference === 'activity-stream' ? stream : null};

        await FleetCockpit.prototype.loadActivity.call(cockpit);

        return stream
    };

    test.beforeAll(async () => {
        FleetCockpit = (await import('../../../../../../../apps/agentos/view/fleet/FleetCockpit.mjs')).default
    });

    test.afterEach(() => clearBridge());

    test('no bridge → keeps the honestly-labelled sample seed (fail-closed, no crash)', async () => {
        expect((await routeLoadActivity(null)).adapterState).toBe('sample')
    });

    test('a bridge without fleetActivity → keeps the sample seed', async () => {
        expect((await routeLoadActivity({})).adapterState).toBe('sample')
    });

    test('not-wired capability → keeps the sample seed', async () => {
        const stream = await routeLoadActivity({fleetActivity: async () => ({capability: {state: 'not-wired'}, events: []})});
        expect(stream.adapterState).toBe('sample')
    });

    test('degraded capability → the stale banner', async () => {
        const stream = await routeLoadActivity({fleetActivity: async () => ({capability: {state: 'degraded'}, events: []})});
        expect(stream.adapterState).toBe('stale')
    });

    test('a thrown source → fail-closed, keeps the sample seed (never blanks or falsely goes live)', async () => {
        const stream = await routeLoadActivity({fleetActivity: async () => { throw new Error('bridge boom') }});
        expect(stream.adapterState).toBe('sample')
    });

    test('wired + events → live, reversing the newest-first feed to chronological for the stream', async () => {
        const stream = await routeLoadActivity({fleetActivity: async () => ({
            capability: {state: 'wired'},
            events    : [ // newest-first, as the adapter sorts
                {type: 'a2a-activity', occurredAt: '2026-07-04T12:00:00.000Z', payload: {subject: 'newest'}},
                {type: 'a2a-activity', occurredAt: '2026-07-04T11:00:00.000Z', payload: {subject: 'older'}}
            ]
        })});
        expect(stream.adapterState).toBe('live');
        expect(stream.events.map(event => event.payload.subject)).toEqual(['older', 'newest'])
    });

    test('wired + empty → live (streaming but quiet), never the sample — a wired source is live', async () => {
        const stream = await routeLoadActivity({fleetActivity: async () => ({capability: {state: 'wired'}, events: []})});
        expect(stream.adapterState).toBe('live');
        expect(stream.events).toEqual([])
    });
});

test.describe('Fleet cockpit — live roster binding (loadRoster, #13015)', () => {
    let FleetCockpit;

    const clearBridge = () => { delete globalThis.AgentOS };

    // a spy grid: loadRoster calls grid.set({adapterState, agents}) once it has a live roster; the spy
    // records what it set, so an untouched 'unset' proves the fail-closed (sample-kept) path.
    const makeGrid = () => ({adapterState: 'unset', agents: 'unset', set(config) { Object.assign(this, config) }});

    const routeLoadRoster = async bridge => {
        bridge ? (globalThis.AgentOS = {fleet: {registryBridge: bridge}}) : clearBridge();

        const grid    = makeGrid(),
              cockpit = {getReference: reference => reference === 'fleet-grid' ? grid : null};

        await FleetCockpit.prototype.loadRoster.call(cockpit);

        return grid
    };

    test.beforeAll(async () => {
        FleetCockpit = (await import('../../../../../../../apps/agentos/view/fleet/FleetCockpit.mjs')).default
    });

    test.afterEach(() => clearBridge());

    test('no bridge → keeps the fixture sample (fail-closed, grid untouched)', async () => {
        expect((await routeLoadRoster(null)).adapterState).toBe('unset')
    });

    test('empty roster → keeps the sample, never blanks the grid', async () => {
        expect((await routeLoadRoster({listAgents: async () => []})).adapterState).toBe('unset')
    });

    test('a thrown source → fail-closed, keeps the sample', async () => {
        expect((await routeLoadRoster({listAgents: async () => { throw new Error('roster boom') }})).adapterState).toBe('unset')
    });

    test('live roster → maps registry defs + merges runtime state; DTO-absent display fields stay null (never invented)', async () => {
        const grid = await routeLoadRoster({
            listAgents        : async () => [
                {id: 'neo-x', githubUsername: 'neo-x', metadata: {avatarUrl: 'x.png'}},
                {id: 'neo-y', githubUsername: 'neo-y', metadata: {}}
            ],
            fleetRuntimeStatus: async () => [{agentId: 'neo-x', state: 'running'}]
        });

        expect(grid.adapterState).toBe('live');
        expect(grid.agents).toEqual([
            {agentId: 'neo-x', avatarUrl: 'x.png', displayName: 'neo-x', engineTag: null, family: null, laneLine: null, state: 'running'},
            {agentId: 'neo-y', avatarUrl: null,    displayName: 'neo-y', engineTag: null, family: null, laneLine: null, state: 'off'}
        ])
    });

    test('forward-compatible: display fields the DTO DOES carry (family / engineTag / displayName) pass through', async () => {
        const grid = await routeLoadRoster({
            listAgents: async () => [{id: 'neo-z', metadata: {family: 'gpt', engineTag: 'gpt-5.5', displayName: 'Zed'}}]
        });

        expect(grid.agents[0]).toMatchObject({agentId: 'neo-z', family: 'gpt', engineTag: 'gpt-5.5', displayName: 'Zed'})
    });
});

test.describe('Fleet cockpit — whole-fleet control (B4, #14611)', () => {
    let FleetCockpitController;

    test.beforeAll(async () => {
        FleetCockpitController = (await import('../../../../../../../apps/agentos/view/fleet/FleetCockpitController.mjs')).default
    });

    test('onStartFleet fans out start to every resident card via the C2 adapter (fold skipped; no bridge → fail-closed per card, never optimistic)', () => {
        // The morning-start button drives the round-trip directly (the cockpit owns the wire): it
        // enumerates the rendered cards — the collapsed-idle fold is filtered by ntype — and dispatches a
        // start intent + each card's provider to the adapter. No bridge → each card takes an honest
        // `unauthorized` controlReason, never an optimistic fleet-wide success.
        delete globalThis.AgentOS;

        const mkCard = agentId => {
            const writes   = [],
                  provider = {setData(values) { writes.push(values) }, getData: key => key === 'agentId' ? agentId : null};
            return {ntype: 'fm-agent-card', writes, getStateProvider: () => provider}
        };

        const vega = mkCard('neo-opus-vega'),
              ada  = mkCard('neo-opus-ada'),
              fold = {ntype: 'component'}; // the collapsed-idle fold — no provider, must be skipped

        const controller = Object.create(FleetCockpitController.prototype);

        controller.getReference = name => name === 'fleet-cards' ? {items: [vega, fold, ada]} : null;

        controller.onStartFleet();

        expect(vega.writes.some(write => write.controlReason?.kind === 'unauthorized')).toBe(true);
        expect(ada.writes.some(write => write.controlReason?.kind === 'unauthorized')).toBe(true)
    });

    test('onAgentLifecycleIntent resolves the firing card + drives the C2 adapter — no bridge → fail-closed onto the card provider, never optimistic', () => {
        // A card fires intent-only; the cockpit resolves the firing card from the event `source` and
        // hands it + the card's provider to the adapter. With no registry bridge the adapter fails
        // closed — an `unauthorized` controlReason lands on the provider, never an optimistic success.
        delete globalThis.AgentOS;

        const writes   = [],
              provider = {setData(values) { writes.push(values) }},
              card     = {getStateProvider: () => provider},
              origGet  = Neo.getComponent;

        Neo.getComponent = id => id === 'fm-card-x' ? card : null;

        try {
            const controller = Object.create(FleetCockpitController.prototype);
            controller.onAgentLifecycleIntent({action: 'start', agentId: 'vega', source: 'fm-card-x'})
        } finally {
            Neo.getComponent = origGet
        }

        expect(writes.some(write => write.controlReason?.kind === 'unauthorized')).toBe(true)
    });
});
