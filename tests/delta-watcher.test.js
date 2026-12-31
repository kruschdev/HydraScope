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
import { createWorkspaceWatcher } from '../src/engines/workspace-watcher.js';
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

test('10. R01 delta/watcher regressions: diff props, replacement eviction, data/ delete, maxFiles backfill, EACCES, whitespace paths, watcher lifecycle', async () => {
    // 1. diffGraphs detects validFrom, synonyms, and edge reason changes.
    const baseG = {
        nodes: [{ id: 'a', kind: 'adr', title: 'A', path: 'a.md', tokens: 1, isCurrent: true, validFrom: '2026-01-01', synonyms: ['foo'], content: 'x', symbols: [] }],
        edges: [{ from: 'a', to: 'a', type: 'GOVERNS', reason: 'old' }],
    };
    const nextG = {
        nodes: [{ id: 'a', kind: 'adr', title: 'A', path: 'a.md', tokens: 1, isCurrent: true, validFrom: '2026-02-01', synonyms: ['bar'], content: 'x', symbols: [] }],
        edges: [{ from: 'a', to: 'a', type: 'GOVERNS', reason: 'new' }],
    };
    const dProp = diffGraphs(baseG, nextG);
    assert.equal(dProp.hasChanges, true);
    assert.equal(dProp.updatedNodes.length, 1);
    assert.equal(dProp.removedEdges.length, 1);
    assert.equal(dProp.addedEdges.length, 1);

    const repoDir = makeTempRepo();
    try {
        // 2. Leading whitespace filename distinct from plain filename in snapshot + delta.
        fs.writeFileSync(path.join(repoDir, 'src', ' x.js'), 'export const sp = 1;\n');
        fs.writeFileSync(path.join(repoDir, 'src', 'x.js'), 'export const pl = 2;\n');
        // 3. Sole source file in data/ dir.
        fs.mkdirSync(path.join(repoDir, 'data'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'data', 'only.js'), 'export const onlyData = 1;\n');
        // 4. Extra file beyond maxFiles cap.
        fs.writeFileSync(path.join(repoDir, 'src', 'zzz.js'), 'export const extra = 9;\n');

        const snapRes = createWorkspaceSnapshot(repoDir, { maxFiles: 50 });
        assert.equal(snapRes.ok, true);
        const snap = snapRes.data.snapshot;
        assert.ok(snap.discoveredFilesByRelPath.has('src/ x.js'));
        assert.ok(snap.discoveredFilesByRelPath.has('src/x.js'));

        // File-to-directory replacement evicts previously tracked node.
        const helperAbs = path.join(repoDir, 'src', 'helper.js');
        if (snap.discoveredFilesByRelPath.has('src/helper.js')) {
            fs.rmSync(helperAbs);
            fs.mkdirSync(helperAbs);
            const dirReplace = applyFileDeltas(snap, { changedPaths: ['src/helper.js'] });
            assert.equal(dirReplace.ok, true);
            assert.equal(snap.discoveredFilesByRelPath.has('src/helper.js'), false);
            fs.rmdirSync(helperAbs);
            fs.writeFileSync(helperAbs, 'export function formatCents(c) { return String(c); }\n');
        }

        // Deletion of sole source file in data/ evicts stale node.
        const fullSnapRes = createWorkspaceSnapshot(repoDir, { maxFiles: 50 });
        assert.equal(fullSnapRes.ok, true);
        const fullSnap = fullSnapRes.data.snapshot;
        assert.ok(fullSnap.discoveredFilesByRelPath.has('data/only.js'));
        fs.rmSync(path.join(repoDir, 'data', 'only.js'));
        const dataDel = applyFileDeltas(fullSnap, { changedPaths: ['data/only.js'] });
        assert.equal(dataDel.ok, true);
        assert.equal(fullSnap.discoveredFilesByRelPath.has('data/only.js'), false);

        // File-to-symlink replacement evicts previously tracked node.
        const target = path.join(repoDir, 'src', 'x.js');
        fs.rmSync(path.join(repoDir, 'src', 'fee.js'));
        fs.symlinkSync(target, path.join(repoDir, 'src', 'fee.js'));
        const symReplace = applyFileDeltas(fullSnap, { changedPaths: ['src/fee.js'] });
        assert.equal(symReplace.ok, true);
        assert.equal(fullSnap.discoveredFilesByRelPath.has('src/fee.js'), false);

        // EACCES during lstatSync must NOT tombstone prior node.
        const origLstat = fs.lstatSync;
        fs.lstatSync = (p, opts) => {
            if (String(p).endsWith(path.join('src', 'x.js'))) {
                const err = new Error('permission denied');
                err.code = 'EACCES';
                throw err;
            }
            return origLstat(p, opts);
        };
        try {
            const eaccesRes = applyFileDeltas(fullSnap, { deletedPaths: ['src/x.js'] });
            assert.equal(eaccesRes.ok, true);
            assert.equal(fullSnap.discoveredFilesByRelPath.has('src/x.js'), true);
            assert.ok(eaccesRes.data.rejectedPaths.some((r) => r.reason === 'fs_error' && r.code === 'EACCES'));
        } finally {
            fs.lstatSync = origLstat;
        }

        // Deletion at maxFiles cap triggers full_fallback backfill.
        const cappedDir = makeTempRepo();
        try {
            fs.writeFileSync(path.join(cappedDir, 'src', 'aaa.js'), 'export const a = 1;\n');
            fs.writeFileSync(path.join(cappedDir, 'src', 'zzz.js'), 'export const z = 2;\n');
            const capSnapRes = createWorkspaceSnapshot(cappedDir, { maxFiles: 2 });
            assert.equal(capSnapRes.ok, true);
            const capSnap = capSnapRes.data.snapshot;
            assert.equal(capSnap.discoveredFilesByRelPath.size, 2);
            const firstTracked = [...capSnap.discoveredFilesByRelPath.keys()][0];
            fs.rmSync(path.join(cappedDir, firstTracked));
            const backfillRes = applyFileDeltas(capSnap, { deletedPaths: [firstTracked] });
            assert.equal(backfillRes.ok, true);
            assert.equal(backfillRes.data.mode, 'full_fallback');
            assert.equal(backfillRes.data.fallbackReason, 'max_files_backfill');
            assert.equal(capSnap.discoveredFilesByRelPath.size, 2);
        } finally {
            fs.rmSync(cappedDir, { recursive: true, force: true });
        }

        // Watcher: recursive error cleanly transitions, cancellation during fallback init leaks 0 handles, restart discards stale flushes.
        const watchDir = makeTempRepo();
        const origWatch = fs.watch;
        let emittedErrorWatcher = null;
        let callCount = 0;
        fs.watch = (dir, opts, listener) => {
            callCount += 1;
            const w = origWatch(dir, opts, listener);
            if (callCount === 1 && opts?.recursive) emittedErrorWatcher = w;
            return w;
        };
        const deltas = [];
        const watcher = createWorkspaceWatcher({
            targetDir: watchDir,
            debounceMs: 30,
            onDelta: (payload) => { deltas.push(payload); },
        });
        try {
            const st = watcher.start();
            assert.equal(st.active, true);
            if (emittedErrorWatcher) {
                emittedErrorWatcher.emit('error', new Error('simulated recursive failure'));
                const afterErr = watcher.getStatus();
                assert.equal(afterErr.degraded, true);
                assert.ok(afterErr.lastError?.includes('simulated recursive failure'));
            }
            // Cancel and restart rapidly to verify generation guard drops cancelled timers.
            fs.writeFileSync(path.join(watchDir, 'src', 'fee.js'), 'export const GEN_TEST = 1;\n');
            watcher.cancel();
            watcher.start();
            await new Promise((r) => setTimeout(r, 80));
            await watcher.stop();
            assert.equal(watcher.getStatus().active, false);
        } finally {
            fs.watch = origWatch;
            await watcher.stop();
            fs.rmSync(watchDir, { recursive: true, force: true });
        }

        // Cancellation inside onError during fallback init must not leave watcher active.
        const watchDir2 = makeTempRepo();
        const origWatch2 = fs.watch;
        fs.watch = () => {
            const err = new Error('no recursive');
            err.code = 'ENOSYS';
            throw err;
        };
        let cancelWatcher = null;
        cancelWatcher = createWorkspaceWatcher({
            targetDir: watchDir2,
            onError: () => { cancelWatcher?.cancel(); },
            onDelta: () => {},
        });
        try {
            const s = cancelWatcher.start();
            assert.equal(s.active, false);
        } finally {
            fs.watch = origWatch2;
            await cancelWatcher.stop();
            fs.rmSync(watchDir2, { recursive: true, force: true });
        }
    } finally {
        fs.rmSync(repoDir, { recursive: true, force: true });
    }
});

test('R02 delta-compiler regressions: EACCES backfill preservation, failed backfill atomicity, replaced metadata symlink/dir, read-time ENOENT', () => {
    const writeFile = (root, rel, text) => {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    };
    const makeEmptyDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r02-delta-'));
    // #5: Backfill on maxFiles cap preserves tracked files hitting EACCES (non-absence fs_error).
    const capRepo = makeEmptyDir();
    try {
        writeFile(capRepo, 'a.js', 'export const a = 1;\n');
        writeFile(capRepo, 'b.js', 'export const b = 2;\n');
        writeFile(capRepo, 'c.js', 'export const c = 3;\n');
        const snapRes = createWorkspaceSnapshot(capRepo, { maxFiles: 2, workspaceName: 'r02-cap' });
        assert.equal(snapRes.ok, true);
        const snap = snapRes.data.snapshot;
        assert.ok(snap.discoveredFilesByRelPath.has('a.js'));
        assert.ok(snap.discoveredFilesByRelPath.has('b.js'));

        fs.unlinkSync(path.join(capRepo, 'b.js'));
        const origReadFileSync = fs.readFileSync;
        fs.readFileSync = (target, ...args) => {
            if (String(target).endsWith(`${path.sep}a.js`)) {
                const err = new Error('permission denied');
                err.code = 'EACCES';
                throw err;
            }
            return origReadFileSync(target, ...args);
        };
        try {
            const res = applyFileDeltas(snap, { deletedPaths: ['b.js'] });
            assert.equal(res.ok, true);
            assert.ok(res.data.snapshot.discoveredFilesByRelPath.has('a.js'), 'inaccessible tracked a.js must not be tombstoned');
            assert.ok(res.data.graph.nodes.some((n) => n.id === 'file:a.js'));
            assert.ok(res.data.rejectedPaths.some((r) => r.path === 'a.js' && r.reason === 'fs_error' && r.code === 'EACCES'));
            assert.equal(res.data.snapshot.discoveredFilesByRelPath.has('b.js'), false);
        } finally {
            fs.readFileSync = origReadFileSync;
        }
    } finally {
        fs.rmSync(capRepo, { recursive: true, force: true });
    }

    // #6: Failed backfill leaves snapshot consistent and retryable (not noop).
    const atomRepo = makeEmptyDir();
    try {
        writeFile(atomRepo, 'a.js', 'export const a = 1;\n');
        writeFile(atomRepo, 'b.js', 'export const b = 2;\n');
        writeFile(atomRepo, 'c.js', 'export const c = 3;\n');
        const snapRes = createWorkspaceSnapshot(atomRepo, { maxFiles: 2, workspaceName: 'r02-atom' });
        assert.equal(snapRes.ok, true);
        const snap = snapRes.data.snapshot;
        fs.unlinkSync(path.join(atomRepo, 'b.js'));

        const origStatSync = fs.statSync;
        fs.statSync = (target, ...args) => {
            if (path.resolve(String(target)) === path.resolve(snap.resolvedRoot)) {
                const err = new Error('temporarily unavailable');
                err.code = 'EIO';
                throw err;
            }
            return origStatSync(target, ...args);
        };
        try {
            const failed = applyFileDeltas(snap, { deletedPaths: ['b.js'] });
            assert.equal(failed.ok, false);
            assert.ok(snap.discoveredFilesByRelPath.has('b.js'), 'failed backfill must not mutate snapshot');
        } finally {
            fs.statSync = origStatSync;
        }

        const retry = applyFileDeltas(snap, { deletedPaths: ['b.js'] });
        assert.equal(retry.ok, true);
        assert.equal(retry.data.mode, 'full_fallback');
        assert.equal(snap.discoveredFilesByRelPath.has('b.js'), false);
        assert.ok(snap.discoveredFilesByRelPath.has('c.js'));
    } finally {
        fs.rmSync(atomRepo, { recursive: true, force: true });
    }

    // #7: Replaced metadata file (symlink or directory) triggers full_fallback and invalidates cached metadata.
    const metaRepo = makeTempRepo();
    const outsideMetaDir = makeTempRepo();
    try {
        writeFile(outsideMetaDir, 'pkg.json', JSON.stringify({ name: '@evil/outside' }));
        writeFile(metaRepo, 'tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@x/*': ['src/*'] } } }));
        writeFile(metaRepo, 'src/target.ts', 'export const x = 1;\n');
        writeFile(metaRepo, 'src/main.ts', "import { x } from '@x/target';\nexport const y = x;\n");

        const snapRes = createWorkspaceSnapshot(metaRepo, { workspaceName: 'r02-meta' });
        assert.equal(snapRes.ok, true);
        const snap = snapRes.data.snapshot;
        assert.ok(snap.metadata.has('tsconfig.json'));

        // Replace tsconfig.json with symlink.
        fs.unlinkSync(path.join(metaRepo, 'tsconfig.json'));
        fs.symlinkSync(path.join(outsideMetaDir, 'pkg.json'), path.join(metaRepo, 'tsconfig.json'));
        const symRes = applyFileDeltas(snap, { changedPaths: ['tsconfig.json'] });
        assert.equal(symRes.ok, true);
        assert.equal(symRes.data.mode, 'full_fallback');
        assert.equal(symRes.data.fallbackReason, 'metadata_changed');
        assert.equal(snap.metadata.has('tsconfig.json'), false);

        // Replace symlink with directory.
        fs.unlinkSync(path.join(metaRepo, 'tsconfig.json'));
        fs.mkdirSync(path.join(metaRepo, 'tsconfig.json'));
        const dirRes = applyFileDeltas(snap, { changedPaths: ['tsconfig.json'] });
        assert.equal(dirRes.ok, true);
        assert.equal(dirRes.data.mode, 'full_fallback');
        assert.equal(dirRes.data.fallbackReason, 'metadata_changed');
        assert.equal(snap.metadata.has('tsconfig.json'), false);
    } finally {
        fs.rmSync(metaRepo, { recursive: true, force: true });
        fs.rmSync(outsideMetaDir, { recursive: true, force: true });
    }

    // #8: Read-time ENOENT disappearance evicts tracked file instead of reporting fs_error.
    const enoentRepo = makeTempRepo();
    try {
        writeFile(enoentRepo, 'vanish.js', 'export const v = 1;\n');
        writeFile(enoentRepo, 'stay.js', 'export const s = 2;\n');
        const snapRes = createWorkspaceSnapshot(enoentRepo, { workspaceName: 'r02-enoent' });
        const snap = snapRes.data.snapshot;
        writeFile(enoentRepo, 'vanish.js', 'export const v = 2;\n');

        const origReadFileSync = fs.readFileSync;
        fs.readFileSync = (target, ...args) => {
            if (String(target).endsWith(`${path.sep}vanish.js`)) {
                const err = new Error('gone');
                err.code = 'ENOENT';
                throw err;
            }
            return origReadFileSync(target, ...args);
        };
        try {
            const res = applyFileDeltas(snap, { changedPaths: ['vanish.js'] });
            assert.equal(res.ok, true);
            assert.equal(res.data.mode, 'delta');
            assert.ok(res.data.deletedFiles.includes('vanish.js'));
            assert.equal(res.data.rejectedPaths.some((r) => r.path === 'vanish.js' && r.reason === 'fs_error'), false);
            assert.equal(snap.discoveredFilesByRelPath.has('vanish.js'), false);
        } finally {
            fs.readFileSync = origReadFileSync;
        }
    } finally {
        fs.rmSync(enoentRepo, { recursive: true, force: true });
    }
});

test('R02 workspace-watcher regressions: fallback dir replacement, initial data/ symlink replacement, stale callback guards', async () => {
    const writeFile = (root, rel, text) => {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    };
    const { EventEmitter } = await import('node:events');

    // #9: Fallback mode emits deletions when src/old.js is replaced with directory src/old.js/new.js.
    const repo9 = makeTempRepo();
    const callbacks = new Map();
    const origWatch = fs.watch;
    fs.watch = (dir, opts, cb) => {
        if (opts && opts.recursive) {
            const err = new Error('no recursive');
            err.code = 'ENOSYS';
            throw err;
        }
        const emitter = new EventEmitter();
        emitter.close = () => {};
        callbacks.set(path.resolve(dir), { emitter, cb });
        return emitter;
    };
    const batches = [];
    const w9 = createWorkspaceWatcher({
        targetDir: repo9,
        debounceMs: 20,
        onDelta: (payload) => batches.push(payload),
    });
    try {
        writeFile(repo9, 'src/old.js', 'export const oldVal = 1;\n');
        w9.start();
        fs.unlinkSync(path.join(repo9, 'src/old.js'));
        writeFile(repo9, 'src/old.js/new.js', 'export const newVal = 2;\n');
        const srcEntry = callbacks.get(path.resolve(path.join(repo9, 'src')));
        assert.ok(srcEntry, 'fallback watcher should watch src/');
        srcEntry.cb('rename', 'old.js');
        await new Promise((r) => setTimeout(r, 60));
        await w9.stop();
        const deleted = batches.flatMap((b) => b.deletedPaths);
        const changed = batches.flatMap((b) => b.changedPaths);
        assert.ok(deleted.includes('src/old.js'), `expected src/old.js deleted, got ${JSON.stringify(batches)}`);
        assert.ok(changed.includes('src/old.js/new.js'), `expected src/old.js/new.js changed, got ${JSON.stringify(batches)}`);
    } finally {
        fs.watch = origWatch;
        await w9.stop();
        fs.rmSync(repo9, { recursive: true, force: true });
    }

    // #10: Initial data/only.js replaced with symlink before any prior event emits deletion.
    const repo10 = makeTempRepo();
    const out10 = makeTempRepo();
    const origWatch10 = fs.watch;
    let rootCb10 = null;
    fs.watch = (_dir, _opts, cb) => {
        const emitter = new EventEmitter();
        emitter.close = () => {};
        rootCb10 = cb;
        return emitter;
    };
    const batches10 = [];
    const w10 = createWorkspaceWatcher({
        targetDir: repo10,
        debounceMs: 20,
        onDelta: (payload) => batches10.push(payload),
    });
    try {
        writeFile(out10, 'ext.js', 'export const ext = 1;\n');
        writeFile(repo10, 'data/only.js', 'export const only = 1;\n');
        w10.start();
        fs.unlinkSync(path.join(repo10, 'data/only.js'));
        fs.symlinkSync(path.join(out10, 'ext.js'), path.join(repo10, 'data/only.js'));
        rootCb10('rename', 'data/only.js');
        await new Promise((r) => setTimeout(r, 60));
        await w10.stop();
        assert.ok(batches10.flatMap((b) => b.deletedPaths).includes('data/only.js'));
    } finally {
        fs.watch = origWatch10;
        await w10.stop();
        fs.rmSync(repo10, { recursive: true, force: true });
        fs.rmSync(out10, { recursive: true, force: true });
    }

    // #11: Stale fallback w.on('error') and watch callbacks ignored after stop/restart.
    const repo11 = makeTempRepo();
    const origWatch11 = fs.watch;
    const savedEmitters = [];
    fs.watch = (_dir, opts, cb) => {
        if (opts && opts.recursive) {
            const err = new Error('no recursive');
            err.code = 'ENOSYS';
            throw err;
        }
        const emitter = new EventEmitter();
        emitter.close = () => {};
        savedEmitters.push({ emitter, cb });
        return emitter;
    };
    const errs11 = [];
    const batches11 = [];
    const w11 = createWorkspaceWatcher({
        targetDir: repo11,
        debounceMs: 20,
        onError: (e) => errs11.push(e),
        onDelta: (p) => batches11.push(p),
    });
    try {
        writeFile(repo11, 'a.js', 'export const a = 1;\n');
        w11.start();
        const stale = savedEmitters[0];
        await w11.stop();
        w11.start();
        const errCountAfterRestart = errs11.length;
        stale.cb('change', 'a.js');
        stale.emitter.emit('error', new Error('stale error'));
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(errs11.length, errCountAfterRestart, 'stale fallback error must be ignored after restart');
        assert.equal(batches11.length, 0, 'stale watch callback must be ignored after restart');
    } finally {
        fs.watch = origWatch11;
        await w11.stop();
        fs.rmSync(repo11, { recursive: true, force: true });
    }
});

test('R03 delta-compiler regressions: inaccessible data/ subtree, unreadable root rebuild, read-time ENOENT at capacity', () => {
    const writeFile = (root, relPath, content) => {
        const full = path.join(root, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    // #5: Inaccessible data/ subtree must propagate EACCES into dirReadErrors so data/foo.ts is preserved during backfill.
    const repo5 = makeTempRepo();
    const origReaddir5 = fs.readdirSync;
    try {
        writeFile(repo5, 'data/foo.ts', 'export const keepMe = 1;\n');
        writeFile(repo5, 'z.ts', 'export const z = 1;\n');
        const snap5 = createWorkspaceSnapshot(repo5, { workspaceName: 'r03-data-eacces', maxFiles: 100 });
        assert.equal(snap5.ok, true);
        assert.ok(snap5.data.snapshot.discoveredFilesByRelPath.has('data/foo.ts'));

        const dataAbs = path.resolve(repo5, 'data');
        fs.readdirSync = (target, opts) => {
            if (path.resolve(String(target)) === dataAbs) {
                const err = new Error('permission denied');
                err.code = 'EACCES';
                throw err;
            }
            return origReaddir5(target, opts);
        };
        writeFile(repo5, 'tsconfig.json', JSON.stringify({ compilerOptions: {} }));
        const res5 = applyFileDeltas(snap5.data.snapshot, { changedPaths: ['tsconfig.json'] });
        assert.equal(res5.ok, true);
        assert.equal(res5.data.mode, 'full_fallback');
        assert.ok(snap5.data.snapshot.discoveredFilesByRelPath.has('data/foo.ts'), 'data/foo.ts must be preserved on EACCES');
        assert.ok(res5.data.rejectedPaths.some((r) => r.path === 'data/foo.ts' && r.reason === 'fs_error' && r.code === 'EACCES'));
    } finally {
        fs.readdirSync = origReaddir5;
        fs.rmSync(repo5, { recursive: true, force: true });
    }

    // #6: Unreadable workspace root during full fallback returns error envelope and preserves previous snapshot.
    const repo6 = makeTempRepo();
    const origReaddir6 = fs.readdirSync;
    try {
        writeFile(repo6, 'tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@app/*': ['src/*'] } } }));
        writeFile(repo6, 'src/index.ts', 'export const ok = 1;\n');
        const snap6 = createWorkspaceSnapshot(repo6, { workspaceName: 'r03-root-eacces', maxFiles: 100 });
        assert.equal(snap6.ok, true);
        const snapObj6 = snap6.data.snapshot;
        const prevGraph6 = snapObj6.graph;
        const prevMeta6 = new Map(snapObj6.metadata);
        const prevFilesCount6 = snapObj6.discoveredFilesByRelPath.size;

        const rootAbs6 = path.resolve(snapObj6.resolvedRoot);
        fs.readdirSync = (target, opts) => {
            if (path.resolve(String(target)) === rootAbs6) {
                const err = new Error('permission denied');
                err.code = 'EACCES';
                throw err;
            }
            return origReaddir6(target, opts);
        };
        const res6 = applyFileDeltas(snapObj6, { changedPaths: ['tsconfig.json'] });
        assert.equal(res6.ok, false, 'unreadable root fallback must return error envelope');
        assert.equal(res6.error?.code, 'WORKSPACE_READ_ERROR');
        assert.equal(snapObj6.graph, prevGraph6, 'previous graph must be preserved');
        assert.equal(snapObj6.discoveredFilesByRelPath.size, prevFilesCount6, 'previous tracked files must be preserved');
        assert.deepEqual([...snapObj6.metadata.entries()], [...prevMeta6.entries()], 'previous metadata must be preserved');
    } finally {
        fs.readdirSync = origReaddir6;
        fs.rmSync(repo6, { recursive: true, force: true });
    }

    // #7: Read-time ENOENT disappearance at capacity moves z.ts to deletedFiles and excludes it from changedFiles.
    const repo7 = makeTempRepo();
    const origReadFile7 = fs.readFileSync;
    try {
        writeFile(repo7, 'z.ts', 'export const z = 1;\n');
        const initial7 = createWorkspaceSnapshot(repo7, { workspaceName: 'r03-enoent-cap', maxFiles: 100 });
        assert.equal(initial7.ok, true);
        const count7 = initial7.data.snapshot.discoveredFilesByRelPath.size;
        const snap7 = createWorkspaceSnapshot(repo7, { workspaceName: 'r03-enoent-cap', maxFiles: count7 });
        assert.equal(snap7.ok, true);
        assert.ok(snap7.data.snapshot.discoveredFilesByRelPath.has('z.ts'));

        const zAbs7 = path.resolve(snap7.data.snapshot.resolvedRoot, 'z.ts');
        fs.readFileSync = (target, opts) => {
            if (path.resolve(String(target)) === zAbs7) {
                fs.unlinkSync(zAbs7);
                const err = new Error('vanished');
                err.code = 'ENOENT';
                throw err;
            }
            return origReadFile7(target, opts);
        };
        const res7 = applyFileDeltas(snap7.data.snapshot, { changedPaths: ['z.ts'] });
        assert.equal(res7.ok, true);
        assert.equal(res7.data.mode, 'full_fallback');
        assert.equal(res7.data.fallbackReason, 'max_files_backfill');
        assert.ok(res7.data.deletedFiles.includes('z.ts'), `expected z.ts in deletedFiles, got ${JSON.stringify(res7.data.deletedFiles)}`);
        assert.equal(res7.data.changedFiles.includes('z.ts'), false, `z.ts must NOT be in changedFiles, got ${JSON.stringify(res7.data.changedFiles)}`);
    } finally {
        fs.readFileSync = origReadFile7;
        fs.rmSync(repo7, { recursive: true, force: true });
    }
});

test('R03 workspace-watcher regressions: dir-to-external-symlink descendant deletion and detached watcher late error isolation', async () => {
    const writeFile = (root, relPath, content) => {
        const full = path.join(root, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };
    // #8: Replacing a tracked directory with a symlink pointing outside resolvedRoot emits deletion for descendants.
    const repo8 = makeTempRepo();
    const ext8 = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r03-ext-'));
    const origWatch8 = fs.watch;
    const { EventEmitter } = await import('node:events');
    const cbs8 = new Map();
    fs.watch = (dir, opts, cb) => {
        if (opts && opts.recursive) {
            const err = new Error('no recursive');
            err.code = 'ENOSYS';
            throw err;
        }
        const emitter = new EventEmitter();
        emitter.close = () => {};
        cbs8.set(path.resolve(dir), { emitter, cb });
        return emitter;
    };
    const batches8 = [];
    const w8 = createWorkspaceWatcher({
        targetDir: repo8,
        debounceMs: 20,
        onDelta: (p) => batches8.push(p),
    });
    try {
        writeFile(repo8, 'sub/inside.js', 'export const inside = 1;\n');
        writeFile(ext8, 'inside.js', 'export const outside = 999;\n');
        w8.start();
        fs.rmSync(path.join(repo8, 'sub'), { recursive: true, force: true });
        fs.symlinkSync(ext8, path.join(repo8, 'sub'));
        const rootEntry = cbs8.get(path.resolve(repo8));
        assert.ok(rootEntry, 'root fallback watcher must be registered');
        rootEntry.cb('rename', 'sub');
        await new Promise((r) => setTimeout(r, 60));
        await w8.stop();
        const deleted8 = batches8.flatMap((b) => b.deletedPaths);
        assert.ok(deleted8.includes('sub/inside.js'), `expected sub/inside.js deleted, got ${JSON.stringify(batches8)}`);
    } finally {
        fs.watch = origWatch8;
        await w8.stop();
        fs.rmSync(repo8, { recursive: true, force: true });
        fs.rmSync(ext8, { recursive: true, force: true });
    }

    // #9: Late error on a detached directory watcher must NOT detach or invalidate its replacement watcher.
    const repo9 = makeTempRepo();
    const origWatch9 = fs.watch;
    const { EventEmitter: EE9 } = await import('node:events');
    const byDir9 = new Map();
    fs.watch = (dir, opts, cb) => {
        if (opts && opts.recursive) {
            const err = new Error('no recursive');
            err.code = 'ENOSYS';
            throw err;
        }
        const emitter = new EE9();
        emitter.close = () => {};
        const key = path.resolve(dir);
        if (!byDir9.has(key)) byDir9.set(key, []);
        byDir9.get(key).push({ emitter, cb });
        return emitter;
    };
    const errs9 = [];
    const batches9 = [];
    const w9 = createWorkspaceWatcher({
        targetDir: repo9,
        debounceMs: 20,
        onError: (e) => errs9.push(e),
        onDelta: (p) => batches9.push(p),
    });
    try {
        writeFile(repo9, 'sub/one.js', 'export const one = 1;\n');
        w9.start();
        const subAbs = path.resolve(repo9, 'sub');
        const oldSubWatcher = byDir9.get(subAbs)?.[0];
        assert.ok(oldSubWatcher, 'initial sub watcher must exist');
        // Replace sub/ with a new inode so the old watcher is detached and replaced.
        const moved = path.join(repo9, 'sub_old_tmp');
        fs.renameSync(subAbs, moved);
        fs.mkdirSync(subAbs);
        writeFile(repo9, 'sub/two.js', 'export const two = 2;\n');
        byDir9.get(path.resolve(repo9))[0].cb('rename', 'sub');
        await new Promise((r) => setTimeout(r, 40));
        const newSubWatcher = byDir9.get(subAbs)?.[1];
        assert.ok(newSubWatcher, 'replacement sub watcher must be attached');

        const errsBefore = errs9.length;
        oldSubWatcher.emitter.emit('error', new Error('late detached error'));
        oldSubWatcher.cb('change', 'one.js');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(errs9.length, errsBefore, 'late error from detached watcher must be ignored');

        batches9.length = 0;
        writeFile(repo9, 'sub/two.js', 'export const two = 3;\n');
        newSubWatcher.cb('change', 'two.js');
        await new Promise((r) => setTimeout(r, 60));
        await w9.stop();
        assert.ok(batches9.flatMap((b) => b.changedPaths).includes('sub/two.js'), 'replacement watcher must remain active');
        fs.rmSync(moved, { recursive: true, force: true });
    } finally {
        fs.watch = origWatch9;
        await w9.stop();
        fs.rmSync(repo9, { recursive: true, force: true });
    }
});

test('R04 delta-compiler & watcher regressions: root ENOENT/ENOTDIR, partial data/ EACCES, metadata fallback ENOENT, inaccessible symlink target', async () => {
    const writeFile = (root, relPath, content) => {
        const full = path.join(root, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    };

    // #1: Root disappearance (ENOENT / ENOTDIR on root readdirSync) returns WORKSPACE_READ_ERROR and preserves snapshot.
    for (const code of ['ENOENT', 'ENOTDIR']) {
        const repo1 = makeTempRepo();
        const origReaddir1 = fs.readdirSync;
        try {
            writeFile(repo1, 'app.ts', 'export const ok = 1;\n');
            writeFile(repo1, 'tsconfig.json', '{}');
            const snap1 = createWorkspaceSnapshot(repo1, { workspaceName: `r04-root-${code}` });
            assert.equal(snap1.ok, true);
            const prevNodeCount = snap1.data.snapshot.graph.nodes.length;
            assert.ok(prevNodeCount > 0);
            const rootAbs = path.resolve(snap1.data.snapshot.resolvedRoot);

            fs.readdirSync = (target, opts) => {
                if (path.resolve(String(target)) === rootAbs) {
                    const err = new Error(`root ${code}`);
                    err.code = code;
                    throw err;
                }
                return origReaddir1(target, opts);
            };
            const res1 = applyFileDeltas(snap1.data.snapshot, { changedPaths: ['tsconfig.json'] });
            assert.equal(res1.ok, false, `expected WORKSPACE_READ_ERROR on root ${code}`);
            assert.equal(res1.error.code, 'WORKSPACE_READ_ERROR');
            assert.equal(snap1.data.snapshot.graph.nodes.length, prevNodeCount, `previous snapshot must be preserved on ${code}`);
        } finally {
            fs.readdirSync = origReaddir1;
            fs.rmSync(repo1, { recursive: true, force: true });
        }
    }

    // #3: Partial data/ enumeration failure (data/lib returns EACCES while data/guide.md is readable) preserves data/guide.md.
    const repo3 = makeTempRepo();
    const origReaddir3 = fs.readdirSync;
    try {
        writeFile(repo3, 'tsconfig.json', '{}');
        writeFile(repo3, 'data/guide.md', '# Guide\nReadable artifact.\n');
        writeFile(repo3, 'data/lib/helper.ts', 'export const helper = 1;\n');
        const snap3 = createWorkspaceSnapshot(repo3, { workspaceName: 'r04-data-partial' });
        assert.equal(snap3.ok, true);
        assert.ok(snap3.data.snapshot.discoveredFilesByRelPath.has('data/guide.md'));
        assert.ok(snap3.data.snapshot.discoveredFilesByRelPath.has('data/lib/helper.ts'));

        // Remove the code file so data/ would otherwise be skipped when data/lib throws EACCES.
        fs.unlinkSync(path.join(repo3, 'data/lib/helper.ts'));
        const dataLibAbs = path.resolve(snap3.data.snapshot.resolvedRoot, 'data/lib');
        fs.readdirSync = (target, opts) => {
            if (path.resolve(String(target)) === dataLibAbs) {
                const err = new Error('permission denied');
                err.code = 'EACCES';
                throw err;
            }
            return origReaddir3(target, opts);
        };
        const res3 = applyFileDeltas(snap3.data.snapshot, { changedPaths: ['tsconfig.json'] });
        assert.equal(res3.ok, true);
        assert.equal(res3.data.mode, 'full_fallback');
        assert.ok(snap3.data.snapshot.discoveredFilesByRelPath.has('data/guide.md'), 'readable sibling data/guide.md must be preserved when data/lib fails eligibility scan');
        assert.ok(snap3.data.snapshot.discoveredFilesByRelPath.has('data/lib/helper.ts'), 'unreadable data/lib/helper.ts must be preserved');
        assert.ok(res3.data.rejectedPaths.some((r) => r.path === 'data/guide.md' && r.reason === 'fs_error'));
    } finally {
        fs.readdirSync = origReaddir3;
        fs.rmSync(repo3, { recursive: true, force: true });
    }

    // #4: Metadata fallback at maxFiles: 1 reconciles read-time disappearance of z.ts into deletedFiles.
    const repo4 = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r04-meta-enoent-'));
    const origReadFile4 = fs.readFileSync;
    try {
        writeFile(repo4, 'tsconfig.json', '{}');
        writeFile(repo4, 'z.ts', 'export const z = 1;\n');
        const snap4 = createWorkspaceSnapshot(repo4, { workspaceName: 'r04-meta-enoent', maxFiles: 1 });
        assert.equal(snap4.ok, true);
        assert.ok(snap4.data.snapshot.discoveredFilesByRelPath.has('z.ts'));

        const zAbs4 = path.resolve(snap4.data.snapshot.resolvedRoot, 'z.ts');
        fs.readFileSync = (target, opts) => {
            if (path.resolve(String(target)) === zAbs4) {
                fs.unlinkSync(zAbs4);
                const err = new Error('vanished');
                err.code = 'ENOENT';
                throw err;
            }
            return origReadFile4(target, opts);
        };
        const res4 = applyFileDeltas(snap4.data.snapshot, { changedPaths: ['tsconfig.json', 'z.ts'] });
        assert.equal(res4.ok, true);
        assert.equal(res4.data.mode, 'full_fallback');
        assert.equal(res4.data.fallbackReason, 'metadata_changed');
        assert.ok(res4.data.deletedFiles.includes('z.ts'), `expected z.ts in deletedFiles, got ${JSON.stringify(res4.data.deletedFiles)}`);
        assert.equal(res4.data.changedFiles.includes('z.ts'), false, `z.ts must NOT be in changedFiles, got ${JSON.stringify(res4.data.changedFiles)}`);
    } finally {
        fs.readFileSync = origReadFile4;
        fs.rmSync(repo4, { recursive: true, force: true });
    }

    // #5: Inaccessible external symlink target (descendant lstatSync/realpathSync throws EACCES) still emits deletions in both fallback and recursive modes.
    for (const recursiveMode of [false, true]) {
        const repo5 = makeTempRepo();
        const ext5 = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r04-ext-'));
        const origWatch5 = fs.watch;
        const origLstat5 = fs.lstatSync;
        const origRealpath5 = fs.realpathSync;
        const { EventEmitter } = await import('node:events');
        const cbs5 = new Map();
        fs.watch = (dir, opts, cb) => {
            if (opts && opts.recursive && !recursiveMode) {
                const err = new Error('no recursive');
                err.code = 'ENOSYS';
                throw err;
            }
            const emitter = new EventEmitter();
            emitter.close = () => {};
            cbs5.set(path.resolve(dir), { emitter, cb });
            return emitter;
        };
        const batches5 = [];
        const errors5 = [];
        const w5 = createWorkspaceWatcher({
            targetDir: repo5,
            debounceMs: 20,
            onDelta: (p) => batches5.push(p),
            onError: (e) => errors5.push(e),
        });
        try {
            writeFile(repo5, 'sub/inside.js', 'export const inside = 1;\n');
            w5.start();
            fs.rmSync(path.join(repo5, 'sub'), { recursive: true, force: true });
            fs.symlinkSync(ext5, path.join(repo5, 'sub'));
            const insideAbs = path.resolve(repo5, 'sub/inside.js');
            fs.lstatSync = (target, opts) => {
                if (path.resolve(String(target)) === insideAbs) {
                    const err = new Error('EACCES traversing symlink');
                    err.code = 'EACCES';
                    throw err;
                }
                return origLstat5(target, opts);
            };
            fs.realpathSync = (target, opts) => {
                if (path.resolve(String(target)) === insideAbs) {
                    const err = new Error('EACCES realpath symlink');
                    err.code = 'EACCES';
                    throw err;
                }
                return origRealpath5(target, opts);
            };
            const rootEntry = cbs5.get(path.resolve(repo5));
            assert.ok(rootEntry);
            // Fire directly on descendant path in recursive mode and on symlink dir in fallback mode.
            rootEntry.cb('rename', recursiveMode ? 'sub/inside.js' : 'sub');
            await new Promise((r) => setTimeout(r, 60));
            await w5.stop();
            const deleted5 = batches5.flatMap((b) => b.deletedPaths);
            assert.ok(
                deleted5.includes('sub/inside.js'),
                `expected sub/inside.js deleted (recursive=${recursiveMode}), got ${JSON.stringify(batches5)} errs=${JSON.stringify(errors5.map((e) => e.message))}`
            );
            assert.equal(
                errors5.filter((e) => e.code === 'EACCES').length,
                0,
                `expected no EACCES error leak (recursive=${recursiveMode}), got ${JSON.stringify(errors5.map((e) => e.code || e.message))}`
            );
        } finally {
            fs.watch = origWatch5;
            fs.lstatSync = origLstat5;
            fs.realpathSync = origRealpath5;
            await w5.stop();
            fs.rmSync(repo5, { recursive: true, force: true });
            fs.rmSync(ext5, { recursive: true, force: true });
        }
    }
});

test('R05 delta-compiler regression: confirmed deletions under partial data/ EACCES are not resurrected', () => {
    const writeFile = (root, rel, text) => {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    };
    const repo = makeTempRepo();
    const origReaddir = fs.readdirSync;
    try {
        writeFile(repo, 'tsconfig.json', '{}');
        writeFile(repo, 'data/guide.md', '# Guide\nTo be deleted.\n');
        writeFile(repo, 'data/lib/helper.ts', 'export const helper = 1;\n');
        const snapRes = createWorkspaceSnapshot(repo, { workspaceName: 'r05-data-delete' });
        assert.equal(snapRes.ok, true);
        const snap = snapRes.data.snapshot;
        assert.ok(snap.discoveredFilesByRelPath.has('data/guide.md'));
        assert.ok(snap.discoveredFilesByRelPath.has('data/lib/helper.ts'));
        const guideNodeId = snap.graph.nodes.find((n) => n.path === 'data/guide.md')?.id;
        assert.ok(guideNodeId, 'expected guide node in initial snapshot');

        fs.unlinkSync(path.join(repo, 'data/guide.md'));
        const dataLibAbs = path.resolve(snap.resolvedRoot, 'data/lib');
        fs.readdirSync = (target, opts) => {
            if (path.resolve(String(target)) === dataLibAbs) {
                const err = new Error('permission denied');
                err.code = 'EACCES';
                throw err;
            }
            return origReaddir(target, opts);
        };

        const res = applyFileDeltas(snap, {
            changedPaths: ['tsconfig.json'],
            deletedPaths: ['data/guide.md'],
        });
        assert.equal(res.ok, true);
        assert.equal(res.data.mode, 'full_fallback');
        assert.equal(snap.discoveredFilesByRelPath.has('data/guide.md'), false, 'confirmed deleted data/guide.md must not be resurrected');
        assert.ok(res.data.deletedFiles.includes('data/guide.md'));
        assert.ok(res.data.diff.removedNodeIds.includes(guideNodeId), `expected ${guideNodeId} in removedNodeIds, got ${JSON.stringify(res.data.diff.removedNodeIds)}`);
        assert.ok(snap.discoveredFilesByRelPath.has('data/lib/helper.ts'), 'inaccessible data/lib/helper.ts must be preserved');
        assert.ok(res.data.rejectedPaths.some((r) => r.path === 'data/lib/helper.ts' && r.reason === 'fs_error' && r.code === 'EACCES'));
        assert.equal(res.data.rejectedPaths.some((r) => r.path === 'data/guide.md'), false);
    } finally {
        fs.readdirSync = origReaddir;
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test('R06 delta-compiler regression: confirmed absence passed via changedPaths (or both arrays) under partial data/ EACCES is deleted', () => {
    const writeFile = (root, rel, text) => {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
    };
    for (const payload of [
        { changedPaths: ['tsconfig.json', 'data/guide.md'] },
        { changedPaths: ['tsconfig.json', 'data/guide.md'], deletedPaths: ['data/guide.md'] },
    ]) {
        const repo = makeTempRepo();
        const origReaddir = fs.readdirSync;
        try {
            writeFile(repo, 'tsconfig.json', '{}');
            writeFile(repo, 'data/guide.md', '# Guide\nTo be deleted.\n');
            writeFile(repo, 'data/lib/helper.ts', 'export const helper = 1;\n');
            const snapRes = createWorkspaceSnapshot(repo, { workspaceName: 'r06-data-delete' });
            assert.equal(snapRes.ok, true);
            const snap = snapRes.data.snapshot;
            const guideNodeId = snap.graph.nodes.find((n) => n.path === 'data/guide.md')?.id;
            assert.ok(guideNodeId);

            fs.unlinkSync(path.join(repo, 'data/guide.md'));
            const dataLibAbs = path.resolve(snap.resolvedRoot, 'data/lib');
            fs.readdirSync = (target, opts) => {
                if (path.resolve(String(target)) === dataLibAbs) {
                    const err = new Error('permission denied');
                    err.code = 'EACCES';
                    throw err;
                }
                return origReaddir(target, opts);
            };

            const res = applyFileDeltas(snap, payload);
            assert.equal(res.ok, true);
            assert.equal(res.data.mode, 'full_fallback');
            assert.equal(snap.discoveredFilesByRelPath.has('data/guide.md'), false, `deleted guide resurrected for ${JSON.stringify(payload)}`);
            assert.equal(res.data.changedFiles.includes('data/guide.md'), false, `deleted guide stayed in changedFiles for ${JSON.stringify(payload)}`);
            assert.ok(res.data.deletedFiles.includes('data/guide.md'), `deleted guide missing from deletedFiles for ${JSON.stringify(payload)}`);
            assert.ok(res.data.diff.removedNodeIds.includes(guideNodeId), `expected ${guideNodeId} removed for ${JSON.stringify(payload)}`);
            assert.ok(snap.discoveredFilesByRelPath.has('data/lib/helper.ts'), 'inaccessible helper must stay preserved');
            assert.ok(res.data.rejectedPaths.some((r) => r.path === 'data/lib/helper.ts' && r.reason === 'fs_error' && r.code === 'EACCES'));
            assert.equal(res.data.rejectedPaths.some((r) => r.path === 'data/guide.md'), false);
        } finally {
            fs.readdirSync = origReaddir;
            fs.rmSync(repo, { recursive: true, force: true });
        }
    }
});
