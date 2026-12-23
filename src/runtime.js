import fs from 'node:fs';
import path from 'node:path';
import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import { config } from './config.js';
import { createHydraOpenCypherClient } from './connectors/hydradb-client.js';
import { createHydraScopeSelfGraphAdapter } from './connectors/selfgraph-store.js';
import { FINTECH_BENCHMARK_CORPUS, BENCHMARK_SCENARIOS } from './corpus/fintech-fixture.js';
import { compileArtifactsToGraph, compileDirectoryToGraph } from './engines/repo-compiler.js';
import {
    checkAnswerable as runAnswerabilityCheck,
    traverseStructuralContext,
    supersedeDecisionInGraph
} from './engines/structural-retriever.js';
import {
    buildVectorIndex,
    compareQueryHeadToHead,
    runBenchmarkSuite
} from './engines/vector-benchmark.js';
import {
    runAgentContextContinualEval,
    runHydraLoadBenchmark
} from './engines/agent-context-layer.js';
import {
    compileExchangeSnapshotToHydraGraph,
    mergeOntologyIntoRepoGraph,
    syncAndQueryBrickOntology
} from './engines/brick-ontology-bridge.js';
import {
    compileMetricPropagationGraph,
    traverseImpactedSurfaceSlots,
    syncMetricGraphToHydra
} from './engines/portfolio-metric-graph.js';
import { scrubSensitiveStrings } from './utils/scrubber.js';
import { buildDynamicScenariosForGraph } from './utils/validation.js';

export async function createHydraScopeRuntime(options = {}) {
    const preferOllama = options.preferOllama !== false;
    const projectRoot = path.resolve(options.projectRoot || config.projectRoot);

    // Best-effort preload of optional WebAssembly Tree-sitter grammars if present in workspace.
    try {
        const tsMod = await import('@krusch/toolkit/treesitter');
        await tsMod.initTreeSitterRuntime({
            searchRoots: [
                projectRoot,
                path.join(projectRoot, 'projects', 'deadbolt'),
                path.resolve(config.projectRoot, '..', 'deadbolt'),
            ].filter(Boolean),
        });
    } catch {
        // Optional WASM runtime unavailable; repo-compiler falls back deterministically.
    }

    const runtimeNamespace =
        options.hydraNamespace ||
        config.hydraNamespace ||
        (options.hydraClient &&
        typeof options.hydraClient.namespace === 'string' &&
        options.hydraClient.namespace.trim()
            ? options.hydraClient.namespace.trim()
            : 'brick-ontology');

    const hydraClient =
        options.hydraClient ||
        createHydraOpenCypherClient({
            baseUrl: options.hydraUrl ?? config.hydraUrl,
            token: options.hydraToken ?? config.hydraToken,
            graphId: options.hydraGraphId ?? config.hydraGraphId,
            cellId: options.hydraCellId ?? config.hydraCellId,
            namespace: runtimeNamespace,
            allowPrivateLan: options.hydraAllowLan ?? config.hydraAllowLan,
            allowTailscale: options.hydraAllowTailscale ?? config.hydraAllowTailscale,
            timeoutMs: options.timeoutMs ?? 2500
        });

    let activeGraph = compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS, {
        workspaceName: 'fintech-core'
    });
    let baseRepoGraph = activeGraph;
    let activeScenarios = BENCHMARK_SCENARIOS.slice();

    let lastSync = { liveSynced: false, mode: 'embedded_graph_fallback' };
    if (hydraClient.isConfigured()) {
        const syncRes = await hydraClient.syncGraphSnapshot({
            nodes: activeGraph.nodes,
            edges: activeGraph.edges
        });
        if (syncRes.ok) {
            lastSync = syncRes.data;
        }
    }

    let vectorIndex = await buildVectorIndex(activeGraph, {
        preferOllama,
        ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
        model: options.embedModel ?? config.embedModel
    });

    // Serialize graph mutations (`supersedeDecision`, `ingestDirectory`) so concurrent requests never tear state.
    let mutationChain = Promise.resolve();
    function withMutationLock(fn) {
        const next = mutationChain.then(fn, fn);
        mutationChain = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    async function getState() {
        const graphSnap = activeGraph;
        const scenariosSnap = activeScenarios;
        const vecSnap = vectorIndex;

        const healthRes = await hydraClient.healthz();
        const hydraHealth = healthRes.ok
            ? healthRes.data
            : {
                  configured: hydraClient.isConfigured(),
                  healthy: false,
                  mode: 'embedded_graph_fallback',
                  graphId: config.hydraGraphId,
                  latencyMs: 0
              };

        const decisions = graphSnap.nodes
            .filter((n) => n.kind === 'decision' || n.kind === 'adr' || n.kind === 'invariant')
            .map((n) => ({
                id: n.id,
                kind: n.kind,
                title: n.title,
                path: n.path,
                validFrom: n.validFrom,
                retiredAt: n.retiredAt,
                isCurrent: n.isCurrent,
                supersededBy: n.supersededBy
            }));

        const payload = scrubSensitiveStrings({
            workspaceName: graphSnap.workspaceName,
            totalRepoTokens: graphSnap.totalRepoTokens,
            nodeCount: graphSnap.nodes.length,
            edgeCount: graphSnap.edges.length,
            embeddingBackend: vecSnap.embeddingBackend,
            hydraHealth,
            lastSync,
            scenarios: scenariosSnap.map((s) => ({
                id: s.id,
                category: s.category,
                title: s.title,
                query: s.query,
                asOf: s.asOf || null,
                tokenBudget: s.tokenBudget,
                explanation: s.explanation
            })),
            decisions,
            nodes: graphSnap.nodes.map((n) => ({
                id: n.id,
                kind: n.kind,
                title: n.title,
                path: n.path,
                tokens: n.tokens,
                isCurrent: n.isCurrent,
                retiredAt: n.retiredAt,
                supersededBy: n.supersededBy
            })),
            edges: graphSnap.edges
        });

        return okEnvelope(
            'hydrascope.state',
            `Loaded ${graphSnap.workspaceName} (${graphSnap.nodes.length} nodes, ${graphSnap.edges.length} edges).`,
            payload
        );
    }

    function checkAnswerable(query) {
        return scrubSensitiveStrings(runAnswerabilityCheck(activeGraph, query));
    }

    async function traverse({ query, asOf = null, tokenBudget = 900, maxHops = 3 } = {}) {
        const graphSnap = activeGraph;
        const res = await traverseStructuralContext(graphSnap, {
            query,
            asOf,
            tokenBudget,
            maxHops,
            hydraClient
        });
        return scrubSensitiveStrings(res);
    }

    async function compare({ query, asOf = null, tokenBudget = 900, topK = 4 } = {}) {
        const graphSnap = activeGraph;
        const vecSnap = vectorIndex;
        const res = await compareQueryHeadToHead({
            graph: graphSnap,
            vectorIndex: vecSnap,
            hydraClient,
            query,
            asOf,
            tokenBudget,
            topK
        });
        return scrubSensitiveStrings(res);
    }

    async function runBenchmark() {
        const graphSnap = activeGraph;
        const vecSnap = vectorIndex;
        const scenariosSnap = activeScenarios;
        const res = await runBenchmarkSuite({
            graph: graphSnap,
            vectorIndex: vecSnap,
            hydraClient,
            scenarios: scenariosSnap
        });
        return scrubSensitiveStrings(res);
    }

    async function runContinualEval() {
        const res = await runAgentContextContinualEval({
            hydraClient,
            preferOllama,
            ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
            model: options.embedModel ?? config.embedModel
        });
        return scrubSensitiveStrings(res);
    }

    async function runLoadTest({ totalRequests = 64, concurrency = 8 } = {}) {
        const res = await runHydraLoadBenchmark({
            hydraClient,
            totalRequests,
            concurrency
        });
        return scrubSensitiveStrings(res);
    }

    function supersedeDecision({
        oldId,
        newId,
        title,
        content,
        governsIds = [],
        effectiveAt
    } = {}) {
        return withMutationLock(async () => {
            const res = await supersedeDecisionInGraph(activeGraph, {
                oldId,
                newId,
                title,
                content,
                governsIds,
                effectiveAt,
                hydraClient
            });
            if (!res.ok) return scrubSensitiveStrings(res);

            vectorIndex = await buildVectorIndex(activeGraph, {
                preferOllama,
                ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
                model: options.embedModel ?? config.embedModel
            });
            baseRepoGraph = activeGraph;
            if (selfGraphAdapter) {
                const resolvedNewId = res.data?.newNode?.id || newId;
                const addedGoverns = (res.data?.addedEdges || []).filter((e) => e.type === 'GOVERNS' && e.to && e.to !== resolvedNewId);
                for (const edge of addedGoverns) {
                    await selfGraphAdapter.recordActiveRule({
                        targetLogicalId: edge.to,
                        decisionLogicalId: resolvedNewId,
                        title: res.data?.newNode?.title || title,
                        effectiveAt: res.data?.effectiveAt || effectiveAt || null
                    });
                }
            }
            return scrubSensitiveStrings(res);
        });
    }

    function ingestDirectory(targetDir, { allowExternalPaths = false, maxFiles } = {}) {
        return withMutationLock(async () => {
            if (maxFiles !== undefined) {
                const parsedMax = Number(maxFiles);
                if (
                    maxFiles === null ||
                    typeof maxFiles === 'boolean' ||
                    typeof maxFiles === 'object' ||
                    !Number.isInteger(parsedMax) ||
                    parsedMax < 1 ||
                    parsedMax > 4000
                ) {
                    return errorEnvelope(
                        'INVALID_MAX_FILES',
                        'maxFiles must be an integer between 1 and 4000.',
                        null,
                        'hydrascope.ingest_dir'
                    );
                }
            }
            const cleanTarget = String(targetDir || '').trim();
            if (!cleanTarget || cleanTarget === 'reset') {
                const nextGraph = compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS, {
                    workspaceName: 'fintech-core'
                });
                const nextScenarios = BENCHMARK_SCENARIOS.slice();
                if (hydraClient.isConfigured()) {
                    const syncRes = await hydraClient.syncGraphSnapshot({
                        nodes: nextGraph.nodes,
                        edges: nextGraph.edges
                    });
                    if (syncRes.ok) lastSync = syncRes.data;
                }
                const nextVectorIndex = await buildVectorIndex(nextGraph, {
                    preferOllama,
                    ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
                    model: options.embedModel ?? config.embedModel
                });
                activeGraph = nextGraph;
                baseRepoGraph = nextGraph;
                activeScenarios = nextScenarios;
                vectorIndex = nextVectorIndex;

                return okEnvelope('hydrascope.ingest_dir', 'Reset workspace to 18-artifact FinTech benchmark graph.', {
                    workspaceName: activeGraph.workspaceName,
                    nodeCount: activeGraph.nodes.length,
                    edgeCount: activeGraph.edges.length,
                    totalRepoTokens: activeGraph.totalRepoTokens
                });
            }

            const candidatePath = path.resolve(projectRoot, cleanTarget);
            if (
                !allowExternalPaths &&
                candidatePath !== projectRoot &&
                !candidatePath.startsWith(projectRoot + path.sep)
            ) {
                return errorEnvelope(
                    'PATH_OUTSIDE_WORKSPACE',
                    'HTTP directory compilation is restricted to paths within the project workspace (e.g. "." or "./src"). Use the local CLI (`hydrascope ingest <dir>`) for external paths.',
                    null,
                    'hydrascope.ingest_dir'
                );
            }

            let lstat;
            try {
                lstat = fs.lstatSync(candidatePath);
            } catch {
                return errorEnvelope(
                    'DIRECTORY_NOT_FOUND',
                    'Target directory does not exist or cannot be accessed.',
                    null,
                    'hydrascope.ingest_dir'
                );
            }

            if (!allowExternalPaths && lstat.isSymbolicLink()) {
                return errorEnvelope(
                    'PATH_OUTSIDE_WORKSPACE',
                    'Symbolic link directories outside workspace containment are rejected.',
                    null,
                    'hydrascope.ingest_dir'
                );
            }

            let realRoot;
            let realTarget;
            try {
                realRoot = fs.realpathSync(projectRoot);
                realTarget = fs.realpathSync(candidatePath);
            } catch {
                return errorEnvelope(
                    'DIRECTORY_NOT_FOUND',
                    'Target directory does not exist or cannot be accessed.',
                    null,
                    'hydrascope.ingest_dir'
                );
            }

            if (
                !allowExternalPaths &&
                realTarget !== realRoot &&
                !realTarget.startsWith(realRoot + path.sep)
            ) {
                return errorEnvelope(
                    'PATH_OUTSIDE_WORKSPACE',
                    'Directory resolves via symlink outside the project workspace.',
                    null,
                    'hydrascope.ingest_dir'
                );
            }

            const compiled = compileDirectoryToGraph(realTarget, {
                rejectSymlinkRoot: !allowExternalPaths,
                workspaceRoot: realRoot,
                ...(maxFiles !== undefined ? { maxFiles } : {})
            });
            if (!compiled.ok) {
                return scrubSensitiveStrings(compiled);
            }

            const nextGraph = compiled.data;
            const nextScenarios =
                nextGraph.workspaceName === 'fintech-core'
                    ? BENCHMARK_SCENARIOS.slice()
                    : buildDynamicScenariosForGraph(nextGraph);

            if (hydraClient.isConfigured()) {
                const syncRes = await hydraClient.syncGraphSnapshot({
                    nodes: nextGraph.nodes,
                    edges: nextGraph.edges
                });
                if (syncRes.ok) lastSync = syncRes.data;
            }
            const nextVectorIndex = await buildVectorIndex(nextGraph, {
                preferOllama,
                ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
                model: options.embedModel ?? config.embedModel
            });

            activeGraph = nextGraph;
            baseRepoGraph = nextGraph;
            activeScenarios = nextScenarios;
            vectorIndex = nextVectorIndex;

            return okEnvelope(
                'hydrascope.ingest_dir',
                `Compiled ${activeGraph.nodes.length} nodes and ${activeGraph.edges.length} structural edges into HydraDB.`,
                {
                    workspaceName: activeGraph.workspaceName,
                    nodeCount: activeGraph.nodes.length,
                    edgeCount: activeGraph.edges.length,
                    totalRepoTokens: activeGraph.totalRepoTokens
                }
            );
        });
    }

    let selfGraphAdapter = null;
    let selfGraphSyncedGraph = null;

    async function ensureSelfGraphAdapter() {
        if (!selfGraphAdapter) {
            const boltUri = options.selfGraphBoltUri ?? config.hydraBoltUri;
            selfGraphAdapter = await createHydraScopeSelfGraphAdapter({
                backend: options.selfGraphBackend || config.selfGraphBackend || (boltUri ? 'hydradb' : 'kuzu'),
                kuzuPath: options.selfGraphKuzuPath || config.selfGraphKuzuPath || null,
                boltUri: boltUri || null,
                boltToken: options.selfGraphBoltToken ?? config.hydraToken ?? null,
                namespace: options.hydraNamespace ?? config.hydraNamespace
            });
        }
        if (selfGraphSyncedGraph !== activeGraph) {
            await selfGraphAdapter.syncHydraScopeGraph(activeGraph);
            selfGraphSyncedGraph = activeGraph;
        }
        return selfGraphAdapter;
    }

    async function selfGraphStatus() {
        const adapter = await ensureSelfGraphAdapter();
        return adapter.getStatus();
    }

    async function selfGraphRetrieve({ query, asOf = null, knownAt = null, budgetTokens = 900, depth = 3, strategy = 'ppr' } = {}) {
        const adapter = await ensureSelfGraphAdapter();
        return adapter.retrievePpr({ query, asOf, knownAt, budgetTokens, depth, strategy });
    }

    async function selfGraphDiff({ since, until = null } = {}) {
        const adapter = await ensureSelfGraphAdapter();
        return adapter.diffWindow({ since, until });
    }

    async function closeSelfGraph() {
        const current = selfGraphAdapter;
        selfGraphAdapter = null;
        selfGraphSyncedGraph = null;
        if (current) {
            await current.close();
        }
    }

    function ingestBrickOntology(snapshot = {}, { mergeIntoActiveRepo = true, namespace } = {}) {
        return withMutationLock(async () => {
            const targetNamespace = namespace || runtimeNamespace;
            const compiled = compileExchangeSnapshotToHydraGraph(snapshot, {
                workspaceName: activeGraph?.workspaceName || 'brick-exchange-ontology',
                namespace: targetNamespace
            });
            if (!compiled.ok) return scrubSensitiveStrings(compiled);

            let nextGraph = compiled.data;
            if (mergeIntoActiveRepo && baseRepoGraph) {
                const merged = mergeOntologyIntoRepoGraph(baseRepoGraph, compiled.data, {
                    namespace: targetNamespace
                });
                if (!merged.ok) return scrubSensitiveStrings(merged);
                nextGraph = merged.data;
            }

            if (hydraClient.isConfigured()) {
                const syncRes = await hydraClient.syncGraphSnapshot({
                    nodes: nextGraph.nodes,
                    edges: nextGraph.edges,
                    namespace: targetNamespace
                });
                if (syncRes.ok) lastSync = syncRes.data;
            }

            vectorIndex = await buildVectorIndex(nextGraph, {
                preferOllama,
                ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
                model: options.embedModel ?? config.embedModel
            });
            activeGraph = nextGraph;

            return scrubSensitiveStrings(
                okEnvelope(
                    'hydrascope.brick_ontology.ingest',
                    `Ingested brick ontology into ${activeGraph.workspaceName} (${activeGraph.nodes.length} nodes, ${activeGraph.edges.length} edges).`,
                    {
                        workspaceName: activeGraph.workspaceName,
                        namespace: activeGraph.namespace || targetNamespace,
                        nodeCount: activeGraph.nodes.length,
                        edgeCount: activeGraph.edges.length,
                        lastSync
                    }
                )
            );
        });
    }

    async function queryBrickOntology({
        snapshot = null,
        mergeIntoActiveRepo = true,
        query = '',
        targetStack = null,
        targetChannel = null,
        requiredPorts = [],
        asOf = null,
        maxHops = 2,
        namespace
    } = {}) {
        const targetNamespace =
            namespace || (!snapshot && activeGraph?.namespace ? activeGraph.namespace : runtimeNamespace);
        const res = await syncAndQueryBrickOntology({
            snapshot: snapshot || activeGraph,
            baseRepoGraph: mergeIntoActiveRepo ? baseRepoGraph : null,
            query,
            targetStack,
            targetChannel,
            requiredPorts,
            asOf,
            maxHops,
            hydraClient,
            namespace: targetNamespace,
            syncToHydra: false
        });
        return scrubSensitiveStrings(res);
    }

    async function syncMetricGraph(input = {}, { verifyMetricKeys = [] } = {}) {
        return withMutationLock(async () => {
            const targetNamespace = input.namespace || 'portfolio-telemetry';
            const compiled = compileMetricPropagationGraph({
                ...input,
                namespace: targetNamespace
            });
            if (!compiled.ok) return scrubSensitiveStrings(compiled);

            const scopedClient =
                targetNamespace === runtimeNamespace
                    ? hydraClient
                    : createHydraOpenCypherClient({
                          baseUrl: options.hydraUrl ?? config.hydraUrl,
                          token: options.hydraToken ?? config.hydraToken,
                          graphId: options.hydraGraphId ?? config.hydraGraphId,
                          cellId: options.hydraCellId ?? config.hydraCellId,
                          namespace: targetNamespace,
                          allowPrivateLan: options.hydraAllowLan ?? config.hydraAllowLan,
                          allowTailscale: options.hydraAllowTailscale ?? config.hydraAllowTailscale,
                          timeoutMs: options.timeoutMs ?? 2500
                      });

            const syncRes = await syncMetricGraphToHydra(compiled.data, scopedClient, {
                verifyMetricKeys:
                    verifyMetricKeys.length > 0 ? verifyMetricKeys : compiled.data.changedMetricKeys
            });
            const impact = traverseImpactedSurfaceSlots(
                compiled.data,
                verifyMetricKeys.length > 0 ? verifyMetricKeys : compiled.data.changedMetricKeys
            );

            return scrubSensitiveStrings(
                okEnvelope(
                    'hydrascope.metric_graph.sync',
                    `Compiled & synced metric graph (${compiled.data.nodes.length} nodes, ${compiled.data.edges.length} edges, ${impact.impactedSlots.length} impacted slots)`,
                    {
                        compiled: compiled.data,
                        impact,
                        hydraSync: syncRes.ok ? syncRes.data : syncRes
                    }
                )
            );
        });
    }

    return Object.freeze({
        getGraph: () => scrubSensitiveStrings(activeGraph),
        getState,
        checkAnswerable,
        traverse,
        compare,
        runBenchmark,
        runContinualEval,
        runLoadTest,
        supersedeDecision,
        ingestDirectory,
        ingestBrickOntology,
        queryBrickOntology,
        syncMetricGraph,
        selfGraphStatus,
        selfGraphRetrieve,
        selfGraphDiff,
        closeSelfGraph
    });
}
