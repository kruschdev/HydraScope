import { compileHtmlSurfaceGraph, verifyHtmlSurfaceParity, traceTsChangeToHtml } from './engines/html-surface-graph.js';
import fs from 'node:fs';
import path from 'node:path';
import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import { config } from './config.js';
import { createHydraOpenCypherClient } from './connectors/hydradb-client.js';
import { createHydraScopeSelfGraphAdapter } from './connectors/selfgraph-store.js';
import { FINTECH_BENCHMARK_CORPUS, BENCHMARK_SCENARIOS } from './corpus/fintech-fixture.js';
import { compileArtifactsToGraph } from './engines/repo-compiler.js';
import {
    createWorkspaceSnapshot,
    applyFileDeltas,
    diffGraphs
} from './engines/delta-compiler.js';
import { createWorkspaceWatcher } from './engines/workspace-watcher.js';
import {
    checkAnswerable as runAnswerabilityCheck,
    traverseStructuralContext,
    supersedeDecisionInGraph
} from './engines/structural-retriever.js';
import {
    buildVectorIndex,
    updateVectorIndexDelta,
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
    let workspaceSnapshot = null;
    let workspaceWatcher = null;
    let watcherGeneration = 0;
    let lastDelta = null;
    let lastBrickOntologySnapshot = null;
    let lastBrickOntologyNamespace = null;
    let lastBrickOntologyMergeIntoRepo = true;
    let customDecisionMutations = [];

    function getWatchStatus() {
        if (!workspaceWatcher) {
            return {
                active: false,
                degraded: false,
                targetDirName: null,
                debounceMs: 250,
                pendingCount: 0,
                eventsProcessed: 0,
                lastFlushAt: null,
                lastError: lastDelta?.syncError || null
            };
        }
        return scrubSensitiveStrings({
            ...workspaceWatcher.getStatus(),
            ...(lastDelta?.syncError ? { syncError: lastDelta.syncError } : {})
        });
    }

    /**
     * Cancel the current watcher immediately (non-blocking, safe inside `withMutationLock`).
     * Returns the detached watcher handle so callers can await `handle.stop()` AFTER releasing the lock,
     * eliminating any re-entrant deadlock with an in-flight `onDelta` -> `withMutationLock` callback.
     */
    function detachWatchingSync() {
        watcherGeneration += 1;
        const current = workspaceWatcher;
        workspaceWatcher = null;
        if (current) {
            current.cancel();
        }
        return current;
    }

    function resolveContainedDirectory(cleanTarget, allowExternalPaths) {
        const candidatePath = path.resolve(projectRoot, cleanTarget);
        if (
            !allowExternalPaths &&
            candidatePath !== projectRoot &&
            !candidatePath.startsWith(projectRoot + path.sep)
        ) {
            return {
                ok: false,
                error: errorEnvelope(
                    'PATH_OUTSIDE_WORKSPACE',
                    'HTTP directory compilation is restricted to paths within the project workspace (e.g. "." or "./src"). Use the local CLI (`hydrascope ingest <dir>`) for external paths.',
                    null,
                    'hydrascope.ingest_dir'
                )
            };
        }

        let lstat;
        try {
            lstat = fs.lstatSync(candidatePath);
        } catch {
            return {
                ok: false,
                error: errorEnvelope(
                    'DIRECTORY_NOT_FOUND',
                    'Target directory does not exist or cannot be accessed.',
                    null,
                    'hydrascope.ingest_dir'
                )
            };
        }

        if (!allowExternalPaths && lstat.isSymbolicLink()) {
            return {
                ok: false,
                error: errorEnvelope(
                    'PATH_OUTSIDE_WORKSPACE',
                    'Symbolic link directories outside workspace containment are rejected.',
                    null,
                    'hydrascope.ingest_dir'
                )
            };
        }

        let realRoot;
        let realTarget;
        try {
            realRoot = fs.realpathSync(projectRoot);
            realTarget = fs.realpathSync(candidatePath);
        } catch {
            return {
                ok: false,
                error: errorEnvelope(
                    'DIRECTORY_NOT_FOUND',
                    'Target directory does not exist or cannot be accessed.',
                    null,
                    'hydrascope.ingest_dir'
                )
            };
        }

        if (
            !allowExternalPaths &&
            realTarget !== realRoot &&
            !realTarget.startsWith(realRoot + path.sep)
        ) {
            return {
                ok: false,
                error: errorEnvelope(
                    'PATH_OUTSIDE_WORKSPACE',
                    'Directory resolves via symlink outside the project workspace.',
                    null,
                    'hydrascope.ingest_dir'
                )
            };
        }

        return { ok: true, realRoot, realTarget };
    }

    async function applyPostRepoOverlays(repoGraph) {
        let nextGraph = structuredClone(repoGraph);
        if (lastBrickOntologySnapshot && lastBrickOntologyMergeIntoRepo) {
            const targetNs = lastBrickOntologyNamespace || runtimeNamespace;
            const compiledOnt = compileExchangeSnapshotToHydraGraph(lastBrickOntologySnapshot, {
                workspaceName: nextGraph?.workspaceName || 'brick-exchange-ontology',
                namespace: targetNs
            });
            if (compiledOnt.ok) {
                const merged = mergeOntologyIntoRepoGraph(nextGraph, compiledOnt.data, {
                    namespace: targetNs
                });
                if (merged.ok) {
                    nextGraph = merged.data;
                }
            }
        }
        for (const mut of customDecisionMutations) {
            const res = await supersedeDecisionInGraph(nextGraph, {
                ...mut,
                hydraClient: null
            });
            if (!res.ok) {
                // Skip gracefully if the target node was removed by a subsequent file deletion.
                continue;
            }
        }
        return nextGraph;
    }

    function trackedHtmlInput(rel, directory = false) {
        const norm = s => (typeof s === 'string' ? s.replace(/\\/g, '/') : '');
        const id = 'file:' + norm(rel);
        return baseRepoGraph.edges.some(e => (e.type === 'FEEDS_EXPORT' || e.type === 'BUNDLES_INTO') &&
            (directory ? norm(e.from).startsWith(id + '/') : norm(e.from) === id));
    }

    function startWatcherForTarget(realTarget, debounceMs = 250) {
        const myGen = ++watcherGeneration;
        workspaceWatcher = createWorkspaceWatcher({
            targetDir: realTarget,
            trackedHtmlInput,
            debounceMs,
            onDelta: async ({ changedPaths, deletedPaths }) => {
                if (myGen !== watcherGeneration) return;
                await applyWorkspaceDelta({ changedPaths, deletedPaths, expectedGeneration: myGen });
            }
        });
        return workspaceWatcher.start();
    }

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
            lastDelta,
            watcher: getWatchStatus(),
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

            customDecisionMutations.push({
                oldId,
                newId: res.data?.newNode?.id || newId,
                title: res.data?.newNode?.title || title,
                content,
                governsIds: Array.isArray(governsIds) ? [...governsIds] : [],
                effectiveAt: res.data?.effectiveAt || effectiveAt
            });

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

    async function executeDeltaLocked({ changedPaths = [], deletedPaths = [], expectedGeneration } = {}) {
        if (expectedGeneration !== undefined && expectedGeneration !== watcherGeneration) {
            return okEnvelope('hydrascope.delta_compile', 'Skipped stale watcher delta after stop/restart.', {
                mode: 'noop',
                workspaceName: activeGraph.workspaceName,
                nodeCount: activeGraph.nodes.length,
                edgeCount: activeGraph.edges.length,
                totalRepoTokens: activeGraph.totalRepoTokens,
                changedFiles: [],
                deletedFiles: [],
                rejectedPaths: [],
                diff: {
                    addedNodes: 0,
                    updatedNodes: 0,
                    removedNodeIds: [],
                    addedEdges: 0,
                    removedEdges: 0,
                    hasChanges: false
                }
            });
        }
        if (!workspaceSnapshot) {
            return errorEnvelope(
                'NO_ACTIVE_SNAPSHOT',
                'No workspace snapshot is active. Call ingestDirectory first before applying deltas.',
                null,
                'hydrascope.delta_compile'
            );
        }

        const prevActiveGraph = activeGraph;
        const deltaRes = applyFileDeltas(workspaceSnapshot, {
            changedPaths,
            deletedPaths
        });
        if (!deltaRes.ok) {
            return scrubSensitiveStrings(deltaRes);
        }

        const { fallbackReason, changedFiles, deletedFiles, rejectedPaths } = deltaRes.data;
        const signals = [...new Set([
            ...(Array.isArray(changedPaths) ? changedPaths : []),
            ...(Array.isArray(deletedPaths) ? deletedPaths : []),
            ...(Array.isArray(changedFiles) ? changedFiles : []),
            ...(Array.isArray(deletedFiles) ? deletedFiles : []),
        ])].filter(p => typeof p === 'string' &&
            !p.split(/[\\/]/).includes('..') && !p.startsWith('/') && (/\.html(?:\.hydrascope-manifest\.json)?$/i.test(p) ||
                trackedHtmlInput(p)));
        const mode = deltaRes.data.mode === 'noop' && signals.length ? 'delta' : deltaRes.data.mode;
        if (mode === 'noop') {
            lastDelta = {
                mode: 'noop',
                changedFiles: [],
                deletedFiles: [],
                addedNodeCount: 0,
                updatedNodeCount: 0,
                removedNodeCount: 0,
                rejectedCount: rejectedPaths.length,
                at: new Date().toISOString()
            };
            return scrubSensitiveStrings(
                okEnvelope('hydrascope.delta_compile', 'No content changes detected.', {
                    mode: 'noop',
                    ...(activeGraph.htmlDiscoveryErrors ? { htmlDiscoveryErrors: activeGraph.htmlDiscoveryErrors } : {}),
                    workspaceName: activeGraph.workspaceName,
                    nodeCount: activeGraph.nodes.length,
                    edgeCount: activeGraph.edges.length,
                    totalRepoTokens: activeGraph.totalRepoTokens,
                    changedFiles: [],
                    deletedFiles: [],
                    rejectedPaths,
                    diff: {
                        addedNodes: 0,
                        updatedNodes: 0,
                        removedNodeIds: [],
                        addedEdges: 0,
                        removedEdges: 0,
                        hasChanges: false
                    }
                })
            );
        }

        if (!deltaRes.data.graph) {
            return errorEnvelope('DELTA_NO_GRAPH', 'Delta compiler response omitted updated graph.', null, 'hydrascope.delta_compile');
        }
        const nextBaseGraph = autoHtml(deltaRes.data.graph, workspaceSnapshot.resolvedRoot, baseRepoGraph.manualHtmlPaths);
        const nextActiveGraph = await applyPostRepoOverlays(nextBaseGraph);
        const activeDiff = diffGraphs(prevActiveGraph, nextActiveGraph);

        let syncError = null;
        if (hydraClient.isConfigured() && activeDiff.hasChanges) {
            const prevNodeById = new Map(prevActiveGraph.nodes.map((n) => [n.id, n]));
            const removeNodes = activeDiff.removedNodeIds
                .map((id) => prevNodeById.get(id))
                .filter(Boolean);
            const syncRes = await hydraClient.syncGraphDelta({
                upsertNodes: [...activeDiff.addedNodes, ...activeDiff.updatedNodes],
                upsertEdges: activeDiff.addedEdges,
                removeNodeIds: activeDiff.removedNodeIds,
                removeNodes,
                namespace: lastBrickOntologyNamespace || runtimeNamespace
            });
            if (syncRes.ok) {
                lastSync = syncRes.data;
                if (syncRes.data?.liveSynced === false && syncRes.data?.fallbackReason) {
                    syncError = String(syncRes.data.fallbackReason);
                }
            } else {
                syncError = String(syncRes.error?.message || 'HydraDB delta sync failed');
                lastSync = {
                    liveSynced: false,
                    mode: 'sync_failed',
                    error: syncError
                };
            }
        }

        const nextVectorIndex = await updateVectorIndexDelta(vectorIndex, nextActiveGraph, {
            addedNodes: activeDiff.addedNodes,
            updatedNodes: activeDiff.updatedNodes,
            removedNodeIds: activeDiff.removedNodeIds,
            preferOllama,
            ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
            model: options.embedModel ?? config.embedModel
        });

        baseRepoGraph = nextBaseGraph;
        activeGraph = nextActiveGraph;
        activeScenarios =
            nextActiveGraph.workspaceName === 'fintech-core'
                ? BENCHMARK_SCENARIOS.slice()
                : buildDynamicScenariosForGraph(nextActiveGraph);
        vectorIndex = nextVectorIndex;

        lastDelta = {
            mode,
            ...(fallbackReason ? { fallbackReason } : {}),
            ...(syncError ? { syncError } : {}),
            changedFiles,
            deletedFiles,
            addedNodeCount: activeDiff.addedNodes.length,
            updatedNodeCount: activeDiff.updatedNodes.length,
            removedNodeCount: activeDiff.removedNodeIds.length,
            rejectedCount: rejectedPaths.length,
            at: new Date().toISOString()
        };

        return scrubSensitiveStrings(
            okEnvelope(
                'hydrascope.delta_compile',
                `Applied ${mode} update (${changedFiles.length} changed, ${deletedFiles.length} deleted; +${activeDiff.addedNodes.length}/~${activeDiff.updatedNodes.length}/-${activeDiff.removedNodeIds.length} nodes).`,
                {
                    mode,
                    ...(fallbackReason ? { fallbackReason } : {}),
                    ...(syncError ? { syncError } : {}),
                    ...(activeGraph.htmlDiscoveryErrors ? { htmlDiscoveryErrors: activeGraph.htmlDiscoveryErrors } : {}),
                    workspaceName: activeGraph.workspaceName,
                    nodeCount: activeGraph.nodes.length,
                    edgeCount: activeGraph.edges.length,
                    totalRepoTokens: activeGraph.totalRepoTokens,
                    changedFiles,
                    deletedFiles,
                    rejectedPaths,
                    diff: {
                        addedNodes: activeDiff.addedNodes.length,
                        updatedNodes: activeDiff.updatedNodes.length,
                        removedNodeIds: activeDiff.removedNodeIds,
                        addedEdges: activeDiff.addedEdges.length,
                        removedEdges: activeDiff.removedEdges.length,
                        hasChanges: activeDiff.hasChanges
                    },
                    lastSync
                }
            )
        );
    }

    function applyWorkspaceDelta({ changedPaths = [], deletedPaths = [], expectedGeneration } = {}) {
        return withMutationLock(() => executeDeltaLocked({ changedPaths, deletedPaths, expectedGeneration }));
    }

    async function startWatching(
        targetDir,
        { allowExternalPaths = false, debounceMs = 250, maxFiles } = {}
    ) {
        const detached = detachWatchingSync();
        if (detached) {
            await detached.stop();
        }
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
            if (!cleanTarget) {
                return errorEnvelope(
                    'INVALID_TARGET_DIR',
                    'A non-empty target directory path is required to start watching.',
                    null,
                    'hydrascope.watch'
                );
            }
            const resolved = resolveContainedDirectory(cleanTarget, allowExternalPaths);
            if (!resolved.ok) return resolved.error;

            detachWatchingSync();

            if (!workspaceSnapshot || workspaceSnapshot.resolvedRoot !== resolved.realTarget) {
                const snapRes = createWorkspaceSnapshot(resolved.realTarget, {
                    rejectSymlinkRoot: !allowExternalPaths,
                    workspaceRoot: resolved.realRoot,
                    ...(maxFiles !== undefined ? { maxFiles } : {})
                });
                if (!snapRes.ok) {
                    return scrubSensitiveStrings(snapRes);
                }
                workspaceSnapshot = snapRes.data.snapshot;
                customDecisionMutations = [];
                const nextGraph = autoHtml(snapRes.data.graph, resolved.realTarget);
                if (hydraClient.isConfigured()) {
                    const syncRes = await hydraClient.syncGraphSnapshot({
                        nodes: nextGraph.nodes,
                        edges: nextGraph.edges
                    });
                    if (syncRes.ok) lastSync = syncRes.data;
                }
                vectorIndex = await buildVectorIndex(nextGraph, {
                    preferOllama,
                    ollamaHost: options.ollamaEmbedHost ?? config.ollamaEmbedHost,
                    model: options.embedModel ?? config.embedModel
                });
                baseRepoGraph = nextGraph;
                activeGraph = nextGraph;
                activeScenarios =
                    nextGraph.workspaceName === 'fintech-core'
                        ? BENCHMARK_SCENARIOS.slice()
                        : buildDynamicScenariosForGraph(nextGraph);
            }

            const status = startWatcherForTarget(resolved.realTarget, debounceMs);
            return scrubSensitiveStrings(
                okEnvelope(
                    'hydrascope.watch',
                    `Watching ${status.targetDirName} (debounce ${status.debounceMs}ms).`,
                    { watcher: status }
                )
            );
        });
    }

    async function stopWatching() {
        const detached = detachWatchingSync();
        if (detached) {
            await detached.stop();
        }
        return scrubSensitiveStrings(
            okEnvelope('hydrascope.watch', 'Workspace watcher stopped.', { watcher: getWatchStatus() })
        );
    }

    function withHtml(graph, root, options = {}) {
        const { retainedPaths = [], htmlPaths = [], manifestPaths = [] } = options;
        const surface = compileHtmlSurfaceGraph({ workspaceRoot: root, autoDiscover: true, ...options });
        const MANIFEST_SUFFIX = '.hydrascope-manifest.json';
        const normRel = (p) => (typeof p === 'string' ? p.replace(/\\/g, '/') : '');
        const manual = new Set([
            ...retainedPaths.map(normRel).filter(Boolean),
            ...htmlPaths.map(normRel).filter(Boolean),
            ...manifestPaths
                .map(normRel)
                .filter((p) => p.endsWith(MANIFEST_SUFFIX) && path.posix.basename(p) !== MANIFEST_SUFFIX)
                .map((p) => p.slice(0, -MANIFEST_SUFFIX.length))
        ]);
        const manualHtmlPaths = [...manual];
        const diagnostics = { manualHtmlPaths, htmlDiscoveryErrors: surface.discoveryErrors.length };
        if (!surface.nodes.length) return { ...graph, ...diagnostics };
        const ids = new Set(graph.nodes.map(n => n.id));
        const extra = surface.nodes.filter(n => !ids.has(n.id));
        // Both the embedded retriever and the HydraDB client walk IMPACTS.
        // Keep typed provenance and project the same reachability onto that relation.
        const impacts = surface.edges.flatMap(({ from, to, type }) => {
            if (type === 'EMBEDS_IFRAME') return [{ from: to, to: from, type: 'IMPACTS', reason: type }];
            return ['BUNDLES_INTO', 'FEEDS_EXPORT'].includes(type)
                ? [{ from, to, type: 'IMPACTS', reason: type }] : [];
        });
        return { ...graph, ...diagnostics, nodes: graph.nodes.concat(extra), edges: graph.edges.concat(surface.edges, impacts),
            totalRepoTokens: (graph.totalRepoTokens || 0) + extra.reduce((sum, n) => sum + n.tokens, 0) };
    }

    function autoHtml(graph, root, retainedPaths = []) {
        try { return withHtml(graph, root, { retainedPaths }); }
        catch { return { ...graph, manualHtmlPaths: retainedPaths, htmlDiscoveryErrors: 1, htmlDiscoveryError: 'Invalid or inaccessible HTML provenance' }; }
    }

    function htmlOperation(action, opts = {}) {
        return withMutationLock(async () => {
            const root = workspaceSnapshot?.resolvedRoot || projectRoot;
            const { htmlPaths = [], manifestPaths = [], changedRelPaths = [], strict = false } = opts;
            try {
                if (![htmlPaths, manifestPaths, changedRelPaths].every(a => Array.isArray(a) &&
                    a.length <= 500 && a.every(x => typeof x === 'string')) || typeof strict !== 'boolean') {
                    throw new Error('Invalid HTML options');
                }
                const params = {
                    workspaceRoot: root,
                    htmlPaths,
                    manifestPaths,
                    retainedPaths: baseRepoGraph.manualHtmlPaths,
                    autoDiscover: action === 'verify' && !htmlPaths.length && !manifestPaths.length
                };
                if (action === 'ingest') {
                    if (!workspaceSnapshot) return errorEnvelope('NO_ACTIVE_SNAPSHOT', 'Ingest a workspace first');
                    const graph = withHtml(workspaceSnapshot.graph, root, { htmlPaths, manifestPaths, retainedPaths: baseRepoGraph.manualHtmlPaths });
                    const next = await applyPostRepoOverlays(graph);
                    const index = await buildVectorIndex(next, { preferOllama: false });
                    if (hydraClient.isConfigured()) {
                        const synced = await hydraClient.syncGraphSnapshot({ nodes: next.nodes, edges: next.edges });
                        if (synced.ok) lastSync = synced.data;
                    }
                    baseRepoGraph = graph;
                    activeGraph = next;
                    vectorIndex = index;
                    activeScenarios = buildDynamicScenariosForGraph(next);
                    return okEnvelope('hydrascope.ingest_html', 'Indexed HTML surfaces',
                        { nodeCount: next.nodes.length, edgeCount: next.edges.length });
                }
                const graph = compileHtmlSurfaceGraph(params);
                return action === 'trace' ? traceTsChangeToHtml(graph, changedRelPaths)
                    : verifyHtmlSurfaceParity(graph, { strict });
            } catch {
                return errorEnvelope('INVALID_HTML_SURFACE', 'Invalid or inaccessible workspace provenance', null, 'hydrascope.html');
            }
        });
    }

    async function ingestDirectory(
        targetDir,
        { allowExternalPaths = false, maxFiles, watch = false, debounceMs = 250, changedPaths, deletedPaths } = {}
    ) {
        const cleanTargetOuter = String(targetDir || '').trim();
        const isDeltaAttempt =
            (Array.isArray(changedPaths) && changedPaths.length > 0) ||
            (Array.isArray(deletedPaths) && deletedPaths.length > 0);
        if (!cleanTargetOuter || cleanTargetOuter === 'reset' || !isDeltaAttempt) {
            const detachedOuter = detachWatchingSync();
            if (detachedOuter) {
                await detachedOuter.stop();
            }
        }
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
                detachWatchingSync();
                workspaceSnapshot = null;
                lastDelta = null;
                lastBrickOntologySnapshot = null;
                lastBrickOntologyNamespace = null;
                customDecisionMutations = [];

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
                    ...(activeGraph.htmlDiscoveryErrors ? { htmlDiscoveryErrors: activeGraph.htmlDiscoveryErrors } : {}),
                    workspaceName: activeGraph.workspaceName,
                    nodeCount: activeGraph.nodes.length,
                    edgeCount: activeGraph.edges.length,
                    totalRepoTokens: activeGraph.totalRepoTokens,
                    watcher: getWatchStatus()
                });
            }

            const resolved = resolveContainedDirectory(cleanTarget, allowExternalPaths);
            if (!resolved.ok) return resolved.error;
            const { realRoot, realTarget } = resolved;

            const hasDeltaArgs =
                (Array.isArray(changedPaths) && changedPaths.length > 0) ||
                (Array.isArray(deletedPaths) && deletedPaths.length > 0);
            if (hasDeltaArgs && workspaceSnapshot && workspaceSnapshot.resolvedRoot === realTarget) {
                const deltaRes = await executeDeltaLocked({
                    changedPaths: Array.isArray(changedPaths) ? changedPaths : [],
                    deletedPaths: Array.isArray(deletedPaths) ? deletedPaths : []
                });
                if (watch && !getWatchStatus().active) {
                    startWatcherForTarget(realTarget, debounceMs);
                }
                if (deltaRes.ok) {
                    return scrubSensitiveStrings(
                        okEnvelope(
                            'hydrascope.ingest_dir',
                            deltaRes.summary,
                            {
                                ...deltaRes.data,
                                watcher: getWatchStatus()
                            }
                        )
                    );
                }
                return deltaRes;
            }

            detachWatchingSync();
            customDecisionMutations = [];
            lastDelta = null;

            const snapRes = createWorkspaceSnapshot(realTarget, {
                rejectSymlinkRoot: !allowExternalPaths,
                workspaceRoot: realRoot,
                ...(maxFiles !== undefined ? { maxFiles } : {})
            });
            if (!snapRes.ok) {
                return scrubSensitiveStrings(snapRes);
            }

            const prevManualHtmlPaths =
                workspaceSnapshot?.resolvedRoot === realTarget && Array.isArray(baseRepoGraph.manualHtmlPaths)
                    ? baseRepoGraph.manualHtmlPaths
                    : [];
            workspaceSnapshot = snapRes.data.snapshot;
            const nextGraph = autoHtml(snapRes.data.graph, realTarget, prevManualHtmlPaths);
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

            if (watch) {
                startWatcherForTarget(realTarget, debounceMs);
            }

            return okEnvelope(
                'hydrascope.ingest_dir',
                `Compiled ${activeGraph.nodes.length} nodes and ${activeGraph.edges.length} structural edges into HydraDB.`,
                {
                    ...(activeGraph.htmlDiscoveryErrors ? { htmlDiscoveryErrors: activeGraph.htmlDiscoveryErrors } : {}),
                    workspaceName: activeGraph.workspaceName,
                    nodeCount: activeGraph.nodes.length,
                    edgeCount: activeGraph.edges.length,
                    totalRepoTokens: activeGraph.totalRepoTokens,
                    watcher: getWatchStatus()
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
            lastBrickOntologySnapshot = structuredClone(snapshot);
            lastBrickOntologyNamespace = targetNamespace;
            lastBrickOntologyMergeIntoRepo = Boolean(mergeIntoActiveRepo);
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
        ingestHtmlSurface: opts => htmlOperation('ingest', opts),
        verifyHtmlSurface: opts => htmlOperation('verify', opts),
        traceHtmlImpact: opts => htmlOperation('trace', opts),
        applyWorkspaceDelta,
        startWatching,
        stopWatching,
        getWatchStatus,
        ingestBrickOntology,
        queryBrickOntology,
        syncMetricGraph,
        selfGraphStatus,
        selfGraphRetrieve,
        selfGraphDiff,
        closeSelfGraph
    });
}
