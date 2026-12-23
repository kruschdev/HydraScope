/**
 * @module engines/workspace-watcher
 * @description Debounced, leak-safe Node 22 file watcher for incremental HydraScope delta updates.
 * Filters skipped/hidden directories, rejects symlinks, coalesces rapid write bursts into a single
 * serialized `onDelta` callback, and tears down cleanly without dangling handles.
 */

import fs from 'node:fs';
import path from 'node:path';
import { scrubSensitiveText } from '../utils/scrubber.js';
import {
    SKIPPED_DIRS,
    classifyWorkspaceFile,
    isCompilerMetadataFile,
    shouldSkipDataDirectory,
} from './repo-compiler.js';
import { DEFAULT_MAX_DELTA_BATCH } from './delta-compiler.js';

const MAX_WATCH_TREE_DEPTH = 16;
const MAX_FALLBACK_WATCHERS = 512;

function isInsideRoot(resolvedRoot, candidateAbs) {
    if (candidateAbs === resolvedRoot) return true;
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    return candidateAbs.startsWith(prefix);
}

function sanitizeError(err) {
    const raw = err?.code ? `${err.code}: ${err.message || ''}` : err?.message || String(err || '');
    return scrubSensitiveText(raw).trim().slice(0, 240);
}

function shouldWatchDirectoryName(name, absDirPath = null, relDirPath = '') {
    if (!name || name.startsWith('.')) return false;
    if (SKIPPED_DIRS.has(name)) return false;
    if (name === 'data' && absDirPath) {
        return !shouldSkipDataDirectory(absDirPath, relDirPath);
    }
    return true;
}

function isRelevantRelPath(relPath, resolvedRoot = null) {
    if (!relPath) return false;
    const normalized = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    if (!normalized) return false;
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) return false;
    const dirSegments = segments.slice(0, -1);
    let dirPrefix = '';
    for (const seg of dirSegments) {
        dirPrefix = dirPrefix ? `${dirPrefix}/${seg}` : seg;
        const absSeg = resolvedRoot ? path.join(resolvedRoot, dirPrefix) : null;
        if (!shouldWatchDirectoryName(seg, absSeg, dirPrefix)) return false;
    }
    return /\.html(?:\.hydrascope-manifest\.json)?$/i.test(normalized) || isCompilerMetadataFile(normalized) || classifyWorkspaceFile(normalized, resolvedRoot ? { resolvedRoot } : {}).supported;
}

/**
 * Create a debounced filesystem watcher bound to `targetDir`.
 * Throws synchronously on invalid or non-directory `targetDir` (caller configuration error).
 *
 * @param {object} options
 * @param {string} options.targetDir
 * @param {number} [options.debounceMs=250]
 * @param {number} [options.maxDeltaBatch=200]
 * @param {(payload: { changedPaths: string[], deletedPaths: string[] }) => Promise<unknown>|unknown} options.onDelta
 * @param {(message: string) => void} [options.onError]
 */
export function createWorkspaceWatcher({
    targetDir,
    debounceMs = 250,
    maxDeltaBatch = DEFAULT_MAX_DELTA_BATCH,
    trackedHtmlInput = () => false,
    onDelta,
    onError,
} = {}) {
    if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
        throw new Error('targetDir is required for createWorkspaceWatcher');
    }
    const resolvedRoot = fs.realpathSync(path.resolve(targetDir.trim()));
    const rootStat = fs.statSync(resolvedRoot);
    if (!rootStat.isDirectory()) {
        throw new Error('targetDir must be a directory');
    }

    const effectiveDebounceMs = Math.max(20, Math.min(Number(debounceMs) || 250, 10_000));
    const effectiveBatchLimit = Math.max(
        1,
        Math.min(Number(maxDeltaBatch) || DEFAULT_MAX_DELTA_BATCH, 5000)
    );
    const targetDirName = scrubSensitiveText(path.basename(resolvedRoot) || 'workspace').trim() || 'workspace';

    let active = false;
    let degraded = false;
    let cancelled = false;
    let watchers = [];
    const watchedDirs = new Set();
    const pendingPaths = new Set();
    let debounceTimer = null;
    let flushChain = Promise.resolve();
    let eventsProcessed = 0;
    let lastFlushAt = null;
    let lastError = null;

    function reportError(err) {
        lastError = sanitizeError(err);
        if (typeof onError === 'function') {
            try {
                onError(lastError);
            } catch {
                // Swallow observer error to protect watcher teardown.
            }
        }
    }

    function clearDebounceTimer() {
        if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
    }

    function handleWatchEvent(_eventType, rawFilename, baseAbsDir = resolvedRoot) {
        if (!active || !rawFilename) return;
        const relFromBase = String(rawFilename);
        const absCandidate = path.resolve(baseAbsDir, relFromBase);
        if (!isInsideRoot(resolvedRoot, absCandidate)) {
            return;
        }
        const relPath = path.relative(resolvedRoot, absCandidate).split(path.sep).join('/');
        if (!relPath) return;

        // When using per-directory non-recursive fallback, pick up newly created subdirectories.
        if (degraded && !watchedDirs.has(absCandidate)) {
            try {
                const st = fs.lstatSync(absCandidate);
                if (st.isDirectory() && !st.isSymbolicLink()) {
                    const segs = relPath.split('/');
                    let dirPrefix = '';
                    let watchable = true;
                    for (const seg of segs) {
                        dirPrefix = dirPrefix ? `${dirPrefix}/${seg}` : seg;
                        if (!shouldWatchDirectoryName(seg, path.join(resolvedRoot, dirPrefix), dirPrefix)) {
                            watchable = false;
                            break;
                        }
                    }
                    if (watchable || trackedHtmlInput(relPath, true)) {
                        attachFallbackWatchTree(absCandidate, segs.length);
                    }
                    return;
                }
            } catch {
                // File may have been deleted; let it flow through normal classification.
            }
        }

        if (!isRelevantRelPath(relPath, resolvedRoot) && !trackedHtmlInput(relPath)) return;

        pendingPaths.add(relPath);
        if (pendingPaths.size > effectiveBatchLimit * 4) {
            // Bounded memory guard during massive bursts; flush immediately.
            clearDebounceTimer();
            void flushNow();
            return;
        }
        clearDebounceTimer();
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void flushNow();
        }, effectiveDebounceMs);
        if (typeof debounceTimer.unref === 'function') {
            debounceTimer.unref();
        }
    }

    function detachWatcher(absDir, watcher) {
        watchedDirs.delete(absDir);
        watchers = watchers.filter((w) => w !== watcher);
        try {
            watcher.close();
        } catch {
            // Ignore close errors during detach.
        }
    }

    function attachDirWatcher(absDir) {
        if (watchedDirs.has(absDir)) return;
        if (watchers.length >= MAX_FALLBACK_WATCHERS) {
            degraded = true;
            reportError(new Error(`Exceeded fallback watcher limit (${MAX_FALLBACK_WATCHERS})`));
            return;
        }
        try {
            const w = fs.watch(absDir, { persistent: false }, (eventType, filename) => {
                handleWatchEvent(eventType, filename, absDir);
            });
            w.on('error', (err) => {
                detachWatcher(absDir, w);
                reportError(err);
            });
            watchedDirs.add(absDir);
            watchers.push(w);
        } catch (err) {
            degraded = true;
            reportError(err);
        }
    }

    function attachFallbackWatchTree(absDir, depth = 0) {
        if (depth > MAX_WATCH_TREE_DEPTH || watchers.length >= MAX_FALLBACK_WATCHERS) {
            degraded = true;
            return;
        }
        attachDirWatcher(absDir);
        let entries;
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const childAbs = path.join(absDir, entry.name);
            const childRel = path.relative(resolvedRoot, childAbs).split(path.sep).join('/');
            if (!shouldWatchDirectoryName(entry.name, childAbs, childRel) &&
                !trackedHtmlInput(childRel, true)) continue;
            attachFallbackWatchTree(childAbs, depth + 1);
        }
    }

    function classifyPending(paths) {
        const changedPaths = [];
        const deletedPaths = [];
        for (const relPath of paths) {
            const absPath = path.join(resolvedRoot, relPath);
            let st;
            try {
                st = fs.lstatSync(absPath);
            } catch {
                deletedPaths.push(relPath);
                continue;
            }
            if (st.isSymbolicLink() || st.isDirectory()) continue;
            if (!st.isFile()) continue;
            try {
                const realEntry = fs.realpathSync(absPath);
                if (!isInsideRoot(resolvedRoot, realEntry)) {
                    continue;
                }
            } catch {
                deletedPaths.push(relPath);
                continue;
            }
            changedPaths.push(relPath);
        }
        return { changedPaths, deletedPaths };
    }

    function flushNow() {
        clearDebounceTimer();
        if (pendingPaths.size === 0) {
            return flushChain;
        }
        const batch = [...pendingPaths].sort();
        pendingPaths.clear();

        const next = flushChain.then(async () => {
            if (cancelled || !active) return;
            const { changedPaths, deletedPaths } = classifyPending(batch);
            if (changedPaths.length === 0 && deletedPaths.length === 0) return;
            if (cancelled || !active) return;
            eventsProcessed += 1;
            lastFlushAt = new Date().toISOString();
            if (typeof onDelta === 'function') {
                await onDelta({ changedPaths, deletedPaths });
            }
        }).catch((err) => {
            reportError(err);
        });
        flushChain = next;
        return next;
    }

    function start() {
        if (active) return getStatus();
        active = true;
        cancelled = false;
        degraded = false;
        lastError = null;

        try {
            const rootWatcher = fs.watch(
                resolvedRoot,
                { recursive: true, persistent: false },
                (eventType, filename) => {
                    handleWatchEvent(eventType, filename, resolvedRoot);
                }
            );
            rootWatcher.on('error', (err) => {
                detachWatcher(resolvedRoot, rootWatcher);
                reportError(err);
            });
            watchers.push(rootWatcher);
            watchedDirs.add(resolvedRoot);
        } catch (err) {
            degraded = true;
            reportError(err);
            attachFallbackWatchTree(resolvedRoot, 0);
        }

        return getStatus();
    }

    function cancel() {
        active = false;
        cancelled = true;
        clearDebounceTimer();
        const toClose = watchers;
        watchers = [];
        watchedDirs.clear();
        for (const w of toClose) {
            try {
                w.close();
            } catch {
                // Ignore close errors during shutdown.
            }
        }
        pendingPaths.clear();
    }

    async function stop({ awaitFlush = true } = {}) {
        cancel();
        if (awaitFlush) {
            await flushChain;
        }
        return getStatus();
    }

    function getStatus() {
        return {
            active,
            degraded,
            targetDirName,
            debounceMs: effectiveDebounceMs,
            pendingCount: pendingPaths.size,
            eventsProcessed,
            lastFlushAt,
            lastError,
        };
    }

    return Object.freeze({
        start,
        cancel,
        stop,
        flushNow,
        getStatus,
    });
}
