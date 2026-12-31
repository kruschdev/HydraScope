/**
 * @module engines/delta-compiler
 * @description Incremental workspace snapshot and per-file delta compiler for HydraScope.
 * Avoids re-reading untouched files on disk and falls back deterministically to a full snapshot
 * when compiler metadata manifests (`package.json`, `tsconfig*.json`, `pyproject.toml`) change
 * or when a burst exceeds `maxDeltaBatch`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import { scrubSensitiveText } from '../utils/scrubber.js';
import {
    MAX_FILE_BYTES,
    SKIPPED_DIRS,
    classifyWorkspaceFile,
    isCompilerMetadataFile,
    compileDiscoveredFilesToGraph,
    shouldSkipDataDirectory,
    collectWorkspaceCompilerMetadata,
} from './repo-compiler.js';

const TOOL_SNAPSHOT = 'hydrascope.delta_snapshot';
const TOOL_DELTA = 'hydrascope.delta_compile';
export const DEFAULT_MAX_DELTA_BATCH = 200;
const MAX_DELTA_BATCH_CAP = 5000;

function isInsideRoot(resolvedRoot, candidateAbs) {
    if (candidateAbs === resolvedRoot) return true;
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return candidateAbs.startsWith(prefix);
}

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sanitizeSafeLabel(raw) {
    const cleaned = scrubSensitiveText(String(raw ?? '')).trim();
    return cleaned || 'unknown';
}

function normalizeCandidatePath(resolvedRoot, rawPath) {
    if (typeof rawPath !== 'string') return { ok: false, reason: 'invalid_type', label: 'invalid' };
    if (!rawPath || !rawPath.trim()) return { ok: false, reason: 'empty', label: 'empty' };
    if (rawPath.includes('\0')) return { ok: false, reason: 'nul_byte', label: 'invalid' };

    const candidateAbs = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(resolvedRoot, rawPath);

    if (!isInsideRoot(resolvedRoot, candidateAbs)) {
        return {
            ok: false,
            reason: 'path_outside_workspace',
            label: sanitizeSafeLabel(path.basename(rawPath)),
        };
    }

    const relPosix = path.relative(resolvedRoot, candidateAbs).split(path.sep).join('/');
    if (!relPosix || relPosix === '.' || relPosix.split('/').includes('..')) {
        return {
            ok: false,
            reason: 'path_outside_workspace',
            label: sanitizeSafeLabel(path.basename(rawPath)),
        };
    }

    return { ok: true, candidateAbs, relPath: relPosix };
}

function isAbsenceError(err) {
    return Boolean(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
}

function hasSymlinkInChain(resolvedRoot, relPath) {
    const parts = relPath.split('/').filter(Boolean);
    let current = resolvedRoot;
    for (const part of parts) {
        current = path.join(current, part);
        let st;
        try {
            st = fs.lstatSync(current);
        } catch (err) {
            if (isAbsenceError(err)) {
                return { exists: false, isSymlink: false, stat: null, error: null };
            }
            return { exists: false, isSymlink: false, stat: null, error: err };
        }
        if (st.isSymbolicLink()) {
            return { exists: true, isSymlink: true, stat: st, error: null };
        }
    }
    try {
        const finalStat = fs.lstatSync(current);
        return { exists: true, isSymlink: finalStat.isSymbolicLink(), stat: finalStat, error: null };
    } catch (err) {
        if (isAbsenceError(err)) {
            return { exists: false, isSymlink: false, stat: null, error: null };
        }
        return { exists: false, isSymlink: false, stat: null, error: err };
    }
}

function canonicalSymbols(symbols) {
    if (!Array.isArray(symbols)) return [];
    return [...symbols].map((s) => String(s)).sort();
}

function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function nodesEqual(a, b) {
    if (!a || !b) return false;
    if (
        a.kind !== b.kind ||
        a.title !== b.title ||
        a.path !== b.path ||
        a.tokens !== b.tokens ||
        a.isCurrent !== b.isCurrent ||
        (a.validFrom || null) !== (b.validFrom || null) ||
        (a.retiredAt || null) !== (b.retiredAt || null) ||
        (a.supersededBy || null) !== (b.supersededBy || null) ||
        (a.content || '') !== (b.content || '')
    ) {
        return false;
    }
    if (!arraysEqual(canonicalSymbols(a.symbols), canonicalSymbols(b.symbols))) return false;
    if (!arraysEqual(canonicalSymbols(a.synonyms), canonicalSymbols(b.synonyms))) return false;
    return true;
}

function edgeKey(edge) {
    return `${edge?.from || ''}|${edge?.type || ''}|${edge?.to || ''}`;
}

/**
 * Compute a deterministic structural diff between two compiled HydraScope graphs.
 *
 * @param {object|null} prevGraph
 * @param {object|null} nextGraph
 * @returns {{ addedNodes: object[], updatedNodes: object[], removedNodeIds: string[], addedEdges: object[], removedEdges: object[], hasChanges: boolean }}
 */
export function diffGraphs(prevGraph, nextGraph) {
    const prevNodes = new Map();
    for (const node of Array.isArray(prevGraph?.nodes) ? prevGraph.nodes : []) {
        if (node && node.id) prevNodes.set(node.id, node);
    }
    const nextNodes = new Map();
    for (const node of Array.isArray(nextGraph?.nodes) ? nextGraph.nodes : []) {
        if (node && node.id) nextNodes.set(node.id, node);
    }

    const addedNodes = [];
    const updatedNodes = [];
    const removedNodeIds = [];

    for (const [id, nextNode] of nextNodes.entries()) {
        if (!prevNodes.has(id)) {
            addedNodes.push(nextNode);
        } else if (!nodesEqual(prevNodes.get(id), nextNode)) {
            updatedNodes.push(nextNode);
        }
    }
    for (const id of prevNodes.keys()) {
        if (!nextNodes.has(id)) {
            removedNodeIds.push(id);
        }
    }

    const prevEdges = new Map();
    for (const edge of Array.isArray(prevGraph?.edges) ? prevGraph.edges : []) {
        if (edge) prevEdges.set(edgeKey(edge), edge);
    }
    const nextEdges = new Map();
    for (const edge of Array.isArray(nextGraph?.edges) ? nextGraph.edges : []) {
        if (edge) nextEdges.set(edgeKey(edge), edge);
    }

    const addedEdges = [];
    const removedEdges = [];
    for (const [k, edge] of nextEdges.entries()) {
        const prevEdge = prevEdges.get(k);
        if (!prevEdge) {
            addedEdges.push(edge);
        } else if ((prevEdge.reason || '') !== (edge.reason || '')) {
            removedEdges.push(prevEdge);
            addedEdges.push(edge);
        }
    }
    for (const [k, edge] of prevEdges.entries()) {
        if (!nextEdges.has(k)) removedEdges.push(edge);
    }

    const hasChanges =
        addedNodes.length > 0 ||
        updatedNodes.length > 0 ||
        removedNodeIds.length > 0 ||
        addedEdges.length > 0 ||
        removedEdges.length > 0;

    return {
        addedNodes,
        updatedNodes,
        removedNodeIds,
        addedEdges,
        removedEdges,
        hasChanges,
    };
}

function emptyGraphDiff() {
    return {
        addedNodes: [],
        updatedNodes: [],
        removedNodeIds: [],
        addedEdges: [],
        removedEdges: [],
        hasChanges: false,
    };
}

/**
 * Scan a directory once and create an in-memory snapshot usable for fast incremental delta updates.
 *
 * @param {string} targetDir
 * @param {object} [options={}]
 * @param {number} [options.maxFiles=120]
 * @param {string} [options.workspaceName]
 * @param {boolean} [options.rejectSymlinkRoot=false]
 * @param {string} [options.workspaceRoot]
 * @returns {{ ok: boolean, tool: string, summary: string, data?: object, error?: object }}
 */
function buildWorkspaceSnapshot(
    targetDir,
    { maxFiles = 120, workspaceName, rejectSymlinkRoot = false, workspaceRoot } = {}
) {
    if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
        return errorEnvelope(
            'INVALID_TARGET_DIR',
            'A non-empty target directory path is required.',
            null,
            TOOL_SNAPSHOT
        );
    }

    const candidateRoot = path.resolve(targetDir.trim());
    let lstat;
    try {
        lstat = fs.lstatSync(candidateRoot);
    } catch {
        return errorEnvelope(
            'DIRECTORY_NOT_FOUND',
            'Target directory does not exist or cannot be accessed.',
            { directory: sanitizeSafeLabel(path.basename(candidateRoot)) },
            TOOL_SNAPSHOT
        );
    }

    if (rejectSymlinkRoot && lstat.isSymbolicLink()) {
        return errorEnvelope(
            'SYMLINK_ROOT_REJECTED',
            'Symbolic link directories cannot be compiled via restricted workspace endpoints.',
            { target: sanitizeSafeLabel(path.basename(candidateRoot)) },
            TOOL_SNAPSHOT
        );
    }

    let resolvedRoot;
    let rootStat;
    try {
        resolvedRoot = fs.realpathSync(candidateRoot);
        rootStat = fs.statSync(resolvedRoot);
    } catch {
        return errorEnvelope(
            'DIRECTORY_NOT_FOUND',
            'Target directory does not exist or cannot be accessed.',
            { directory: sanitizeSafeLabel(path.basename(candidateRoot)) },
            TOOL_SNAPSHOT
        );
    }

    if (!rootStat.isDirectory()) {
        return errorEnvelope(
            'NOT_A_DIRECTORY',
            'Target path must be a directory.',
            { target: sanitizeSafeLabel(path.basename(resolvedRoot)) },
            TOOL_SNAPSHOT
        );
    }

    if (rejectSymlinkRoot && workspaceRoot) {
        let realBoundary;
        try {
            realBoundary = fs.realpathSync(path.resolve(String(workspaceRoot)));
        } catch {
            realBoundary = path.resolve(String(workspaceRoot));
        }
        if (!isInsideRoot(realBoundary, resolvedRoot)) {
            return errorEnvelope(
                'SYMLINK_ROOT_REJECTED',
                'Target directory resolves outside the allowed workspace root.',
                { target: sanitizeSafeLabel(path.basename(resolvedRoot)) },
                TOOL_SNAPSHOT
            );
        }
    }

    let boundedMaxFiles = 120;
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
                TOOL_SNAPSHOT
            );
        }
        boundedMaxFiles = parsedMax;
    }
    const effectiveWorkspace =
        scrubSensitiveText(workspaceName || path.basename(resolvedRoot) || 'local-workspace').trim() ||
        'local-workspace';

    const discoveredFilesByRelPath = new Map();
    const sha256ByRelPath = new Map();
    const readErrors = new Map();
    const dirReadErrors = new Map();
    const absentFiles = new Set();
    const dataDirCache = new Map();

    const walkDirectory = (currentAbsDir) => {
        if (discoveredFilesByRelPath.size >= boundedMaxFiles) return;
        let entries;
        try {
            entries = fs.readdirSync(currentAbsDir, { withFileTypes: true });
        } catch (err) {
            const relDir = path.relative(resolvedRoot, currentAbsDir).split(path.sep).join('/');
            if (!relDir || !isAbsenceError(err)) {
                dirReadErrors.set(relDir || '.', err?.code || 'FS_ERROR');
            }
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
            if (discoveredFilesByRelPath.size >= boundedMaxFiles) break;
            if (entry.isSymbolicLink()) continue;

            const name = entry.name;
            const fullPath = path.join(currentAbsDir, name);

            if (entry.isDirectory()) {
                const relDirPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
                if (
                    SKIPPED_DIRS.has(name) ||
                    name.startsWith('.') ||
                    (name === 'data' && shouldSkipDataDirectory(fullPath, relDirPath, dataDirCache, (errDir, err) => {
                        if (!isAbsenceError(err)) {
                            const relErrDir = path.relative(resolvedRoot, errDir).split(path.sep).join('/');
                            dirReadErrors.set(relErrDir || '.', err?.code || 'FS_ERROR');
                        }
                    }))
                ) {
                    continue;
                }
                walkDirectory(fullPath);
                continue;
            }

            if (!entry.isFile()) continue;

            const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
            const cls = classifyWorkspaceFile(relPath, { resolvedRoot, dataDirCache });
            if (!cls.supported) continue;

            let fileStat;
            try {
                fileStat = fs.statSync(fullPath);
            } catch (err) {
                if (isAbsenceError(err)) {
                    absentFiles.add(relPath);
                    absentFiles.add(cls.relPath);
                } else {
                    readErrors.set(relPath, err?.code || 'FS_ERROR');
                }
                continue;
            }
            if ((!fileStat.size && !/^__init__\.pyi?$/i.test(name)) || fileStat.size > MAX_FILE_BYTES) continue;

            let buf;
            try {
                buf = fs.readFileSync(fullPath);
            } catch (err) {
                if (isAbsenceError(err)) {
                    absentFiles.add(relPath);
                    absentFiles.add(cls.relPath);
                } else {
                    readErrors.set(relPath, err?.code || 'FS_ERROR');
                }
                continue;
            }
            if (buf.includes(0)) continue;

            discoveredFilesByRelPath.set(cls.relPath, {
                relPath: cls.relPath,
                isEnvTemplate: cls.isEnvTemplate,
                isCode: cls.isCode,
                isMarkdown: cls.isMarkdown,
                text: buf.toString('utf8'),
            });
            sha256ByRelPath.set(cls.relPath, sha256Hex(buf));
        }
    };

    walkDirectory(resolvedRoot);

    const { metadata, workspacePrefix } = collectWorkspaceCompilerMetadata(resolvedRoot, {
        rejectSymlinkRoot,
        workspaceRoot,
    });
    const graph = compileDiscoveredFilesToGraph([...discoveredFilesByRelPath.values()], {
        workspaceName: effectiveWorkspace,
        metadata,
        workspacePrefix,
    });

    const snapshot = {
        resolvedRoot,
        workspaceName: effectiveWorkspace,
        maxFiles: boundedMaxFiles,
        rejectSymlinkRoot: Boolean(rejectSymlinkRoot),
        workspaceRoot: workspaceRoot ? path.resolve(String(workspaceRoot)) : null,
        metadata,
        workspacePrefix,
        discoveredFilesByRelPath,
        sha256ByRelPath,
        graph,
        updatedAt: new Date().toISOString(),
    };

    return {
        envelope: okEnvelope(
            TOOL_SNAPSHOT,
            `Snapshotted ${discoveredFilesByRelPath.size} files (${graph.nodes.length} nodes, ${graph.edges.length} edges) from ${effectiveWorkspace}`,
            { snapshot, graph }
        ),
        readErrors,
        dirReadErrors,
        absentFiles,
    };
}

export function createWorkspaceSnapshot(targetDir, options = {}) {
    const built = buildWorkspaceSnapshot(targetDir, options);
    return built.envelope || built;
}

/**
 * Incrementally apply file changes and deletions to an existing workspace snapshot.
 * Falls back automatically to a full snapshot when compiler metadata manifests change
 * or when unique valid delta paths exceed `maxDeltaBatch`.
 *
 * @param {object} snapshot
 * @param {object} [options={}]
 * @param {string[]} [options.changedPaths=[]]
 * @param {string[]} [options.deletedPaths=[]]
 * @param {number} [options.maxDeltaBatch=200]
 * @returns {{ ok: boolean, tool: string, summary: string, data?: object, error?: object }}
 */
export function applyFileDeltas(
    snapshot,
    { changedPaths = [], deletedPaths = [], maxDeltaBatch = DEFAULT_MAX_DELTA_BATCH } = {}
) {
    if (
        !snapshot ||
        typeof snapshot !== 'object' ||
        !snapshot.resolvedRoot ||
        !(snapshot.discoveredFilesByRelPath instanceof Map) ||
        !(snapshot.sha256ByRelPath instanceof Map)
    ) {
        return errorEnvelope(
            'INVALID_SNAPSHOT',
            'A valid workspace snapshot is required before applying file deltas.',
            null,
            TOOL_DELTA
        );
    }

    const resolvedRoot = snapshot.resolvedRoot;
    const prevGraph = snapshot.graph;
    const effectiveBatchLimit = Math.max(
        1,
        Math.min(Number(maxDeltaBatch) || DEFAULT_MAX_DELTA_BATCH, MAX_DELTA_BATCH_CAP)
    );

    const rejectedPaths = [];
    const validChanged = new Set();
    const validDeleted = new Set();
    const stagedFiles = new Map(snapshot.discoveredFilesByRelPath);
    const stagedHashes = new Map(snapshot.sha256ByRelPath);
    const wasAtMaxFiles = snapshot.discoveredFilesByRelPath.size >= snapshot.maxFiles;
    const evictedTrackedPaths = [];
    const dataDirCache = new Map();
    let forceMetadataFallback = false;

    const evictTracked = (relPath) => {
        if (stagedFiles.delete(relPath)) {
            stagedHashes.delete(relPath);
            evictedTrackedPaths.push(relPath);
            return true;
        }
        return false;
    };

    for (const raw of Array.isArray(deletedPaths) ? deletedPaths : []) {
        const norm = normalizeCandidatePath(resolvedRoot, raw);
        if (!norm.ok) {
            rejectedPaths.push({ path: norm.label, reason: norm.reason });
            continue;
        }
        const chain = hasSymlinkInChain(resolvedRoot, norm.relPath);
        if (chain.error) {
            rejectedPaths.push({
                path: sanitizeSafeLabel(norm.relPath),
                reason: 'fs_error',
                code: chain.error.code || 'FS_ERROR',
            });
            continue;
        }
        if (chain.isSymlink) {
            evictTracked(norm.relPath);
            if (isCompilerMetadataFile(norm.relPath)) forceMetadataFallback = true;
            rejectedPaths.push({ path: sanitizeSafeLabel(norm.relPath), reason: 'symlink_rejected' });
            continue;
        }
        validDeleted.add(norm.relPath);
    }

    for (const raw of Array.isArray(changedPaths) ? changedPaths : []) {
        const norm = normalizeCandidatePath(resolvedRoot, raw);
        if (!norm.ok) {
            rejectedPaths.push({ path: norm.label, reason: norm.reason });
            continue;
        }
        const chain = hasSymlinkInChain(resolvedRoot, norm.relPath);
        if (chain.error) {
            rejectedPaths.push({
                path: sanitizeSafeLabel(norm.relPath),
                reason: 'fs_error',
                code: chain.error.code || 'FS_ERROR',
            });
            continue;
        }
        if (chain.isSymlink) {
            evictTracked(norm.relPath);
            if (isCompilerMetadataFile(norm.relPath)) forceMetadataFallback = true;
            rejectedPaths.push({ path: sanitizeSafeLabel(norm.relPath), reason: 'symlink_rejected' });
            continue;
        }
        let isAbsent = !chain.exists;
        if (chain.exists) {
            try {
                const realEntry = fs.realpathSync(norm.candidateAbs);
                if (!isInsideRoot(resolvedRoot, realEntry)) {
                    evictTracked(norm.relPath);
                    if (isCompilerMetadataFile(norm.relPath)) forceMetadataFallback = true;
                    rejectedPaths.push({ path: sanitizeSafeLabel(norm.relPath), reason: 'symlink_escape' });
                    continue;
                }
            } catch (err) {
                if (!isAbsenceError(err)) {
                    rejectedPaths.push({
                        path: sanitizeSafeLabel(norm.relPath),
                        reason: 'fs_error',
                        code: err?.code || 'FS_ERROR',
                    });
                    continue;
                }
                // Disappeared concurrently; fall through to deletion reconciliation below.
                isAbsent = true;
            }
        }
        if (isAbsent && (validDeleted.has(norm.relPath) || snapshot.discoveredFilesByRelPath.has(norm.relPath))) {
            validChanged.delete(norm.relPath);
            validDeleted.add(norm.relPath);
            continue;
        }
        validChanged.add(norm.relPath);
        validDeleted.delete(norm.relPath);
    }

    const runFullFallback = (fallbackReason) => {
        const built = buildWorkspaceSnapshot(resolvedRoot, {
            maxFiles: snapshot.maxFiles,
            workspaceName: snapshot.workspaceName,
            rejectSymlinkRoot: snapshot.rejectSymlinkRoot,
            workspaceRoot: snapshot.workspaceRoot || undefined,
        });
        const rebuilt = built.envelope || built;
        if (!rebuilt.ok) {
            return rebuilt;
        }
        const { readErrors, dirReadErrors, absentFiles } = built;
        if (dirReadErrors && (dirReadErrors.has('.') || dirReadErrors.has(''))) {
            const rootCode = dirReadErrors.get('.') || dirReadErrors.get('') || 'FS_ERROR';
            return errorEnvelope(
                'WORKSPACE_READ_ERROR',
                `Full snapshot fallback failed because workspace root is unreadable (${rootCode}).`,
                { code: rootCode, fallbackReason },
                TOOL_DELTA
            );
        }
        const nextSnap = rebuilt.data.snapshot;
        let nextFiles = nextSnap.discoveredFilesByRelPath;
        let nextHashes = nextSnap.sha256ByRelPath;
        let nextGraph = nextSnap.graph;

        const confirmedAbsentChanged = new Set();
        if ((readErrors && readErrors.size > 0) || (dirReadErrors && dirReadErrors.size > 0)) {
            for (const relPath of validChanged) {
                if (nextFiles.has(relPath) || readErrors?.has(relPath)) continue;
                if (absentFiles?.has(relPath)) {
                    confirmedAbsentChanged.add(relPath);
                    validChanged.delete(relPath);
                    validDeleted.add(relPath);
                    continue;
                }
                const chain = hasSymlinkInChain(resolvedRoot, relPath);
                if (!chain.error && !chain.isSymlink && !chain.exists) {
                    confirmedAbsentChanged.add(relPath);
                    validChanged.delete(relPath);
                    validDeleted.add(relPath);
                }
            }
            const preserved = [];
            for (const [relPath, entry] of snapshot.discoveredFilesByRelPath.entries()) {
                if (nextFiles.has(relPath)) continue;
                let errorCode = readErrors?.get(relPath) || null;
                if (!errorCode && dirReadErrors) {
                    const isConfirmedAbsent =
                        absentFiles?.has(relPath) ||
                        confirmedAbsentChanged.has(relPath) ||
                        (validDeleted.has(relPath) && (() => {
                            const chain = hasSymlinkInChain(resolvedRoot, relPath);
                            return !chain.error && !chain.isSymlink && !chain.exists;
                        })());
                    if (!isConfirmedAbsent) {
                        for (const [dirRel, code] of dirReadErrors.entries()) {
                            if (dirRel === '.' || relPath.startsWith(`${dirRel}/`)) {
                                errorCode = code;
                                break;
                            }
                        }
                    }
                }
                if (errorCode) {
                    preserved.push({ relPath, entry, hash: snapshot.sha256ByRelPath.get(relPath), code: errorCode });
                    rejectedPaths.push({
                        path: sanitizeSafeLabel(relPath),
                        reason: 'fs_error',
                        code: errorCode,
                    });
                }
            }
            if (preserved.length > 0) {
                const mergedFiles = new Map();
                const mergedHashes = new Map();
                for (const item of preserved) {
                    if (mergedFiles.size >= snapshot.maxFiles) break;
                    mergedFiles.set(item.relPath, item.entry);
                    if (item.hash !== undefined) mergedHashes.set(item.relPath, item.hash);
                }
                for (const [relPath, entry] of nextFiles.entries()) {
                    if (mergedFiles.size >= snapshot.maxFiles) break;
                    if (!mergedFiles.has(relPath)) {
                        mergedFiles.set(relPath, entry);
                        if (nextHashes.has(relPath)) mergedHashes.set(relPath, nextHashes.get(relPath));
                    }
                }
                nextFiles = mergedFiles;
                nextHashes = mergedHashes;
                nextGraph = compileDiscoveredFilesToGraph([...nextFiles.values()], {
                    workspaceName: nextSnap.workspaceName,
                    metadata: nextSnap.metadata,
                    workspacePrefix: nextSnap.workspacePrefix,
                });
            }
        }

        snapshot.discoveredFilesByRelPath = nextFiles;
        snapshot.sha256ByRelPath = nextHashes;
        snapshot.metadata = nextSnap.metadata;
        snapshot.workspacePrefix = nextSnap.workspacePrefix;
        snapshot.graph = nextGraph;
        snapshot.updatedAt = nextSnap.updatedAt;

        for (const relPath of validChanged) {
            if (nextFiles.has(relPath)) continue;
            if (absentFiles?.has(relPath)) {
                validChanged.delete(relPath);
                validDeleted.add(relPath);
                continue;
            }
            if (readErrors?.has(relPath)) continue;
            const coveredByDirError =
                dirReadErrors &&
                [...dirReadErrors.keys()].some((dirRel) => dirRel === '.' || relPath.startsWith(`${dirRel}/`));
            if (coveredByDirError) continue;
            const chain = hasSymlinkInChain(resolvedRoot, relPath);
            if (!chain.error && !chain.exists) {
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
        }

        const diff = diffGraphs(prevGraph, snapshot.graph);
        return okEnvelope(
            TOOL_DELTA,
            `Full snapshot fallback triggered (${fallbackReason}): +${diff.addedNodes.length}/~${diff.updatedNodes.length}/-${diff.removedNodeIds.length} nodes.`,
            {
                mode: 'full_fallback',
                fallbackReason,
                graph: snapshot.graph,
                diff,
                changedFiles: [...validChanged].sort(),
                deletedFiles: [...new Set([...validDeleted, ...evictedTrackedPaths])].sort(),
                rejectedPaths,
                snapshot,
            }
        );
    };

    const uniqueValidPaths = new Set([...validChanged, ...validDeleted]);
    const triggersMetadataFallback = forceMetadataFallback || [...uniqueValidPaths].some((rel) => isCompilerMetadataFile(rel));
    const triggersBatchFallback = uniqueValidPaths.size > effectiveBatchLimit;

    if (triggersMetadataFallback || triggersBatchFallback) {
        return runFullFallback(triggersMetadataFallback ? 'metadata_changed' : 'batch_limit_exceeded');
    }

    const appliedChanged = [];
    const appliedDeleted = [...evictedTrackedPaths];

    for (const relPath of [...validDeleted].sort()) {
        if (stagedFiles.delete(relPath)) {
            stagedHashes.delete(relPath);
            appliedDeleted.push(relPath);
        }
    }

    for (const relPath of [...validChanged].sort()) {
        const cls = classifyWorkspaceFile(relPath, { resolvedRoot, dataDirCache });
        const absPath = path.join(resolvedRoot, relPath);
        const chain = hasSymlinkInChain(resolvedRoot, relPath);
        if (chain.error) {
            rejectedPaths.push({
                path: sanitizeSafeLabel(relPath),
                reason: 'fs_error',
                code: chain.error.code || 'FS_ERROR',
            });
            continue;
        }
        if (chain.isSymlink) {
            if (stagedFiles.delete(relPath)) {
                stagedHashes.delete(relPath);
                appliedDeleted.push(relPath);
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
            rejectedPaths.push({ path: sanitizeSafeLabel(relPath), reason: 'symlink_rejected' });
            continue;
        }
        if (!chain.exists) {
            if (stagedFiles.delete(relPath)) {
                stagedHashes.delete(relPath);
                appliedDeleted.push(relPath);
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
            continue;
        }
        if (!chain.stat || !chain.stat.isFile()) {
            if (stagedFiles.delete(relPath)) {
                stagedHashes.delete(relPath);
                appliedDeleted.push(relPath);
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
            continue;
        }
        if (!cls.supported) continue;

        let realEntry;
        try {
            realEntry = fs.realpathSync(absPath);
        } catch (err) {
            if (isAbsenceError(err)) {
                if (stagedFiles.delete(relPath)) {
                    stagedHashes.delete(relPath);
                    appliedDeleted.push(relPath);
                    validChanged.delete(relPath);
                    validDeleted.add(relPath);
                }
            } else {
                rejectedPaths.push({
                    path: sanitizeSafeLabel(relPath),
                    reason: 'fs_error',
                    code: err?.code || 'FS_ERROR',
                });
            }
            continue;
        }
        if (!isInsideRoot(resolvedRoot, realEntry)) {
            if (stagedFiles.delete(relPath)) {
                stagedHashes.delete(relPath);
                appliedDeleted.push(relPath);
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
            rejectedPaths.push({ path: sanitizeSafeLabel(relPath), reason: 'symlink_escape' });
            continue;
        }

        if ((!chain.stat.size && !/^__init__\.pyi?$/i.test(path.posix.basename(relPath))) || chain.stat.size > MAX_FILE_BYTES) {
            if (stagedFiles.delete(relPath)) {
                stagedHashes.delete(relPath);
                appliedDeleted.push(relPath);
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
            continue;
        }

        let buf;
        try {
            buf = fs.readFileSync(realEntry);
        } catch (err) {
            if (isAbsenceError(err)) {
                if (stagedFiles.delete(relPath)) {
                    stagedHashes.delete(relPath);
                    appliedDeleted.push(relPath);
                    validChanged.delete(relPath);
                    validDeleted.add(relPath);
                }
            } else {
                rejectedPaths.push({
                    path: sanitizeSafeLabel(relPath),
                    reason: 'fs_error',
                    code: err?.code || 'FS_ERROR',
                });
            }
            continue;
        }
        if (buf.includes(0)) {
            if (stagedFiles.delete(relPath)) {
                stagedHashes.delete(relPath);
                appliedDeleted.push(relPath);
                validChanged.delete(relPath);
                validDeleted.add(relPath);
            }
            continue;
        }

        const digest = sha256Hex(buf);
        if (stagedHashes.get(relPath) === digest) {
            continue;
        }

        const isNewFile = !stagedFiles.has(relPath);
        if (isNewFile && stagedFiles.size >= snapshot.maxFiles) {
            rejectedPaths.push({ path: sanitizeSafeLabel(relPath), reason: 'max_files_reached' });
            continue;
        }

        stagedFiles.set(cls.relPath, {
            relPath: cls.relPath,
            isEnvTemplate: cls.isEnvTemplate,
            isCode: cls.isCode,
            isMarkdown: cls.isMarkdown,
            text: buf.toString('utf8'),
        });
        stagedHashes.set(cls.relPath, digest);
        appliedChanged.push(cls.relPath);
    }

    if (wasAtMaxFiles && appliedDeleted.length > 0) {
        return runFullFallback('max_files_backfill');
    }

    if (appliedChanged.length === 0 && appliedDeleted.length === 0) {
        return okEnvelope(
            TOOL_DELTA,
            'No content changes detected.',
            {
                mode: 'noop',
                graph: prevGraph,
                diff: emptyGraphDiff(),
                changedFiles: [],
                deletedFiles: [],
                rejectedPaths,
                snapshot,
            }
        );
    }

    const nextGraph = compileDiscoveredFilesToGraph([...stagedFiles.values()], {
        workspaceName: snapshot.workspaceName,
        metadata: snapshot.metadata,
        workspacePrefix: snapshot.workspacePrefix,
    });
    const diff = diffGraphs(prevGraph, nextGraph);
    snapshot.discoveredFilesByRelPath = stagedFiles;
    snapshot.sha256ByRelPath = stagedHashes;
    snapshot.graph = nextGraph;
    snapshot.updatedAt = new Date().toISOString();

    return okEnvelope(
        TOOL_DELTA,
        `Applied delta (${appliedChanged.length} changed, ${appliedDeleted.length} deleted): +${diff.addedNodes.length}/~${diff.updatedNodes.length}/-${diff.removedNodeIds.length} nodes.`,
        {
            mode: 'delta',
            graph: nextGraph,
            diff,
            changedFiles: appliedChanged,
            deletedFiles: appliedDeleted,
            rejectedPaths,
            snapshot,
        }
    );
}
