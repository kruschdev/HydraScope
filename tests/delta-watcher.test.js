import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    compileDirectoryToGraph,
    classifyWorkspaceFile,
    isCompilerMetadataFile,
} from '../src/engines/repo-compiler.js';
import {
    createWorkspaceSnapshot,
    applyFileDeltas,
    diffGraphs,
} from '../src/engines/delta-compiler.js';
import { createHydraOpenCypherClient } from '../src/connectors/hydradb-client.js';
import {
    buildVectorIndex,
    updateVectorIndexDelta,
} from '../src/engines/vector-benchmark.js';
import { createHydraScopeRuntime } from '../src/runtime.js';
import { HYDRASCOPE_MCP_TOOLS, createHydraScopeMcp } from '../src/mcp/hydrascope-mcp.js';
import { buildServer } from '../src/server.js';

function makeTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-delta-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs', 'adr'), { recursive: true });

    fs.writeFileSync(
        path.join(dir, 'src', 'fee.js'),
        `export function computeFee(cents) { return Math.round(cents * 0.03); }\n`
    );
    fs.writeFileSync(
        path.join(dir, 'src', 'settle.js'),
        `import { computeFee } from './fee.js';\nexport function settleBatch(cents) { return cents - computeFee(cents); }\n`
    );
    fs.writeFileSync(
        path.join(dir, 'src', 'helper.js'),
        `export function formatCents(c) { return String(c); }\n`
    );
    fs.writeFileSync(
        path.join(dir, '.env.example'),
        `FEE_RATE_BPS=300\nLEDGER_MODE=strict\n`
    );
    fs.writeFileSync(
        path.join(dir, 'docs', 'adr', 'ADR-001-fee-policy.md'),
        `# ADR-001: Fee Rounding Policy\n\nGoverns: src/fee.js\n\nAlways round fees to integer cents.\n`
    );
    return dir;
}

function canonicalGraph(graph) {
    const nodes = [...graph.nodes]
        .map((n) => ({
            id: n.id,
            kind: n.kind,
            title: n.title,
            path: n.path,
            tokens: n.tokens,
            isCurrent: n.isCurrent,
            retiredAt: n.retiredAt || null,
            supersededBy: n.supersededBy || null,
            symbols: [...(n.symbols || [])].sort(),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

    const edges = [...graph.edges]
        .map((e) => `${e.from}|${e.type}|${e.to}`)
        .sort();

    return {
        workspaceName: graph.workspaceName,
        totalRepoTokens: graph.totalRepoTokens,
        nodes,
        edges,
    };
}

test('1. Exact parity: incremental 1-file edit matches fresh compileDirectoryToGraph 1:1', () => {
    const repoDir = makeTempRepo();
    try {
        assert.equal(classifyWorkspaceFile('src/fee.js').supported, true);
        assert.equal(classifyWorkspaceFile('.env.example').isEnvTemplate, true);
        assert.equal(classifyWorkspaceFile('node_modules/a.js').supported, false);
        assert.equal(classifyWorkspaceFile('.git/config').supported, false);
        assert.equal(isCompilerMetadataFile('package.json'), true);
        assert.equal(isCompilerMetadataFile('apps/web/tsconfig.app.json'), true);
        assert.equal(isCompilerMetadataFile('src/fee.js'), false);

        const snapRes = createWorkspaceSnapshot(repoDir);
        assert.equal(snapRes.ok, true);
        const snapshot = snapRes.data.snapshot;

        // Edit settle.js to also import helper.js and read FEE_RATE_BPS
        fs.writeFileSync(
            path.join(repoDir, 'src', 'settle.js'),
            `import { computeFee } from './fee.js';\nimport { formatCents } from './helper.js';\nexport function settleBatch(cents) { const bps = process.env.FEE_RATE_BPS; return formatCents(cents - computeFee(cents) + Number(bps || 0)); }\n`
        );

        const deltaRes = applyFileDeltas(snapshot, { changedPaths: ['src/settle.js'] });
        assert.equal(deltaRes.ok, true);
        assert.equal(deltaRes.data.mode, 'delta');
        assert.deepEqual(deltaRes.data.changedFiles, ['src/settle.js']);
        assert.equal(deltaRes.data.diff.hasChanges, true);

        const freshRes = compileDirectoryToGraph(repoDir);
        assert.equal(freshRes.ok, true);

        assert.deepEqual(
            canonicalGraph(deltaRes.data.graph),
            canonicalGraph(freshRes.data)
        );
    } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('2. SHA-256 no-op skips recompilation and preserves exact vectorIndex reference', async () => {
    const repoDir = makeTempRepo();
    try {
        const snapRes = createWorkspaceSnapshot(repoDir);
        assert.equal(snapRes.ok, true);
        const snapshot = snapRes.data.snapshot;

        const vecIndex = await buildVectorIndex(snapshot.graph, { preferOllama: false });
        const deltaRes = applyFileDeltas(snapshot, { changedPaths: ['src/fee.js'] });
        assert.equal(deltaRes.ok, true);
        assert.equal(deltaRes.data.mode, 'noop');
        assert.equal(deltaRes.data.diff.hasChanges, false);
        assert.deepEqual(deltaRes.data.changedFiles, []);

        const nextVecIndex = await updateVectorIndexDelta(vecIndex, deltaRes.data.graph, {
            addedNodes: deltaRes.data.diff.addedNodes,
            updatedNodes: deltaRes.data.diff.updatedNodes,
            removedNodeIds: deltaRes.data.diff.removedNodeIds,
            preferOllama: false,
        });
        assert.strictEqual(nextVecIndex, vecIndex);
    } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('3. File deletion removes node/edges from traversal and emits HydraDB v0.4.0 tombstone MERGE', async () => {
    const repoDir = makeTempRepo();
    const capturedQueries = [];
    const mockFetch = async (_url, init) => {
        let body = {};
        try {
            body = JSON.parse(String(init?.body || '{}'));
        } catch {
            body = { raw: String(init?.body || '') };
        }
        capturedQueries.push(body);
        return new Response(
            JSON.stringify({ columns: [], rows: [], read_epoch: 101, bookmark: 'sgk:1:101' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
    };

    const hydraClient = createHydraOpenCypherClient({
        baseUrl: 'https://hydradb.example.test',
        token: 'test-token',
        graphId: 'delta-test',
        namespace: 'delta-ns',
        fetchImpl: mockFetch,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const runtime = await createHydraScopeRuntime({
        preferOllama: false,
        projectRoot: repoDir,
        hydraClient,
    });

    try {
        const ingestRes = await runtime.ingestDirectory(repoDir, { allowExternalPaths: true });
        assert.equal(ingestRes.ok, true);

        const beforeIds = new Set(runtime.getGraph().nodes.map((n) => n.id));
        assert.equal(beforeIds.has('file:src/helper.js'), true);

        fs.unlinkSync(path.join(repoDir, 'src', 'helper.js'));
        capturedQueries.length = 0;

        const deltaRes = await runtime.applyWorkspaceDelta({ deletedPaths: ['src/helper.js'] });
        assert.equal(deltaRes.ok, true);
        assert.equal(deltaRes.data.mode, 'delta');
        assert.deepEqual(deltaRes.data.deletedFiles, ['src/helper.js']);

        const afterIds = new Set(runtime.getGraph().nodes.map((n) => n.id));
        assert.equal(afterIds.has('file:src/helper.js'), false);

        const trav = await runtime.traverse({ query: 'formatCents helper' });
        assert.equal(trav.ok, true);
        assert.equal(
            (trav.data.traversedNodes || []).some((n) => n.id === 'file:src/helper.js'),
            false
        );

        const tombstoneReq = capturedQueries.find(
            (q) => typeof q.query === 'string' && q.query.includes("kind: 'tombstone'") && q.query.includes('isCurrent: false')
        );
        assert.ok(tombstoneReq, 'Expected HydraDB v0.4.0 tombstone MERGE query');
        assert.equal(tombstoneReq.parameters.logicalId, 'file:src/helper.js');
        assert.equal(tombstoneReq.query.includes('DETACH DELETE'), false);
        assert.equal(/(?:^|[;}\n])\s*SET\s+/m.test(tombstoneReq.query), false);

        // Verify unconfigured syncGraphDelta also returns valid fallback envelope and Cypher statement.
        const offlineClient = createHydraOpenCypherClient({ baseUrl: '', token: '' });
        const offlineDelta = await offlineClient.syncGraphDelta({
            removeNodeIds: ['file:src/helper.js'],
        });
        assert.equal(offlineDelta.ok, true);
        assert.equal(offlineDelta.data.mode, 'embedded_graph_fallback');
        assert.equal(offlineDelta.data.nodesTombstoned, 0);
        assert.ok(offlineDelta.data.cypherStatements.some((s) => s.includes("kind: 'tombstone'")));
    } finally {
        await runtime.stopWatching();
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('4. Metadata manifest edit (package.json / tsconfig.json) triggers full_fallback', () => {
    const repoDir = makeTempRepo();
    try {
        const snapRes = createWorkspaceSnapshot(repoDir);
        assert.equal(snapRes.ok, true);
        const snapshot = snapRes.data.snapshot;

        fs.writeFileSync(
            path.join(repoDir, 'package.json'),
            JSON.stringify({ name: 'delta-fixture', type: 'module' })
        );
        const pkgDelta = applyFileDeltas(snapshot, { changedPaths: ['package.json'] });
        assert.equal(pkgDelta.ok, true);
        assert.equal(pkgDelta.data.mode, 'full_fallback');
        assert.equal(pkgDelta.data.fallbackReason, 'metadata_changed');

        fs.writeFileSync(
            path.join(repoDir, 'tsconfig.json'),
            JSON.stringify({ compilerOptions: { strict: true } })
        );
        const tsDelta = applyFileDeltas(snapshot, { changedPaths: ['tsconfig.json'] });
        assert.equal(tsDelta.ok, true);
        assert.equal(tsDelta.data.mode, 'full_fallback');
        assert.equal(tsDelta.data.fallbackReason, 'metadata_changed');
    } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('5. Security containment (INV-HS-02): rejects path traversal and symlink escapes without host path leaks', () => {
    const repoDir = makeTempRepo();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-outside-'));
    const secretFile = path.join(outsideDir, 'outside.js');
    fs.writeFileSync(secretFile, 'export const LEAK_MARKER = "should_never_enter_graph";\n');

    try {
        const symlinkPath = path.join(repoDir, 'src', 'escape.js');
        fs.symlinkSync(secretFile, symlinkPath);

        const snapRes = createWorkspaceSnapshot(repoDir);
        assert.equal(snapRes.ok, true);
        const snapshot = snapRes.data.snapshot;

        const deltaRes = applyFileDeltas(snapshot, {
            changedPaths: ['../outside.js', 'src/escape.js'],
        });
        assert.equal(deltaRes.ok, true);
        assert.equal(deltaRes.data.rejectedPaths.length, 2);
        assert.equal(deltaRes.data.mode, 'noop');

        const serialized = JSON.stringify(deltaRes);
        assert.equal(serialized.includes('LEAK_MARKER'), false);
        assert.equal(serialized.includes(outsideDir), false);
    } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});

test('6. Overlay preservation: custom superseded ADRs and brick ontology survive incremental code delta', async () => {
    const repoDir = makeTempRepo();
    fs.mkdirSync(path.join(repoDir, 'bricks', 'fee-kit'), { recursive: true });
    fs.writeFileSync(
        path.join(repoDir, 'bricks', 'fee-kit', 'index.js'),
        `export function allocateFee(c) { return Math.floor(c * 0.02); }\n`
    );

    const runtime = await createHydraScopeRuntime({
        preferOllama: false,
        projectRoot: repoDir,
    });

    try {
        const ingestRes = await runtime.ingestDirectory(repoDir, { allowExternalPaths: true });
        assert.equal(ingestRes.ok, true);

        const supRes = await runtime.supersedeDecision({
            oldId: 'adr:ADR-001',
            newId: 'adr:ADR-002',
            title: 'ADR-002: Banker Rounding Fee Policy',
            content: 'Use half-to-even rounding across all settlement batches.',
            governsIds: ['file:src/fee.js'],
            effectiveAt: '2026-12-01',
        });
        assert.equal(supRes.ok, true);

        const ontRes = await runtime.ingestBrickOntology({
            bricks: [
                {
                    brickId: 'fee-kit',
                    version: '1.0.0',
                    orgId: 'acme',
                    stack: 'node-esm',
                    channels: ['webhook:stripe'],
                    consumesPorts: ['fee_request'],
                    producesPorts: ['ledger_event'],
                    sourceHash: 'a'.repeat(64),
                },
            ],
        });
        assert.equal(ontRes.ok, true);

        const beforeGraph = runtime.getGraph();
        assert.ok(beforeGraph.nodes.some((n) => n.id === 'adr:ADR-002'));
        assert.ok(beforeGraph.edges.some((e) => e.type === 'GOVERNS' && e.to === 'file:bricks/fee-kit/index.js'));

        // Modify an unrelated code file and apply delta
        fs.writeFileSync(
            path.join(repoDir, 'src', 'helper.js'),
            `export function formatCents(c) { return "$" + String(c); }\n`
        );
        const deltaRes = await runtime.applyWorkspaceDelta({ changedPaths: ['src/helper.js'] });
        assert.equal(deltaRes.ok, true);
        assert.equal(deltaRes.data.mode, 'delta');

        const afterGraph = runtime.getGraph();
        assert.ok(afterGraph.nodes.some((n) => n.id === 'adr:ADR-002'), 'Custom ADR-002 must survive code delta');
        const oldAdr = afterGraph.nodes.find((n) => n.id === 'adr:ADR-001');
        assert.equal(oldAdr?.isCurrent, false, 'Superseded ADR-001 must remain retired');
        assert.ok(
            afterGraph.edges.some((e) => e.type === 'GOVERNS' && e.to === 'file:bricks/fee-kit/index.js'),
            'Brick ontology :GOVERNS edge must survive code delta'
        );
    } finally {
        await runtime.stopWatching();
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('7. Live workspace watcher coalesces rapid edits and tears down cleanly without dangling handles', async () => {
    const repoDir = makeTempRepo();
    const runtime = await createHydraScopeRuntime({
        preferOllama: false,
        projectRoot: repoDir,
    });

    try {
        const startRes = await runtime.startWatching(repoDir, {
            allowExternalPaths: true,
            debounceMs: 60,
        });
        assert.equal(startRes.ok, true);
        assert.equal(startRes.data.watcher.active, true);

        // Rapid burst of 10 edits across 2 files
        for (let i = 1; i <= 5; i++) {
            fs.writeFileSync(
                path.join(repoDir, 'src', 'fee.js'),
                `export function computeFeeV${i}(cents) { return Math.round(cents * 0.0${i}); }\n`
            );
            fs.writeFileSync(
                path.join(repoDir, 'src', 'helper.js'),
                `export function formatCentsV${i}(c) { return String(c); }\n`
            );
        }

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            const g = runtime.getGraph();
            const feeNode = g.nodes.find((n) => n.id === 'file:src/fee.js');
            const helperNode = g.nodes.find((n) => n.id === 'file:src/helper.js');
            if (
                feeNode &&
                (feeNode.symbols || []).includes('computeFeeV5') &&
                helperNode &&
                (helperNode.symbols || []).includes('formatCentsV5')
            ) {
                break;
            }
            await new Promise((r) => setTimeout(r, 40));
        }

        const updatedFee = runtime.getGraph().nodes.find((n) => n.id === 'file:src/fee.js');
        const updatedHelper = runtime.getGraph().nodes.find((n) => n.id === 'file:src/helper.js');
        assert.ok((updatedFee?.symbols || []).includes('computeFeeV5'), 'Expected computeFeeV5 from watcher delta');
        assert.ok((updatedHelper?.symbols || []).includes('formatCentsV5'), 'Expected formatCentsV5 from watcher delta');
        assert.ok(runtime.getWatchStatus().eventsProcessed >= 1);

        const stopRes = await runtime.stopWatching();
        assert.equal(stopRes.ok, true);
        assert.equal(stopRes.data.watcher.active, false);
        assert.equal(runtime.getWatchStatus().active, false);
    } finally {
        await runtime.stopWatching();
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('8. MCP keeps 6-tool invariant, supports delta ingest args, and HTTP exposes watch-status/watch-stop', async () => {
    assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);

    const repoDir = makeTempRepo();
    const dbFile = path.join(os.tmpdir(), `hydrascope-delta-http-${Date.now()}.db`);
    const { server, runtime, close } = await buildServer({
        dbPath: dbFile,
        adminToken: 'secret-delta-token',
        runtimeOptions: { preferOllama: false, projectRoot: repoDir },
    });

    try {
        // MCP delta call
        const mcpServer = createHydraScopeMcp({ runtime, connect: false });
        assert.ok(mcpServer);

        const initial = await runtime.ingestDirectory('.', { allowExternalPaths: false });
        assert.equal(initial.ok, true);

        fs.writeFileSync(
            path.join(repoDir, 'src', 'helper.js'),
            `export function formatMoney(c) { return String(c); }\n`
        );
        const deltaCall = await runtime.ingestDirectory('.', {
            changedPaths: ['src/helper.js'],
        });
        assert.equal(deltaCall.ok, true);
        assert.equal(deltaCall.data.mode, 'delta');
        assert.ok(
            runtime.getGraph().nodes.find((n) => n.id === 'file:src/helper.js')?.symbols.includes('formatMoney')
        );

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        const base = `http://127.0.0.1:${port}`;

        const statusRes = await fetch(`${base}/api/workspace/watch-status`);
        assert.equal(statusRes.status, 200);
        const statusJson = await statusRes.json();
        assert.equal(statusJson.ok, true);
        assert.equal(statusJson.data.watcher.active, false);

        const unauthStop = await fetch(`${base}/api/workspace/watch-stop`, { method: 'POST' });
        assert.equal(unauthStop.status, 401);

        const authStop = await fetch(`${base}/api/workspace/watch-stop`, {
            method: 'POST',
            headers: { Authorization: 'Bearer secret-delta-token' },
        });
        assert.equal(authStop.status, 200);
        const stopJson = await authStop.json();
        assert.equal(stopJson.ok, true);
        assert.equal(stopJson.data.watcher.active, false);

        // Clean check on diffGraphs utility
        const emptyDiff = diffGraphs(runtime.getGraph(), runtime.getGraph());
        assert.equal(emptyDiff.hasChanges, false);

        // Regression: HTTP rejects oversized changedPaths arrays (> 500)
        const tooManyRes = await fetch(`${base}/api/workspace/ingest-dir`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer secret-delta-token',
            },
            body: JSON.stringify({
                targetDir: '.',
                changedPaths: Array.from({ length: 501 }, (_, i) => `src/f${i}.js`),
            }),
        });
        assert.equal(tooManyRes.status, 400);
        const tooManyJson = await tooManyRes.json();
        assert.equal(tooManyJson.error?.code, 'INVALID_ARGUMENTS');
    } finally {
        await close();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(repoDir, { recursive: true, force: true });
        try { fs.rmSync(dbFile, { force: true }); } catch { /* ignore */ }
    }
});

test('9. Regression: precomputed surrogateId tombstone, non-deadlocking watcher stop/restart, and syncError surfacing', async () => {
    const repoDir = makeTempRepo();
    const capturedQueries = [];
    let shouldFailSync = false;

    const hydraClient = createHydraOpenCypherClient({
        baseUrl: 'https://hydradb.example.test',
        token: 'test-token',
        graphId: 'reg-test',
        namespace: 'reg-ns',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (_url, init) => {
            if (shouldFailSync) {
                return new Response(JSON.stringify({ error: 'simulated outage' }), { status: 503 });
            }
            let body = {};
            try {
                body = JSON.parse(String(init?.body || '{}'));
            } catch {
                body = {};
            }
            capturedQueries.push(body);
            return new Response(
                JSON.stringify({ columns: [], rows: [], read_epoch: 202, bookmark: 'sgk:1:202' }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
        },
    });

    const runtime = await createHydraScopeRuntime({
        preferOllama: false,
        projectRoot: repoDir,
        hydraClient,
    });

    try {
        // 1) Precomputed surrogateId preserved on tombstone MERGE via removeNodes
        const precomputedId = 987654321;
        capturedQueries.length = 0;
        const deltaSync = await hydraClient.syncGraphDelta({
            removeNodeIds: ['custom:old-node'],
            removeNodes: [{ id: 'custom:old-node', surrogateId: precomputedId, namespace: 'reg-ns' }],
            namespace: 'reg-ns',
        });
        assert.equal(deltaSync.ok, true);
        assert.equal(deltaSync.data.nodesTombstoned, 1);
        assert.equal(capturedQueries[0]?.parameters?.id, precomputedId);

        // 2) Concurrent rapid edits + immediate startWatching restart + reset never deadlock
        await runtime.startWatching(repoDir, { allowExternalPaths: true, debounceMs: 25 });
        for (let i = 0; i < 4; i++) {
            fs.writeFileSync(path.join(repoDir, 'src', 'fee.js'), `export const FEE_REV_${i} = ${i};\n`);
        }
        await Promise.race([
            runtime.startWatching(repoDir, { allowExternalPaths: true, debounceMs: 25 }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('startWatching deadlocked')), 2000)),
        ]);
        await Promise.race([
            runtime.ingestDirectory('reset'),
            new Promise((_, reject) => setTimeout(() => reject(new Error('reset deadlocked')), 2000)),
        ]);
        assert.equal(runtime.getWatchStatus().active, false);

        // 3) HydraDB sync failure surfaces syncError in delta envelope & watch status
        await runtime.ingestDirectory(repoDir, { allowExternalPaths: true });
        shouldFailSync = true;
        fs.writeFileSync(path.join(repoDir, 'src', 'helper.js'), `export function formatFail(x) { return String(x); }\n`);
        const failedSyncDelta = await runtime.applyWorkspaceDelta({ changedPaths: ['src/helper.js'] });
        assert.equal(failedSyncDelta.ok, true);
        assert.ok(failedSyncDelta.data.syncError, 'Expected syncError to be surfaced when HydraDB delta sync fails');
        assert.ok(runtime.getWatchStatus().lastError, 'Expected watcher status lastError to reflect syncError');

        // 4) Unbounded maxDeltaBatch clamped cleanly without crashing
        const snapRes = createWorkspaceSnapshot(repoDir);
        assert.equal(snapRes.ok, true);
        const clampedRes = applyFileDeltas(snapRes.data.snapshot, {
            changedPaths: ['src/helper.js'],
            maxDeltaBatch: 1e9,
        });
        assert.equal(clampedRes.ok, true);
    } finally {
        await runtime.stopWatching();
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});
