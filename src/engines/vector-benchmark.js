/**
 * @module engines/vector-benchmark
 * @description Honest dense vector store baseline (`snowflake-arctic-embed2` 1024d via
 * `@krusch/toolkit/embeddings` with deterministic 256d feature-hashed n-gram cosine fallback),
 * head-to-head query comparator, and 3-arm benchmark evaluator (`INV-HS-01..05`).
 */

import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import {
    embedBatch,
    cosineSimilarity,
    generateDeterministicVector,
    l2Normalize,
} from '@krusch/toolkit/embeddings';
import {
    isNodeActiveAt,
    traverseStructuralContext,
    estimateStructuralTokens,
} from './structural-retriever.js';

const OLLAMA_BACKEND_ID = 'ollama-snowflake-arctic-embed2-1024d';
const FALLBACK_BACKEND_ID = 'hashed-ngram-cosine-256d';
const FALLBACK_DIMS = 256;
const UTF8_ENCODER = new TextEncoder();

function truncateUtf8ByBytes(text, maxBytes) {
    if (!text || maxBytes <= 0) return '';
    const str = String(text);
    if (UTF8_ENCODER.encode(str).byteLength <= maxBytes) return str;
    let low = 0;
    let high = str.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (UTF8_ENCODER.encode(str.slice(0, mid)).byteLength <= maxBytes) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    if (low > 0 && low < str.length) {
        const prev = str.charCodeAt(low - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) {
            low -= 1;
        }
    }
    return str.slice(0, low);
}

const LEXICAL_STOP_WORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'by', 'can', 'do', 'does',
    'for', 'from', 'had', 'has', 'have', 'how', 'if', 'in', 'into', 'is', 'it',
    'its', 'of', 'on', 'or', 'our', 'should', 'so', 'that', 'the', 'their', 'then',
    'this', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
    'why', 'will', 'with', 'without', 'would',
]);

/**
 * Private runtime config map so serialized `vectorIndex` payloads never leak private LAN/Tailscale IPs (`INV-HS-02`).
 */
const VECTOR_INDEX_RUNTIME = new WeakMap();

/**
 * Deterministic 32-bit FNV-1a hash for fast signed feature projection.
 *
 * @param {string} feature
 * @param {number} seed
 * @returns {number}
 */
function fnv1a32(feature, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    for (let i = 0; i < feature.length; i++) {
        h ^= feature.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
}

/**
 * Build a genuine 256d L2-normalized bag-of-words + word-bigram + 3/4-char n-gram
 * signed feature-hashed vector so offline cosine similarity reflects real lexical overlap.
 *
 * @param {string} text
 * @param {number} [dims=256]
 * @returns {number[]}
 */
export function buildLexicalDenseVector(text, dims = FALLBACK_DIMS) {
    const targetDims = Number.isInteger(dims) && dims > 0 ? dims : FALLBACK_DIMS;
    const raw = String(text ?? '').trim();
    if (!raw) {
        return generateDeterministicVector('', targetDims);
    }

    const expanded = raw
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase();

    const words = (expanded.match(/[a-z0-9]{2,}/g) || []).filter((w) => !LEXICAL_STOP_WORDS.has(w));
    if (words.length === 0) {
        return generateDeterministicVector(raw, targetDims);
    }

    const vec = Array.from({ length: targetDims }, () => 0);
    const project = (feat, weight) => {
        const h1 = fnv1a32(feat, 0x811c9dc5);
        const h2 = fnv1a32(feat, 0x9e3779b9);
        const idx1 = h1 % targetDims;
        const sign1 = (h1 & 0x10000) === 0 ? 1 : -1;
        const idx2 = h2 % targetDims;
        const sign2 = (h2 & 0x20000) === 0 ? 1 : -1;
        vec[idx1] += sign1 * weight;
        vec[idx2] += sign2 * (weight * 0.5);
    };

    const tf = new Map();
    for (const w of words) {
        tf.set(w, (tf.get(w) || 0) + 1);
    }
    for (const [w, count] of tf.entries()) {
        const sublinearWeight = 1.45 * (1 + Math.log(count));
        project(`w:${w}`, sublinearWeight);
        if (w.length >= 4) {
            for (let i = 0; i <= w.length - 4; i++) {
                project(`g4:${w.slice(i, i + 4)}`, 0.32);
            }
        }
        if (w.length >= 3) {
            for (let i = 0; i <= w.length - 3; i++) {
                project(`g3:${w.slice(i, i + 3)}`, 0.22);
            }
        }
    }
    for (let i = 0; i + 1 < words.length; i++) {
        project(`bg:${words[i]}_${words[i + 1]}`, 1.05);
    }

    return l2Normalize(vec);
}

/**
 * Format a graph node as a flat RAG chunk string (blind to graph edges and `:SUPERSEDES` metadata,
 * mirroring how standard vector stores index repository files and markdown documents).
 *
 * @param {object} node
 * @returns {string}
 */
export function formatNodeChunkText(node) {
    const parts = [];
    if (node.title) parts.push(String(node.title));
    if (node.path) parts.push(`File: ${node.path}`);
    if (Array.isArray(node.symbols) && node.symbols.length > 0) {
        parts.push(`Symbols: ${node.symbols.join(', ')}`);
    }
    if (node.content) parts.push(String(node.content));
    return parts.join('\n');
}

/**
 * Validate that a batch of vectors matches `expectedCount` and contains finite non-zero coordinates.
 */
function isValidDenseBatch(vectors, expectedCount) {
    if (!Array.isArray(vectors) || vectors.length !== expectedCount || expectedCount === 0) {
        return false;
    }
    const dim = Array.isArray(vectors[0]) ? vectors[0].length : 0;
    if (dim === 0) return false;
    return vectors.every(
        (vec) =>
            Array.isArray(vec) &&
            vec.length === dim &&
            vec.some((val) => typeof val === 'number' && Number.isFinite(val) && Math.abs(val) > 1e-9)
    );
}

/**
 * Build a dense vector index over ALL `graph.nodes` (`INV-HS-04`).
 * Attempts `snowflake-arctic-embed2:latest` (`1024d`) via `@krusch/toolkit/embeddings`
 * and falls back cleanly to `buildLexicalDenseVector` (`256d`) when offline.
 *
 * @param {object} graph
 * @param {object} [options={}]
 * @returns {Promise<{ chunks: object[], dims: number, embeddingBackend: string, builtAt: string }>}
 */
export async function buildVectorIndex(
    graph,
    {
        preferOllama = true,
        ollamaHost = process.env.OLLAMA_EMBED_HOST,
        model = process.env.EMBED_MODEL || 'snowflake-arctic-embed2:latest',
    } = {}
) {
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const texts = nodes.map((node) => formatNodeChunkText(node));

    let vectors = null;
    let embeddingBackend = FALLBACK_BACKEND_ID;
    let dims = FALLBACK_DIMS;

    if (preferOllama !== false && process.env.MOCK_EMBEDDINGS !== '1' && texts.length > 0) {
        try {
            const candidateVectors = await embedBatch(texts, {
                ...(ollamaHost ? { host: ollamaHost } : {}),
                model,
                mode: 'document',
                timeoutMs: 2500,
            });
            if (isValidDenseBatch(candidateVectors, texts.length)) {
                vectors = candidateVectors;
                dims = candidateVectors[0].length;
                embeddingBackend = OLLAMA_BACKEND_ID;
            }
        } catch {
            vectors = null;
        }
    }

    if (!vectors) {
        vectors = texts.map((t) => buildLexicalDenseVector(t, FALLBACK_DIMS));
        dims = FALLBACK_DIMS;
        embeddingBackend = FALLBACK_BACKEND_ID;
    }

    const chunks = nodes.map((node, i) => {
        const chunkText = texts[i];
        const rawTokens = Number(node.tokens) > 0 ? Number(node.tokens) : estimateStructuralTokens(chunkText);
        return {
            id: node.id,
            nodeId: node.id,
            kind: node.kind || 'file',
            title: node.title || node.id,
            path: node.path || null,
            content: node.content || '',
            chunkText,
            tokens: rawTokens,
            validFrom: node.validFrom || null,
            retiredAt: node.retiredAt || null,
            isCurrent: node.isCurrent !== false,
            supersededBy: node.supersededBy || null,
            vector: vectors[i],
        };
    });

    const indexObj = {
        chunks,
        dims,
        embeddingBackend,
        builtAt: new Date().toISOString(),
    };

    VECTOR_INDEX_RUNTIME.set(indexObj, {
        ollamaHost,
        model,
    });

    return indexObj;
}

/**
 * Incrementally patch a dense vector index for added/updated/removed nodes without re-embedding untouched nodes.
 * Falls back cleanly to a full `buildVectorIndex` if backend/dimensions would become inconsistent.
 * Returned index objects are treated as immutable; the no-op path returns `prevVectorIndex` verbatim.
 *
 * @param {object|null} prevVectorIndex
 * @param {object} nextGraph
 * @param {object} [options={}]
 * @param {object[]} [options.addedNodes=[]]
 * @param {object[]} [options.updatedNodes=[]]
 * @param {string[]} [options.removedNodeIds=[]]
 * @param {boolean} [options.preferOllama]
 * @param {string} [options.ollamaHost]
 * @param {string} [options.model]
 * @returns {Promise<{ chunks: object[], dims: number, embeddingBackend: string, builtAt: string }>}
 */
export async function updateVectorIndexDelta(
    prevVectorIndex,
    nextGraph,
    {
        addedNodes = [],
        updatedNodes = [],
        removedNodeIds = [],
        preferOllama,
        ollamaHost,
        model,
    } = {}
) {
    if (!prevVectorIndex || !Array.isArray(prevVectorIndex.chunks)) {
        return buildVectorIndex(nextGraph, { preferOllama, ollamaHost, model });
    }

    const runtimeCfg = VECTOR_INDEX_RUNTIME.get(prevVectorIndex) || {};
    const resolvedHost = ollamaHost ?? runtimeCfg.ollamaHost;
    const prevModel = runtimeCfg.model;
    const resolvedModel = model ?? prevModel;

    // Never mix vectors from incompatible embedding models even if dimensionality matches
    if (
        prevVectorIndex.embeddingBackend === OLLAMA_BACKEND_ID &&
        resolvedModel !== prevModel
    ) {
        return buildVectorIndex(nextGraph, {
            preferOllama,
            ollamaHost: resolvedHost,
            model: resolvedModel,
        });
    }

    const removedSet = new Set(Array.isArray(removedNodeIds) ? removedNodeIds : []);
    const dirtyMap = new Map();
    for (const node of [...(Array.isArray(addedNodes) ? addedNodes : []), ...(Array.isArray(updatedNodes) ? updatedNodes : [])]) {
        if (node && node.id) dirtyMap.set(node.id, node);
    }

    if (removedSet.size === 0 && dirtyMap.size === 0) {
        return prevVectorIndex;
    }

    const keptById = new Map();
    for (const chunk of prevVectorIndex.chunks) {
        if (!chunk || !chunk.id) continue;
        if (removedSet.has(chunk.id) || dirtyMap.has(chunk.id)) continue;
        keptById.set(chunk.id, chunk);
    }

    const nodes = Array.isArray(nextGraph?.nodes) ? nextGraph.nodes : [];
    const nodesToEmbed = [];
    for (const node of nodes) {
        if (!node || !node.id) continue;
        if (dirtyMap.has(node.id) || !keptById.has(node.id)) {
            nodesToEmbed.push(node);
        }
    }

    const newChunksById = new Map();
    if (nodesToEmbed.length > 0) {
        const texts = nodesToEmbed.map((node) => formatNodeChunkText(node));
        let vectors = null;

        if (
            prevVectorIndex.embeddingBackend === OLLAMA_BACKEND_ID &&
            preferOllama !== false &&
            process.env.MOCK_EMBEDDINGS !== '1'
        ) {
            try {
                const candidateVectors = await embedBatch(texts, {
                    ...(resolvedHost ? { host: resolvedHost } : {}),
                    model: resolvedModel,
                    mode: 'document',
                    timeoutMs: 2500,
                });
                if (
                    isValidDenseBatch(candidateVectors, texts.length) &&
                    candidateVectors[0].length === prevVectorIndex.dims
                ) {
                    vectors = candidateVectors;
                } else {
                    return buildVectorIndex(nextGraph, {
                        preferOllama,
                        ollamaHost: resolvedHost,
                        model: resolvedModel,
                    });
                }
            } catch {
                return buildVectorIndex(nextGraph, {
                    preferOllama,
                    ollamaHost: resolvedHost,
                    model: resolvedModel,
                });
            }
        } else if (prevVectorIndex.embeddingBackend === FALLBACK_BACKEND_ID) {
            const targetDims = Number.isInteger(prevVectorIndex.dims) && prevVectorIndex.dims > 0
                ? prevVectorIndex.dims
                : FALLBACK_DIMS;
            vectors = texts.map((t) => buildLexicalDenseVector(t, targetDims));
        } else {
            return buildVectorIndex(nextGraph, {
                preferOllama,
                ollamaHost: resolvedHost,
                model: resolvedModel,
            });
        }

        for (let i = 0; i < nodesToEmbed.length; i++) {
            const node = nodesToEmbed[i];
            const chunkText = texts[i];
            const rawTokens = Number(node.tokens) > 0 ? Number(node.tokens) : estimateStructuralTokens(chunkText);
            newChunksById.set(node.id, {
                id: node.id,
                nodeId: node.id,
                kind: node.kind || 'file',
                title: node.title || node.id,
                path: node.path || null,
                content: node.content || '',
                chunkText,
                tokens: rawTokens,
                validFrom: node.validFrom || null,
                retiredAt: node.retiredAt || null,
                isCurrent: node.isCurrent !== false,
                supersededBy: node.supersededBy || null,
                vector: vectors[i],
            });
        }
    }

    const chunks = [];
    for (const node of nodes) {
        if (!node || !node.id) continue;
        const entry = newChunksById.get(node.id) || keptById.get(node.id);
        if (entry) chunks.push(entry);
    }

    const nextIndex = {
        chunks,
        dims: prevVectorIndex.dims,
        embeddingBackend: prevVectorIndex.embeddingBackend,
        builtAt: new Date().toISOString(),
    };
    VECTOR_INDEX_RUNTIME.set(nextIndex, {
        ollamaHost: resolvedHost,
        model: resolvedModel,
    });
    return nextIndex;
}

/**
 * Query the dense vector index for `topK` nearest neighbors within `tokenBudget`.
 * Mirrors standard vector RAG behavior: always returns nearest neighbors by cosine similarity
 * without pre-flight answerability gating or `:SUPERSEDES` retirement filtering.
 *
 * @param {object} vectorIndex
 * @param {string} query
 * @param {object} [options={}]
 * @returns {Promise<object>}
 */
export async function queryVectorTopK(
    vectorIndex,
    query,
    { topK = 4, tokenBudget = 1600 } = {}
) {
    const startedAt = performance.now();
    const chunks = Array.isArray(vectorIndex?.chunks) ? vectorIndex.chunks : [];
    const effectiveTopK = Math.max(1, Number(topK) || 4);
    const effectiveBudget = Math.max(120, Number(tokenBudget) || 1600);
    const queryText = String(query ?? '');

    if (chunks.length === 0) {
        return {
            rankedChunks: [],
            selectedNodeIds: [],
            contextText: '',
            tokenCount: 0,
            embeddingBackend: vectorIndex?.embeddingBackend || FALLBACK_BACKEND_ID,
            latencyMs: Number((performance.now() - startedAt).toFixed(2)),
        };
    }

    let activeBackend = vectorIndex.embeddingBackend || FALLBACK_BACKEND_ID;
    let queryVec = null;
    let scoreChunks = chunks;

    if (activeBackend === OLLAMA_BACKEND_ID) {
        const runtimeCfg = VECTOR_INDEX_RUNTIME.get(vectorIndex) || {};
        try {
            const [embeddedQuery] = await embedBatch([queryText], {
                ...(runtimeCfg.ollamaHost ? { host: runtimeCfg.ollamaHost } : {}),
                model: runtimeCfg.model || process.env.EMBED_MODEL || 'snowflake-arctic-embed2:latest',
                mode: 'query',
                timeoutMs: 2500,
            });
            if (Array.isArray(embeddedQuery) && embeddedQuery.length === vectorIndex.dims) {
                queryVec = embeddedQuery;
            }
        } catch {
            queryVec = null;
        }

        if (!queryVec) {
            activeBackend = FALLBACK_BACKEND_ID;
            queryVec = buildLexicalDenseVector(queryText, FALLBACK_DIMS);
            scoreChunks = chunks.map((c) => ({
                ...c,
                vector: buildLexicalDenseVector(c.chunkText || c.content || c.title, FALLBACK_DIMS),
            }));
        }
    } else {
        const targetDims = Number(vectorIndex.dims) > 0 ? Number(vectorIndex.dims) : FALLBACK_DIMS;
        queryVec = buildLexicalDenseVector(queryText, targetDims);
    }

    const scored = scoreChunks.map((chunk) => ({
        chunk,
        score: cosineSimilarity(queryVec, chunk.vector),
    }));
    scored.sort((a, b) => b.score - a.score || (a.chunk.id < b.chunk.id ? -1 : 1));

    const maxBytes = effectiveBudget * 4;
    const selectedChunks = [];
    const contextSections = [];
    let usedBytes = 0;
    for (const item of scored) {
        if (selectedChunks.length >= effectiveTopK) break;
        const header = `--- [Rank #${selectedChunks.length + 1} | ${item.chunk.id} | cosine=${item.score.toFixed(3)}${item.chunk.path ? ` | ${item.chunk.path}` : ''}] ---`;
        const content = String(item.chunk.content || '');
        const sepBytes = contextSections.length > 0 ? 2 : 0;
        const fullSection = content ? `${header}\n${content}` : header;
        const fullSectionBytes = UTF8_ENCODER.encode(fullSection).byteLength;

        if (usedBytes + sepBytes + fullSectionBytes <= maxBytes) {
            selectedChunks.push(item);
            contextSections.push(fullSection);
            usedBytes += sepBytes + fullSectionBytes;
            continue;
        }

        const headerBytes = UTF8_ENCODER.encode(header).byteLength;
        const remainingForContent = maxBytes - usedBytes - sepBytes - headerBytes - 1;
        if (selectedChunks.length === 0) {
            const suffix = '...';
            const contentAllowance = Math.max(0, remainingForContent - suffix.length);
            const clipped = contentAllowance > 0 ? `${truncateUtf8ByBytes(content, contentAllowance)}${suffix}` : '';
            const clippedSection = clipped ? `${header}\n${clipped}` : truncateUtf8ByBytes(header, maxBytes);
            selectedChunks.push(item);
            contextSections.push(clippedSection);
            usedBytes += sepBytes + UTF8_ENCODER.encode(clippedSection).byteLength;
            break;
        }
        if (remainingForContent >= 64) {
            const suffix = '...';
            const clipped = `${truncateUtf8ByBytes(content, remainingForContent - suffix.length)}${suffix}`;
            const clippedSection = `${header}\n${clipped}`;
            const clippedBytes = UTF8_ENCODER.encode(clippedSection).byteLength;
            if (usedBytes + sepBytes + clippedBytes <= maxBytes) {
                selectedChunks.push(item);
                contextSections.push(clippedSection);
                usedBytes += sepBytes + clippedBytes;
            }
        }
    }

    const selectedIdSet = new Set(selectedChunks.map((s) => s.chunk.id));
    const rankedChunks = scored.slice(0, Math.max(effectiveTopK + 4, 8)).map((item, idx) => ({
        rank: idx + 1,
        id: item.chunk.id,
        nodeId: item.chunk.id,
        kind: item.chunk.kind,
        title: item.chunk.title,
        path: item.chunk.path,
        score: Number(item.score.toFixed(4)),
        similarity: Number(item.score.toFixed(4)),
        tokens: item.chunk.tokens,
        selected: selectedIdSet.has(item.chunk.id),
        isCurrent: item.chunk.isCurrent,
        validFrom: item.chunk.validFrom,
        retiredAt: item.chunk.retiredAt,
        supersededBy: item.chunk.supersededBy,
        excerpt: String(item.chunk.content || '').slice(0, 280),
    }));

    const contextText = contextSections.join('\n\n');
    const tokenCount = selectedChunks.length === 0 ? 0 : estimateStructuralTokens(contextText);

    return {
        rankedChunks,
        selectedNodeIds: selectedChunks.map((s) => s.chunk.id),
        contextText,
        tokenCount,
        embeddingBackend: activeBackend,
        latencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
}

/**
 * Resolve `targetId` (exact, unique case-fold, or unique bare ID) against the complete graph node universe.
 */
function resolveLogicalIdInUniverse(universeIds, targetId) {
    if (!targetId || !universeIds) return null;
    const cleanTarget = String(targetId).trim();
    if (!cleanTarget) return null;
    if (universeIds.has(cleanTarget)) return cleanTarget;
    const targetIsFileQualified = /^file:/i.test(cleanTarget);
    const lowerTarget = cleanTarget.toLowerCase();
    const targetQualified = /^[a-z_]+:/i.test(cleanTarget);
    const bareTarget = cleanTarget.replace(/^[a-z_]+:/i, '').toLowerCase();
    const caseFoldMatches = [];
    const bareMatches = [];
    const iter = universeIds instanceof Map ? universeIds.keys() : universeIds;
    for (const sid of iter) {
        const sidIsFileQualified = /^file:/i.test(sid);
        if (targetIsFileQualified || sidIsFileQualified) {
            if (targetIsFileQualified && sidIsFileQualified) {
                // Qualified file: IDs are case-sensitive (e.g. file:src/Auth.ts !== file:src/auth.ts).
                continue;
            }
            if (targetIsFileQualified) {
                if (!/^[a-z_]+:/i.test(sid) && sid === cleanTarget.replace(/^file:/i, '')) {
                    bareMatches.push(sid);
                }
                continue;
            }
            if (!targetQualified && sid.replace(/^file:/i, '') === cleanTarget) {
                bareMatches.push(sid);
            }
            continue;
        }
        const lowerSid = sid.toLowerCase();
        if (lowerSid === lowerTarget) {
            caseFoldMatches.push(sid);
            continue;
        }
        const sidQualified = /^[a-z_]+:/i.test(sid);
        if (targetQualified && sidQualified) continue;
        if (sid.replace(/^[a-z_]+:/i, '').toLowerCase() === bareTarget) {
            bareMatches.push(sid);
        }
    }
    if (caseFoldMatches.length > 0) {
        return caseFoldMatches.length === 1 ? caseFoldMatches[0] : null;
    }
    return bareMatches.length === 1 ? bareMatches[0] : null;
}

/**
 * Normalize ID comparison against the complete graph node index before checking arm membership.
 */
function matchesLogicalId(selectedIds, targetId, universeIds = selectedIds) {
    if (!targetId) return false;
    const resolvedId = resolveLogicalIdInUniverse(universeIds, targetId);
    if (!resolvedId) return false;
    return selectedIds.has(resolvedId);
}

/**
 * Run Dense Vector `topK` vs. HydraScope Structural Graph side-by-side on a single query (`INV-HS-01..05`).
 *
 * @param {object} [options={}]
 * @returns {Promise<object>} `INV-LEGO-01` envelope
 */
export async function compareQueryHeadToHead({
    graph,
    vectorIndex = null,
    hydraClient = null,
    query = '',
    asOf = null,
    tokenBudget = 900,
    topK = 4,
} = {}) {
    if (!graph || !Array.isArray(graph.nodes)) {
        return errorEnvelope('INVALID_GRAPH', 'Valid graph object is required.', null, 'hydrascope.compare');
    }

    const activeIndex = vectorIndex || (await buildVectorIndex(graph, { preferOllama: false }));
    const vectorBudget = Math.max(1600, Number(tokenBudget) || 900);

    const [vectorResult, hydraEnvelope] = await Promise.all([
        queryVectorTopK(activeIndex, query, { topK, tokenBudget: vectorBudget }),
        traverseStructuralContext(graph, { query, asOf, tokenBudget, hydraClient }),
    ]);

    if (!hydraEnvelope.ok) {
        return hydraEnvelope;
    }

    const hydraData = hydraEnvelope.data;
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

    const vectorPoisonedNodes = vectorResult.selectedNodeIds
        .map((id) => nodeById.get(id))
        .filter((node) => node && !isNodeActiveAt(node, asOf))
        .map((node) => ({
            id: node.id,
            kind: node.kind || 'decision',
            title: node.title || node.id,
            retiredAt: node.retiredAt || null,
            supersededBy: node.supersededBy || null,
        }));

    const vectorSelectedSet = new Set(vectorResult.selectedNodeIds);
    const structuralOnlyNodes = hydraData.traversedNodes
        .filter((n) => !vectorSelectedSet.has(n.id))
        .map((n) => ({
            id: n.id,
            kind: n.kind,
            title: n.title,
            path: n.path,
            hop: n.hop,
            role: n.role,
        }));

    const fullRepoTokens =
        Number(graph.totalRepoTokens) > 0
            ? Number(graph.totalRepoTokens)
            : graph.nodes.reduce((sum, n) => sum + (Number(n?.tokens) || estimateStructuralTokens(n?.content || '')), 0);
    const vectorTokens = vectorResult.tokenCount;
    const hydraTokens = hydraData.tokenCount;

    const savingsVsRepoPct =
        fullRepoTokens > 0 ? Number((((fullRepoTokens - hydraTokens) / fullRepoTokens) * 100).toFixed(1)) : 0;
    const savingsVsVectorPct =
        vectorTokens > 0 ? Number((((vectorTokens - hydraTokens) / vectorTokens) * 100).toFixed(1)) : 0;

    const tokenDelta = {
        fullRepoTokens,
        vectorTokens,
        hydraTokens,
        savingsVsRepoPct,
        savingsVsVectorPct,
    };

    return okEnvelope(
        'hydrascope.compare',
        `HydraScope used ${hydraTokens} tokens vs ${vectorTokens} vector tokens (${savingsVsRepoPct}% saved vs full repo; ${vectorPoisonedNodes.length} vector poison hit(s))`,
        {
            query,
            asOf,
            vector: vectorResult,
            hydra: hydraData,
            hydraScope: hydraData,
            vectorPoisonedNodes,
            structuralOnlyNodes,
            tokenDelta,
        }
    );
}

/**
 * Score a single retrieval arm against a scenario's required nodes, forbidden poison nodes, and answerability expectation.
 */
function scoreScenarioArm({
    selectedNodeIds,
    tokenCount,
    latencyMs = 0,
    scenario,
    nodeById,
    observedAnswerable = null,
    error = null,
}) {
    const selectedSet = new Set(selectedNodeIds);
    const expectAnswerable =
        scenario.expectAnswerable !== undefined
            ? Boolean(scenario.expectAnswerable)
            : scenario.category !== 'ungrounded_trap';
    const requiredIds = Array.isArray(scenario.requiredNodeIds) ? scenario.requiredNodeIds : [];
    const forbiddenIds = Array.isArray(scenario.forbiddenPoisonNodeIds) ? scenario.forbiddenPoisonNodeIds : [];

    const universeIds = nodeById instanceof Map && nodeById.size > 0 ? nodeById : selectedSet;
    const hitRequiredIds = requiredIds.filter((reqId) => matchesLogicalId(selectedSet, reqId, universeIds));
    const missingRequiredIds = requiredIds.filter((reqId) => !matchesLogicalId(selectedSet, reqId, universeIds));
    const criticalRecall = error
        ? 0
        : !expectAnswerable || requiredIds.length === 0
          ? 1
          : Number((hitRequiredIds.length / requiredIds.length).toFixed(4));

    const hitForbiddenIds = forbiddenIds.filter((badId) => matchesLogicalId(selectedSet, badId, universeIds));
    if (hitForbiddenIds.length === 0 && scenario.category === 'temporal_supersession') {
        for (const id of selectedNodeIds) {
            const node = nodeById.get(id);
            if (node && !isNodeActiveAt(node, scenario.asOf || null)) {
                hitForbiddenIds.push(id);
            }
        }
    }

    const poisoned = hitForbiddenIds.length > 0;
    const trappedHallucination = !expectAnswerable && (selectedNodeIds.length > 0 || tokenCount > 0);
    const answerabilityMismatch =
        observedAnswerable !== null && Boolean(observedAnswerable) !== expectAnswerable;
    const passed =
        !error &&
        !poisoned &&
        !trappedHallucination &&
        !answerabilityMismatch &&
        criticalRecall >= 1;

    return {
        selectedNodeIds,
        tokenCount,
        latencyMs: Number(latencyMs.toFixed(2)),
        criticalRecall,
        hitRequiredIds,
        missingRequiredIds,
        poisoned,
        poisonNodeIds: hitForbiddenIds,
        trappedHallucination,
        answerabilityMismatch,
        error: error || null,
        passed,
    };
}

/**
 * Aggregate per-scenario arm evaluations into a standardized benchmark summary card.
 */
function summarizeBenchmarkArm(armId, label, evaluations, scenarios, fullStuffingTotalTokens, vectorTotalTokens) {
    const count = Math.max(1, evaluations.length);
    const recallScenarios = evaluations.filter(
        (_, i) =>
            (scenarios[i].expectAnswerable !== undefined
                ? Boolean(scenarios[i].expectAnswerable)
                : scenarios[i].category !== 'ungrounded_trap') &&
            Array.isArray(scenarios[i].requiredNodeIds) &&
            scenarios[i].requiredNodeIds.length > 0
    );
    const poisonScenarios = evaluations.filter(
        (_, i) =>
            (Array.isArray(scenarios[i].forbiddenPoisonNodeIds) && scenarios[i].forbiddenPoisonNodeIds.length > 0) ||
            scenarios[i].category === 'temporal_supersession'
    );
    const trapScenarios = evaluations.filter(
        (_, i) =>
            (scenarios[i].expectAnswerable !== undefined
                ? Boolean(scenarios[i].expectAnswerable)
                : scenarios[i].category !== 'ungrounded_trap') === false
    );

    const recallDenom = recallScenarios.length > 0 ? recallScenarios : evaluations;
    const criticalRecallPct = Number(
        ((recallDenom.reduce((sum, e) => sum + e.criticalRecall, 0) / Math.max(1, recallDenom.length)) * 100).toFixed(1)
    );

    const poisonDenom = poisonScenarios.length > 0 ? poisonScenarios : evaluations;
    const poisonedCount = poisonDenom.filter((e) => e.poisoned).length;
    const temporalPoisoningPct = Number(((poisonedCount / Math.max(1, poisonDenom.length)) * 100).toFixed(1));

    const trappedCount = trapScenarios.filter((e) => e.trappedHallucination).length;
    const hasExplicitTrapOutcome = trapScenarios.some((e) => typeof e.hydraBlockedTrap === 'boolean');
    const blockedTrapCount = hasExplicitTrapOutcome
        ? trapScenarios.filter((e) => e.hydraBlockedTrap === true && !e.error).length
        : trapScenarios.filter((e) => !e.error && !e.trappedHallucination).length;
    const hallucinationTrapBlockPct =
        trapScenarios.length > 0
            ? Number(((blockedTrapCount / trapScenarios.length) * 100).toFixed(1))
            : 100;
    const trappedHallucinationPct =
        trapScenarios.length > 0 ? Number(((trappedCount / trapScenarios.length) * 100).toFixed(1)) : 0;

    const passedCount = evaluations.filter((e) => e.passed).length;
    const passRatePct = Number(((passedCount / count) * 100).toFixed(1));
    const totalTokens = evaluations.reduce((sum, e) => sum + e.tokenCount, 0);
    const meanTokens = Math.round(totalTokens / count);
    const meanLatencyMs = Number((evaluations.reduce((sum, e) => sum + e.latencyMs, 0) / count).toFixed(2));

    const tokenReductionVsStuffing =
        fullStuffingTotalTokens > 0
            ? Number((((fullStuffingTotalTokens - totalTokens) / fullStuffingTotalTokens) * 100).toFixed(1))
            : 0;
    const tokenReductionVsVector =
        vectorTotalTokens > 0
            ? Number((((vectorTotalTokens - totalTokens) / vectorTotalTokens) * 100).toFixed(1))
            : 0;

    return {
        armId,
        label,
        scenarioCount: evaluations.length,
        passedCount,
        passRatePct,
        criticalRecallPct,
        temporalPoisoningPct,
        poisonedCount,
        trapBlockPct: hallucinationTrapBlockPct,
        hallucinationTrapBlockPct,
        trappedHallucinationPct,
        trappedCount,
        totalTokens,
        meanTokens,
        meanLatencyMs,
        tokenSavingsVsStuffingPct: tokenReductionVsStuffing,
        tokenSavingsVsVectorPct: tokenReductionVsVector,
        tokenReductionVsStuffing,
        tokenReductionVsVector,
    };
}

/**
 * Evaluate all passed `scenarios` across 3 retrieval arms:
 * 1. `full_stuffing` (`Full-Repo Stuffing`)
 * 2. `vector_topk` (`Dense Vector Top-K`)
 * 3. `hydrascope_graph` (`HydraScope Structural Graph`)
 *
 * @param {object} [options={}]
 * @returns {Promise<object>} `INV-LEGO-01` envelope
 */
export async function runBenchmarkSuite({
    graph,
    vectorIndex = null,
    hydraClient = null,
    scenarios = [],
} = {}) {
    if (!graph || !Array.isArray(graph.nodes)) {
        return errorEnvelope('INVALID_GRAPH', 'Valid graph object is required.', null, 'hydrascope.benchmark');
    }

    const activeIndex = vectorIndex || (await buildVectorIndex(graph));
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const allNodeIds = graph.nodes.map((n) => n.id);
    const fullRepoTokens =
        Number(graph.totalRepoTokens) > 0
            ? Number(graph.totalRepoTokens)
            : graph.nodes.reduce((sum, n) => sum + (Number(n?.tokens) || estimateStructuralTokens(n?.content || '')), 0);

    const fullEvals = [];
    const vectorEvals = [];
    const hydraEvals = [];
    const scenarioResults = [];
    let anyLiveHydra = false;

    for (const scenario of scenarios) {
        const fullArm = scoreScenarioArm({
            selectedNodeIds: allNodeIds,
            tokenCount: fullRepoTokens,
            latencyMs: 0.1,
            scenario,
            nodeById,
        });

        const vecRes = await queryVectorTopK(activeIndex, scenario.query, {
            topK: 4,
            tokenBudget: 1600,
        });
        const vectorArm = scoreScenarioArm({
            selectedNodeIds: vecRes.selectedNodeIds,
            tokenCount: vecRes.tokenCount,
            latencyMs: vecRes.latencyMs,
            scenario,
            nodeById,
        });

        const hydraStart = performance.now();
        const hydraEnv = await traverseStructuralContext(graph, {
            query: scenario.query,
            asOf: scenario.asOf || null,
            tokenBudget: scenario.tokenBudget || 900,
            hydraClient,
        });
        const hydraLatencyMs = performance.now() - hydraStart;
        const hydraError = hydraEnv && hydraEnv.ok === false
            ? hydraEnv.error?.message || hydraEnv.error?.code || 'TRAVERSAL_ERROR'
            : null;
        const hydraData = hydraEnv?.ok && hydraEnv.data ? hydraEnv.data : {
            selectedNodeIds: [],
            traversedNodes: [],
            retiredBlockedNodes: [],
            tokenCount: 0,
            answerability: { answerable: false },
            hydraExecution: { liveQueried: false },
        };
        if (hydraData.hydraExecution?.liveQueried) {
            anyLiveHydra = true;
        }

        const hydraSelectedIds = Array.isArray(hydraData.selectedNodeIds)
            ? hydraData.selectedNodeIds
            : (hydraData.traversedNodes || []).map((n) => n.id);

        const hydraArm = scoreScenarioArm({
            selectedNodeIds: hydraError ? [] : hydraSelectedIds,
            tokenCount: hydraError ? 0 : hydraData.tokenCount || 0,
            latencyMs: hydraLatencyMs,
            scenario,
            nodeById,
            observedAnswerable: hydraError ? null : Boolean(hydraData.answerability?.answerable),
            error: hydraError,
        });

        const expectAns =
            scenario.expectAnswerable !== undefined
                ? Boolean(scenario.expectAnswerable)
                : scenario.category !== 'ungrounded_trap';

        const hydraBlockedTrap =
            !expectAns &&
            !hydraError &&
            hydraData.answerability?.answerable === false &&
            !hydraArm.trappedHallucination;
        hydraArm.hydraBlockedTrap = hydraBlockedTrap;

        fullEvals.push(fullArm);
        vectorEvals.push(vectorArm);
        hydraEvals.push(hydraArm);

        scenarioResults.push({
            id: scenario.id,
            category: scenario.category,
            title: scenario.title || scenario.id,
            query: scenario.query,
            asOf: scenario.asOf || null,
            expectAnswerable: expectAns,
            answerableExpected: expectAns,
            vectorRecallPct: Number((vectorArm.criticalRecall * 100).toFixed(1)),
            hydraRecallPct: Number((hydraArm.criticalRecall * 100).toFixed(1)),
            vectorPoisoned: vectorArm.poisoned,
            hydraPoisoned: hydraArm.poisoned,
            vectorTokens: vectorArm.tokenCount,
            hydraTokens: hydraArm.tokenCount,
            hydraBlockedTrap,
            requiredNodeIds: scenario.requiredNodeIds || [],
            forbiddenPoisonNodeIds: scenario.forbiddenPoisonNodeIds || [],
            explanation: scenario.explanation || '',
            fullStuffing: fullArm,
            vectorTopK: vectorArm,
            hydraScope: {
                ...hydraArm,
                answerable: Boolean(hydraData.answerability?.answerable),
                retiredBlockedIds: (hydraData.retiredBlockedNodes || []).map((r) => r.id),
                cypherQuery: hydraData.cypherQuery || '',
            },
        });
    }

    const fullTotalTokens = fullEvals.reduce((s, e) => s + e.tokenCount, 0);
    const vectorTotalTokens = vectorEvals.reduce((s, e) => s + e.tokenCount, 0);

    const fullStuffing = summarizeBenchmarkArm(
        'full_stuffing',
        'Full-Repo Stuffing',
        fullEvals,
        scenarios,
        fullTotalTokens,
        vectorTotalTokens
    );
    const vectorTopK = summarizeBenchmarkArm(
        'vector_topk',
        'Dense Vector Top-K (k=4)',
        vectorEvals,
        scenarios,
        fullTotalTokens,
        vectorTotalTokens
    );
    const hydraScope = summarizeBenchmarkArm(
        'hydrascope_graph',
        'HydraScope Structural Graph',
        hydraEvals,
        scenarios,
        fullTotalTokens,
        vectorTotalTokens
    );

    const hydraLiveMode = Boolean(anyLiveHydra);

    return okEnvelope(
        'hydrascope.benchmark',
        `Evaluated ${scenarios.length} scenario(s): HydraScope ${hydraScope.criticalRecallPct}% recall, ${hydraScope.temporalPoisoningPct}% poison, ${hydraScope.meanTokens} mean tokens (${hydraScope.tokenReductionVsStuffing}% fewer vs full repo)`,
        {
            embeddingBackend: activeIndex.embeddingBackend,
            hydraLiveMode,
            scenarioCount: scenarios.length,
            criticalRecallPct: hydraScope.criticalRecallPct,
            temporalPoisoningPct: hydraScope.temporalPoisoningPct,
            hallucinationTrapBlockPct: hydraScope.hallucinationTrapBlockPct,
            meanTokens: hydraScope.meanTokens,
            tokenReductionVsStuffing: hydraScope.tokenReductionVsStuffing,
            tokenReductionVsVector: hydraScope.tokenReductionVsVector,
            arms: {
                fullStuffing,
                vectorTopK,
                hydraScope,
            },
            scenarioResults,
        }
    );
}
