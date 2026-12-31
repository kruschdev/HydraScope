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
const MAX_SEED_FILES = 10_000;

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

function isAbsenceError(err) {
    return Boolean(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'));
}

function isRelevantRelPath(relPath, resolvedRoot = null, { allowEmptyDataDir = false } = {}) {
    if (!relPath) return false;
    const normalized = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!normalized) return false;
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) return false;
    const dirSegments = segments.slice(0, -1);
    let dirPrefix = '';
    let hasDataSegment = false;
    for (const seg of dirSegments) {
        dirPrefix = dirPrefix ? `${dirPrefix}/${seg}` : seg;
        if (seg === 'data') {
            hasDataSegment = true;
            if (allowEmptyDataDir) continue;
        }
        const absSeg = resolvedRoot ? path.join(resolvedRoot, dirPrefix) : null;
        if (!shouldWatchDirectoryName(seg, absSeg, dirPrefix)) return false;
    }
    if (/\.html(?:\.hydrascope-manifest\.json)?$/i.test(normalized) || isCompilerMetadataFile(normalized)) {
        return true;
    }
    if (hasDataSegment && allowEmptyDataDir) {
        // Check extension/skip rules without live data/ emptiness check.
        const synth = segments.map((s) => (s === 'data' ? '__data__' : s)).join('/');
        return classifyWorkspaceFile(synth).supported;
    }
    return classifyWorkspaceFile(normalized, resolvedRoot ? { resolvedRoot } : {}).supported;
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
    let generation = 0;
    let watchers = [];
    const watchedDirs = new Set();
    const watchedDirMeta = new Map();
    const pendingPaths = new Set();
    const trackedDataPaths = new Set();
    const trackedFiles = new Set();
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

    function scheduleFlush(gen = generation) {
        if (pendingPaths.size > effectiveBatchLimit * 4) {
            // Bounded memory guard during massive bursts; flush immediately.
            clearDebounceTimer();
            void flushNow(gen);
            return;
        }
        clearDebounceTimer();
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            if (cancelled || !active || gen !== generation) return;
            void flushNow(gen);
        }, effectiveDebounceMs);
        if (typeof debounceTimer.unref === 'function') {
            debounceTimer.unref();
        }
    }

    function seedTrackedFiles(absDir, depth = 0, gen = generation) {
        if (cancelled || !active || gen !== generation || depth > MAX_WATCH_TREE_DEPTH) return;
        if (trackedFiles.size >= MAX_SEED_FILES) return;
        let entries;
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (cancelled || !active || gen !== generation || trackedFiles.size >= MAX_SEED_FILES) return;
            if (entry.isSymbolicLink()) continue;
            const childAbs = path.join(absDir, entry.name);
            const childRel = path.relative(resolvedRoot, childAbs).split(path.sep).join('/');
            if (entry.isDirectory()) {
                if (!shouldWatchDirectoryName(entry.name, childAbs, childRel) && !trackedHtmlInput(childRel, true)) {
                    continue;
                }
                seedTrackedFiles(childAbs, depth + 1, gen);
            } else if (entry.isFile()) {
                if (isRelevantRelPath(childRel, resolvedRoot) || trackedHtmlInput(childRel)) {
                    trackedFiles.add(childRel);
                    if (/(?:^|\/)data\//.test(childRel)) trackedDataPaths.add(childRel);
                }
            }
        }
    }

    function inspectAncestorChain(relPath) {
        const parts = relPath.split('/').filter(Boolean);
        let current = resolvedRoot;
        for (let i = 0; i < parts.length - 1; i++) {
            current = path.join(current, parts[i]);
            let st;
            try {
                st = fs.lstatSync(current);
            } catch (err) {
                if (isAbsenceError(err)) {
                    return { isSymlink: false, notDir: false, absent: true, error: null, ancestorRel: null };
                }
                return { isSymlink: false, notDir: false, absent: false, error: err, ancestorRel: null };
            }
            if (st.isSymbolicLink()) {
                return {
                    isSymlink: true,
                    notDir: false,
                    absent: false,
                    error: null,
                    ancestorRel: parts.slice(0, i + 1).join('/'),
                };
            }
            if (!st.isDirectory()) {
                return {
                    isSymlink: false,
                    notDir: true,
                    absent: false,
                    error: null,
                    ancestorRel: parts.slice(0, i + 1).join('/'),
                };
            }
        }
        return { isSymlink: false, notDir: false, absent: false, error: null, ancestorRel: null };
    }

    function reconcileTrackedSubtree(relPath) {
        const prefix = `${relPath}/`;
        let added = 0;
        for (const tracked of trackedFiles) {
            if (tracked === relPath || tracked.startsWith(prefix)) {
                pendingPaths.add(tracked);
                added += 1;
            }
        }
        for (const tracked of trackedDataPaths) {
            if (tracked === relPath || tracked.startsWith(prefix)) {
                pendingPaths.add(tracked);
                added += 1;
            }
        }
        return added;
    }

    function enqueueTreeFiles(absDir, depth = 0, gen = generation) {
        if (cancelled || !active || gen !== generation || depth > MAX_WATCH_TREE_DEPTH) return;
        let entries;
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (cancelled || !active || gen !== generation) return;
            if (entry.isSymbolicLink()) continue;
            const childAbs = path.join(absDir, entry.name);
            const childRel = path.relative(resolvedRoot, childAbs).split(path.sep).join('/');
            if (entry.isDirectory()) {
                if (!shouldWatchDirectoryName(entry.name, childAbs, childRel) && !trackedHtmlInput(childRel, true)) {
                    continue;
                }
                enqueueTreeFiles(childAbs, depth + 1, gen);
            } else if (entry.isFile()) {
                if (isRelevantRelPath(childRel, resolvedRoot) || trackedHtmlInput(childRel)) {
                    trackedFiles.add(childRel);
                    if (/(?:^|\/)data\//.test(childRel)) trackedDataPaths.add(childRel);
                    pendingPaths.add(childRel);
                }
            }
        }
    }

    function detachSubtree(absRoot) {
        const prefix = absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep;
        for (const dir of watchedDirs) {
            if (dir === absRoot || dir.startsWith(prefix)) {
                const meta = watchedDirMeta.get(dir);
                detachWatcher(dir, meta?.watcher);
            }
        }
    }

    function handleWatchEvent(_eventType, rawFilename, baseAbsDir = resolvedRoot, gen = generation) {
        if (gen !== generation || !active || cancelled || !rawFilename) return;
        const relFromBase = String(rawFilename);
        const absCandidate = path.resolve(baseAbsDir, relFromBase);
        if (!isInsideRoot(resolvedRoot, absCandidate)) {
            return;
        }
        const relPath = path.relative(resolvedRoot, absCandidate).split(path.sep).join('/');
        if (!relPath) return;

        // When using per-directory non-recursive fallback, track newly created or replaced subdirectories.
        if (degraded) {
            try {
                const st = fs.lstatSync(absCandidate);
                if (st.isDirectory() && !st.isSymbolicLink()) {
                    const prevMeta = watchedDirMeta.get(absCandidate);
                    const replaced = prevMeta && (prevMeta.ino !== st.ino || prevMeta.dev !== st.dev);
                    if (replaced) {
                        detachSubtree(absCandidate);
                    }
                    if (!watchedDirs.has(absCandidate) || replaced) {
                        reconcileTrackedSubtree(relPath);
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
                            attachFallbackWatchTree(absCandidate, segs.length, gen);
                            enqueueTreeFiles(absCandidate, segs.length, gen);
                        }
                        if (pendingPaths.size > 0) scheduleFlush(gen);
                        return;
                    }
                } else if (watchedDirs.has(absCandidate)) {
                    detachSubtree(absCandidate);
                    reconcileTrackedSubtree(relPath);
                    if (pendingPaths.size > 0) scheduleFlush(gen);
                    if (st.isSymbolicLink()) return;
                } else if (st.isSymbolicLink() && reconcileTrackedSubtree(relPath) > 0) {
                    scheduleFlush(gen);
                    return;
                }
            } catch (err) {
                if (isAbsenceError(err) && watchedDirs.has(absCandidate)) {
                    detachSubtree(absCandidate);
                    reconcileTrackedSubtree(relPath);
                    if (pendingPaths.size > 0) scheduleFlush(gen);
                } else if (!isAbsenceError(err)) {
                    const ancestor = inspectAncestorChain(relPath);
                    if (ancestor.isSymlink && ancestor.ancestorRel) {
                        detachSubtree(path.join(resolvedRoot, ancestor.ancestorRel));
                        if (reconcileTrackedSubtree(ancestor.ancestorRel) > 0) {
                            scheduleFlush(gen);
                            return;
                        }
                    }
                }
                // File may have been deleted; let it flow through normal classification.
            }
        } else {
            try {
                const st = fs.lstatSync(absCandidate);
                if (st.isSymbolicLink() && reconcileTrackedSubtree(relPath) > 0) {
                    scheduleFlush(gen);
                    return;
                }
            } catch (err) {
                if (isAbsenceError(err) && reconcileTrackedSubtree(relPath) > 0) {
                    scheduleFlush(gen);
                    return;
                }
                if (!isAbsenceError(err)) {
                    const ancestor = inspectAncestorChain(relPath);
                    if (ancestor.isSymlink && ancestor.ancestorRel) {
                        if (reconcileTrackedSubtree(ancestor.ancestorRel) > 0) {
                            scheduleFlush(gen);
                            return;
                        }
                    }
                }
            }
        }

        const isKnownDataPath = trackedDataPaths.has(relPath);
        let isRelevant = isRelevantRelPath(relPath, resolvedRoot) || trackedHtmlInput(relPath);
        if (!isRelevant && (isKnownDataPath || /(?:^|\/)data\//.test(relPath))) {
            let absentOrNonFile = false;
            try {
                const st = fs.lstatSync(absCandidate);
                absentOrNonFile = st.isSymbolicLink() || st.isDirectory() || !st.isFile();
            } catch (err) {
                absentOrNonFile = isAbsenceError(err);
            }
            if ((absentOrNonFile || isKnownDataPath) && isRelevantRelPath(relPath, resolvedRoot, { allowEmptyDataDir: true })) {
                isRelevant = true;
            }
        }
        if (!isRelevant) return;

        trackedFiles.add(relPath);
        if (/(?:^|\/)data\//.test(relPath)) trackedDataPaths.add(relPath);
        pendingPaths.add(relPath);
        scheduleFlush(gen);
    }

    function detachWatcher(absDir, watcher) {
        const currentMeta = watchedDirMeta.get(absDir);
        if (!watcher || !currentMeta || currentMeta.watcher === watcher) {
            watchedDirs.delete(absDir);
            watchedDirMeta.delete(absDir);
        }
        if (watcher) {
            watchers = watchers.filter((w) => w !== watcher);
            try {
                watcher.close();
            } catch {
                // Ignore close errors during detach.
            }
        }
    }

    function attachDirWatcher(absDir, gen = generation) {
        if (cancelled || !active || gen !== generation) return;
        if (watchedDirs.has(absDir)) return;
        if (watchers.length >= MAX_FALLBACK_WATCHERS) {
            degraded = true;
            reportError(new Error(`Exceeded fallback watcher limit (${MAX_FALLBACK_WATCHERS})`));
            return;
        }
        let dirStat = null;
        try {
            dirStat = fs.lstatSync(absDir);
            if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;
        } catch (err) {
            if (!isAbsenceError(err)) reportError(err);
            return;
        }
        if (cancelled || !active || gen !== generation) return;
        try {
            const w = fs.watch(absDir, { persistent: false }, (eventType, filename) => {
                if (gen !== generation || cancelled || !active) return;
                if (watchedDirMeta.get(absDir)?.watcher !== w) return;
                handleWatchEvent(eventType, filename, absDir, gen);
            });
            w.on('error', (err) => {
                if (gen !== generation || cancelled || !active) return;
                if (watchedDirMeta.get(absDir)?.watcher !== w) return;
                detachWatcher(absDir, w);
                reportError(err);
            });
            if (cancelled || !active || gen !== generation) {
                try { w.close(); } catch { /* ignore */ }
                return;
            }
            watchedDirs.add(absDir);
            watchedDirMeta.set(absDir, { watcher: w, dev: dirStat.dev, ino: dirStat.ino });
            watchers.push(w);
        } catch (err) {
            degraded = true;
            reportError(err);
        }
    }

    function attachFallbackWatchTree(absDir, depth = 0, gen = generation) {
        if (cancelled || !active || gen !== generation) return;
        if (depth > MAX_WATCH_TREE_DEPTH || watchers.length >= MAX_FALLBACK_WATCHERS) {
            degraded = true;
            return;
        }
        attachDirWatcher(absDir, gen);
        if (cancelled || !active || gen !== generation) return;
        let entries;
        try {
            entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (cancelled || !active || gen !== generation) return;
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const childAbs = path.join(absDir, entry.name);
            const childRel = path.relative(resolvedRoot, childAbs).split(path.sep).join('/');
            if (!shouldWatchDirectoryName(entry.name, childAbs, childRel) &&
                !trackedHtmlInput(childRel, true)) continue;
            attachFallbackWatchTree(childAbs, depth + 1, gen);
        }
    }

    function classifyPending(paths) {
        const changedPaths = [];
        const deletedPaths = [];
        for (const relPath of paths) {
            const ancestor = inspectAncestorChain(relPath);
            if (ancestor.isSymlink || ancestor.notDir || ancestor.absent) {
                trackedFiles.delete(relPath);
                trackedDataPaths.delete(relPath);
                deletedPaths.push(relPath);
                continue;
            }
            if (ancestor.error) {
                reportError(ancestor.error);
                continue;
            }
            const absPath = path.join(resolvedRoot, relPath);
            let st;
            try {
                st = fs.lstatSync(absPath);
            } catch (err) {
                if (isAbsenceError(err)) {
                    trackedFiles.delete(relPath);
                    trackedDataPaths.delete(relPath);
                    deletedPaths.push(relPath);
                } else {
                    reportError(err);
                }
                continue;
            }
            if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
                trackedFiles.delete(relPath);
                trackedDataPaths.delete(relPath);
                deletedPaths.push(relPath);
                continue;
            }
            try {
                const realEntry = fs.realpathSync(absPath);
                if (!isInsideRoot(resolvedRoot, realEntry)) {
                    if (trackedFiles.has(relPath) || trackedDataPaths.has(relPath)) {
                        trackedFiles.delete(relPath);
                        trackedDataPaths.delete(relPath);
                        deletedPaths.push(relPath);
                    }
                    continue;
                }
            } catch (err) {
                if (isAbsenceError(err)) {
                    trackedFiles.delete(relPath);
                    trackedDataPaths.delete(relPath);
                    deletedPaths.push(relPath);
                } else {
                    reportError(err);
                }
                continue;
            }
            trackedFiles.add(relPath);
            changedPaths.push(relPath);
        }
        return { changedPaths, deletedPaths };
    }

    function flushNow(gen = generation) {
        clearDebounceTimer();
        if (pendingPaths.size === 0 || cancelled || !active || gen !== generation) {
            return flushChain;
        }
        const batch = [...pendingPaths].sort();
        pendingPaths.clear();

        const next = flushChain.then(async () => {
            if (cancelled || !active || gen !== generation) return;
            const { changedPaths, deletedPaths } = classifyPending(batch);
            if (changedPaths.length === 0 && deletedPaths.length === 0) return;
            if (cancelled || !active || gen !== generation) return;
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
        generation += 1;
        const gen = generation;
        active = true;
        cancelled = false;
        degraded = false;
        lastError = null;
        trackedFiles.clear();
        trackedDataPaths.clear();
        seedTrackedFiles(resolvedRoot, 0, gen);

        try {
            let rootStatNow = null;
            try {
                rootStatNow = fs.lstatSync(resolvedRoot);
            } catch {
                rootStatNow = null;
            }
            const rootWatcher = fs.watch(
                resolvedRoot,
                { recursive: true, persistent: false },
                (eventType, filename) => {
                    if (gen !== generation || cancelled || !active) return;
                    const currentMeta = watchedDirMeta.get(resolvedRoot);
                    if (currentMeta && currentMeta.watcher !== rootWatcher) return;
                    handleWatchEvent(eventType, filename, resolvedRoot, gen);
                }
            );
            rootWatcher.on('error', (err) => {
                if (gen !== generation || cancelled || !active) return;
                const currentMeta = watchedDirMeta.get(resolvedRoot);
                if (currentMeta && currentMeta.watcher !== rootWatcher) return;
                detachWatcher(resolvedRoot, rootWatcher);
                degraded = true;
                reportError(err);
                if (gen !== generation || cancelled || !active) return;
                attachFallbackWatchTree(resolvedRoot, 0, gen);
                if (watchers.length === 0 && gen === generation && !cancelled) {
                    active = false;
                }
            });
            if (cancelled || !active || gen !== generation) {
                try { rootWatcher.close(); } catch { /* ignore */ }
                return getStatus();
            }
            watchers.push(rootWatcher);
            watchedDirs.add(resolvedRoot);
            if (rootStatNow) {
                watchedDirMeta.set(resolvedRoot, { watcher: rootWatcher, dev: rootStatNow.dev, ino: rootStatNow.ino });
            }
        } catch (err) {
            degraded = true;
            reportError(err);
            if (cancelled || !active || gen !== generation) {
                return getStatus();
            }
            attachFallbackWatchTree(resolvedRoot, 0, gen);
            if (watchers.length === 0 && gen === generation && !cancelled) {
                active = false;
            }
        }

        return getStatus();
    }

    function cancel() {
        generation += 1;
        active = false;
        cancelled = true;
        clearDebounceTimer();
        const toClose = watchers;
        watchers = [];
        watchedDirs.clear();
        watchedDirMeta.clear();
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
