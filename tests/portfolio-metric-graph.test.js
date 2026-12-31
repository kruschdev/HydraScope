import test from 'node:test';
import assert from 'node:assert/strict';
import {
    compileMetricPropagationGraph,
    traverseImpactedSurfaceSlots,
    resolveMetricAsOf,
    applyImpactedSlotsToContent,
    syncMetricGraphToHydra
} from '../src/engines/portfolio-metric-graph.js';
import { createHydraScopeRuntime } from '../src/runtime.js';

function buildFixtureDefinition(easiMerged = 5, toolkitTests = 179) {
    return {
        namespace: 'portfolio-telemetry-test',
        sources: [
            { id: 'julianosig/easi.run', title: 'easi.run Rust Wayland/CDP' },
            { id: 'hydra-db/selfgraph', title: 'SelfGraph Temporal Graph Engine' },
            { id: 'kruschdev/toolkit', title: '@krusch/toolkit' }
        ],
        baseMetrics: {
            'easi.merged_prs': { value: easiMerged, sourceId: 'julianosig/easi.run' },
            'selfgraph.merged_prs': { value: 9, sourceId: 'hydra-db/selfgraph' },
            'toolkit.node_tests': { value: toolkitTests, sourceId: 'kruschdev/toolkit' },
            'hydrascope.tests': { value: 25, sourceId: 'kruschdev/toolkit' }
        },
        derivedDefinitions: [
            {
                key: 'upstream.total_merged_prs',
                title: 'Total External Merged PRs',
                dependsOn: ['easi.merged_prs', 'selfgraph.merged_prs'],
                compute: (v) => Number(v['easi.merged_prs']) + Number(v['selfgraph.merged_prs'])
            },
            {
                key: 'triad.combined_tests',
                title: 'Combined Triad Tests',
                dependsOn: ['toolkit.node_tests', 'hydrascope.tests'],
                compute: (v) => Number(v['toolkit.node_tests']) + Number(v['hydrascope.tests'])
            }
        ],
        slots: [
            {
                slotId: 'index.easi_card',
                file: 'src/public/index.html',
                metrics: ['easi.merged_prs']
            },
            {
                slotId: 'home_copy.easi_card',
                file: 'src/public/assets/layman/home-copy.js',
                metrics: ['easi.merged_prs']
            },
            {
                slotId: 'resume.upstream_rollup',
                file: 'src/public/resume.html',
                metrics: ['upstream.total_merged_prs']
            },
            {
                slotId: 'index.toolkit_card',
                file: 'src/public/index.html',
                metrics: ['toolkit.node_tests', 'triad.combined_tests']
            },
            {
                slotId: 'paper29.frozen_table',
                file: 'src/public/articles/mit-open-source-brick-exchange-common-ground-deadbolt.html',
                metrics: ['toolkit.node_tests'],
                pinnedAsOf: '2026-11-17T20:00:00Z'
            }
        ]
    };
}

test('1. Single metric change propagates 2 hops across :DERIVED_FROM and :RENDERS_LIVE without touching unrelated slots', () => {
    const t1 = compileMetricPropagationGraph({
        ...buildFixtureDefinition(5, 179),
        recordedAt: '2026-11-17T10:00:00.000Z'
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.data.resolvedValues['upstream.total_merged_prs'], 14);

    // Mutate ONLY easi.merged_prs: 5 -> 6
    const t2 = compileMetricPropagationGraph({
        ...buildFixtureDefinition(6, 179),
        previousLedger: t1.data.ledger,
        recordedAt: '2026-11-18T19:00:00.000Z'
    });
    assert.equal(t2.ok, true);
    assert.deepEqual(
        t2.data.changedMetricKeys.sort(),
        ['easi.merged_prs', 'upstream.total_merged_prs'],
        'Only easi.merged_prs and its :DERIVED_FROM rollup should mark changed'
    );
    assert.equal(t2.data.resolvedValues['upstream.total_merged_prs'], 15);

    const impact = traverseImpactedSurfaceSlots(t2.data);
    assert.deepEqual(
        impact.impactedSlots.map((s) => s.slotId).sort(),
        ['home_copy.easi_card', 'index.easi_card', 'resume.upstream_rollup'],
        'Toolkit slots must remain untouched when only easi.merged_prs changes'
    );

    const files = {
        'src/public/index.html': '<span>MERGED: 5 PRS</span> | <span>179/179 Node</span>',
        'src/public/assets/layman/home-copy.js': 'plain: 5 fixes merged',
        'src/public/resume.html': 'Total merged PRs: 14'
    };
    let toolkitRendererCalled = false;
    const renderers = {
        'index.easi_card': (src, v) => src.replace(/MERGED: \d+ PRS/, `MERGED: ${v['easi.merged_prs']} PRS`),
        'home_copy.easi_card': (src, v) => src.replace(/\d+ fixes merged/, `${v['easi.merged_prs']} fixes merged`),
        'resume.upstream_rollup': (src, v) =>
            src.replace(/Total merged PRs: \d+/, `Total merged PRs: ${v['upstream.total_merged_prs']}`),
        'index.toolkit_card': (src) => {
            toolkitRendererCalled = true;
            return src;
        }
    };

    const applied = applyImpactedSlotsToContent({
        filesByPath: files,
        resolvedValues: t2.data.resolvedValues,
        slotRenderers: renderers,
        impactedSlots: impact.impactedSlots
    });
    assert.equal(toolkitRendererCalled, false, 'Unrelated slot renderer must not execute');
    assert.equal(applied.updatedFiles['src/public/index.html'], '<span>MERGED: 6 PRS</span> | <span>179/179 Node</span>');
    assert.equal(applied.updatedFiles['src/public/assets/layman/home-copy.js'], 'plain: 6 fixes merged');
    assert.equal(applied.updatedFiles['src/public/resume.html'], 'Total merged PRs: 15');
});

test('2. :SUPERSEDES lineage and :PINNED_AS_OF freeze historical whitepapers while resolving point-in-time asOf queries', () => {
    const epoch1 = compileMetricPropagationGraph({
        ...buildFixtureDefinition(5, 179),
        recordedAt: '2026-11-17T12:00:00.000Z'
    });
    const epoch2 = compileMetricPropagationGraph({
        ...buildFixtureDefinition(5, 191),
        previousLedger: epoch1.data.ledger,
        recordedAt: '2026-11-18T18:00:00.000Z'
    });

    assert.equal(epoch2.ok, true);
    const supersedesEdges = epoch2.data.edges.filter((e) => e.type === 'SUPERSEDES');
    assert.equal(supersedesEdges.length, 2, 'toolkit.node_tests and triad.combined_tests must emit :SUPERSEDES edges');

    const impact = traverseImpactedSurfaceSlots(epoch2.data);
    assert.deepEqual(
        impact.impactedSlots.map((s) => s.slotId),
        ['index.toolkit_card'],
        'Live index.toolkit_card updates'
    );
    assert.deepEqual(
        impact.skippedPinnedSlots.map((s) => s.slotId),
        ['paper29.frozen_table'],
        'Historical Paper #29 slot bound via :PINNED_AS_OF is protected from mutation'
    );

    const historical = resolveMetricAsOf(epoch2.data.ledger, 'toolkit.node_tests', '2026-11-17T20:00:00Z');
    assert.equal(historical.found, true);
    assert.equal(historical.value, 179);

    const current = resolveMetricAsOf(epoch2.data.ledger, 'toolkit.node_tests');
    assert.equal(current.found, true);
    assert.equal(current.value, 191);
});

test('3. Rejects cyclic :DERIVED_FROM graphs and syncs + verifies :RENDERS_LIVE edges via HydraDB OpenCypher client', async () => {
    const cyclic = compileMetricPropagationGraph({
        baseMetrics: { a: 1 },
        derivedDefinitions: [
            { key: 'b', dependsOn: ['c'], compute: (v) => v.c + 1 },
            { key: 'c', dependsOn: ['b'], compute: (v) => v.b + 1 }
        ]
    });
    assert.equal(cyclic.ok, false);
    assert.equal(cyclic.error.code, 'METRIC_CYCLE_DETECTED');

    const compiled = compileMetricPropagationGraph(buildFixtureDefinition(6, 191));
    const queriesSeen = [];
    const mockHydraClient = {
        async syncGraphSnapshot({ nodes, edges }) {
            return {
                ok: true,
                data: {
                    liveSynced: true,
                    mode: 'hydradb_opencypher_live',
                    nodesWritten: nodes.length,
                    edgesWritten: edges.length
                }
            };
        },
        async queryOpenCypher(cypher, params) {
            queriesSeen.push({ cypher, params });
            return {
                ok: true,
                data: {
                    records: [
                        { slotId: 'slot:index.easi_card', filePath: 'src/public/index.html' },
                        { slotId: 'slot:home_copy.easi_card', filePath: 'src/public/assets/layman/home-copy.js' }
                    ]
                }
            };
        }
    };

    const synced = await syncMetricGraphToHydra(compiled.data, mockHydraClient, {
        verifyMetricKeys: ['easi.merged_prs']
    });
    assert.equal(synced.ok, true);
    assert.equal(synced.data.liveSynced, true);
    assert.equal(queriesSeen.length, 1);
    assert.match(queriesSeen[0].cypher, /\[:RENDERS_LIVE\]/);
    assert.equal(synced.data.hydraVerifiedSlots.length, 2);

    const runtime = await createHydraScopeRuntime({ preferOllama: false, hydraUrl: '' });
    const runtimeRes = await runtime.syncMetricGraph(buildFixtureDefinition(6, 191), {
        verifyMetricKeys: ['easi.merged_prs']
    });
    assert.equal(runtimeRes.ok, true);
    assert.equal(runtimeRes.data.impact.impactedSlots.length, 3);
    await runtime.closeSelfGraph();
});

test('4. R01 regressions: immutable fact cloning, out-of-order rejection, namespace & obsolete edge cleanup, metric: prefix normalization, duplicate/collision rejection', async () => {
    // #26: Caller mutation after compile must NOT mutate stored ledger facts or resolvedValues
    const nestedVal = { buckets: [1, 2, 3], meta: { ok: true } };
    const compiled1 = compileMetricPropagationGraph({
        namespace: 'metrics-r01',
        recordedAt: '2026-11-10T10:00:00Z',
        baseMetrics: {
            'dist.summary': { value: nestedVal },
            'metric:hits': { value: 10 }
        },
        derivedDefinitions: [
            {
                key: 'double_hits',
                dependsOn: ['metric:hits'],
                compute: (v) => Number(v['metric:hits']) * 2
            }
        ],
        slots: [
            { slotId: 'hits.card', file: 'index.html', metrics: ['metric:hits', 'double_hits'] }
        ]
    });
    assert.equal(compiled1.ok, true);
    nestedVal.buckets.push(999);
    nestedVal.meta.ok = false;
    assert.deepEqual(compiled1.data.ledger['dist.summary'][0].value, { buckets: [1, 2, 3], meta: { ok: true } });
    assert.deepEqual(compiled1.data.resolvedValues['dist.summary'], { buckets: [1, 2, 3], meta: { ok: true } });

    // #28: Every compiled node carries namespace
    assert.ok(compiled1.data.nodes.every((n) => n.namespace === 'metrics-r01'));

    // #30: Keys starting with `metric:` do NOT generate `metric:metric:hits` and propagate cleanly
    assert.equal(compiled1.data.nodes.some((n) => String(n.logicalId).startsWith('metric:metric:')), false);
    assert.ok(compiled1.data.nodes.some((n) => n.logicalId === 'metric:hits'));
    const prefixImpact = traverseImpactedSurfaceSlots(compiled1.data, ['metric:hits']);
    assert.deepEqual(
        prefixImpact.impactedSlots.map((s) => s.slotId),
        ['hits.card']
    );

    // #27: Out-of-order metric update fails closed
    const outOfOrder = compileMetricPropagationGraph({
        namespace: 'metrics-r01',
        recordedAt: '2026-11-01T00:00:00Z',
        previousLedger: compiled1.data.ledger,
        baseMetrics: { 'metric:hits': 99 }
    });
    assert.equal(outOfOrder.ok, false);
    assert.equal(outOfOrder.error.code, 'OUT_OF_ORDER_METRIC_UPDATE');

    // #31: Duplicate derived key & base-vs-derived collision fail closed
    const dupDerived = compileMetricPropagationGraph({
        baseMetrics: { a: 1 },
        derivedDefinitions: [
            { key: 'dup', dependsOn: ['a'], compute: (v) => v.a + 1 },
            { key: 'dup', dependsOn: ['a'], compute: (v) => v.a + 2 }
        ]
    });
    assert.equal(dupDerived.ok, false);
    assert.equal(dupDerived.error.code, 'DUPLICATE_DERIVED_KEY');

    const baseDerivedCollision = compileMetricPropagationGraph({
        baseMetrics: { a: 1 },
        derivedDefinitions: [
            { key: 'a', dependsOn: ['a'], compute: (v) => v.a + 1 }
        ]
    });
    assert.equal(baseDerivedCollision.ok, false);
    assert.equal(baseDerivedCollision.error.code, 'METRIC_KEY_COLLISION');

    // #28 & #29: Forward namespace to syncGraphSnapshot and remove obsolete CURRENT_FACT / RENDERS_LIVE edges
    const compiled2 = compileMetricPropagationGraph({
        namespace: 'metrics-r01',
        recordedAt: '2026-11-12T10:00:00Z',
        previousLedger: compiled1.data.ledger,
        previousEdges: compiled1.data.edges,
        baseMetrics: {
            'dist.summary': { value: { buckets: [1, 2, 3], meta: { ok: true } } },
            'metric:hits': { value: 25 }
        },
        derivedDefinitions: [
            {
                key: 'double_hits',
                dependsOn: ['metric:hits'],
                compute: (v) => Number(v['metric:hits']) * 2
            }
        ],
        slots: [
            {
                slotId: 'hits.card',
                file: 'index.html',
                metrics: ['metric:hits', 'double_hits'],
                pinnedAsOf: '2026-11-10T10:00:00Z'
            }
        ]
    });
    assert.equal(compiled2.ok, true);
    assert.ok(compiled2.data.obsoleteEdges.some((e) => e.type === 'CURRENT_FACT'));
    assert.ok(compiled2.data.obsoleteEdges.some((e) => e.type === 'RENDERS_LIVE'));

    let syncedNamespace = null;
    const queries = [];
    const mockClient = {
        async syncGraphSnapshot(payload) {
            syncedNamespace = payload.namespace;
            return {
                ok: true,
                data: {
                    liveSynced: true,
                    mode: 'hydradb_opencypher_live',
                    nodesWritten: payload.nodes.length,
                    edgesWritten: payload.edges.length
                }
            };
        },
        async queryCypher(cypher, params) {
            queries.push({ cypher, params });
            return { ok: true, data: { records: [] } };
        }
    };

    const syncRes = await syncMetricGraphToHydra(compiled2.data, mockClient, {
        verifyMetricKeys: ['metric:hits']
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncedNamespace, 'metrics-r01');
    assert.ok(syncRes.data.obsoleteEdgesRemoved >= 2);
    assert.ok(queries.some((q) => q.cypher.includes('DELETE r') && q.cypher.includes('CURRENT_FACT')));
    assert.ok(queries.some((q) => q.cypher.includes('DELETE r') && q.cypher.includes('RENDERS_LIVE')));
    assert.ok(queries.some((q) => q.cypher.includes('namespace: $ns') && q.params.ns === 'metrics-r01'));
});

test('5. R02 regressions: symmetric prefix ledger lookup, consistent ISO timestamp intervals, compute(v) alias view, failed obsolete edge deletion', async () => {
    // #3: Switching metric:hits <-> hits preserves history, emits :SUPERSEDES + obsoleteEdges, rejects out-of-order updates
    const a1 = compileMetricPropagationGraph({
        namespace: 'sym-r02',
        recordedAt: '2026-11-10T10:00:00Z',
        baseMetrics: { 'metric:hits': 10 }
    });
    assert.equal(a1.ok, true);
    const a2OutOfOrder = compileMetricPropagationGraph({
        namespace: 'sym-r02',
        recordedAt: '2026-11-09T10:00:00Z',
        previousLedger: a1.data.ledger,
        baseMetrics: { hits: 20 }
    });
    assert.equal(a2OutOfOrder.ok, false);
    assert.equal(a2OutOfOrder.error.code, 'OUT_OF_ORDER_METRIC_UPDATE');
    const a2 = compileMetricPropagationGraph({
        namespace: 'sym-r02',
        recordedAt: '2026-11-11T10:00:00Z',
        previousLedger: a1.data.ledger,
        baseMetrics: { hits: 20 }
    });
    assert.equal(a2.ok, true);
    assert.ok(a2.data.edges.some((e) => e.type === 'SUPERSEDES'));
    assert.ok(a2.data.obsoleteEdges.some((e) => e.type === 'CURRENT_FACT'));

    // Reverse direction: hits -> metric:hits
    const b2 = compileMetricPropagationGraph({
        namespace: 'sym-r02',
        recordedAt: '2026-11-12T10:00:00Z',
        previousLedger: a2.data.ledger,
        baseMetrics: { 'metric:hits': 30 }
    });
    assert.equal(b2.ok, true);
    assert.equal(b2.data.ledger['metric:hits'].length, 3);
    assert.equal(resolveMetricAsOf(b2.data.ledger, 'hits', '2026-11-10T12:00:00Z').value, 10);

    // #4: Consistent ISO normalization avoids inverted [recordedAt, retiredAt) for YYYY-MM-DD vs datetime
    const dt1 = compileMetricPropagationGraph({
        recordedAt: '2026-11-10T12:00:00Z',
        baseMetrics: { lat: 100 }
    });
    const dt2 = compileMetricPropagationGraph({
        recordedAt: '2026-11-10',
        previousLedger: dt1.data.ledger,
        baseMetrics: { lat: 200 }
    });
    assert.equal(dt2.ok, true);
    assert.equal(resolveMetricAsOf(dt2.data.ledger, 'lat', '2026-11-10T15:00:00Z').found, true);
    assert.equal(resolveMetricAsOf(dt2.data.ledger, 'lat', '2026-11-10T15:00:00Z').value, 100);
    assert.equal(resolveMetricAsOf(dt2.data.ledger, 'lat', '2026-11-10').value, 200);

    // #5: Derived compute(v) exposes canonKey and metric:<canonKey> aliases without polluting resolvedValues
    const aliased = compileMetricPropagationGraph({
        baseMetrics: { 'metric:hits': 7, misses: 3 },
        derivedDefinitions: [
            {
                key: 'total_events',
                dependsOn: ['hits', 'metric:misses'],
                compute: (v) => Number(v.hits) + Number(v['metric:misses'])
            }
        ]
    });
    assert.equal(aliased.ok, true);
    assert.equal(aliased.data.resolvedValues.total_events, 10);
    assert.equal(Object.hasOwn(aliased.data.resolvedValues, 'hits'), false);
    assert.equal(Object.hasOwn(aliased.data.resolvedValues, 'metric:misses'), false);

    // #6: Failed obsolete edge deletion returns liveSynced: false, mode: 'hydradb_partial_failure', failedOps
    const failDelClient = {
        async syncGraphSnapshot(payload) {
            return {
                ok: true,
                data: {
                    liveSynced: true,
                    mode: 'hydradb_opencypher_live',
                    nodesWritten: payload.nodes.length,
                    edgesWritten: payload.edges.length
                }
            };
        },
        async queryCypher(cypher) {
            if (cypher.includes('DELETE r')) {
                return { ok: false, error: { code: 'HYDRADB_QUERY_ERROR', message: 'delete failed' } };
            }
            return { ok: true, data: { records: [] } };
        }
    };
    const partialRes = await syncMetricGraphToHydra(b2.data, failDelClient);
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.data.liveSynced, false);
    assert.equal(partialRes.data.mode, 'hydradb_partial_failure');
    assert.equal(partialRes.data.failedOps, 1);
    assert.equal(partialRes.data.obsoleteEdgesRemoved, 0);
    assert.equal(partialRes.data.obsoleteEdgeFailures.length, 1);
    assert.equal(partialRes.data.errorCode, 'HYDRADB_QUERY_ERROR');
});

test('R03 regression: computeView preserves plain prototype and non-enumerable aliases', () => {
    let observedKeys = [];
    let observedValues = [];
    let hasOwnHits = false;
    let hasOwnPrefixedMisses = false;
    let aliasSum = 0;

    const compiled = compileMetricPropagationGraph({
        baseMetrics: { 'metric:hits': 7, misses: 3 },
        derivedDefinitions: [
            {
                key: 'total_events',
                dependsOn: ['hits', 'metric:misses'],
                compute: (v) => {
                    observedKeys = Object.keys(v).sort();
                    observedValues = Object.values(v).sort((a, b) => a - b);
                    hasOwnHits = v.hasOwnProperty('hits');
                    hasOwnPrefixedMisses = v.hasOwnProperty('metric:misses');
                    aliasSum = Number(v.hits) + Number(v['metric:misses']);
                    return aliasSum;
                }
            }
        ]
    });

    assert.equal(compiled.ok, true);
    assert.equal(compiled.data.resolvedValues.total_events, 10);
    assert.equal(aliasSum, 10);
    assert.deepEqual(observedKeys, ['metric:hits', 'misses']);
    assert.deepEqual(observedValues, [3, 7]);
    assert.equal(hasOwnHits, true);
    assert.equal(hasOwnPrefixedMisses, true);
    assert.equal(Object.hasOwn(compiled.data.resolvedValues, 'hits'), false);
    assert.equal(Object.hasOwn(compiled.data.resolvedValues, 'metric:misses'), false);
});
