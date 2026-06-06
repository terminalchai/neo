import {test, expect} from '@playwright/test';
import {pickNextCandidate} from '../../../../../../../ai/daemons/orchestrator/scheduling/picker.mjs';

function makeCandidate(taskName, descriptorOverrides = {}) {
    return {
        taskName,
        trigger: {reason: `${taskName}-test`},
        descriptor: {
            taskName,
            executionKind   : 'in-process-async',
            maintenanceClass: 'continuous',
            backpressure    : 'none',
            dependencies    : [],
            ...descriptorOverrides
        }
    };
}

test.describe('orchestrator/scheduling/picker (#11862 Sub 18)', () => {
    test('returns null when no candidates provided', () => {
        expect(pickNextCandidate({candidates: [], runningTasks: []})).toBeNull();
    });

    test('returns the first candidate when none are running and no conflicts', () => {
        const candidates = [makeCandidate('summary'), makeCandidate('backup')];
        const winner = pickNextCandidate({candidates, runningTasks: []});
        expect(winner.taskName).toBe('summary');
    });

    test('filterAlreadyRunning: drops candidates whose task is already running', () => {
        const candidates = [makeCandidate('summary'), makeCandidate('backup')];
        const winner = pickNextCandidate({candidates, runningTasks: ['summary']});
        expect(winner.taskName).toBe('backup');
    });

    test('filterAlreadyRunning: handles Set or Array for runningTasks', () => {
        const candidates = [makeCandidate('summary'), makeCandidate('backup')];
        const winnerArr = pickNextCandidate({candidates, runningTasks: ['summary']});
        const winnerSet = pickNextCandidate({candidates, runningTasks: new Set(['summary'])});
        expect(winnerArr.taskName).toBe('backup');
        expect(winnerSet.taskName).toBe('backup');
    });

    test('filterExclusiveHeavyConflict: drops heavy candidates when another heavy is running', () => {
        const candidates = [
            makeCandidate('backup', {maintenanceClass: 'heavy'}),    // heavy, also running
            makeCandidate('kbSync', {maintenanceClass: 'heavy'}),
            makeCandidate('summary', {maintenanceClass: 'continuous'})
        ];
        const winner = pickNextCandidate({
            candidates,
            runningTasks  : ['backup'],
            policyContext : {runningHeavyTasks: new Set(['backup'])}
        });
        // backup filtered out by filterAlreadyRunning
        // kbSync filtered out by filterExclusiveHeavyConflict (backup heavy in runningHeavyTasks)
        // summary survives (continuous, not heavy)
        expect(winner.taskName).toBe('summary');
    });

    test('filterExclusiveHeavyConflict: no-op when no heavy is running', () => {
        const candidates = [
            makeCandidate('backup', {maintenanceClass: 'heavy'}),
            makeCandidate('kbSync', {maintenanceClass: 'heavy'})
        ];
        const winner = pickNextCandidate({
            candidates,
            runningTasks  : [],
            policyContext : {runningHeavyTasks: new Set()}
        });
        expect(winner.taskName).toBe('backup');
    });

    test('filterUnmetDependencies: drops golden-path when dream is running', () => {
        const candidates = [
            makeCandidate('golden-path', {dependencies: ['dream']}),
            makeCandidate('summary')
        ];
        const winner = pickNextCandidate({candidates, runningTasks: ['dream']});
        expect(winner.taskName).toBe('summary');
    });

    test('filterUnmetDependencies: passes golden-path when dream is NOT running', () => {
        const candidates = [
            makeCandidate('golden-path', {dependencies: ['dream']}),
            makeCandidate('summary')
        ];
        const winner = pickNextCandidate({candidates, runningTasks: []});
        expect(winner.taskName).toBe('golden-path');
    });

    test('returns null when all candidates filtered out', () => {
        const candidates = [
            makeCandidate('summary'),
            makeCandidate('backup')
        ];
        const winner = pickNextCandidate({candidates, runningTasks: ['summary', 'backup']});
        expect(winner).toBeNull();
    });

    test('NEGATIVE: picker causes no state mutation', () => {
        // Picker reads candidates + runningTasks; it must not mutate either.
        const candidates = [makeCandidate('summary'), makeCandidate('backup')];
        const candidatesSnapshot = JSON.stringify(candidates);
        const runningTasks = ['some-task'];
        const runningSnapshot = JSON.stringify(runningTasks);

        pickNextCandidate({candidates, runningTasks});

        expect(JSON.stringify(candidates)).toBe(candidatesSnapshot);
        expect(JSON.stringify(runningTasks)).toBe(runningSnapshot);
    });

    test('selectFirstCandidate: registry-order priority preserved through pipeline', () => {
        const candidates = [
            makeCandidate('first'),
            makeCandidate('second'),
            makeCandidate('third')
        ];
        const winner = pickNextCandidate({candidates, runningTasks: []});
        expect(winner.taskName).toBe('first');
    });
});

test.describe('orchestrator/scheduling/picker — filterDeploymentEligibility (#11862 deployment gate)', () => {
    // Returns the surviving taskNames in pipeline order, so eligibility-set membership is asserted
    // directly (not just the single winner) — the gate is a set filter, the winner is incidental.
    function survivors(candidates, deploymentMode) {
        const names = [];
        let winner;
        const remaining = [...candidates];
        // Drive the public picker repeatedly, removing each winner, to enumerate the eligible set.
        while ((winner = pickNextCandidate({
            candidates   : remaining,
            runningTasks : names,           // already-"won" names count as running → next survivor
            policyContext: {deploymentMode}
        }))) {
            names.push(winner.taskName);
            if (names.length > remaining.length) break; // safety
        }
        return names;
    }

    test('cloud: drops local-only, keeps cloud-safe and cloud-only', () => {
        const candidates = [
            makeCandidate('heartbeat', {deploymentScope: 'local-only'}),
            makeCandidate('summary',   {deploymentScope: 'cloud-safe'}),
            makeCandidate('tenant',    {deploymentScope: 'cloud-only'})
        ];
        const eligible = survivors(candidates, 'cloud');
        expect(eligible).toContain('summary');
        expect(eligible).toContain('tenant');
        expect(eligible).not.toContain('heartbeat');
    });

    test('local: drops cloud-only, keeps cloud-safe and local-only', () => {
        const candidates = [
            makeCandidate('heartbeat', {deploymentScope: 'local-only'}),
            makeCandidate('summary',   {deploymentScope: 'cloud-safe'}),
            makeCandidate('tenant',    {deploymentScope: 'cloud-only'})
        ];
        const eligible = survivors(candidates, 'local');
        expect(eligible).toContain('summary');
        expect(eligible).toContain('heartbeat');
        expect(eligible).not.toContain('tenant');
    });

    test('default (undefined deploymentScope) is treated as cloud-safe in cloud', () => {
        const candidates = [makeCandidate('noScope')]; // makeCandidate omits deploymentScope
        expect(candidates[0].descriptor.deploymentScope).toBeUndefined();
        const winner = pickNextCandidate({
            candidates,
            runningTasks : [],
            policyContext: {deploymentMode: 'cloud'}
        });
        expect(winner.taskName).toBe('noScope');
    });

    test('default (undefined deploymentScope) is treated as cloud-safe in local', () => {
        const candidates = [makeCandidate('noScope')];
        const winner = pickNextCandidate({
            candidates,
            runningTasks : [],
            policyContext: {deploymentMode: 'local'}
        });
        expect(winner.taskName).toBe('noScope');
    });

    test('absent deploymentMode (policyContext default) is treated as non-cloud (local) — fail-safe', () => {
        // No policyContext.deploymentMode at all → gate must behave as local (keep local-only).
        const candidates = [makeCandidate('heartbeat', {deploymentScope: 'local-only'})];
        const winner = pickNextCandidate({candidates, runningTasks: []});
        expect(winner.taskName).toBe('heartbeat');
    });

    test('#11918 hazard boundary: a local-only descriptor NEVER survives to candidacy in cloud', () => {
        const candidates = [makeCandidate('swarm-heartbeat', {deploymentScope: 'local-only'})];
        const winner = pickNextCandidate({
            candidates,
            runningTasks : [],
            policyContext: {deploymentMode: 'cloud'}
        });
        expect(winner).toBeNull();
    });

    test('FIRST stage: a local-only task in cloud is dropped regardless of running/dependency state', () => {
        // The deployment gate runs before filterAlreadyRunning / filterUnmetDependencies. Construct a
        // candidate set where, absent the deployment gate, a later stage would have produced a winner;
        // prove the local-only task is gone and only the cloud-eligible one wins.
        const candidates = [
            // local-only with an UNMET dependency AND not running: if deployment gate ran LAST it would
            // still be dropped by deps — so to prove FIRST, give it a MET dependency so only the
            // deployment gate can remove it.
            makeCandidate('localTask', {deploymentScope: 'local-only', dependencies: []}),
            makeCandidate('cloudTask', {deploymentScope: 'cloud-safe'})
        ];
        // localTask is first in registry order; if it were eligible it would win. In cloud it is gated
        // out FIRST, so cloudTask wins despite localTask being earlier and otherwise unblocked.
        const winner = pickNextCandidate({
            candidates,
            runningTasks : [],
            policyContext: {deploymentMode: 'cloud'}
        });
        expect(winner.taskName).toBe('cloudTask');
    });

    test('NEGATIVE: deployment gate causes no mutation of candidates or policyContext', () => {
        const candidates = [
            makeCandidate('heartbeat', {deploymentScope: 'local-only'}),
            makeCandidate('summary',   {deploymentScope: 'cloud-safe'})
        ];
        const candidatesSnapshot   = JSON.stringify(candidates);
        const policyContext        = {deploymentMode: 'cloud'};
        const policyContextSnapshot = JSON.stringify(policyContext);

        pickNextCandidate({candidates, runningTasks: [], policyContext});

        expect(JSON.stringify(candidates)).toBe(candidatesSnapshot);
        expect(JSON.stringify(policyContext)).toBe(policyContextSnapshot);
    });
});
