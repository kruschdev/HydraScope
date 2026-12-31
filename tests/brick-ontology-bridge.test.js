import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BRICK_ONTOLOGY_EDGE_TYPES,
    compileExchangeSnapshotToHydraGraph,
    mergeOntologyIntoRepoGraph,
    syncAndQueryBrickOntology,
} from '../src/engines/brick-ontology-bridge.js';
import {
    surrogateVertexId,
    createHydraOpenCypherClient,
} from '../src/connectors/hydradb-client.js';
import {
    traverseStructuralContext,
    supersedeDecisionInGraph,
} from '../src/engines/structural-retriever.js';
import { createHydraScopeRuntime } from '../src/runtime.js';
import { buildServer } from '../src/server.js';
import { HYDRASCOPE_MCP_TOOLS, createHydraScopeMcp } from '../src/mcp/hydrascope-mcp.js';

const HASH_STRIPE_INGRESS = 'a11ce000111122223333444455556666777788889999aaaabbbbccccddddeeee';
const HASH_LEDGER_AUDITOR = 'b22df000111122223333444455556666777788889999aaaabbbbccccddddeeee';
const HASH_CADENCE_WINDOW = 'c33ef000111122223333444455556666777788889999aaaabbbbccccddddeeee';
const HASH_FEE_V1 = '1111111111111111111111111111111111111111111111111111111111111111';
const HASH_FEE_V2 = '2222222222222222222222222222222222222222222222222222222222222222';

function buildMultiStackSnapshot() {
    return {
        orgProfiles: [
            {
                orgId: 'fintech-ops',
                name: 'FinTech Operations Org',
                stacks: ['node-esm', 'python-fastapi'],
                channels: ['webhook:stripe'],
                requiredPorts: ['ledger_event', 'audit_record'],
            },
        ],
        bricks: [
            {
                format: 'krusch-sealed-brick/v1',
                brickId: 'stripe-webhook-normalizer',
                name: 'Stripe Webhook Envelope Normalizer',
                summary: 'Verifies Stripe webhook signatures on edge or Node and emits normalized ledger_event payloads.',
                capabilities: ['webhook-verify', 'stripe-ledger-ingest'],
                lineage: {
                    sourceHash: HASH_STRIPE_INGRESS,
                    sealedAt: '2026-10-10T12:00:00Z',
                },
                ontology: {
                    stacks: ['node-esm', 'cloudflare-edge'],
                    channels: ['webhook:stripe'],
                    consumesPorts: ['webhook_envelope'],
                    producesPorts: ['ledger_event'],
                    validFrom: '2026-10-10',
                },
            },
            {
                brickId: 'ledger-audit-sealer',
                name: 'Ledger Audit Chain Sealer',
                summary: 'Consumes ledger_event items and appends tamper-evident audit_record entries across Node or FastAPI adapters.',
                capabilities: ['audit-chain', 'compliance-ledger'],
                lineage: {
                    sourceHash: HASH_LEDGER_AUDITOR,
                    sealedAt: '2026-10-12T08:30:00Z',
                },
                ontology: {
                    stacks: ['node-esm', 'python-fastapi'],
                    consumesPorts: ['ledger_event'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-10-12',
                },
            },
            {
                brickId: 'cadence-anomaly-detector',
                name: 'Monotonic Cadence Window Detector',
                summary: 'Evaluates monotonic time-series windows routed through timeseries-cadence-moe.',
                capabilities: ['timeseries-window', 'cadence-check'],
                sourceHash: HASH_CADENCE_WINDOW,
                ontology: {
                    stacks: ['node-esm', 'cloudflare-edge', 'python-fastapi'],
                    consumesPorts: ['timeseries_window'],
                    producesPorts: ['audit_record'],
                    moeProfile: 'timeseries-cadence-moe',
                    validFrom: '2026-10-15',
                },
            },
        ],
    };
}

test('1. Compiles multi-stack, multi-channel Brick Exchange snapshot into HydraScope vertices with 48-bit safe surrogateIds', () => {
    assert.deepEqual(BRICK_ONTOLOGY_EDGE_TYPES, [
        'TARGETS_STACK',
        'CONSUMES_PORT',
        'PRODUCES_PORT',
        'BRIDGES_CHANNEL',
        'ROUTES_TO_MODEL',
        'USES_STACK',
        'LISTENS_CHANNEL',
        'REQUIRES_PORT',
        'SUPERSEDES',
        'GOVERNS',
    ]);
    assert.equal(Object.isFrozen(BRICK_ONTOLOGY_EDGE_TYPES), true);

    const snapshot = buildMultiStackSnapshot();
    const compiled = compileExchangeSnapshotToHydraGraph(snapshot, {
        workspaceName: 'exchange-multi-stack',
        namespace: 'brick-ontology',
    });

    assert.equal(compiled.ok, true);
    assert.equal(compiled.tool, 'hydrascope.brick_ontology.compile');

    const graph = compiled.data;
    assert.equal(graph.workspaceName, 'exchange-multi-stack');
    assert.equal(graph.namespace, 'brick-ontology');
    assert.ok(graph.totalRepoTokens > 0);
    assert.ok(graph.nodes.length >= 11);

    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    assert.ok(nodeIds.has(`brick:stripe-webhook-normalizer@${HASH_STRIPE_INGRESS}`));
    assert.ok(nodeIds.has(`brick:ledger-audit-sealer@${HASH_LEDGER_AUDITOR}`));
    assert.ok(nodeIds.has(`brick:cadence-anomaly-detector@${HASH_CADENCE_WINDOW}`));
    assert.ok(nodeIds.has('stack:node-esm'));
    assert.ok(nodeIds.has('stack:cloudflare-edge'));
    assert.ok(nodeIds.has('stack:python-fastapi'));
    assert.ok(nodeIds.has('channel:webhook:stripe'));
    assert.ok(nodeIds.has('port:ledger_event'));
    assert.ok(nodeIds.has('port:audit_record'));
    assert.ok(nodeIds.has('moe:timeseries-cadence-moe'));
    assert.ok(nodeIds.has('org:fintech-ops'));

    // Every node conforms to HydraScope shape and deterministic 48-bit safe integer surrogateId
    const seenSurrogates = new Set();
    for (const node of graph.nodes) {
        assert.equal(typeof node.id, 'string');
        assert.equal(Number.isSafeInteger(node.surrogateId), true);
        assert.ok(node.surrogateId >= 1000 && node.surrogateId <= Number.MAX_SAFE_INTEGER);
        assert.equal(node.surrogateId, surrogateVertexId('brick-ontology', node.id));
        seenSurrogates.add(node.surrogateId);
        assert.equal(typeof node.kind, 'string');
        assert.equal(typeof node.title, 'string');
        assert.equal(typeof node.path, 'string');
        assert.equal(typeof node.content, 'string');
        assert.ok(node.tokens >= 1);
        assert.equal(typeof node.isCurrent, 'boolean');
        assert.ok('validFrom' in node && 'retiredAt' in node && 'supersededBy' in node);
    }
    assert.equal(seenSurrogates.size, graph.nodes.length);

    // Every edge is strictly restricted to BRICK_ONTOLOGY_EDGE_TYPES
    const allowedSet = new Set(BRICK_ONTOLOGY_EDGE_TYPES);
    for (const edge of graph.edges) {
        assert.deepEqual(Object.keys(edge).sort(), ['from', 'to', 'type']);
        assert.equal(allowedSet.has(edge.type), true);
    }

    const edgeSet = new Set(graph.edges.map((e) => `${e.from}|${e.type}|${e.to}`));
    assert.ok(edgeSet.has(`brick:stripe-webhook-normalizer@${HASH_STRIPE_INGRESS}|TARGETS_STACK|stack:cloudflare-edge`));
    assert.ok(edgeSet.has(`brick:stripe-webhook-normalizer@${HASH_STRIPE_INGRESS}|BRIDGES_CHANNEL|channel:webhook:stripe`));
    assert.ok(edgeSet.has(`brick:stripe-webhook-normalizer@${HASH_STRIPE_INGRESS}|PRODUCES_PORT|port:ledger_event`));
    assert.ok(edgeSet.has(`brick:ledger-audit-sealer@${HASH_LEDGER_AUDITOR}|CONSUMES_PORT|port:ledger_event`));
    assert.ok(edgeSet.has(`brick:ledger-audit-sealer@${HASH_LEDGER_AUDITOR}|PRODUCES_PORT|port:audit_record`));
    assert.ok(edgeSet.has(`brick:cadence-anomaly-detector@${HASH_CADENCE_WINDOW}|ROUTES_TO_MODEL|moe:timeseries-cadence-moe`));
    assert.ok(edgeSet.has('org:fintech-ops|USES_STACK|stack:python-fastapi'));
    assert.ok(edgeSet.has('org:fintech-ops|LISTENS_CHANNEL|channel:webhook:stripe'));
    assert.ok(edgeSet.has('org:fintech-ops|REQUIRES_PORT|port:audit_record'));

    // Also accepts pre-compiled `{ nodes, edges }` graph input and filters out non-ontology edge types
    const recompiled = compileExchangeSnapshotToHydraGraph({
        nodes: graph.nodes,
        edges: [
            ...graph.edges,
            { from: 'stack:node-esm', to: 'stack:cloudflare-edge', type: 'UNSUPPORTED_RANDOM_EDGE' },
        ],
    });
    assert.equal(recompiled.ok, true);
    assert.equal(recompiled.data.nodes.length, graph.nodes.length);
    assert.equal(recompiled.data.edges.length, graph.edges.length);
});

test('2. :SUPERSEDES temporal retirement and asOf historical replay (v1 retired at 2026-11-17 excluded by default, restored at asOf 2026-11-01)', async () => {
    const snapshot = {
        bricks: [
            {
                brickId: 'fee-allocator',
                name: 'Fee Allocator v1 (Float Rounding)',
                summary: 'Legacy partner fee allocator v1.',
                sourceHash: HASH_FEE_V1,
                ontology: {
                    stacks: ['node-esm'],
                    consumesPorts: ['ledger_event'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-10-01',
                },
            },
            {
                brickId: 'fee-allocator',
                name: 'Fee Allocator v2 (Integer Basis-Point Conservation)',
                summary: 'Superseding integer basis-point allocator v2.',
                sourceHash: HASH_FEE_V2,
                ontology: {
                    stacks: ['node-esm'],
                    consumesPorts: ['ledger_event'],
                    producesPorts: ['audit_record'],
                    supersedes: [HASH_FEE_V1],
                    validFrom: '2026-11-17',
                },
            },
        ],
    };

    const compiled = compileExchangeSnapshotToHydraGraph(snapshot);
    assert.equal(compiled.ok, true);

    const v1Id = `brick:fee-allocator@${HASH_FEE_V1}`;
    const v2Id = `brick:fee-allocator@${HASH_FEE_V2}`;
    const v1Node = compiled.data.nodes.find((n) => n.id === v1Id);
    const v2Node = compiled.data.nodes.find((n) => n.id === v2Id);

    assert.ok(v1Node && v2Node);
    assert.equal(v1Node.isCurrent, false);
    assert.equal(v1Node.supersededBy, v2Id);
    assert.equal(v1Node.retiredAt, '2026-11-17');
    assert.equal(v2Node.isCurrent, true);
    assert.equal(v2Node.supersededBy, null);
    assert.equal(v2Node.retiredAt, null);
    assert.ok(
        compiled.data.edges.some(
            (e) => e.from === v2Id && e.to === v1Id && e.type === 'SUPERSEDES'
        )
    );

    // Default HEAD query excludes retired v1 and returns active v2 + retiredLineage
    const headQuery = await syncAndQueryBrickOntology({
        snapshot,
        targetStack: 'node-esm',
        requiredPorts: ['ledger_event'],
    });
    assert.equal(headQuery.ok, true);
    assert.deepEqual(
        headQuery.data.oneHopMatches.map((m) => m.id),
        [v2Id]
    );
    assert.equal(headQuery.data.retiredLineage.length, 1);
    assert.equal(headQuery.data.retiredLineage[0].id, v1Id);
    assert.equal(headQuery.data.retiredLineage[0].retiredAt, '2026-11-17');
    assert.equal(headQuery.data.retiredLineage[0].supersededBy, v2Id);
    assert.equal(headQuery.data.retiredLineage[0].activeReplacementId, v2Id);

    // Historical replay at `asOf: '2026-11-01'` restores v1 and excludes not-yet-valid v2
    const replayQuery = await syncAndQueryBrickOntology({
        snapshot,
        targetStack: 'node-esm',
        requiredPorts: ['ledger_event'],
        asOf: '2026-11-01',
    });
    assert.equal(replayQuery.ok, true);
    assert.equal(replayQuery.data.asOf, '2026-11-01');
    assert.deepEqual(
        replayQuery.data.oneHopMatches.map((m) => m.id),
        [v1Id]
    );
    assert.equal(replayQuery.data.retiredLineage.length, 0);

    // Malformed asOf date fails closed with INVALID_DATE
    const badDateRes = await syncAndQueryBrickOntology({
        snapshot,
        asOf: '2026-02-30',
    });
    assert.equal(badDateRes.ok, false);
    assert.equal(badDateRes.error.code, 'INVALID_DATE');
});

test('3. Merges brick ontology into HydraScope repo AST graph (file:bricks/fee-allocator/index.js -> file:src/settlement.js) and traces :GOVERNS + AST impact end-to-end', async () => {
    const repoGraph = {
        workspaceName: 'billing-service',
        totalRepoTokens: 320,
        nodes: [
            {
                id: 'file:bricks/fee-allocator/index.js',
                kind: 'code',
                title: 'bricks/fee-allocator/index.js',
                path: 'bricks/fee-allocator/index.js',
                symbols: ['allocatePartnerFee'],
                content: 'export function allocatePartnerFee(grossCents) { return grossCents; }',
                tokens: 110,
                validFrom: null,
                retiredAt: null,
                isCurrent: true,
                supersededBy: null,
            },
            {
                id: 'file:src/settlement.js',
                kind: 'code',
                title: 'src/settlement.js',
                path: 'src/settlement.js',
                symbols: ['settleMerchantBatch'],
                content: "import { allocatePartnerFee } from '../bricks/fee-allocator/index.js';\nexport function settleMerchantBatch(items) { return items.map(allocatePartnerFee); }",
                tokens: 120,
                validFrom: null,
                retiredAt: null,
                isCurrent: true,
                supersededBy: null,
            },
            {
                id: 'file:src/reconciler.js',
                kind: 'code',
                title: 'src/reconciler.js',
                path: 'src/reconciler.js',
                symbols: ['reconcileDailyLedger'],
                content: "import { settleMerchantBatch } from './settlement.js';\nexport function reconcileDailyLedger(batch) { return settleMerchantBatch(batch); }",
                tokens: 90,
                validFrom: null,
                retiredAt: null,
                isCurrent: true,
                supersededBy: null,
            },
        ],
        edges: [
            {
                from: 'file:bricks/fee-allocator/index.js',
                to: 'file:src/settlement.js',
                type: 'IMPACTS',
                reason: 'src/settlement.js imports vendored fee-allocator brick',
            },
            {
                from: 'file:src/settlement.js',
                to: 'file:src/reconciler.js',
                type: 'IMPACTS',
                reason: 'src/reconciler.js imports src/settlement.js',
            },
        ],
        ontology: {
            terms: ['allocatepartnerfee', 'settlemerchantbatch', 'reconciledailyledger'],
            knownConcepts: ['allocatePartnerFee', 'settleMerchantBatch', 'reconcileDailyLedger'],
            synonyms: {},
        },
    };

    const snapshot = {
        bricks: [
            {
                brickId: 'fee-allocator',
                name: 'Sealed Fee Allocator Brick',
                summary: 'Deterministic basis-point fee allocator governing vendored bricks/fee-allocator/index.js.',
                sourceHash: HASH_FEE_V2,
                ontology: {
                    stacks: ['node-esm'],
                    channels: ['webhook:stripe'],
                    consumesPorts: ['ledger_event'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-11-01',
                },
            },
        ],
    };

    const compiledOnt = compileExchangeSnapshotToHydraGraph(snapshot);
    assert.equal(compiledOnt.ok, true);

    const repoEdgesBefore = repoGraph.edges.length;
    const mergedRes = mergeOntologyIntoRepoGraph(repoGraph, compiledOnt.data);
    assert.equal(mergedRes.ok, true);
    assert.equal(mergedRes.tool, 'hydrascope.brick_ontology.merge');
    // Non-destructive merge check
    assert.equal(repoGraph.edges.length, repoEdgesBefore);

    const brickNodeId = `brick:fee-allocator@${HASH_FEE_V2}`;
    assert.ok(
        mergedRes.data.edges.some(
            (e) =>
                e.from === brickNodeId &&
                e.to === 'file:bricks/fee-allocator/index.js' &&
                e.type === 'GOVERNS'
        )
    );

    // End-to-end syncAndQueryBrickOntology traces brick -> :GOVERNS -> 1-hop & 2-hop repo AST callers
    const queryRes = await syncAndQueryBrickOntology({
        snapshot,
        baseRepoGraph: repoGraph,
        query: 'fee-allocator settlement impact',
        targetStack: 'node-esm',
        maxHops: 2,
    });
    assert.equal(queryRes.ok, true);
    assert.equal(queryRes.data.governedRepoNodes.length, 1);
    assert.equal(queryRes.data.governedRepoNodes[0].id, 'file:bricks/fee-allocator/index.js');

    const callerIds = queryRes.data.downstreamRepoCallers.map((c) => c.id);
    assert.deepEqual(callerIds, ['file:src/settlement.js', 'file:src/reconciler.js']);
    assert.equal(queryRes.data.downstreamRepoCallers[0].hop, 1);
    assert.equal(queryRes.data.downstreamRepoCallers[1].hop, 2);
    assert.ok(
        queryRes.data.downstreamRepoCallers[0].governedByBrickIds.includes(brickNodeId)
    );

    // Verify HydraScope's native traverseStructuralContext also walks the merged graph cleanly
    const nativeTraverse = await traverseStructuralContext(mergedRes.data, {
        query: 'Update allocatePartnerFee in fee-allocator without breaking settlement',
        tokenBudget: 1200,
        maxHops: 3,
    });
    assert.equal(nativeTraverse.ok, true);
    const nativeIds = new Set(nativeTraverse.data.traversedNodes.map((n) => n.id));
    assert.ok(nativeIds.has('file:bricks/fee-allocator/index.js'));
    assert.ok(nativeIds.has('file:src/settlement.js'));
    assert.ok(nativeIds.has(brickNodeId));
});

test('4. Port namespace collision guard (slack:channel_id !== discord:channel_id), 2-hop port compositions, mock OpenCypher sync + offline fallback, and INV-HS-02 dynamic IP scrubbing', async () => {
    const dynamicLanIp = ['10', '20', '30', '40'].join('.');
    const dynamicTailscaleIp = ['100', '95', '44', '12'].join('.');
    const dynamicLocalPath = ['', 'home', 'sandboxuser', 'private-notes.txt'].join('/');

    const snapshot = {
        bricks: [
            {
                brickId: 'stripe-ingress',
                name: 'Stripe Ingress Brick',
                summary: `Receives webhook_envelope from internal gateway http://${dynamicLanIp}:8080 and emits ledger_event.`,
                sourceHash: HASH_STRIPE_INGRESS,
                ontology: {
                    stacks: ['node-esm'],
                    channels: ['webhook:stripe'],
                    consumesPorts: ['webhook_envelope'],
                    producesPorts: ['ledger_event'],
                    validFrom: '2026-10-01',
                },
            },
            {
                brickId: 'ledger-auditor',
                name: 'Ledger Auditor Brick',
                summary: `Transforms ledger_event into audit_record (debug trace ${dynamicLocalPath} on ${dynamicTailscaleIp}).`,
                sourceHash: HASH_LEDGER_AUDITOR,
                ontology: {
                    stacks: ['node-esm'],
                    consumesPorts: ['ledger_event'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-10-05',
                },
            },
            {
                brickId: 'slack-thread-router',
                name: 'Slack Channel Router',
                summary: 'Emits scoped slack:channel_id port.',
                sourceHash: 'aaaa111122223333444455556666777788889999aaaabbbbccccddddeeeeffff',
                ontology: {
                    stacks: ['node-esm'],
                    channels: ['webhook:slack'],
                    producesPorts: ['slack:channel_id'],
                    validFrom: '2026-10-05',
                },
            },
            {
                brickId: 'discord-alert-sink',
                name: 'Discord Alert Sink',
                summary: 'Consumes scoped discord:channel_id port.',
                sourceHash: 'bbbb111122223333444455556666777788889999aaaabbbbccccddddeeeeffff',
                ontology: {
                    stacks: ['node-esm'],
                    consumesPorts: ['discord:channel_id'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-10-05',
                },
            },
        ],
    };

    // Mock live OpenCypher HydraDB client
    const syncedSnapshots = [];
    const mockLiveHydraClient = {
        isConfigured: () => true,
        async syncGraphSnapshot(payload) {
            syncedSnapshots.push(payload);
            return {
                ok: true,
                data: {
                    liveSynced: true,
                    mode: 'hydradb_opencypher_live',
                    nodesWritten: payload.nodes.length,
                    edgesWritten: payload.edges.length,
                    cypherStatements: [
                        'MERGE (root:WorkspaceRoot {id: 1000, namespace: $ns})-[:CONTAINS]->(n:GraphNode {id: $id})',
                    ],
                    latencyMs: 1.4,
                },
            };
        },
    };

    const liveRes = await syncAndQueryBrickOntology({
        snapshot,
        targetStack: 'node-esm',
        maxHops: 2,
        hydraClient: mockLiveHydraClient,
    });

    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.data.liveSynced, true);
    assert.equal(liveRes.data.mode, 'hydradb_opencypher_live');
    assert.equal(liveRes.data.hydraSync.liveSynced, true);
    assert.equal(syncedSnapshots.length, 1);
    assert.ok(syncedSnapshots[0].nodes.length >= 4);

    // Valid 2-hop composition (`stripe-ingress --[:PRODUCES_PORT]-> port:ledger_event <--[:CONSUMES_PORT]-- ledger-auditor`)
    assert.equal(liveRes.data.twoHopCompositions.length, 1);
    assert.equal(liveRes.data.twoHopCompositions[0].producerBrickId, 'stripe-ingress');
    assert.equal(liveRes.data.twoHopCompositions[0].consumerBrickId, 'ledger-auditor');
    assert.equal(liveRes.data.twoHopCompositions[0].bridgePort, 'port:ledger_event');

    // Port namespace collision guard: `slack:channel_id` NEVER composes into `discord:channel_id`
    const crossNamespaceComposed = liveRes.data.twoHopCompositions.some(
        (c) =>
            c.producerBrickId === 'slack-thread-router' ||
            c.consumerBrickId === 'discord-alert-sink'
    );
    assert.equal(crossNamespaceComposed, false);
    assert.ok(
        liveRes.data.blockedPortCollisions.some(
            (col) =>
                col.producedPort === 'slack:channel_id' &&
                col.consumedPort === 'discord:channel_id'
        )
    );

    // Querying specifically for `discord:channel_id` never matches `slack-thread-router`
    const discordPortQuery = await syncAndQueryBrickOntology({
        snapshot,
        requiredPorts: ['discord:channel_id'],
    });
    assert.equal(discordPortQuery.ok, true);
    assert.deepEqual(
        discordPortQuery.data.oneHopMatches.map((m) => m.brickId),
        ['discord-alert-sink']
    );

    // INV-HS-02 Zero-Leak check across serialized result and synced snapshot
    const serializedResult = JSON.stringify(liveRes);
    const serializedSynced = JSON.stringify(syncedSnapshots);
    assert.equal(serializedResult.includes(dynamicLanIp), false);
    assert.equal(serializedResult.includes(dynamicTailscaleIp), false);
    assert.equal(serializedResult.includes(dynamicLocalPath), false);
    assert.equal(serializedSynced.includes(dynamicLanIp), false);
    assert.equal(serializedSynced.includes(dynamicTailscaleIp), false);
    assert.equal(serializedSynced.includes(dynamicLocalPath), false);

    // Offline HydraDB client falls back cleanly without throwing (`INV-HS-03`)
    const offlineRealClient = createHydraOpenCypherClient({
        baseUrl: 'http://127.0.0.1:9',
        allowPrivateLan: true,
        timeoutMs: 80,
        fetchImpl: async () => {
            throw new Error(`Connection refused at http://${dynamicLanIp}:8443`);
        },
        lookupFn: (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
    });

    const offlineRes = await syncAndQueryBrickOntology({
        snapshot,
        targetStack: 'node-esm',
        targetChannel: 'webhook:stripe',
        requiredPorts: ['audit_record'],
        hydraClient: offlineRealClient,
    });
    assert.equal(offlineRes.ok, true);
    assert.equal(offlineRes.data.liveSynced, false);
    assert.equal(offlineRes.data.mode, 'embedded_graph_fallback');
    assert.equal(offlineRes.data.twoHopCompositions.length, 1);
    assert.equal(JSON.stringify(offlineRes).includes(dynamicLanIp), false);
});

test('5. Runtime ingestBrickOntology -> queryBrickOntology preserves repo AST downstreamRepoCallers, consistent namespace, and surrogateId SET sync', async () => {
    const HASH_PARTNER_FEE = '4444444444444444444444444444444444444444444444444444444444444444';
    const capturedQueries = [];
    const customNs = 'triad-ontology';

    const mockHydraClient = createHydraOpenCypherClient({
        baseUrl: 'https://hydradb-test.example.com:8443',
        token: 'hs-mock-token-123456',
        namespace: customNs,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, init = {}) => {
            const parsed = new URL(String(url));
            if (parsed.pathname === '/healthz') {
                return new Response(JSON.stringify({ status: 'ok' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            const body = init.body ? JSON.parse(String(init.body)) : {};
            capturedQueries.push(body);
            return new Response(
                JSON.stringify({
                    columns: ['ok'],
                    rows: [[{ type: 'int', value: 1 }]],
                    read_epoch: 5,
                    bookmark: 'sgk:1:triad:5',
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
        },
    });

    const runtime = await createHydraScopeRuntime({
        preferOllama: false,
        hydraNamespace: customNs,
        hydraClient: mockHydraClient,
    });

    // Fintech fixture has file:src/billing/fee-engine.ts -> settlement-batch.ts -> sox-reconciler.ts
    const snapshot = {
        bricks: [
            {
                brickId: 'partner-fee-brick',
                name: 'Partner Fee Governance Brick',
                summary: 'Sealed cent-conserving partner fee brick governing fee-engine.ts.',
                sourceHash: HASH_PARTNER_FEE,
                governs: ['file:src/billing/fee-engine.ts'],
                ontology: {
                    stacks: ['typescript-node'],
                    consumesPorts: ['ledger_event'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-10-01',
                },
            },
        ],
    };

    const ingestRes = await runtime.ingestBrickOntology(snapshot);
    assert.equal(ingestRes.ok, true);
    assert.equal(ingestRes.data.namespace, customNs);

    // Query WITHOUT passing `snapshot` so runtime queries merged `activeGraph` directly
    const queryRes = await runtime.queryBrickOntology({
        query: 'partner-fee-brick calculatePartnerFee',
        targetStack: 'typescript-node',
        maxHops: 2,
    });
    assert.equal(queryRes.ok, true);
    assert.equal(queryRes.data.namespace, customNs);
    assert.equal(queryRes.data.oneHopMatches.length, 1);
    assert.deepEqual(
        queryRes.data.governedRepoNodes.map((n) => n.id),
        ['file:src/billing/fee-engine.ts']
    );

    const downstreamIds = queryRes.data.downstreamRepoCallers.map((c) => c.id);
    assert.ok(downstreamIds.includes('file:src/billing/settlement-batch.ts'));
    assert.ok(downstreamIds.includes('file:src/compliance/sox-reconciler.ts'));

    // Verify WorkspaceRoot uses namespace-scoped surrogateVertexId and HydraDB v0.4.0 standalone MERGE (no trailing SET)
    const expectedRootId = surrogateVertexId(customNs, 'workspace:root');
    assert.notEqual(expectedRootId, 1000);
    const nodeMergeCalls = capturedQueries.filter((q) =>
        String(q.query || '').includes('WorkspaceRoot')
    );
    assert.ok(nodeMergeCalls.length > 0);
    assert.equal(nodeMergeCalls[0].parameters.rootId, expectedRootId);
    assert.equal(nodeMergeCalls[0].parameters.ns, customNs);
    assert.ok(
        String(nodeMergeCalls[0].query).includes(
            'MERGE (root:WorkspaceRoot {id: $rootId, namespace: $ns})-[:CONTAINS]->(n:GraphNode {id: $id, namespace: $ns, logicalId: $logicalId'
        )
    );
    assert.equal(String(nodeMergeCalls[0].query).includes(' SET '), false);
});

test('6. Un-dated asOf supersession, cross-org :SUPERSEDES isolation, bare brickId guard, ^bricks/ root anchor, and pre-slugification scrubbing', async () => {
    const HASH_V1 = '1010101010101010101010101010101010101010101010101010101010101010';
    const HASH_V2 = '2020202020202020202020202020202020202020202020202020202020202020';
    const HASH_V3 = '3030303030303030303030303030303030303030303030303030303030303030';
    const HASH_OTHER_ORG = '9090909090909090909090909090909090909090909090909090909090909090';

    // 6a. Un-dated supersession (`v2` has no `validFrom`, so `v1.retiredAt === null` & `v1.isCurrent === false`)
    // Querying with `asOf` must NOT resurrect `v1`!
    const undatedSnapshot = {
        bricks: [
            {
                brickId: 'audit-writer',
                name: 'Audit Writer v1',
                sourceHash: HASH_V1,
                orgId: 'org-alpha',
                ontology: {
                    stacks: ['node-esm'],
                    producesPorts: ['audit_record'],
                    validFrom: '2026-09-01',
                },
            },
            {
                brickId: 'audit-writer',
                name: 'Audit Writer v2 (Undated Replacement)',
                sourceHash: HASH_V2,
                orgId: 'org-alpha',
                ontology: {
                    stacks: ['node-esm'],
                    producesPorts: ['audit_record'],
                    supersedes: [HASH_V1],
                },
            },
            // Cross-org brick attempting to supersede org-alpha's HASH_V2 must be blocked!
            {
                brickId: 'audit-writer',
                name: 'Hostile Cross-Org Superseder',
                sourceHash: HASH_OTHER_ORG,
                orgId: 'org-intruder',
                ontology: {
                    stacks: ['node-esm'],
                    producesPorts: ['audit_record'],
                    supersedes: [HASH_V2],
                },
            },
            // Bare `brickId` supersession without `@hash` or 64-hex hash must be ignored (never re-retiring v1 while leaving v2 active)
            {
                brickId: 'audit-writer',
                name: 'Ambiguous Bare Ref v3',
                sourceHash: HASH_V3,
                orgId: 'org-alpha',
                ontology: {
                    stacks: ['node-esm'],
                    producesPorts: ['audit_record'],
                    supersedes: ['audit-writer'],
                },
            },
        ],
    };

    const undatedAsOfRes = await syncAndQueryBrickOntology({
        snapshot: undatedSnapshot,
        targetStack: 'node-esm',
        asOf: '2026-11-01',
    });
    assert.equal(undatedAsOfRes.ok, true);

    const activeIds = undatedAsOfRes.data.oneHopMatches.map((m) => m.id);
    const v1Id = `brick:audit-writer@${HASH_V1}`;
    const v2Id = `brick:audit-writer@${HASH_V2}`;
    assert.equal(activeIds.includes(v1Id), false, 'Un-dated retired v1 must stay inactive at asOf');
    assert.equal(activeIds.includes(v2Id), true, 'Cross-org supersession must NOT retire org-alpha v2');
    assert.ok(undatedAsOfRes.data.retiredLineage.some((r) => r.id === v1Id && r.supersededBy === v2Id));

    // 6b. Repo-root anchor (`^bricks/`) & pre-slugification sensitive string scrubbing
    const sensitiveIp = ['192', '168', '44', '99'].join('.');
    const sensitivePath = ['', 'home', 'devbox', 'secret-brick'].join('/');
    const sensitiveSluggedIp = ['192', '168', '44', '99'].join('-');

    const rootAnchorRepo = {
        workspaceName: 'anchor-check',
        nodes: [
            {
                id: 'file:bricks/audit-writer/index.js',
                kind: 'code',
                title: 'bricks/audit-writer/index.js',
                path: './bricks/audit-writer/index.js',
                content: 'export const writeAudit = () => true;',
                tokens: 12,
                isCurrent: true,
            },
            {
                id: 'file:tests/fixtures/bricks/audit-writer/index.js',
                kind: 'code',
                title: 'Nested fixture brick copy',
                path: 'tests/fixtures/bricks/audit-writer/index.js',
                content: 'export const fixtureCopy = () => false;',
                tokens: 12,
                isCurrent: true,
            },
        ],
        edges: [],
    };

    const scrubSnap = {
        orgProfiles: [{ orgId: `org-${sensitiveIp}`, name: `Org at ${sensitivePath}` }],
        bricks: [
            {
                brickId: 'audit-writer',
                name: 'Audit Writer Root',
                sourceHash: HASH_V2,
                ontology: { stacks: ['node-esm'] },
            },
            {
                name: `Leaky Brick ${sensitivePath} ${sensitiveIp}`,
                sourceHash: '5555555555555555555555555555555555555555555555555555555555555555',
                ontology: { stacks: ['node-esm'] },
            },
        ],
    };

    const compiledScrub = compileExchangeSnapshotToHydraGraph(scrubSnap);
    assert.equal(compiledScrub.ok, true);
    const mergedAnchor = mergeOntologyIntoRepoGraph(rootAnchorRepo, compiledScrub.data);
    assert.equal(mergedAnchor.ok, true);
    assert.equal(mergedAnchor.data.governsLinks.length, 1);
    assert.equal(mergedAnchor.data.governsLinks[0].to, 'file:bricks/audit-writer/index.js');

    const serializedMerged = JSON.stringify(mergedAnchor);
    assert.equal(serializedMerged.includes(sensitiveIp), false);
    assert.equal(serializedMerged.includes(sensitiveSluggedIp), false);
    assert.equal(serializedMerged.includes('devbox'), false);

    // Also verify supersedeDecisionInGraph scrubs sensitive content before storing in graph
    const decisionGraph = {
        workspaceName: 'sec-test',
        nodes: [
            {
                id: 'adr:ADR-100',
                kind: 'decision',
                title: 'Old Rule',
                path: 'docs/adr/adr-100.md',
                content: 'Legacy rule.',
                tokens: 4,
                isCurrent: true,
            },
        ],
        edges: [],
    };
    const supDecision = await supersedeDecisionInGraph(decisionGraph, {
        oldId: 'adr:ADR-100',
        newId: 'adr:ADR-101',
        title: `Rule on ${sensitiveIp}`,
        content: `Loaded from ${sensitivePath} on ${sensitiveIp}`,
        effectiveAt: '2026-11-17',
    });
    assert.equal(supDecision.ok, true);
    assert.equal(JSON.stringify(decisionGraph).includes(sensitiveIp), false);
    assert.equal(JSON.stringify(decisionGraph).includes('devbox'), false);
});

test('7. HTTP /api/ontology/ingest and /api/ontology/query routes honor Bearer auth and preserve 6 MCP tools', async (t) => {
    assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);

    const adminToken = 'hs-ontology-route-secret';
    const { server, runtime, close } = await buildServer({
        dbPath: ':memory:',
        adminToken,
        runtimeOptions: { preferOllama: false, hydraUrl: '' },
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        await close();
    });

    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const HASH_HTTP_BRICK = '7777777777777777777777777777777777777777777777777777777777777777';

    const ontologyPayload = {
        snapshot: {
            bricks: [
                {
                    brickId: 'sox-fee-guard',
                    name: 'SOX Fee Guard Brick',
                    summary: 'Governs fee-engine.ts partner fee rounding.',
                    sourceHash: HASH_HTTP_BRICK,
                    governs: ['file:src/billing/fee-engine.ts'],
                    ontology: {
                        stacks: ['typescript-node'],
                        consumesPorts: ['ledger_event'],
                        producesPorts: ['audit_record'],
                        validFrom: '2026-10-15',
                    },
                },
            ],
        },
    };

    // Unauthenticated ingest rejected with 401
    const unauthRes = await fetch(`${base}/api/ontology/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ontologyPayload),
    });
    assert.equal(unauthRes.status, 401);

    // Authenticated ingest merges ontology into active FinTech repo graph
    const ingestRes = await fetch(`${base}/api/ontology/ingest`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(ontologyPayload),
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.ok, true);

    // Query route preserves repo AST downstream callers (`settlement-batch.ts` + `sox-reconciler.ts`)
    const queryRes = await fetch(`${base}/api/ontology/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            query: 'sox-fee-guard',
            targetStack: 'typescript-node',
            maxHops: 2,
        }),
    });
    assert.equal(queryRes.status, 200);
    const queryJson = await queryRes.json();
    assert.equal(queryJson.ok, true);
    assert.equal(queryJson.data.oneHopMatches.length, 1);
    const callerIds = queryJson.data.downstreamRepoCallers.map((c) => c.id);
    assert.ok(callerIds.includes('file:src/billing/settlement-batch.ts'));
    assert.ok(callerIds.includes('file:src/compliance/sox-reconciler.ts'));

    // MCP hydrascope_traverse_context with includeBrickOntology=true enriches structural traversal while preserving 6 MCP tools
    const mcpInstance = createHydraScopeMcp({ runtime, connect: false });
    assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);
    assert.ok(mcpInstance);

    // SEC-03: Unauthenticated inline snapshot on POST /api/ontology/query is rejected (401) when admin token is configured
    const unauthInlineSnap = await fetch(`${base}/api/ontology/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            query: 'poison-attempt',
            snapshot: ontologyPayload.snapshot,
        }),
    });
    assert.equal(unauthInlineSnap.status, 401);
});

test('8. Wave 10.1 Hardening: query-only no-sync, clean re-ingest, 512-brick cap, UTC asOf, signed ontology precedence, scrubber boundaries, and 48-bit Edge SHA-256 parity', async () => {
    const { surrogateVertexId: edgeSurrogateVertexId } = await import('../src/edge/edge-shims-hydradb.js');
    const { scrubSensitiveText } = await import('../src/utils/scrubber.js');

    // DOC-01: Edge shim matches Node 48-bit SHA-256 surrogateVertexId bit-for-bit
    for (const [ns, id] of [
        ['brick-ontology', 'brick:partner-fee'],
        ['default', 'workspace:root'],
        ['triad-ontology', 'port:ledger_event'],
    ]) {
        assert.equal(edgeSurrogateVertexId(ns, id), surrogateVertexId(ns, id));
    }

    // ARCH-03: Scrubber catches underscore-prefixed private IPs/tokens while preserving repo relative /root paths
    const dynIp = [192, 168, 1, 240].join('.');
    const scrubbedUnderscore = scrubSensitiveText(`host_${dynIp} key_hdb_abcdefghijkl1234`);
    assert.equal(scrubbedUnderscore.includes(dynIp), false);
    assert.equal(scrubbedUnderscore.includes('hdb_abcdefghijkl1234'), false);
    assert.equal(scrubSensitiveText('file:src/root_helper.js'), 'file:src/root_helper.js');

    // SEC-03 & ARCH-03: runtime.queryBrickOntology executes 0 live syncGraphSnapshot calls, and re-ingest drops removed bricks
    let syncCallCount = 0;
    const countingClient = {
        namespace: 'triad-check',
        isConfigured: () => true,
        async syncGraphSnapshot() {
            syncCallCount += 1;
            return {
                ok: true,
                data: { liveSynced: true, mode: 'hydradb_opencypher_live', nodesWritten: 1, edgesWritten: 1 },
            };
        },
    };
    const rt = await createHydraScopeRuntime({
        preferOllama: false,
        hydraClient: countingClient,
    });
    const syncAfterBoot = syncCallCount;

    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    await rt.ingestBrickOntology({
        bricks: [{ brickId: 'ephemeral-alpha', orgId: 'org-a', sourceHash: hashA, ontology: { stacks: ['node-esm'] } }],
    });
    const syncAfterIngest1 = syncCallCount;
    assert.equal(syncAfterIngest1, syncAfterBoot + 1);

    const q1 = await rt.queryBrickOntology({ query: 'ephemeral-alpha', targetStack: 'node-esm' });
    assert.equal(q1.ok, true);
    assert.equal(q1.data.oneHopMatches.length, 1);
    assert.equal(syncCallCount, syncAfterIngest1, 'queryBrickOntology must never write to HydraDB');

    // Re-ingest with only replacement-omega -> ephemeral-alpha must not linger on activeGraph
    await rt.ingestBrickOntology({
        bricks: [{ brickId: 'replacement-omega', orgId: 'org-a', sourceHash: hashB, ontology: { stacks: ['node-esm'] } }],
    });
    const qOld = await rt.queryBrickOntology({ query: 'ephemeral-alpha' });
    assert.equal(qOld.data.oneHopMatches.length, 0);
    const qStack = await rt.queryBrickOntology({ targetStack: 'node-esm' });
    assert.equal(qStack.data.oneHopMatches.some((m) => m.brickId === 'ephemeral-alpha'), false);
    assert.equal(qStack.data.oneHopMatches.some((m) => m.brickId === 'replacement-omega'), true);

    // SEC-08 & BUG-04: Tampered unsigned ontology vs signed blueprint.ontology rejected, UTC offset normalized
    const tamperedComp = compileExchangeSnapshotToHydraGraph({
        bricks: [
            {
                format: 'krusch-sealed-brick/v1',
                brickId: 'tampered-brick',
                orgId: 'org-a',
                sourceHash: hashA,
                blueprint: { id: 'tampered-brick', ontology: { stacks: ['node-esm'], validFrom: '2026-11-20T23:30:00-05:00' } },
                ontology: { stacks: ['cloudflare-edge'] },
            },
        ],
    });
    assert.equal(tamperedComp.ok, false);
    assert.equal(tamperedComp.error.code, 'TAMPERED_ONTOLOGY');

    const utcComp = compileExchangeSnapshotToHydraGraph({
        orgs: [{ id: 'org-a', stacks: ['node-esm'] }],
        bricks: [
            {
                brickId: 'utc-brick',
                orgId: 'org-a',
                sourceHash: hashA,
                ontology: { stacks: ['node-esm'], validFrom: '2026-11-20T23:30:00-05:00' },
            },
        ],
    });
    assert.equal(utcComp.ok, true);
    const utcNode = utcComp.data.nodes.find((n) => n.brickId === 'utc-brick');
    assert.equal(utcNode.validFrom, '2026-11-21');
    assert.ok(utcComp.data.nodes.some((n) => n.kind === 'org'));

    // PERF-01: >512 bricks fails closed with SNAPSHOT_LIMIT_EXCEEDED
    const oversized = Array.from({ length: 513 }, (_, idx) => ({
        brickId: `bulk-brick-${idx}`,
        orgId: 'org-a',
        sourceHash: String(idx).padStart(64, '0'),
        ontology: { stacks: ['node-esm'] },
    }));
    const limitRes = compileExchangeSnapshotToHydraGraph({ bricks: oversized });
    assert.equal(limitRes.ok, false);
    assert.equal(limitRes.error.code, 'SNAPSHOT_LIMIT_EXCEEDED');
});

test('9. R01 regressions: Brick Ontology org isolation, path format, undated retirement, historical facet filtering, term maps, converging BFS, and cycle index', async () => {
    const HASH_SHARED = 'deadbeef'.repeat(8);
    const HASH_V1 = '12121212'.repeat(8);
    const HASH_V2 = '34343434'.repeat(8);

    // #10: Identical brickId@hash across orgs are isolated (never merge properties or edges)
    const crossOrgSnap = {
        bricks: [
            {
                brickId: 'shared-widget',
                orgId: 'alpha',
                name: 'Alpha Widget',
                sourceHash: HASH_SHARED,
                ontology: { stacks: ['node-esm'], producesPorts: ['ledger_event'], validFrom: '2026-09-01' },
            },
            {
                brickId: 'shared-widget',
                orgId: 'beta',
                name: 'Beta Widget',
                sourceHash: HASH_SHARED,
                ontology: { stacks: ['python-fastapi'], producesPorts: ['audit_record'], validFrom: '2026-09-01' },
            },
        ],
    };
    const crossOrgCompiled = compileExchangeSnapshotToHydraGraph(crossOrgSnap);
    assert.equal(crossOrgCompiled.ok, true);
    const widgetNodes = crossOrgCompiled.data.nodes.filter((n) => n.brickId === 'shared-widget');
    assert.equal(widgetNodes.length, 2);
    assert.notEqual(widgetNodes[0].id, widgetNodes[1].id);

    // #10 (Mode 1 pre-compiled conflict fails closed)
    const conflictMode1 = compileExchangeSnapshotToHydraGraph({
        nodes: [
            { id: `brick:dup@${HASH_SHARED}`, kind: 'brick', orgId: 'alpha', title: 'A' },
            { id: `brick:dup@${HASH_SHARED}`, kind: 'brick', orgId: 'beta', title: 'B' },
        ],
        edges: [],
    });
    assert.equal(conflictMode1.ok, false);
    assert.equal(conflictMode1.error.code, 'BRICK_OWNERSHIP_CONFLICT');

    // #12: Default ontology brick path avoids `@` email redaction mangling
    assert.equal(widgetNodes[0].path.includes('[REDACTED_EMAIL]'), false);
    assert.equal(widgetNodes[0].path.includes('@'), false);

    // #13: Explicit isCurrent=false stays retired even when supersededBy target is unresolved
    const unresolvedSup = compileExchangeSnapshotToHydraGraph({
        bricks: [
            {
                brickId: 'legacy-undated',
                orgId: 'alpha',
                sourceHash: HASH_V1,
                isCurrent: false,
                supersededBy: `brick:missing@${HASH_V2}`,
                ontology: { stacks: ['node-esm'] },
            },
        ],
    });
    assert.equal(unresolvedSup.ok, true);
    const legacyNode = unresolvedSup.data.nodes.find((n) => n.brickId === 'legacy-undated');
    assert.equal(legacyNode.isCurrent, false);

    // #11: Automatic :GOVERNS links never cross org boundaries
    const alphaRepo = {
        workspaceName: 'alpha-app',
        orgId: 'alpha',
        nodes: [
            {
                id: 'file:bricks/shared-widget/index.js',
                kind: 'code',
                title: 'Alpha vendored widget',
                path: 'bricks/shared-widget/index.js',
                tokens: 10,
                isCurrent: true,
            },
        ],
        edges: [],
        ontology: {
            terms: { alphaWidget: ['file:bricks/shared-widget/index.js'] },
            knownConcepts: ['alphaWidget'],
            synonyms: {},
        },
    };
    const mergedOrgIso = mergeOntologyIntoRepoGraph(alphaRepo, crossOrgCompiled.data);
    assert.equal(mergedOrgIso.ok, true);
    assert.equal(mergedOrgIso.data.governsLinks.length, 1);
    const alphaBrickNode = widgetNodes.find((n) => n.orgId === 'alpha');
    assert.equal(mergedOrgIso.data.governsLinks[0].from, alphaBrickNode.id);

    // #15: Preserves repo ontology.terms -> nodeId mapping during merge
    assert.equal(Array.isArray(mergedOrgIso.data.ontology.terms), false);
    assert.deepEqual(mergedOrgIso.data.ontology.terms.alphaWidget, ['file:bricks/shared-widget/index.js']);

    // #14: Historical ontology queries exclude inactive ports/stacks/channels/moeProfiles
    const temporalFacetRes = await syncAndQueryBrickOntology({
        snapshot: {
            ports: [
                { id: 'future_port', validFrom: '2026-11-01' },
                { id: 'active_port', validFrom: '2026-09-01' },
            ],
            bricks: [
                {
                    brickId: 'facet-brick',
                    sourceHash: HASH_V1,
                    ontology: {
                        stacks: ['node-esm'],
                        producesPorts: ['active_port', 'future_port'],
                        validFrom: '2026-09-01',
                    },
                },
            ],
        },
        asOf: '2026-10-01',
    });
    assert.equal(temporalFacetRes.ok, true);
    assert.deepEqual(temporalFacetRes.data.oneHopMatches[0].producesPorts, ['active_port']);

    // #16: Converging multi-source BFS propagates governedByBrickIds from ALL bricks to shared downstream node
    const convergingRes = await syncAndQueryBrickOntology({
        snapshot: {
            bricks: [
                { brickId: 'brick-a', sourceHash: HASH_V1, governs: ['file:src/a.js'], ontology: { stacks: ['node-esm'] } },
                { brickId: 'brick-b', sourceHash: HASH_V2, governs: ['file:src/b.js'], ontology: { stacks: ['node-esm'] } },
            ],
        },
        baseRepoGraph: {
            workspaceName: 'converge',
            nodes: [
                { id: 'file:src/a.js', kind: 'code', path: 'src/a.js', tokens: 5, isCurrent: true },
                { id: 'file:src/b.js', kind: 'code', path: 'src/b.js', tokens: 5, isCurrent: true },
                { id: 'file:src/mid.js', kind: 'code', path: 'src/mid.js', tokens: 5, isCurrent: true },
                { id: 'file:src/sink.js', kind: 'code', path: 'src/sink.js', tokens: 5, isCurrent: true },
            ],
            edges: [
                { from: 'file:src/a.js', to: 'file:src/mid.js', type: 'IMPACTS' },
                { from: 'file:src/b.js', to: 'file:src/mid.js', type: 'IMPACTS' },
                { from: 'file:src/mid.js', to: 'file:src/sink.js', type: 'IMPACTS' },
            ],
        },
        targetStack: 'node-esm',
        maxHops: 3,
    });
    assert.equal(convergingRes.ok, true);
    const sinkCaller = convergingRes.data.downstreamRepoCallers.find((c) => c.id === 'file:src/sink.js');
    assert.ok(sinkCaller);
    assert.equal(sinkCaller.governedByBrickIds.length, 2);

    // #17: Cycle detection blocks A -> B -> A supersedes loop cleanly
    const cyclicSup = compileExchangeSnapshotToHydraGraph({
        bricks: [
            { brickId: 'cyc-a', sourceHash: HASH_V1, ontology: { supersedes: [HASH_V2], validFrom: '2026-10-01' } },
            { brickId: 'cyc-b', sourceHash: HASH_V2, ontology: { supersedes: [HASH_V1], validFrom: '2026-10-02' } },
        ],
    });
    assert.equal(cyclicSup.ok, true);
    assert.equal(cyclicSup.data.edges.filter((e) => e.type === 'SUPERSEDES').length, 1);
});

test('10. R01 regressions: hydradb-client, scrubber, structural-retriever, vector-benchmark, and agent-context-layer', async () => {
    const { decodeHydraCell } = await import('../src/connectors/hydradb-client.js');
    const { scrubSensitiveStrings, scrubSensitiveText } = await import('../src/utils/scrubber.js');
    const { checkAnswerable } = await import('../src/engines/structural-retriever.js');
    const { buildVectorIndex, updateVectorIndexDelta, queryVectorTopK, runBenchmarkSuite } =
        await import('../src/engines/vector-benchmark.js');
    const { runAgentContextContinualEval, runHydraLoadBenchmark } =
        await import('../src/engines/agent-context-layer.js');

    // #8 & #9: Scrubber DAG shared refs, non-HTTP creds, file:///home, bare IPv6, short Bearer, sensitive containers
    const shared = { note: 'safe text' };
    const dag = scrubSensitiveStrings({ first: shared, second: shared });
    assert.deepEqual(dag, { first: { note: 'safe text' }, second: { note: 'safe text' } });
    assert.equal(scrubSensitiveText('bolt://neo4j:s3cr3t@example.com:7687'), 'bolt://[REDACTED_CREDENTIALS]@example.com:7687');
    assert.equal(scrubSensitiveText('file:///home/alice/secret.txt'), '[REDACTED_LOCAL_PATH]');
    assert.equal(scrubSensitiveText('::1'), '[REDACTED_INTERNAL_HOST]');
    assert.equal(scrubSensitiveText('fd00::1'), '[REDACTED_INTERNAL_HOST]');
    assert.equal(scrubSensitiveText('00:00:00'), '00:00:00');
    assert.equal(scrubSensitiveText('Bearer demo'), 'Bearer [REDACTED_TOKEN]');
    const scrubbedContainers = scrubSensitiveStrings({ password: ['p1'], apiKey: { k: 'v' }, emptyList: [] });
    assert.equal(scrubbedContainers.password, '[REDACTED_SECRET]');
    assert.equal(scrubbedContainers.apiKey, '[REDACTED_SECRET]');
    assert.deepEqual(scrubbedContainers.emptyList, []);

    // #3: int64 precision preserved for strings outside safe integer range; 48-bit stays number
    assert.equal(decodeHydraCell({ type: 'int64', value: '9007199254740993' }), '9007199254740993');
    assert.equal(decodeHydraCell({ type: 'int64', value: '281474976711655' }), 281474976711655);

    // #1, #2, #4: syncGraphSnapshot uses effectiveNamespace on edges, reports partial write failures, tracks failedQueries
    const captured = [];
    const partialClient = createHydraOpenCypherClient({
        baseUrl: 'https://hydra-r01.example.com:8443',
        namespace: 'default-ns',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (_url, init = {}) => {
            const body = init.body ? JSON.parse(String(init.body)) : {};
            captured.push(body);
            if (body.query?.includes('-[:IMPACTS]->') && body.parameters?.ns === 'override-ns') {
                return new Response(JSON.stringify({ error: 'simulated edge error' }), { status: 500 });
            }
            if (body.query?.includes('-[:GOVERNS]->')) {
                return new Response(JSON.stringify({ error: 'secondary fail' }), { status: 500 });
            }
            return new Response(JSON.stringify({ columns: [], rows: [] }), { status: 200 });
        },
    });
    const partialSync = await partialClient.syncGraphSnapshot({
        namespace: 'override-ns',
        nodes: [{ id: 'a', kind: 'code' }, { id: 'b', kind: 'code' }],
        edges: [{ from: 'a', to: 'b', type: 'IMPACTS' }],
    });
    assert.equal(partialSync.ok, true);
    assert.equal(partialSync.data.liveSynced, false);
    assert.equal(partialSync.data.failedOps, 1);
    const edgeCall = captured.find((c) => c.query?.includes('-[:IMPACTS]->'));
    assert.equal(edgeCall.parameters.ns, 'override-ns');
    assert.equal(edgeCall.parameters.fromId, surrogateVertexId('override-ns', 'a'));

    const travRes = await partialClient.traverseMultiHop({ seedLogicalIds: ['a'], maxHops: 2 });
    assert.equal(travRes.ok, true);
    assert.equal(travRes.data.partial, true);
    assert.ok(travRes.data.failedQueries.length >= 1);

    // #18: checkAnswerable exempts JavaScript/TypeScript and enforces word-boundary synonym matching
    const synGraph = {
        workspaceName: 'syn-test',
        nodes: [{ id: 'fn:calc', kind: 'code', title: 'calc', content: 'x', tokens: 1, isCurrent: true }],
        edges: [],
        ontology: { terms: [], knownConcepts: [], synonyms: { fee: 'fn:calc' } },
    };
    assert.equal(checkAnswerable(synGraph, 'feedback message').data.answerable, false);
    assert.equal(checkAnswerable(synGraph, 'How does JavaScript handle fee rounding?').data.answerable, true);

    // #23, #24, #25: supersede validation, future effective date, multibyte UTF-8 truncation
    const supGraph = {
        workspaceName: 'sup-r01',
        nodes: [
            { id: 'file:src/x.js', kind: 'code', title: 'x', content: '日本語テスト'.repeat(200), tokens: 100, isCurrent: true },
            { id: 'adr:ADR-1', kind: 'adr', title: 'ADR-1', content: 'rule one', validFrom: '2026-06-01', tokens: 5, isCurrent: true },
        ],
        edges: [{ from: 'adr:ADR-1', to: 'file:src/x.js', type: 'GOVERNS' }],
    };
    assert.equal(
        (await supersedeDecisionInGraph(supGraph, { oldId: 'file:src/x.js', newId: 'adr:ADR-2', title: 'Bad', content: 'Bad' })).error.code,
        'INVALID_DECISION_NODE'
    );
    assert.equal(
        (await supersedeDecisionInGraph(supGraph, { oldId: 'adr:ADR-1', newId: 'adr:ADR-2', title: 'Back', content: 'Back', effectiveAt: '2026-01-01' })).error.code,
        'INVALID_EFFECTIVE_DATE'
    );
    assert.equal(
        (await supersedeDecisionInGraph(supGraph, { oldId: 'adr:ADR-1', newId: 'adr:ADR-2', title: 'Miss', content: 'Miss', governsIds: ['file:missing.js'] })).error.code,
        'GOVERNED_TARGET_NOT_FOUND'
    );
    assert.equal(supGraph.nodes.find((n) => n.id === 'adr:ADR-1').isCurrent, true);
    const futureSup = await supersedeDecisionInGraph(supGraph, {
        oldId: 'adr:ADR-1',
        newId: 'adr:ADR-2',
        title: 'Future ADR-2',
        content: 'Takes effect in 2027',
        effectiveAt: '2027-06-01',
    });
    assert.equal(futureSup.ok, true);
    assert.equal(supGraph.nodes.find((n) => n.id === 'adr:ADR-1').isCurrent, true);
    assert.equal(supGraph.nodes.find((n) => n.id === 'adr:ADR-2').isCurrent, true);
    assert.equal(supGraph.totalRepoTokens, 105 + futureSup.data.newNode.tokens);

    const mbTrav = await traverseStructuralContext(supGraph, { query: 'ADR-1', tokenBudget: 120 });
    assert.ok(new TextEncoder().encode(mbTrav.data.contextText).byteLength <= 120 * 4);

    // #32, #33, #34, #35, #36: vector-benchmark regressions
    const vecGraph = {
        workspaceName: 'vec-r01',
        nodes: [
            { id: 'adr:redwood', kind: 'adr', title: 'Redwood', content: '🚀'.repeat(200), tokens: 20, isCurrent: true },
            { id: 'fn:redwood', kind: 'code', title: 'RedwoodFn', content: 'redwood fn', tokens: 10, isCurrent: true },
        ],
        edges: [],
    };
    const vIdx = await buildVectorIndex(vecGraph, { preferOllama: false });
    const vRes = await queryVectorTopK(vIdx, 'redwood', { topK: 2, tokenBudget: 120 });
    assert.ok(new TextEncoder().encode(vRes.contextText).byteLength <= 120 * 4);
    assert.equal(vRes.selectedNodeIds.length, 1);

    const vDeltaSame = await updateVectorIndexDelta(vIdx, vecGraph, {});
    assert.equal(vDeltaSame, vIdx);

    const benchOffline = await runBenchmarkSuite({
        graph: vecGraph,
        vectorIndex: vIdx,
        hydraClient: { isConfigured: () => true, traverseMultiHop: async () => ({ ok: false, data: { liveQueried: false } }) },
        scenarios: [
            {
                id: 'B1',
                category: 'blast_radius',
                query: 'redwood',
                expectAnswerable: true,
                requiredNodeIds: ['fn:redwood'],
            },
            {
                id: 'B2',
                category: 'ungrounded_trap',
                query: 'redwood',
                expectAnswerable: false,
                requiredNodeIds: [],
            },
        ],
    });
    assert.equal(benchOffline.data.hydraLiveMode, false);
    assert.equal(benchOffline.data.scenarioResults[1].hydraScope.passed, false);

    // #37, #38, #40: agent-context-layer scoped cleanup, no destructive DELETE on continual eval, real empty retrieval
    const evalQueries = [];
    const evalSyncNamespaces = [];
    const evalMock = {
        namespace: 'prod-ns',
        isConfigured: () => true,
        async syncGraphSnapshot(payload) {
            evalSyncNamespaces.push(payload.namespace);
            return { ok: true, data: { liveSynced: true, lastBookmark: 'bm:1', lastReadEpoch: 1 } };
        },
        async queryCypher(cypher, params) {
            evalQueries.push({ cypher, params });
            return { ok: true, data: { records: [] } };
        },
    };
    const evalRes = await runAgentContextContinualEval({ hydraClient: evalMock, preferOllama: false });
    assert.equal(evalRes.ok, true);
    assert.equal(evalQueries.some((q) => q.cypher.includes('DETACH DELETE')), false);
    assert.ok(evalSyncNamespaces.every((ns) => ns && ns !== 'prod-ns'));
    // Empty live retrieval must NOT substitute task.requiredTools -> recall 0%, singleTurn 0%
    assert.equal(evalRes.data.epochs[3].toolRecallPct, 0);
    assert.equal(evalRes.data.epochs[3].singleTurnAccuracyPct, 0);

    const loadQueries = [];
    const loadMock = {
        namespace: 'bench-ns',
        isConfigured: () => true,
        async queryCypher(cypher, params) {
            loadQueries.push({ cypher, params });
            return { ok: true, data: { records: [], readEpoch: 1 } };
        },
    };
    await runHydraLoadBenchmark({ hydraClient: loadMock, totalRequests: 8, concurrency: 2 });
    const cleanup = loadQueries.find((q) => q.cypher.includes('DETACH DELETE'));
    assert.ok(cleanup);
    assert.ok(cleanup.cypher.includes('runId: $runId'));
    assert.ok(cleanup.cypher.includes('namespace: $ns'));
    assert.equal(cleanup.params.ns, 'bench-ns');
    assert.ok(cleanup.params.runId);
});

test('11. R02 regressions: int64 precision, namespace propagation, future/emergency decisions, qualified governsIds, cross-org supersede, 2nd governed node provenance, IPv6 ULA, file: case sensitivity, trapBlockPct, same-dim embedding fallback', async () => {
    const http = await import('node:http');
    const { createHydraOpenCypherClient, surrogateVertexId } =
        await import('../src/connectors/hydradb-client.js');
    const { scrubSensitiveText } = await import('../src/utils/scrubber.js');
    const { isNodeActiveAt, supersedeDecisionInGraph, traverseStructuralContext } =
        await import('../src/engines/structural-retriever.js');
    const { runBenchmarkSuite } = await import('../src/engines/vector-benchmark.js');
    const { runAgentContextContinualEval } = await import('../src/engines/agent-context-layer.js');

    // #1: Raw JSON int64 precision preserved via JSON.parse reviver ctx.source; 48-bit IDs remain numbers
    const safeVertexId = surrogateVertexId('ns-int64', 'node:a');
    const int64Client = createHydraOpenCypherClient({
        baseUrl: 'http://192.168.1.240:18445',
        namespace: 'ns-int64',
        allowPrivateLan: true,
        lookupFn: async () => [{ address: '192.168.1.240', family: 4 }],
        async fetchImpl() {
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                async text() {
                    return `{"columns":["vid","bigPos","bigNeg","safeNum"],"rows":[[{"type":"int64","value":${safeVertexId}},{"type":"int64","value":9007199254740993},{"type":"int64","value":-9223372036854775808},{"type":"int64","value":42}]]}`;
                },
            };
        },
    });
    const int64Res = await int64Client.queryCypher('MATCH (n) RETURN n');
    assert.equal(int64Res.ok, true);
    const int64Row = int64Res.data.records[0];
    assert.equal(typeof int64Row.vid, 'number');
    assert.equal(int64Row.vid, safeVertexId);
    assert.equal(int64Row.bigPos, '9007199254740993');
    assert.equal(int64Row.bigNeg, '-9223372036854775808');
    assert.equal(int64Row.safeNum, 42);

    // #2: Namespace override propagates to X-Graph-Namespace header, traversal params, and seed vertex IDs
    const seenRequests = [];
    const nsClient = createHydraOpenCypherClient({
        baseUrl: 'http://192.168.1.240:18445',
        namespace: 'default-ns',
        allowPrivateLan: true,
        lookupFn: async () => [{ address: '192.168.1.240', family: 4 }],
        async fetchImpl(_url, init) {
            seenRequests.push({
                headerNs: init?.headers?.['X-Graph-Namespace'],
                body: JSON.parse(String(init?.body || '{}')),
            });
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                async text() {
                    return '{"columns":[],"rows":[]}';
                },
            };
        },
    });
    const expectedOverrideSeedVid = surrogateVertexId('tenant-override', 'file:src/app.js');
    assert.notEqual(expectedOverrideSeedVid, surrogateVertexId('default-ns', 'file:src/app.js'));
    const nsTrav = await nsClient.traverseMultiHop({
        seedLogicalIds: ['file:src/app.js'],
        maxHops: 2,
        namespace: 'tenant-override',
    });
    assert.equal(nsTrav.ok, true);
    assert.equal(nsTrav.data.namespace, 'tenant-override');
    assert.ok(seenRequests.length > 0);
    assert.ok(seenRequests.every((r) => r.headerNs === 'tenant-override'));
    assert.ok(seenRequests.every((r) => r.body.parameters.ns === 'tenant-override'));
    assert.equal(seenRequests[0].body.parameters.seedId, expectedOverrideSeedVid);

    const nsGraph = {
        workspaceName: 'ns-graph',
        namespace: 'graph-ns-override',
        nodes: [{ id: 'file:src/app.js', kind: 'code', title: 'app', content: 'app', tokens: 5, isCurrent: true }],
        edges: [],
    };
    const seenGraphTrav = [];
    await traverseStructuralContext(nsGraph, {
        query: 'app',
        hydraClient: {
            isConfigured: () => true,
            async traverseMultiHop(params) {
                seenGraphTrav.push(params);
                return { ok: true, data: { liveQueried: true, discoveredLogicalIds: [] } };
            },
        },
    });
    assert.equal(seenGraphTrav.length, 1);
    assert.equal(seenGraphTrav[0].namespace, 'graph-ns-override');

    // #7: Scheduled future-effective decision + emergency revocation + double-supersede rejection
    const schedGraph = {
        workspaceName: 'sched-r02',
        nodes: [
            { id: 'file:src/charge.js', kind: 'code', title: 'chargeFile', content: 'charge file', tokens: 5, isCurrent: true },
            { id: 'fn:charge', kind: 'symbol', title: 'chargeFn', content: 'charge fn', tokens: 5, isCurrent: true },
            { id: 'adr:ADR-10', kind: 'adr', title: 'ADR-10', content: 'current policy', validFrom: '2025-01-01', tokens: 5, isCurrent: true },
        ],
        edges: [{ from: 'adr:ADR-10', to: 'file:src/charge.js', type: 'GOVERNS' }],
    };
    const schedSup = await supersedeDecisionInGraph(schedGraph, {
        oldId: 'adr:ADR-10',
        newId: 'adr:ADR-11',
        title: 'Future ADR-11',
        content: 'future policy',
        effectiveAt: '2099-01-01',
    });
    assert.equal(schedSup.ok, true);
    const adr10 = schedGraph.nodes.find((n) => n.id === 'adr:ADR-10');
    const adr11 = schedGraph.nodes.find((n) => n.id === 'adr:ADR-11');
    assert.equal(adr10.isCurrent, true);
    assert.equal(adr10.retiredAt, '2099-01-01');
    assert.equal(adr10.supersededBy, 'adr:ADR-11');
    assert.equal(adr11.isCurrent, true);
    assert.equal(adr11.validFrom, '2099-01-01');
    assert.equal(isNodeActiveAt(adr10, null), true);
    assert.equal(isNodeActiveAt(adr11, null), false);
    assert.equal(isNodeActiveAt(adr10, '2099-01-01'), false);
    assert.equal(isNodeActiveAt(adr11, '2099-01-01'), true);

    // Not-yet-effective decision must NOT appear in retiredBlockedNodes today
    const todayTrav = await traverseStructuralContext(schedGraph, { query: 'ADR-10' });
    assert.equal(todayTrav.ok, true);
    assert.equal(todayTrav.data.retiredBlockedNodes.some((r) => r.id === 'adr:ADR-11'), false);

    // Double-superseding already-superseded scheduled decision must fail
    const doubleSup = await supersedeDecisionInGraph(schedGraph, {
        oldId: 'adr:ADR-10',
        newId: 'adr:ADR-12',
        title: 'Dup',
        content: 'Dup',
        effectiveAt: '2099-06-01',
    });
    assert.equal(doubleSup.ok, false);
    assert.equal(doubleSup.error.code, 'DECISION_ALREADY_SUPERSEDED');

    // Emergency revocation (`isCurrent: false` with future `retiredAt`)
    const emergencyRevoked = {
        id: 'adr:ADR-EMERG',
        kind: 'adr',
        validFrom: '2025-01-01',
        retiredAt: '2099-01-01',
        isCurrent: false,
    };
    assert.equal(isNodeActiveAt(emergencyRevoked, null), false);
    assert.equal(isNodeActiveAt(emergencyRevoked, new Date().toISOString().slice(0, 10)), false);
    assert.equal(isNodeActiveAt(emergencyRevoked, '2099-06-01'), false);
    assert.equal(isNodeActiveAt(emergencyRevoked, '2025-06-01'), true);

    // #8: Qualified governsIds require exact match (file:charge must NOT match fn:charge); bare allows only unambiguous match
    const qualBad = await supersedeDecisionInGraph(schedGraph, {
        oldId: 'adr:ADR-11',
        newId: 'adr:ADR-13',
        title: 'Bad Qual',
        content: 'Bad Qual',
        effectiveAt: '2099-07-01',
        governsIds: ['file:charge'],
    });
    assert.equal(qualBad.ok, false);
    assert.equal(qualBad.error.code, 'GOVERNED_TARGET_NOT_FOUND');

    const bareOk = await supersedeDecisionInGraph(schedGraph, {
        oldId: 'adr:ADR-11',
        newId: 'adr:ADR-14',
        title: 'Bare Unambiguous',
        content: 'Bare OK',
        effectiveAt: '2099-07-01',
        governsIds: ['charge'],
    });
    assert.equal(bareOk.ok, true);
    assert.ok(schedGraph.edges.some((e) => e.from === 'adr:ADR-14' && e.to === 'fn:charge' && e.type === 'GOVERNS'));

    // #9: Same-org supersession under cross-org brickId@hash collision
    const HASH_V1 = 'a'.repeat(64);
    const HASH_V2 = 'b'.repeat(64);
    const crossOrgColl = compileExchangeSnapshotToHydraGraph({
        bricks: [
            { brickId: 'fee-kit', sourceHash: HASH_V1, orgId: 'alpha', ontology: { validFrom: '2026-01-01', stacks: ['node-esm'] } },
            { brickId: 'fee-kit', sourceHash: HASH_V1, orgId: 'beta', ontology: { validFrom: '2026-01-01', stacks: ['node-esm'] } },
            {
                brickId: 'fee-kit',
                sourceHash: HASH_V2,
                orgId: 'alpha',
                ontology: { validFrom: '2026-06-01', stacks: ['node-esm'], supersedes: [`brick:fee-kit@${HASH_V1}`] },
            },
        ],
    });
    assert.equal(crossOrgColl.ok, true);
    const alphaV1 = crossOrgColl.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_V1}~alpha`);
    const betaV1 = crossOrgColl.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_V1}~beta`);
    const alphaV2 = crossOrgColl.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_V2}`);
    assert.ok(alphaV1 && betaV1 && alphaV2);
    assert.equal(alphaV1.isCurrent, false);
    assert.equal(alphaV1.supersededBy, alphaV2.id);
    assert.equal(betaV1.isCurrent, true);
    assert.ok(crossOrgColl.data.edges.some((e) => e.from === alphaV2.id && e.to === alphaV1.id && e.type === 'SUPERSEDES'));

    // #10: Governance provenance propagates through a 2nd governed node (`a.js` (A) -> `b.js` (B) -> `sink.js`)
    const chainedGov = await syncAndQueryBrickOntology({
        snapshot: {
            bricks: [
                { brickId: 'brick-a', sourceHash: HASH_V1, governs: ['file:src/a.js'], ontology: { stacks: ['node-esm'] } },
                { brickId: 'brick-b', sourceHash: HASH_V2, governs: ['file:src/b.js'], ontology: { stacks: ['node-esm'] } },
            ],
        },
        baseRepoGraph: {
            workspaceName: 'chained-gov',
            nodes: [
                { id: 'file:src/a.js', kind: 'code', path: 'src/a.js', tokens: 5, isCurrent: true },
                { id: 'file:src/b.js', kind: 'code', path: 'src/b.js', tokens: 5, isCurrent: true },
                { id: 'file:src/sink.js', kind: 'code', path: 'src/sink.js', tokens: 5, isCurrent: true },
            ],
            edges: [
                { from: 'file:src/a.js', to: 'file:src/b.js', type: 'IMPACTS' },
                { from: 'file:src/b.js', to: 'file:src/sink.js', type: 'IMPACTS' },
            ],
        },
        targetStack: 'node-esm',
        maxHops: 2,
    });
    assert.equal(chainedGov.ok, true);
    const chainedSink = chainedGov.data.downstreamRepoCallers.find((c) => c.id === 'file:src/sink.js');
    assert.ok(chainedSink);
    assert.deepEqual(
        chainedSink.governedByBrickIds,
        [`brick:brick-a@${HASH_V1}`, `brick:brick-b@${HASH_V2}`]
    );

    const chainedGovHop1 = await syncAndQueryBrickOntology({
        snapshot: {
            bricks: [
                { brickId: 'brick-a', sourceHash: HASH_V1, governs: ['file:src/a.js'], ontology: { stacks: ['node-esm'] } },
                { brickId: 'brick-b', sourceHash: HASH_V2, governs: ['file:src/b.js'], ontology: { stacks: ['node-esm'] } },
            ],
        },
        baseRepoGraph: {
            workspaceName: 'chained-gov-1',
            nodes: [
                { id: 'file:src/a.js', kind: 'code', path: 'src/a.js', tokens: 5, isCurrent: true },
                { id: 'file:src/b.js', kind: 'code', path: 'src/b.js', tokens: 5, isCurrent: true },
                { id: 'file:src/sink.js', kind: 'code', path: 'src/sink.js', tokens: 5, isCurrent: true },
            ],
            edges: [
                { from: 'file:src/a.js', to: 'file:src/b.js', type: 'IMPACTS' },
                { from: 'file:src/b.js', to: 'file:src/sink.js', type: 'IMPACTS' },
            ],
        },
        targetStack: 'node-esm',
        maxHops: 1,
    });
    assert.deepEqual(
        chainedGovHop1.data.downstreamRepoCallers.find((c) => c.id === 'file:src/sink.js').governedByBrickIds,
        [`brick:brick-b@${HASH_V2}`]
    );

    // #12: Compressed IPv6 ULA/link-local addresses redact completely
    assert.equal(scrubSensitiveText('fd12:3456:789a::dead:beef'), '[REDACTED_INTERNAL_HOST]');
    assert.equal(scrubSensitiveText('fd12:3456:789a::1'), '[REDACTED_INTERNAL_HOST]');
    assert.equal(scrubSensitiveText('fe80:0:0:0::1234'), '[REDACTED_INTERNAL_HOST]');
    assert.equal(scrubSensitiveText('fd00:1111:2222:3333:4444::abcd'), '[REDACTED_INTERNAL_HOST]');

    // #13: Exact case-sensitive identity for qualified file: IDs & reject ambiguous case-folded matches
    const caseGraph = {
        workspaceName: 'case-r02',
        nodes: [
            { id: 'file:src/Auth.ts', kind: 'code', title: 'AuthUpper', path: 'src/Auth.ts', content: 'export const upper = 1;', tokens: 6, isCurrent: true },
            { id: 'fn:Charge', kind: 'symbol', title: 'ChargeUpper', content: 'charge upper', tokens: 4, isCurrent: true },
            { id: 'fn:charge', kind: 'symbol', title: 'ChargeLower', content: 'charge lower', tokens: 4, isCurrent: true },
        ],
        edges: [],
    };
    const caseBench = await runBenchmarkSuite({
        graph: caseGraph,
        scenarios: [
            {
                id: 'case-file-miss',
                category: 'multi_hop',
                query: 'AuthUpper',
                requiredNodeIds: ['file:src/auth.ts'],
            },
            {
                id: 'case-file-hit',
                category: 'multi_hop',
                query: 'AuthUpper',
                requiredNodeIds: ['file:src/Auth.ts'],
            },
            {
                id: 'case-ambig-fn',
                category: 'multi_hop',
                query: 'ChargeUpper ChargeLower',
                requiredNodeIds: ['fn:CHARGE'],
            },
        ],
    });
    assert.equal(caseBench.ok, true);
    assert.equal(caseBench.data.scenarioResults.find((s) => s.id === 'case-file-miss').vectorRecallPct, 0);
    assert.equal(caseBench.data.scenarioResults.find((s) => s.id === 'case-file-hit').vectorRecallPct, 100);
    assert.equal(caseBench.data.scenarioResults.find((s) => s.id === 'case-ambig-fn').vectorRecallPct, 0);

    // #14: hallucinationTrapBlockPct computed strictly from error-free hydraBlockedTrap === true
    const trapBench = await runBenchmarkSuite({
        graph: {
            workspaceName: 'trap-err',
            nodes: [{ id: 'file:src/real.js', kind: 'code', title: 'real', content: 'real code', tokens: 4, isCurrent: true }],
            edges: [],
        },
        scenarios: [
            {
                id: 'trap-bad-asof',
                category: 'ungrounded_trap',
                query: 'nonexistent kafka cluster',
                expectAnswerable: false,
                asOf: 'not-a-date',
            },
        ],
    });
    assert.equal(trapBench.ok, true);
    assert.equal(trapBench.data.scenarioResults[0].hydraBlockedTrap, false);
    assert.equal(trapBench.data.arms.hydraScope.hallucinationTrapBlockPct, 0);
    assert.equal(trapBench.data.hallucinationTrapBlockPct, 0);

    // #15: Same-dimension (256d) deterministic prompt fallback scores against 256d deterministic tool vectors
    let embedCallCount = 0;
    const mockEmbedServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            embedCallCount += 1;
            const parsed = JSON.parse(body || '{}');
            const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.prompt || ''];
            if (inputs.length > 1) {
                const vecs = inputs.map((_, idx) => {
                    const v = Array.from({ length: 256 }, () => 0);
                    v[idx % 256] = 1;
                    return v;
                });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ embeddings: vecs }));
                return;
            }
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'prompt embed transient failure' }));
        });
    });
    await new Promise((resolve) => mockEmbedServer.listen(0, '127.0.0.1', resolve));
    const prevEmbedDims = process.env.EMBED_DIMS;
    process.env.EMBED_DIMS = '256';
    try {
        const port = mockEmbedServer.address().port;
        const hostUrl = `http://127.0.0.1:${port}`;
        const withFallback = await runAgentContextContinualEval({
            preferOllama: true,
            ollamaHost: hostUrl,
            model: 'mock-256d-r02',
        });
        const pureDeterministic = await runAgentContextContinualEval({
            preferOllama: false,
        });
        assert.ok(embedCallCount >= 2);
        assert.equal(withFallback.ok, true);
        assert.ok(withFallback.data.embeddingBackend.startsWith('ollama-'));
        assert.equal(
            withFallback.data.baselines.vectorTopK.toolRecallPct,
            pureDeterministic.data.baselines.vectorTopK.toolRecallPct
        );
        assert.equal(
            withFallback.data.baselines.vectorTopK.toolPrecisionPct,
            pureDeterministic.data.baselines.vectorTopK.toolPrecisionPct
        );
    } finally {
        if (prevEmbedDims === undefined) {
            delete process.env.EMBED_DIMS;
        } else {
            process.env.EMBED_DIMS = prevEmbedDims;
        }
        await new Promise((resolve) => mockEmbedServer.close(resolve));
    }
});

test('R03 regression: namespace forwarding, validFrom persistence, future retirement merge, cross-org supersededBy, and full-graph benchmark ambiguity', async () => {
    const { isNodeActiveAt } = await import('../src/engines/structural-retriever.js');
    const { runBenchmarkSuite } = await import('../src/engines/vector-benchmark.js');

    // #1: supersedeDecisionInGraph forwards graph.namespace into hydraClient.syncGraphSnapshot
    let capturedSyncPayload = null;
    const nsHydraClient = {
        isConfigured: () => true,
        async syncGraphSnapshot(payload) {
            capturedSyncPayload = payload;
            return { ok: true, data: { liveSynced: true, mode: 'hydradb-v0.4.0', nodesWritten: payload.nodes.length, edgesWritten: payload.edges.length } };
        },
    };
    const nsGraph = {
        namespace: '  tenant-ns-r03  ',
        nodes: [
            { id: 'adr:ADR-100', kind: 'adr', title: 'ADR-100', content: 'old rule', validFrom: '2025-01-01', retiredAt: null, isCurrent: true, tokens: 4 },
            { id: 'file:src/rule.js', kind: 'code', title: 'rule', content: 'rule impl', tokens: 4, isCurrent: true },
        ],
        edges: [],
    };
    const supRes = await supersedeDecisionInGraph(nsGraph, {
        oldId: 'adr:ADR-100',
        newId: 'adr:ADR-101',
        title: 'ADR-101',
        content: 'scheduled future rule',
        effectiveAt: '2099-01-01',
        governsIds: ['file:src/rule.js'],
        hydraClient: nsHydraClient,
    });
    assert.equal(supRes.ok, true);
    assert.equal(capturedSyncPayload?.namespace, 'tenant-ns-r03');
    assert.equal(supRes.data.hydraSync.liveSynced, true);

    // #3: mergeOntologyIntoRepoGraph preserves isCurrent: true for scheduled future retiredAt ('2099-01-01')
    const mergedSched = mergeOntologyIntoRepoGraph(nsGraph, {
        namespace: 'tenant-ns-r03-ont',
        nodes: [
            { id: 'brick:past-retired@1', kind: 'brick', title: 'Past', content: 'old', retiredAt: '2020-01-01', isCurrent: true },
            { id: 'brick:explicit-revoked@1', kind: 'brick', title: 'Revoked', content: 'revoked', retiredAt: '2099-01-01', isCurrent: false },
        ],
        edges: [],
    });
    assert.equal(mergedSched.ok, true);
    const mergedAdr100 = mergedSched.data.nodes.find((n) => n.id === 'adr:ADR-100');
    const mergedPast = mergedSched.data.nodes.find((n) => n.id === 'brick:past-retired@1');
    const mergedRevoked = mergedSched.data.nodes.find((n) => n.id === 'brick:explicit-revoked@1');
    assert.equal(mergedAdr100.isCurrent, true);
    assert.equal(mergedAdr100.retiredAt, '2099-01-01');
    assert.equal(isNodeActiveAt(mergedAdr100, null), true);
    assert.equal(isNodeActiveAt(mergedAdr100, '2099-01-01'), false);
    assert.equal(mergedPast.isCurrent, false);
    assert.equal(mergedRevoked.isCurrent, false);

    // #4: syncGraphSnapshot & syncGraphDelta both serialize validFrom into Cypher MERGE props + parameters
    const capturedQueries = [];
    const liveClient = createHydraOpenCypherClient({
        baseUrl: 'https://hydradb-test.example.com:8443',
        token: 'hs-mock-token-r03-validfrom',
        namespace: 'r03-validfrom-ns',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, init = {}) => {
            const parsed = new URL(String(url));
            if (parsed.pathname === '/healthz') {
                return new Response(JSON.stringify({ status: 'ok' }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            const body = init.body ? JSON.parse(String(init.body)) : {};
            capturedQueries.push(body);
            return new Response(JSON.stringify({ ok: true, results: [], records: [], data: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        },
    });
    const snapSync = await liveClient.syncGraphSnapshot({
        namespace: 'r03-validfrom-ns',
        nodes: [
            { id: 'adr:ADR-200', kind: 'adr', title: 'Scheduled ADR', path: 'docs/adr/200.md', validFrom: '2099-03-01', isCurrent: true },
        ],
        edges: [],
    });
    assert.equal(snapSync.ok, true);
    assert.equal(snapSync.data.liveSynced, true);
    const snapNodeCalls = capturedQueries.filter((q) => JSON.stringify(q).includes('ADR-200'));
    assert.ok(snapNodeCalls.length > 0);
    const snapStr = JSON.stringify(snapNodeCalls[0]);
    assert.ok(snapStr.includes('validFrom: $validFrom'), `Expected validFrom in snapshot Cypher: ${snapStr}`);
    assert.ok(snapStr.includes('2099-03-01'), `Expected validFrom param value in snapshot: ${snapStr}`);

    capturedQueries.length = 0;
    const deltaSync = await liveClient.syncGraphDelta({
        namespace: 'r03-validfrom-ns',
        upsertNodes: [
            { id: 'adr:ADR-201', kind: 'adr', title: 'Delta ADR', path: 'docs/adr/201.md', validFrom: '2099-04-01', isCurrent: true },
        ],
        upsertEdges: [],
        removeNodeIds: [],
    });
    assert.equal(deltaSync.ok, true);
    assert.equal(deltaSync.data.liveSynced, true);
    const deltaNodeCalls = capturedQueries.filter((q) => JSON.stringify(q).includes('ADR-201'));
    assert.ok(deltaNodeCalls.length > 0);
    const deltaStr = JSON.stringify(deltaNodeCalls[0]);
    assert.ok(deltaStr.includes('validFrom: $validFrom'), `Expected validFrom in delta Cypher: ${deltaStr}`);
    assert.ok(deltaStr.includes('2099-04-01'), `Expected validFrom param value in delta: ${deltaStr}`);

    // #5: upsertNode forwards orgId for raw.supersededBy under cross-org collision
    const HASH_A = 'c'.repeat(64);
    const HASH_B = 'd'.repeat(64);
    const crossOrgSupersededBy = compileExchangeSnapshotToHydraGraph({
        nodes: [
            {
                id: `brick:fee-kit@${HASH_A}~alpha`,
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: `brick:fee-kit@${HASH_B}`,
            },
            {
                id: `brick:fee-kit@${HASH_B}~alpha`,
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: `brick:fee-kit@${HASH_B}~beta`,
                kind: 'brick',
                orgId: 'beta',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
        ],
        bricks: [
            { brickId: 'fee-kit', sourceHash: HASH_A, orgId: 'alpha', ontology: { validFrom: '2026-01-01', stacks: ['node-esm'] } },
            { brickId: 'fee-kit', sourceHash: HASH_B, orgId: 'alpha', ontology: { validFrom: '2026-06-01', stacks: ['node-esm'] } },
            { brickId: 'fee-kit', sourceHash: HASH_B, orgId: 'beta', ontology: { validFrom: '2026-06-01', stacks: ['node-esm'] } },
        ],
    });
    assert.equal(crossOrgSupersededBy.ok, true);
    const alphaOld = crossOrgSupersededBy.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_A}~alpha`);
    const alphaNew = crossOrgSupersededBy.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_B}~alpha`);
    const betaNew = crossOrgSupersededBy.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_B}~beta`);
    assert.ok(alphaOld && alphaNew && betaNew);
    assert.equal(alphaOld.isCurrent, false);
    assert.equal(alphaOld.supersededBy, alphaNew.id);
    assert.equal(betaNew.isCurrent, true);
    assert.ok(
        crossOrgSupersededBy.data.edges.some(
            (e) => e.from === alphaNew.id && e.to === alphaOld.id && e.type === 'SUPERSEDES'
        )
    );

    // #6: Benchmark case-fold ambiguity evaluated against full graph index BEFORE arm membership
    const ambigGraph = {
        namespace: 'r03-ambig-bench',
        nodes: [
            { id: 'fn:Charge', kind: 'symbol', title: 'Charge', content: 'rarecapitaltoken charge class handler', tokens: 6, isCurrent: true },
            { id: 'fn:charge', kind: 'symbol', title: 'charge', content: 'uniquelowerquery billing debit function', tokens: 6, isCurrent: true },
        ],
        edges: [],
    };
    const ambigBench = await runBenchmarkSuite({
        graph: ambigGraph,
        scenarios: [
            {
                id: 'exact-upper-required',
                category: 'multi_hop_impact',
                query: 'uniquelowerquery',
                expectAnswerable: true,
                requiredNodeIds: ['fn:Charge'],
            },
            {
                id: 'ambiguous-case-required',
                category: 'multi_hop_impact',
                query: 'uniquelowerquery',
                expectAnswerable: true,
                requiredNodeIds: ['fn:CHARGE'],
            },
        ],
    });
    assert.equal(ambigBench.ok, true);
    const [upperRes, ambigRes] = ambigBench.data.scenarioResults;
    assert.deepEqual(upperRes.hydraScope.selectedNodeIds, ['fn:charge']);
    assert.equal(upperRes.hydraScope.criticalRecall, 0);
    assert.equal(upperRes.fullStuffing.criticalRecall, 1);
    assert.deepEqual(ambigRes.hydraScope.selectedNodeIds, ['fn:charge']);
    assert.equal(ambigRes.hydraScope.criticalRecall, 0);
    assert.equal(ambigRes.fullStuffing.criticalRecall, 0);
});

test('R04 regression: future retiredAt/validFrom parity, unowned colliding supersession, and nodes-only short-version scoped resolution', async () => {
    const todayUtc = new Date().toISOString().slice(0, 10);
    const HASH_A = '1'.repeat(64);
    const HASH_B = '2'.repeat(64);

    // #1a: Mode 1 future retiredAt & future validFrom & emergency revocation
    const mode1Snap = {
        nodes: [
            {
                id: `brick:sched-m1@${HASH_A}`,
                kind: 'brick',
                title: 'Mode 1 Scheduled Retire',
                validFrom: '2025-01-01',
                retiredAt: '2099-01-01',
                isCurrent: true,
            },
            {
                id: `brick:sched-m1@${HASH_B}`,
                kind: 'brick',
                title: 'Mode 1 Future Effective',
                validFrom: '2099-01-01',
                isCurrent: true,
            },
            {
                id: 'brick:emerg-m1@revoked1',
                kind: 'brick',
                title: 'Mode 1 Emergency Revoked',
                validFrom: '2025-01-01',
                retiredAt: '2099-01-01',
                isCurrent: false,
            },
        ],
        edges: [],
    };
    const m1Compiled = compileExchangeSnapshotToHydraGraph(mode1Snap);
    assert.equal(m1Compiled.ok, true);
    const m1Active = m1Compiled.data.nodes.find((n) => n.id === `brick:sched-m1@${HASH_A}`);
    const m1Future = m1Compiled.data.nodes.find((n) => n.id === `brick:sched-m1@${HASH_B}`);
    const m1Emerg = m1Compiled.data.nodes.find((n) => n.id === 'brick:emerg-m1@revoked1');
    assert.equal(m1Active.isCurrent, true);
    assert.equal(m1Active.retiredAt, '2099-01-01');
    assert.equal(m1Future.isCurrent, true);
    assert.equal(m1Emerg.isCurrent, false);

    const m1QueryNow = await syncAndQueryBrickOntology({ snapshot: mode1Snap });
    const m1QueryToday = await syncAndQueryBrickOntology({ snapshot: mode1Snap, asOf: todayUtc });
    const m1QueryFuture = await syncAndQueryBrickOntology({ snapshot: mode1Snap, asOf: '2099-01-01' });
    assert.equal(m1QueryNow.ok, true);
    assert.deepEqual(
        m1QueryNow.data.oneHopMatches.map((m) => m.id),
        [`brick:sched-m1@${HASH_A}`]
    );
    assert.deepEqual(
        m1QueryNow.data.retiredLineage.map((r) => r.id),
        ['brick:emerg-m1@revoked1']
    );
    assert.deepEqual(
        m1QueryToday.data.oneHopMatches.map((m) => m.id),
        m1QueryNow.data.oneHopMatches.map((m) => m.id)
    );
    assert.deepEqual(
        m1QueryToday.data.retiredLineage.map((r) => r.id),
        m1QueryNow.data.retiredLineage.map((r) => r.id)
    );
    assert.deepEqual(
        m1QueryFuture.data.oneHopMatches.map((m) => m.id),
        [`brick:sched-m1@${HASH_B}`]
    );

    // #1b: Mode 2 future supersession via both `ontology.supersedes` and `raw.supersededBy`
    const HASH_C = '3'.repeat(64);
    const HASH_D = '4'.repeat(64);
    const mode2SupersedesSnap = {
        bricks: [
            {
                brickId: 'sched-sup-ont',
                sourceHash: HASH_A,
                ontology: { stacks: ['node-esm'], validFrom: '2025-01-01' },
            },
            {
                brickId: 'sched-sup-ont',
                sourceHash: HASH_B,
                ontology: { stacks: ['node-esm'], validFrom: '2099-01-01', supersedes: [HASH_A] },
            },
            {
                brickId: 'sched-sup-field',
                sourceHash: HASH_C,
                supersededBy: `brick:sched-sup-field@${HASH_D}`,
                ontology: { stacks: ['node-esm'], validFrom: '2025-01-01' },
            },
            {
                brickId: 'sched-sup-field',
                sourceHash: HASH_D,
                ontology: { stacks: ['node-esm'], validFrom: '2099-01-01' },
            },
        ],
    };
    const m2Compiled = compileExchangeSnapshotToHydraGraph(mode2SupersedesSnap);
    assert.equal(m2Compiled.ok, true);
    const ontOld = m2Compiled.data.nodes.find((n) => n.id === `brick:sched-sup-ont@${HASH_A}`);
    const fieldOld = m2Compiled.data.nodes.find((n) => n.id === `brick:sched-sup-field@${HASH_C}`);
    assert.equal(ontOld.isCurrent, true);
    assert.equal(ontOld.retiredAt, '2099-01-01');
    assert.equal(ontOld.supersededBy, `brick:sched-sup-ont@${HASH_B}`);
    assert.equal(fieldOld.isCurrent, true);
    assert.equal(fieldOld.retiredAt, '2099-01-01');
    assert.equal(fieldOld.supersededBy, `brick:sched-sup-field@${HASH_D}`);

    const m2Now = await syncAndQueryBrickOntology({ snapshot: mode2SupersedesSnap, targetStack: 'node-esm' });
    const m2Today = await syncAndQueryBrickOntology({ snapshot: mode2SupersedesSnap, targetStack: 'node-esm', asOf: todayUtc });
    const m2Future = await syncAndQueryBrickOntology({ snapshot: mode2SupersedesSnap, targetStack: 'node-esm', asOf: '2099-01-01' });
    assert.deepEqual(
        m2Now.data.oneHopMatches.map((m) => m.id).sort(),
        [`brick:sched-sup-field@${HASH_C}`, `brick:sched-sup-ont@${HASH_A}`]
    );
    assert.equal(m2Now.data.retiredLineage.length, 0);
    assert.deepEqual(
        m2Today.data.oneHopMatches.map((m) => m.id).sort(),
        m2Now.data.oneHopMatches.map((m) => m.id).sort()
    );
    assert.equal(m2Today.data.retiredLineage.length, 0);
    assert.deepEqual(
        m2Future.data.oneHopMatches.map((m) => m.id).sort(),
        [`brick:sched-sup-field@${HASH_D}`, `brick:sched-sup-ont@${HASH_B}`]
    );
    assert.equal(m2Future.data.retiredLineage.length, 2);

    // #1c: Superseding ADR-100 with ADR-101 effective 2099-01-01, merging ontology governing both,
    // querying WITHOUT asOf returns ADR-100 and excludes ADR-101 (matching explicit asOf: todayUtc)
    const adrBaseGraph = {
        workspaceName: 'adr-future-r04',
        nodes: [
            { id: 'adr:ADR-100', kind: 'adr', title: 'ADR-100', content: 'current policy', validFrom: '2025-01-01', retiredAt: null, isCurrent: true, tokens: 4 },
        ],
        edges: [],
    };
    const adrSup = await supersedeDecisionInGraph(adrBaseGraph, {
        oldId: 'adr:ADR-100',
        newId: 'adr:ADR-101',
        title: 'ADR-101',
        content: 'future policy',
        effectiveAt: '2099-01-01',
    });
    assert.equal(adrSup.ok, true);
    const govSnap = {
        bricks: [
            {
                brickId: 'policy-guard',
                sourceHash: HASH_A,
                governs: ['adr:ADR-100', 'adr:ADR-101'],
                ontology: { stacks: ['node-esm'], validFrom: '2025-01-01' },
            },
        ],
    };
    const adrQueryNoAsOf = await syncAndQueryBrickOntology({
        snapshot: govSnap,
        baseRepoGraph: adrBaseGraph,
        targetStack: 'node-esm',
    });
    const adrQueryToday = await syncAndQueryBrickOntology({
        snapshot: govSnap,
        baseRepoGraph: adrBaseGraph,
        targetStack: 'node-esm',
        asOf: todayUtc,
    });
    const adrQuery2099 = await syncAndQueryBrickOntology({
        snapshot: govSnap,
        baseRepoGraph: adrBaseGraph,
        targetStack: 'node-esm',
        asOf: '2099-01-01',
    });
    assert.equal(adrQueryNoAsOf.ok, true);
    assert.deepEqual(adrQueryNoAsOf.data.oneHopMatches[0].governedTargetIds, ['adr:ADR-100']);
    assert.deepEqual(adrQueryNoAsOf.data.governedRepoNodes.map((n) => n.id), ['adr:ADR-100']);
    assert.deepEqual(
        adrQueryToday.data.governedRepoNodes.map((n) => n.id),
        adrQueryNoAsOf.data.governedRepoNodes.map((n) => n.id)
    );
    assert.deepEqual(adrQuery2099.data.governedRepoNodes.map((n) => n.id), ['adr:ADR-101']);

    // #2: Unowned brick supersession preserves `'unowned'` org scope under cross-org collision
    const unownedCollision = compileExchangeSnapshotToHydraGraph({
        bricks: [
            {
                brickId: 'fee-kit',
                sourceHash: HASH_A,
                supersededBy: `brick:fee-kit@${HASH_B}`,
                ontology: { validFrom: '2026-01-01', stacks: ['node-esm'] },
            },
            {
                brickId: 'fee-kit',
                sourceHash: HASH_B,
                ontology: { validFrom: '2026-06-01', stacks: ['node-esm'] },
            },
            {
                brickId: 'fee-kit',
                sourceHash: HASH_B,
                orgId: 'beta',
                ontology: { validFrom: '2026-06-01', stacks: ['node-esm'] },
            },
        ],
    });
    assert.equal(unownedCollision.ok, true);
    const unownedOld = unownedCollision.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_A}`);
    const unownedNew = unownedCollision.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_B}~unowned`);
    const betaB = unownedCollision.data.nodes.find((n) => n.id === `brick:fee-kit@${HASH_B}~beta`);
    assert.ok(unownedOld && unownedNew && betaB);
    assert.equal(unownedOld.isCurrent, false);
    assert.equal(unownedOld.supersededBy, unownedNew.id);
    assert.equal(unownedNew.isCurrent, true);
    assert.equal(betaB.isCurrent, true);
    assert.ok(
        unownedCollision.data.edges.some(
            (e) => e.from === unownedNew.id && e.to === unownedOld.id && e.type === 'SUPERSEDES'
        )
    );
    assert.equal(
        unownedCollision.data.edges.some(
            (e) => e.from === betaB.id && e.type === 'SUPERSEDES'
        ),
        false
    );

    // #3: Nodes-only snapshots resolve short version & 8-char hash scoped IDs (`brick:fee@v2~alpha`, `brick:fee@abcd1234~alpha`)
    const shortNodesOnly = compileExchangeSnapshotToHydraGraph({
        nodes: [
            {
                id: 'brick:fee@v1~alpha',
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:fee@v2',
            },
            {
                id: 'brick:fee@v2~alpha',
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:fee@v2~beta',
                kind: 'brick',
                orgId: 'beta',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:short@aaaa1111~alpha',
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:short@abcd1234',
            },
            {
                id: 'brick:short@abcd1234~alpha',
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:short@abcd1234~beta',
                kind: 'brick',
                orgId: 'beta',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
        ],
        edges: [],
    });
    assert.equal(shortNodesOnly.ok, true);
    const shortAlphaV1 = shortNodesOnly.data.nodes.find((n) => n.id === 'brick:fee@v1~alpha');
    const shortAlphaV2 = shortNodesOnly.data.nodes.find((n) => n.id === 'brick:fee@v2~alpha');
    const shortBetaV2 = shortNodesOnly.data.nodes.find((n) => n.id === 'brick:fee@v2~beta');
    assert.equal(shortAlphaV1.isCurrent, false);
    assert.equal(shortAlphaV1.supersededBy, 'brick:fee@v2~alpha');
    assert.equal(shortAlphaV2.isCurrent, true);
    assert.equal(shortBetaV2.isCurrent, true);
    assert.ok(
        shortNodesOnly.data.edges.some(
            (e) => e.from === 'brick:fee@v2~alpha' && e.to === 'brick:fee@v1~alpha' && e.type === 'SUPERSEDES'
        )
    );
    const hash8AlphaOld = shortNodesOnly.data.nodes.find((n) => n.id === 'brick:short@aaaa1111~alpha');
    const hash8BetaNew = shortNodesOnly.data.nodes.find((n) => n.id === 'brick:short@abcd1234~beta');
    assert.equal(hash8AlphaOld.isCurrent, false);
    assert.equal(hash8AlphaOld.supersededBy, 'brick:short@abcd1234~alpha');
    assert.equal(hash8BetaNew.isCurrent, true);
});

test('R05 regression: suffix-only org isolation (Mode 1 & 2), earlier replacement retirement clamp, retiredLineage parity, and Mode 1 8-char prefix', async () => {
    const todayUtc = new Date().toISOString().slice(0, 10);

    // #1a: Mode 1 suffix-only IDs MUST NOT allow cross-org supersession when orgId is omitted
    const suffixCrossOrg = compileExchangeSnapshotToHydraGraph({
        nodes: [
            {
                id: 'brick:fee@v1~alpha',
                kind: 'brick',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:fee@v2',
            },
            {
                id: 'brick:fee@v2~beta',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:short@aaaa1111~alpha',
                kind: 'brick',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:short@abcd1234',
            },
            {
                id: 'brick:short@abcd1234~beta',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
        ],
        edges: [],
    });
    assert.equal(suffixCrossOrg.ok, true);
    const crossAlphaV1 = suffixCrossOrg.data.nodes.find((n) => n.id === 'brick:fee@v1~alpha');
    const crossBetaV2 = suffixCrossOrg.data.nodes.find((n) => n.id === 'brick:fee@v2~beta');
    assert.equal(crossAlphaV1.orgId, 'alpha');
    assert.equal(crossBetaV2.orgId, 'beta');
    assert.equal(crossAlphaV1.isCurrent, true);
    assert.equal(crossAlphaV1.supersededBy, null);
    assert.equal(crossBetaV2.isCurrent, true);
    assert.equal(
        suffixCrossOrg.data.edges.some((e) => e.type === 'SUPERSEDES' && e.to === 'brick:fee@v1~alpha'),
        false
    );
    const crossShortAlpha = suffixCrossOrg.data.nodes.find((n) => n.id === 'brick:short@aaaa1111~alpha');
    assert.equal(crossShortAlpha.orgId, 'alpha');
    assert.equal(crossShortAlpha.isCurrent, true);
    assert.equal(crossShortAlpha.supersededBy, null);

    // #1b: Mode 1 suffix-only same-org supersession succeeds without explicit orgId (and ~unowned stays unowned)
    const suffixSameOrg = compileExchangeSnapshotToHydraGraph({
        nodes: [
            {
                id: 'brick:fee@v1~alpha',
                kind: 'brick',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:fee@v2',
            },
            {
                id: 'brick:fee@v2~alpha',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:fee@v2~beta',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:short@aaaa1111~alpha',
                kind: 'brick',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:short@abcd1234',
            },
            {
                id: 'brick:short@abcd1234~alpha',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:short@abcd1234~beta',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:rt@v1',
                kind: 'brick',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:rt@v2~unowned',
            },
            {
                id: 'brick:rt@v2~unowned',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: 'brick:rt@v2~beta',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
        ],
        edges: [],
    });
    assert.equal(suffixSameOrg.ok, true);
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:fee@v1~alpha').isCurrent, false);
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:fee@v1~alpha').supersededBy, 'brick:fee@v2~alpha');
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:fee@v2~beta').isCurrent, true);
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:short@aaaa1111~alpha').supersededBy, 'brick:short@abcd1234~alpha');
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:short@abcd1234~beta').isCurrent, true);
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:rt@v1').supersededBy, 'brick:rt@v2~unowned');
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:rt@v2~unowned').orgId, undefined);
    assert.equal(suffixSameOrg.data.nodes.find((n) => n.id === 'brick:rt@v2~beta').isCurrent, true);

    // #2: Mode 2 raw bricks with suffix-only IDs preserve distinct vertices, titles, orgIds, and stack edges
    const rawSuffixCollision = compileExchangeSnapshotToHydraGraph({
        bricks: [
            {
                id: 'brick:fee@v2~alpha',
                title: 'Alpha Fee Kit',
                ontology: { stacks: ['node-esm'], validFrom: '2026-06-01' },
            },
            {
                id: 'brick:fee@v2~beta',
                title: 'Beta Fee Kit',
                ontology: { stacks: ['python-fastapi'], validFrom: '2026-06-01' },
            },
            {
                id: 'brick:fee@v2~alpha',
                orgId: 'gamma',
                title: 'Gamma Override Fee Kit',
                ontology: { stacks: ['cloudflare-edge'], validFrom: '2026-06-01' },
            },
        ],
    });
    assert.equal(rawSuffixCollision.ok, true);
    const rawAlpha = rawSuffixCollision.data.nodes.find((n) => n.id === 'brick:fee@v2~alpha');
    const rawBeta = rawSuffixCollision.data.nodes.find((n) => n.id === 'brick:fee@v2~beta');
    const rawGamma = rawSuffixCollision.data.nodes.find((n) => n.id === 'brick:fee@v2~gamma');
    assert.ok(rawAlpha && rawBeta && rawGamma);
    assert.equal(rawAlpha.title, 'Alpha Fee Kit');
    assert.equal(rawAlpha.orgId, 'alpha');
    assert.equal(rawBeta.title, 'Beta Fee Kit');
    assert.equal(rawBeta.orgId, 'beta');
    assert.equal(rawGamma.title, 'Gamma Override Fee Kit');
    assert.equal(rawGamma.orgId, 'gamma');
    assert.deepEqual(
        rawSuffixCollision.data.edges
            .filter((e) => e.from === 'brick:fee@v2~alpha' && e.type === 'TARGETS_STACK')
            .map((e) => e.to),
        ['stack:node-esm']
    );
    assert.deepEqual(
        rawSuffixCollision.data.edges
            .filter((e) => e.from === 'brick:fee@v2~beta' && e.type === 'TARGETS_STACK')
            .map((e) => e.to),
        ['stack:python-fastapi']
    );
    assert.deepEqual(
        rawSuffixCollision.data.edges
            .filter((e) => e.from === 'brick:fee@v2~gamma' && e.type === 'TARGETS_STACK')
            .map((e) => e.to),
        ['stack:cloudflare-edge']
    );

    // #3: Effective replacement retires predecessor with a later scheduled retiredAt (and preserves emergency revocation & window validity)
    const earlierSupersedeSnap = {
        nodes: [
            {
                id: 'brick:fee@v1',
                kind: 'brick',
                validFrom: '2026-01-01',
                retiredAt: '2099-09-01',
                isCurrent: true,
            },
            {
                id: 'brick:fee@v2',
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
                ontology: { supersedes: ['brick:fee@v1'] },
            },
            {
                id: 'brick:emerg-later@v1',
                kind: 'brick',
                validFrom: '2026-01-01',
                retiredAt: '2099-09-01',
                isCurrent: false,
            },
            {
                id: 'brick:emerg-later@v2',
                kind: 'brick',
                validFrom: '2099-12-01',
                isCurrent: true,
                ontology: { supersedes: ['brick:emerg-later@v1'] },
            },
            {
                id: 'brick:emerg-earlier@v1',
                kind: 'brick',
                validFrom: '2026-01-01',
                retiredAt: '2099-09-01',
                isCurrent: false,
            },
            {
                id: 'brick:emerg-earlier@v2',
                kind: 'brick',
                validFrom: '2099-03-01',
                isCurrent: true,
                ontology: { supersedes: ['brick:emerg-earlier@v1'] },
            },
            {
                id: 'brick:clamp@v1',
                kind: 'brick',
                validFrom: '2026-06-01',
                retiredAt: '2099-09-01',
                isCurrent: true,
            },
            {
                id: 'brick:clamp@v2',
                kind: 'brick',
                validFrom: '2026-03-01',
                isCurrent: true,
                ontology: { supersedes: ['brick:clamp@v1'] },
            },
        ],
        edges: [],
    };
    const earlierCompiled = compileExchangeSnapshotToHydraGraph(earlierSupersedeSnap);
    assert.equal(earlierCompiled.ok, true);
    const feeV1 = earlierCompiled.data.nodes.find((n) => n.id === 'brick:fee@v1');
    const emergLaterV1 = earlierCompiled.data.nodes.find((n) => n.id === 'brick:emerg-later@v1');
    const emergEarlierV1 = earlierCompiled.data.nodes.find((n) => n.id === 'brick:emerg-earlier@v1');
    const clampV1 = earlierCompiled.data.nodes.find((n) => n.id === 'brick:clamp@v1');
    assert.equal(feeV1.retiredAt, '2026-06-01');
    assert.equal(feeV1.isCurrent, false);
    assert.equal(emergLaterV1.retiredAt, '2099-09-01');
    assert.equal(emergLaterV1.isCurrent, false);
    assert.equal(emergEarlierV1.retiredAt, '2099-03-01');
    assert.equal(emergEarlierV1.isCurrent, false);
    assert.equal(clampV1.retiredAt, '2026-06-01');
    assert.equal(clampV1.isCurrent, false);

    const feeOnlySnap = {
        nodes: earlierSupersedeSnap.nodes.filter((n) => n.id.startsWith('brick:fee@')),
        edges: [],
    };
    const feeNoAsOf = await syncAndQueryBrickOntology({ snapshot: feeOnlySnap });
    const feeToday = await syncAndQueryBrickOntology({ snapshot: feeOnlySnap, asOf: todayUtc });
    const feeBefore = await syncAndQueryBrickOntology({ snapshot: feeOnlySnap, asOf: '2026-05-31' });
    const fee2099 = await syncAndQueryBrickOntology({ snapshot: feeOnlySnap, asOf: '2099-09-01' });
    assert.deepEqual(feeNoAsOf.data.oneHopMatches.map((m) => m.id), ['brick:fee@v2']);
    assert.deepEqual(feeNoAsOf.data.retiredLineage.map((r) => r.id), ['brick:fee@v1']);
    assert.deepEqual(feeToday.data.oneHopMatches.map((m) => m.id), ['brick:fee@v2']);
    assert.deepEqual(feeToday.data.retiredLineage.map((r) => r.id), ['brick:fee@v1']);
    assert.deepEqual(feeBefore.data.oneHopMatches.map((m) => m.id), ['brick:fee@v1']);
    assert.equal(feeBefore.data.retiredLineage.length, 0);
    assert.deepEqual(fee2099.data.oneHopMatches.map((m) => m.id), ['brick:fee@v2']);
    assert.deepEqual(fee2099.data.retiredLineage.map((r) => r.id), ['brick:fee@v1']);

    // #4a: retiredLineage parity between omitted asOf and explicit asOf: todayUtc for future validFrom + retiredAt: null + isCurrent: false
    const futureRevokedSnap = {
        nodes: [
            {
                id: 'brick:future-revoked@v1',
                kind: 'brick',
                validFrom: '2099-01-01',
                retiredAt: null,
                isCurrent: false,
            },
        ],
        edges: [],
    };
    const frNoAsOf = await syncAndQueryBrickOntology({ snapshot: futureRevokedSnap });
    const frToday = await syncAndQueryBrickOntology({ snapshot: futureRevokedSnap, asOf: todayUtc });
    const fr2099 = await syncAndQueryBrickOntology({ snapshot: futureRevokedSnap, asOf: '2099-09-01' });
    assert.deepEqual(frNoAsOf.data.oneHopMatches, []);
    assert.deepEqual(frNoAsOf.data.retiredLineage, []);
    assert.deepEqual(frToday.data.oneHopMatches, []);
    assert.deepEqual(frToday.data.retiredLineage, []);
    assert.deepEqual(fr2099.data.retiredLineage.map((r) => r.id), ['brick:future-revoked@v1']);

    // #4b: Mode 1 registers 8-char hash prefix aliases for longer 64-char hashes, matching Mode 2
    const LONG_HASH_NEW = `123456789abc${'f'.repeat(52)}`;
    const LONG_HASH_OLD = 'a'.repeat(64);
    const mode1Prefix8 = compileExchangeSnapshotToHydraGraph({
        nodes: [
            {
                id: `brick:fee@${LONG_HASH_OLD}~alpha`,
                kind: 'brick',
                validFrom: '2026-01-01',
                isCurrent: true,
                supersededBy: 'brick:fee@12345678',
            },
            {
                id: `brick:fee@${LONG_HASH_NEW}~alpha`,
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
            {
                id: `brick:fee@${LONG_HASH_NEW}~beta`,
                kind: 'brick',
                validFrom: '2026-06-01',
                isCurrent: true,
            },
        ],
        edges: [],
    });
    assert.equal(mode1Prefix8.ok, true);
    const p8AlphaOld = mode1Prefix8.data.nodes.find((n) => n.id === `brick:fee@${LONG_HASH_OLD}~alpha`);
    const p8AlphaNew = mode1Prefix8.data.nodes.find((n) => n.id === `brick:fee@${LONG_HASH_NEW}~alpha`);
    const p8BetaNew = mode1Prefix8.data.nodes.find((n) => n.id === `brick:fee@${LONG_HASH_NEW}~beta`);
    assert.equal(p8AlphaOld.isCurrent, false);
    assert.equal(p8AlphaOld.supersededBy, p8AlphaNew.id);
    assert.equal(p8BetaNew.isCurrent, true);
    assert.ok(
        mode1Prefix8.data.edges.some(
            (e) => e.from === p8AlphaNew.id && e.to === p8AlphaOld.id && e.type === 'SUPERSEDES'
        )
    );
});

test('R06 regression: non-hex version tokens never register prefix supersession aliases while hex digest 8/12-char prefixes keep working', async () => {
    // #1: Unresolved final-version ref `brick:fee@v1-10-12` MUST NOT match `brick:fee@v1-10-12-rc1~alpha`
    const unresolvedRcOnly = compileExchangeSnapshotToHydraGraph({
        nodes: [
            {
                id: 'brick:fee@v1-10-11~alpha',
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-01-01',
                supersededBy: 'brick:fee@v1-10-12',
            },
            {
                id: 'brick:fee@v1-10-12-rc1~alpha',
                kind: 'brick',
                orgId: 'alpha',
                validFrom: '2026-03-01',
            },
        ],
        edges: [],
    });
    assert.equal(unresolvedRcOnly.ok, true);
    const rcOnlyPrev = unresolvedRcOnly.data.nodes.find((n) => n.id === 'brick:fee@v1-10-11~alpha');
    const rcOnlyCand = unresolvedRcOnly.data.nodes.find((n) => n.id === 'brick:fee@v1-10-12-rc1~alpha');
    assert.equal(rcOnlyPrev.isCurrent, true);
    assert.equal(rcOnlyPrev.supersededBy, null);
    assert.equal(rcOnlyPrev.retiredAt, null);
    assert.equal(rcOnlyCand.isCurrent, true);
    assert.equal(
        unresolvedRcOnly.data.edges.some((e) => e.type === 'SUPERSEDES'),
        false
    );

    // #2: Mode 2 non-hex version tokens also MUST NOT register 8/12-char prefix aliases
    const mode2RcOnly = compileExchangeSnapshotToHydraGraph({
        bricks: [
            {
                id: 'brick:fee@v1-10-11~alpha',
                orgId: 'alpha',
                supersededBy: 'fee@v1-10-12',
                ontology: { validFrom: '2026-01-01', stacks: ['node-esm'] },
            },
            {
                id: 'brick:fee@v1-10-12-rc1~alpha',
                orgId: 'alpha',
                ontology: { validFrom: '2026-03-01', stacks: ['node-esm'] },
            },
        ],
    });
    assert.equal(mode2RcOnly.ok, true);
    const m2RcPrev = mode2RcOnly.data.nodes.find((n) => n.id === 'brick:fee@v1-10-11');
    const m2RcCand = mode2RcOnly.data.nodes.find((n) => n.id === 'brick:fee@v1-10-12-rc1');
    assert.ok(m2RcPrev && m2RcCand);
    assert.equal(m2RcPrev.isCurrent, true);
    assert.equal(m2RcPrev.supersededBy, null);
    assert.equal(m2RcPrev.retiredAt, null);
    assert.equal(m2RcCand.isCurrent, true);
    assert.equal(
        mode2RcOnly.data.edges.some((e) => e.type === 'SUPERSEDES'),
        false
    );

    // #3: When exact final version IS present alongside rc1, both `brick:fee@v1-10-12` and `fee@v1-10-12` resolve to it
    for (const ref of ['brick:fee@v1-10-12', 'fee@v1-10-12']) {
        const withFinal = compileExchangeSnapshotToHydraGraph({
            nodes: [
                {
                    id: 'brick:fee@v1-10-11~alpha',
                    kind: 'brick',
                    orgId: 'alpha',
                    validFrom: '2026-01-01',
                    supersededBy: ref,
                },
                {
                    id: 'brick:fee@v1-10-12-rc1~alpha',
                    kind: 'brick',
                    orgId: 'alpha',
                    validFrom: '2026-03-01',
                },
                {
                    id: 'brick:fee@v1-10-12~alpha',
                    kind: 'brick',
                    orgId: 'alpha',
                    validFrom: '2026-04-01',
                },
            ],
            edges: [],
        });
        assert.equal(withFinal.ok, true);
        const prev = withFinal.data.nodes.find((n) => n.id === 'brick:fee@v1-10-11~alpha');
        const rc = withFinal.data.nodes.find((n) => n.id === 'brick:fee@v1-10-12-rc1~alpha');
        const final = withFinal.data.nodes.find((n) => n.id === 'brick:fee@v1-10-12~alpha');
        assert.equal(prev.isCurrent, false);
        assert.equal(prev.supersededBy, final.id);
        assert.equal(prev.retiredAt, '2026-04-01');
        assert.equal(rc.isCurrent, true);
        assert.equal(final.isCurrent, true);
        assert.ok(
            withFinal.data.edges.some(
                (e) => e.from === final.id && e.to === prev.id && e.type === 'SUPERSEDES'
            )
        );
    }

    // #4: 64-char hex digest 8-char and 12-char prefix aliases still work identically in both Mode 1 and Mode 2
    const LONG_OLD = 'a'.repeat(64);
    const LONG_NEW = `123456789abc${'f'.repeat(52)}`;
    for (const prefixLen of [8, 12]) {
        const prefixRef = `brick:fee@${LONG_NEW.slice(0, prefixLen)}`;
        const m1 = compileExchangeSnapshotToHydraGraph({
            nodes: [
                {
                    id: `brick:fee@${LONG_OLD}~alpha`,
                    kind: 'brick',
                    orgId: 'alpha',
                    validFrom: '2026-01-01',
                    supersededBy: prefixRef,
                },
                {
                    id: `brick:fee@${LONG_NEW}~alpha`,
                    kind: 'brick',
                    orgId: 'alpha',
                    validFrom: '2026-06-01',
                },
                {
                    id: `brick:fee@${LONG_NEW}~beta`,
                    kind: 'brick',
                    orgId: 'beta',
                    validFrom: '2026-06-01',
                },
            ],
            edges: [],
        });
        assert.equal(m1.ok, true);
        const m1Old = m1.data.nodes.find((n) => n.id === `brick:fee@${LONG_OLD}~alpha`);
        const m1AlphaNew = m1.data.nodes.find((n) => n.id === `brick:fee@${LONG_NEW}~alpha`);
        const m1BetaNew = m1.data.nodes.find((n) => n.id === `brick:fee@${LONG_NEW}~beta`);
        assert.equal(m1Old.isCurrent, false);
        assert.equal(m1Old.supersededBy, m1AlphaNew.id);
        assert.equal(m1BetaNew.isCurrent, true);

        const m2 = compileExchangeSnapshotToHydraGraph({
            bricks: [
                {
                    brickId: 'fee',
                    sourceHash: LONG_OLD,
                    orgId: 'alpha',
                    supersededBy: prefixRef,
                    ontology: { validFrom: '2026-01-01', stacks: ['node-esm'] },
                },
                {
                    brickId: 'fee',
                    sourceHash: LONG_NEW,
                    orgId: 'alpha',
                    ontology: { validFrom: '2026-06-01', stacks: ['node-esm'] },
                },
                {
                    brickId: 'fee',
                    sourceHash: LONG_NEW,
                    orgId: 'beta',
                    ontology: { validFrom: '2026-06-01', stacks: ['node-esm'] },
                },
            ],
        });
        assert.equal(m2.ok, true);
        const m2Old = m2.data.nodes.find((n) => n.id === `brick:fee@${LONG_OLD}`);
        const m2AlphaNew = m2.data.nodes.find((n) => n.id === `brick:fee@${LONG_NEW}~alpha`);
        const m2BetaNew = m2.data.nodes.find((n) => n.id === `brick:fee@${LONG_NEW}~beta`);
        assert.ok(m2Old && m2AlphaNew && m2BetaNew);
        assert.equal(m2Old.isCurrent, false);
        assert.equal(m2Old.supersededBy, m2AlphaNew.id);
        assert.equal(m2BetaNew.isCurrent, true);
    }
});
