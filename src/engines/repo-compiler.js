/**
 * @module engines/repo-compiler
 * @description Structural repository compiler that transforms raw code, ADR, invariant,
 * environment template, incident, and PR artifacts (or live filesystem directories)
 * into HydraScope typed property graphs and pre-flight domain ontologies.
 */

import fs from 'node:fs';
import { scanTypeScript, getImportKinds } from './typescript.js';
import { createTypeScriptResolver } from './typescript-resolution.js';
import { scanPython, createPythonResolver } from './python.js';
import path from 'node:path';
import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import { FORBIDDEN_OBJECT_KEYS, scrubSensitiveText } from '../utils/scrubber.js';

let toolkitTreeSitter = null;
try {
    toolkitTreeSitter = await import('@krusch/toolkit/treesitter');
} catch {
    toolkitTreeSitter = null;
}

const TOOL_NAME = 'hydrascope.compile_dir';
export const MAX_FILE_BYTES = 131072; // 128 KiB


// Configuration is compiler input only. Never follow a user-provided path to disk.
const MAX_METADATA_FILES = 1024;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const METADATA_NAME = /^(?:[jt]sconfig[^/]*\.json|package\.json|pyproject\.toml|cargo\.toml)$/i;
const JS_SOURCE = /\.[cm]?[jt]sx?$/i;
const PY_SOURCE = /\.pyi?$/i;

function readCompilerMetadata(dir, root, entries, budget) {
    const { metadata } = budget;
    for (const entry of entries) {
        if (budget.files >= MAX_METADATA_FILES || budget.bytes >= MAX_METADATA_BYTES) break;
        if (!entry.isFile() || !METADATA_NAME.test(entry.name)) continue;
        budget.files++;
        const name = path.join(dir, entry.name);
        let fd;
        try {
            fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
            budget.bytes += stat.size;
            if (budget.bytes > MAX_METADATA_BYTES) break;
            const key = path.relative(root, name).split(path.sep).join('/');
            const lowerEntryName = entry.name.toLowerCase();
            metadata.set(
                key,
                lowerEntryName === 'pyproject.toml' || lowerEntryName === 'cargo.toml'
                    ? ''
                    : fs.readFileSync(fd, 'utf8')
            );
        } catch {
            // Optional unreadable config cannot prevent compilation.
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    }
}

// Only inspect ancestor manifests after locating the nearest actual repository.
// Never follow a gitdir pointer, symlink, extends or references path.
function readWorkspaceScope(root, budget, boundary) {
    const ancestors = [];
    let dir = root;
    for (let depth = 0; depth <= 8; depth++) {
        const parent = path.dirname(dir);
        if (dir === parent) break;
        try {
            const git = fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false });
            if (git) {
                if (!git.isDirectory() && !git.isFile()) break;
                for (const ancestor of ancestors) {
                    try {
                        readCompilerMetadata(ancestor, root, fs.readdirSync(ancestor, { withFileTypes: true }), budget);
                    } catch {
                        // Tolerate unreadable ancestor directories (e.g. 0711).
                    }
                }
                return path.relative(dir, root).split(path.sep).join('/');
            }
        } catch {
            break;
        }
        if (dir === boundary) break;
        ancestors.push(parent);
        dir = parent;
    }
    return '';
}

export const SKIPPED_DIRS = Object.freeze(new Set([
    '.git',
    'node_modules',
    'dist',
    'build',
    '.next',
    'coverage',
    '.cache',
    '.turbo',
    '__pycache__',
    '.venv',
    'venv',
    'vendor',
    'logs',
]));

const CODE_EXTENSIONS = new Set([
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.mts',
    '.cts',
    '.d.ts',
    '.tsx',
    '.jsx',
    '.py',
    '.pyi',
    '.php',
    '.java',
    '.cs',
    '.go',
    '.rb',
    '.rs',
    '.kt',
    '.kts',
    '.yaml',
    '.yml',
]);
const SOURCE_CODE_EXTENSIONS = new Set([
    '.kt',
    '.kts',
    '.java',
    '.ts',
    '.mts',
    '.cts',
    '.d.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.py',
    '.pyi',
    '.go',
    '.rs',
    '.cs',
    '.rb',
    '.php',
]);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx']);
const ENV_TEMPLATE_NAMES = new Set(['.env.example', '.env.sample', '.env.template']);
const SKIPPED_FILENAMES = new Set(['pnpm-lock.yaml', 'yarn.lock', 'docker-compose.override.yml']);

const KOTLIN_KEYWORD_BLOCKLIST = new Set([
    'class', 'interface', 'object', 'enum', 'data', 'sealed', 'value', 'inline',
    'inner', 'annotation', 'abstract', 'open', 'final', 'companion', 'constructor',
    'init', 'where', 'get', 'set', 'private', 'public', 'internal', 'protected',
    'override', 'suspend', 'infix', 'operator', 'tailrec', 'external', 'expect',
    'actual', 'fun', 'val', 'var', 'const', 'lateinit', 'by', 'import', 'package',
    'typealias', 'return', 'throw', 'when', 'if', 'else', 'for', 'while', 'try',
    'break', 'continue', 'do', 'super', 'this', 'typeof',
    'catch', 'finally', 'true', 'false', 'null', 'in', 'is', 'as', 'out',
]);

const KOTLIN_BOILERPLATE_SYMBOLS = new Set([
    'main', 'toString', 'equals', 'hashCode', 'copy', 'invoke', 'get', 'set',
    'id', 'of', 'from', 'empty', 'default', 'create', 'update', 'delete', 'list',
    'find', 'save', 'build', 'validate', 'parse', 'format', 'apply', 'run',
    'start', 'stop', 'close', 'init', 'value', 'name', 'type', 'status', 'size',
    'count', 'items', 'data', 'result', 'error', 'config', 'module',
]);

const KOTLIN_SOURCE_ROOT_RE = /(?:^|\/)(?:src\/[^/]+\/(?:kotlin|java)|kotlin|java|com|org)\//;

/**
 * Determine whether a file path refers to Kotlin source code (`.kt` or `.kts`).
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isKotlinPath(filePath) {
    const ext = path.posix.extname(String(filePath || '')).toLowerCase();
    return ext === '.kt' || ext === '.kts';
}

/**
 * Decide whether a directory named `data` should be skipped (runtime DB/artifact folder)
 * or traversed (source package like `com/tradesview/data` or `:data` Gradle submodule).
 *
 * @param {string} absDirPath
 * @param {string} [relDirPath='']
 * @returns {boolean}
 */
const DATA_BUILD_MANIFESTS = new Set([
    'build.gradle',
    'build.gradle.kts',
    'package.json',
    'pyproject.toml',
    'tsconfig.json',
]);

export function shouldSkipDataDirectory(absDirPath, relDirPath = '', cache = null, onDirError = null) {
    const posixRel = String(relDirPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (posixRel && KOTLIN_SOURCE_ROOT_RE.test(posixRel)) {
        return false;
    }
    const cacheKey = cache ? `${absDirPath}\0${posixRel}` : '';
    if (cache && cache.has(cacheKey)) {
        return cache.get(cacheKey);
    }
    let sawError = false;
    let firstError = null;
    let firstErrorDir = null;
    const record = (result) => {
        if (cache && !sawError) cache.set(cacheKey, result);
        return result;
    };
    let scanned = 0;
    const queue = [{ dir: absDirPath, depth: 0 }];
    while (queue.length > 0 && scanned < 200) {
        const { dir, depth } = queue.shift();
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (err) {
            if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
                sawError = true;
                if (!firstError) {
                    firstError = err;
                    firstErrorDir = dir;
                }
                if (typeof onDirError === 'function') {
                    onDirError(dir, err);
                }
            }
            continue;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (scanned >= 200) break;
            scanned += 1;
            if (entry.isSymbolicLink()) continue;
            if (entry.isFile()) {
                if (DATA_BUILD_MANIFESTS.has(entry.name)) {
                    return record(false);
                }
                const ext = path.extname(entry.name.toLowerCase());
                if (SOURCE_CODE_EXTENSIONS.has(ext)) {
                    return record(false);
                }
            } else if (
                entry.isDirectory() &&
                depth < 12 &&
                !SKIPPED_DIRS.has(entry.name) &&
                !entry.name.startsWith('.')
            ) {
                const childAbs = path.join(dir, entry.name);
                const childRel = path.posix.join(posixRel, path.relative(absDirPath, childAbs).split(path.sep).join('/'));
                if (KOTLIN_SOURCE_ROOT_RE.test(`${childRel}/`)) {
                    return record(false);
                }
                const nextItem = { dir: childAbs, depth: depth + 1 };
                if (entry.name === 'src' || entry.name === 'main' || entry.name === 'kotlin' || entry.name === 'java') {
                    queue.unshift(nextItem);
                } else {
                    queue.push(nextItem);
                }
            }
        }
    }
    if (sawError && typeof onDirError === 'function' && firstErrorDir !== absDirPath) {
        onDirError(absDirPath, firstError);
    }
    return record(true);
}

/**
 * Strip Kotlin line comments, nested block comments, and string/char literal text
 * while keeping interpolation expressions (`${...}` and `$ident`), newlines, and
 * backticked identifiers safe from quote/comment desynchronization.
 *
 * @param {string} src
 * @returns {string}
 */
function stripKotlinCommentsAndStrings(src) {
    const text = String(src || '').replace(/\r\n?/g, '\n');
    const out = [];
    const len = text.length;
    const stack = [];
    let i = 0;
    let blockDepth = 0;
    let canStartHeader = true;
    let fileAnnoPhase = 0; // 0: none, 1: after @file:, 2: inside @file:[...], 3: after @file:Name
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inHeaderLine = false;
    const pushNewline = () => {
        canStartHeader = parenDepth === 0 && bracketDepth === 0 && braceDepth === 0;
        if (fileAnnoPhase !== 2) fileAnnoPhase = 0;
        inHeaderLine = false;
        out.push('\n');
    };

    while (i < len) {
        const ch = text[i];
        const next = text[i + 1];
        const top = stack.length > 0 ? stack[stack.length - 1] : null;

        // Inside a regular or triple-quoted string literal (outside `${...}`)
        if (top && (top.type === 'line' || top.type === 'raw')) {
            if (ch === '$' && next === '{') {
                stack.push({ type: 'interp', depth: 1 });
                out.push('  ');
                i += 2;
                continue;
            }
            if (ch === '$' && /[A-Za-z_]/.test(next || '')) {
                out.push(' ');
                i += 1;
                while (i < len && /[A-Za-z0-9_]/.test(text[i])) {
                    out.push(text[i]);
                    i += 1;
                }
                continue;
            }
            if (top.type === 'raw') {
                if (ch === '"' && next === '"' && text[i + 2] === '"') {
                    while (i + 3 < len && text[i + 3] === '"') {
                        out.push(' ');
                        i += 1;
                    }
                    stack.pop();
                    out.push('   ');
                    i += 3;
                    continue;
                }
                if (ch === '\n') pushNewline();
                else out.push(' ');
                i += 1;
                continue;
            }
            // top.type === 'line'
            if (ch === '\\' && i + 1 < len) {
                if (next === '\n') {
                    stack.pop();
                    out.push(' ');
                    pushNewline();
                } else {
                    out.push(' ', ' ');
                }
                i += 2;
                continue;
            }
            if (ch === '"') {
                stack.pop();
                out.push(' ');
                i += 1;
                continue;
            }
            if (ch === '\n') {
                stack.pop();
                pushNewline();
                i += 1;
                continue;
            }
            out.push(' ');
            i += 1;
            continue;
        }

        if (blockDepth > 0) {
            if (ch === '/' && next === '*') {
                blockDepth += 1;
                out.push('  ');
                i += 2;
            } else if (ch === '*' && next === '/') {
                blockDepth -= 1;
                out.push('  ');
                i += 2;
            } else if (ch === '\n') {
                pushNewline();
                i += 1;
            } else {
                out.push(' ');
                i += 1;
            }
            continue;
        }

        // Line comment
        if (ch === '/' && next === '/') {
            while (i < len && text[i] !== '\n') {
                out.push(' ');
                i += 1;
            }
            continue;
        }

        // Nested block comment start
        if (ch === '/' && next === '*') {
            blockDepth = 1;
            out.push('  ');
            i += 2;
            continue;
        }

        // Backticked identifier: preserve single-token names (e.g. `` `in` ``) and
        // package/import header segments while blanking multi-word JUnit/Kotest titles
        // and backticked body expressions (even when adjacent to `.`).
        if (ch === '`') {
            const start = i + 1;
            let end = start;
            while (end < len && text[end] !== '`' && text[end] !== '\n') {
                end += 1;
            }
            const rawInner = text.slice(start, end);
            const hasClose = end < len && text[end] === '`';
            if (hasClose && inHeaderLine) {
                out.push('`', rawInner, '`');
            } else if (hasClose && /^[A-Za-z_]\w*$/.test(rawInner)) {
                if (KOTLIN_KEYWORD_BLOCKLIST.has(rawInner)) {
                    out.push('`', rawInner, '`');
                } else {
                    out.push(' ', rawInner, ' ');
                }
            } else {
                out.push(' ', ' '.repeat(rawInner.length));
                if (hasClose) out.push(' ');
            }
            i = hasClose ? end + 1 : end;
            continue;
        }

        if (ch === '\n') {
            pushNewline();
            i += 1;
            continue;
        }
        if (ch === ';' && stack.length === 0) {
            if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                canStartHeader = true;
                fileAnnoPhase = 0;
            }
            inHeaderLine = false;
            out.push(';');
            i += 1;
            continue;
        }
        if (stack.length === 0 && canStartHeader && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && text.startsWith('@file:', i)) {
            fileAnnoPhase = 1;
            out.push('@file:');
            i += 6;
            continue;
        }
        if (stack.length === 0 && /[A-Za-z_]/.test(ch)) {
            const ws = i;
            while (i < len && /\w/.test(text[i])) i += 1;
            const word = text.slice(ws, i);
            if (fileAnnoPhase === 1) {
                fileAnnoPhase = 3;
            } else {
                if (fileAnnoPhase === 3 && parenDepth === 0 && bracketDepth === 0) {
                    fileAnnoPhase = 0;
                }
                if (canStartHeader && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && (word === 'package' || word === 'import')) {
                    inHeaderLine = true;
                    canStartHeader = false;
                } else if (fileAnnoPhase === 0 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                    canStartHeader = false;
                }
            }
            out.push(word);
            continue;
        }
        if (stack.length === 0) {
            if (ch === '(') {
                parenDepth += 1;
            } else if (ch === ')') {
                parenDepth = Math.max(0, parenDepth - 1);
                if (fileAnnoPhase === 3 && parenDepth === 0) fileAnnoPhase = 0;
            } else if (ch === '[') {
                bracketDepth += 1;
                if (fileAnnoPhase === 1) fileAnnoPhase = 2;
            } else if (ch === ']') {
                bracketDepth = Math.max(0, bracketDepth - 1);
                if (fileAnnoPhase === 2 && bracketDepth === 0) fileAnnoPhase = 0;
            } else if (ch === '{') {
                braceDepth += 1;
                canStartHeader = false;
                fileAnnoPhase = 0;
            } else if (ch === '}') {
                braceDepth = Math.max(0, braceDepth - 1);
            } else if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '.' && ch !== ':' && fileAnnoPhase === 0 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                canStartHeader = false;
            }
        }

        // Triple-quoted raw string
        if (ch === '"' && next === '"' && text[i + 2] === '"') {
            stack.push({ type: 'raw' });
            out.push('   ');
            i += 3;
            continue;
        }

        // Regular double-quoted string
        if (ch === '"') {
            stack.push({ type: 'line' });
            out.push(' ');
            i += 1;
            continue;
        }

        // Single-quoted char literal
        if (ch === "'") {
            out.push(' ');
            i += 1;
            while (i < len) {
                if (text[i] === '\\' && i + 1 < len) {
                    if (text[i + 1] === '\n') {
                        out.push(' ');
                        pushNewline();
                        i += 2;
                        break;
                    }
                    out.push(' ', ' ');
                    i += 2;
                    continue;
                }
                if (text[i] === "'") {
                    out.push(' ');
                    i += 1;
                    break;
                }
                if (text[i] === '\n') {
                    pushNewline();
                    i += 1;
                    break;
                }
                out.push(' ');
                i += 1;
            }
            continue;
        }

        // Interpolation brace tracking
        if (top && top.type === 'interp') {
            if (ch === '{') {
                top.depth += 1;
            } else if (ch === '}') {
                top.depth -= 1;
                if (top.depth === 0) {
                    stack.pop();
                    out.push(' ');
                    i += 1;
                    continue;
                }
            }
        }

        out.push(ch);
        i += 1;
    }

    return out.join('');
}

/**
 * Strip line and block comments while preserving string literals verbatim (for env-var scanning).
 *
 * @param {string} src
 * @param {boolean} [nestedBlockComments=false]
 * @returns {string}
 */
function stripCommentsPreservingStrings(src, nestedBlockComments = false) {
    const text = String(src || '').replace(/\r\n?/g, '\n');
    const out = [];
    const len = text.length;
    const stack = [];
    let i = 0;
    let blockDepth = 0;

    while (i < len) {
        const ch = text[i];
        const next = text[i + 1];
        const top = stack.length > 0 ? stack[stack.length - 1] : null;

        if (blockDepth > 0) {
            if (nestedBlockComments && ch === '/' && next === '*') {
                blockDepth += 1;
                out.push('  ');
                i += 2;
            } else if (ch === '*' && next === '/') {
                blockDepth -= 1;
                out.push('  ');
                i += 2;
            } else {
                out.push(ch === '\n' ? '\n' : ' ');
                i += 1;
            }
            continue;
        }

        if (top && (top.type === 'line' || top.type === 'raw' || top.type === 'single')) {
            if (nestedBlockComments && (top.type === 'line' || top.type === 'raw') && ch === '$' && next === '{') {
                stack.push({ type: 'interp', depth: 1 });
                out.push('${');
                i += 2;
                continue;
            }
            if (top.type === 'raw') {
                if (ch === '"' && next === '"' && text[i + 2] === '"') {
                    while (i + 3 < len && text[i + 3] === '"') {
                        out.push('"');
                        i += 1;
                    }
                    stack.pop();
                    out.push('"""');
                    i += 3;
                    continue;
                }
                out.push(ch);
                i += 1;
                continue;
            }
            if (ch === '\\' && i + 1 < len) {
                out.push(ch, next);
                if (nestedBlockComments && next === '\n') {
                    stack.pop();
                }
                i += 2;
                continue;
            }
            out.push(ch);
            if ((top.type === 'line' && ch === '"') || (top.type === 'single' && ch === "'") || ch === '\n') {
                stack.pop();
            }
            i += 1;
            continue;
        }

        if (ch === '/' && next === '/') {
            while (i < len && text[i] !== '\n') {
                out.push(' ');
                i += 1;
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            blockDepth = 1;
            out.push('  ');
            i += 2;
            continue;
        }
        if (nestedBlockComments && ch === '`') {
            out.push('`');
            i += 1;
            while (i < len && text[i] !== '`' && text[i] !== '\n') {
                out.push(text[i]);
                i += 1;
            }
            if (i < len && text[i] === '`') {
                out.push('`');
                i += 1;
            }
            continue;
        }
        if (ch === '"' && next === '"' && text[i + 2] === '"') {
            stack.push({ type: 'raw' });
            out.push('"""');
            i += 3;
            continue;
        }
        if (ch === '"') {
            stack.push({ type: 'line' });
            out.push('"');
            i += 1;
            continue;
        }
        if (ch === "'") {
            stack.push({ type: 'single' });
            out.push("'");
            i += 1;
            continue;
        }
        if (top && top.type === 'interp') {
            if (ch === '{') {
                top.depth += 1;
            } else if (ch === '}') {
                top.depth -= 1;
                if (top.depth === 0) {
                    stack.pop();
                }
            }
        }
        out.push(ch);
        i += 1;
    }

    return out.join('');
}

/**
 * Run Tree-sitter analysis once if the WASM runtime is loaded.
 *
 * @param {string} content
 * @param {string} filePath
 * @returns {object|null}
 */
function runTreeSitterIfReady(content, filePath) {
    if (!toolkitTreeSitter?.isTreeSitterReady?.()) return null;
    const tsRes = toolkitTreeSitter.analyzeFileWithTreeSitter(content, filePath);
    if (tsRes?.ok && tsRes.data?.supported) {
        return tsRes.data;
    }
    return null;
}

/**
 * Extract the Kotlin package declaration using Tree-sitter when ready or regex fallback.
 *
 * @param {string} content
 * @param {string} filePath
 * @param {object|null} [tsData]
 * @param {string} [strippedOverride]
 * @returns {string}
 */
function splitKotlinSegments(raw) {
    const segs = [];
    const re = /`([^`\r\n]+)`|([A-Za-z_]\w*|\*)/g;
    let m;
    while ((m = re.exec(String(raw || ''))) !== null) {
        segs.push(m[1] !== undefined ? m[1] : m[2]);
    }
    return segs;
}

function normalizeKotlinQualifiedName(raw) {
    const segs = splitKotlinSegments(raw);
    if (!segs.length) return '';
    return segs.map((s) => (s === '*' || /^[A-Za-z_]\w*$/.test(s) ? s : `\`${s}\``)).join('.');
}

const KT_ANNO_PAREN = '\\((?:[^()\\r\\n]|\\((?:[^()\\r\\n]|\\([^()\\r\\n]{0,60}\\)){0,60}\\)){0,120}\\)';
const KT_ANNO_GEN = '(?:<[^<>\\r\\n]{1,120}>)?';
const KT_FILE_ANNO_PREFIX = `(?:[ \\t]*@file:(?:[A-Za-z_][\\w.:]*${KT_ANNO_GEN}(?:${KT_ANNO_PAREN})?|\\[[^\\]\\r\\n]*\\]))*`;
const KT_PKG_RE = new RegExp(
    '`[^`\\r\\n]*`|(?:^|;)' + KT_FILE_ANNO_PREFIX + '[ \\t]*package(?:[ \\t]+|(?=`))((?:[A-Za-z_]\\w*|`[^`\\r\\n]+`)(?:\\.(?:[A-Za-z_]\\w*|`[^`\\r\\n]+`))*)',
    'gm'
);
const KT_HEADER_STRIP_RE = new RegExp(
    `(?:^|;)${KT_FILE_ANNO_PREFIX}[ \\t]*(?:package|import)(?:[ \\t]+|(?=\`))(?:\`[^\`\\r\\n]*\`|[^\\r\\n;\`])*`,
    'gm'
);

function extractKotlinPackage(_content, _filePath = '', _tsData = undefined, strippedOverride = undefined) {
    // Parse Kotlin package solely from the lossless stripped source so WASM whitespace stripping
    // cannot collapse backticked segments containing spaces (e.g. ``com.`my pkg` ``).
    const stripped = strippedOverride !== undefined ? strippedOverride : stripKotlinCommentsAndStrings(_content);
    KT_PKG_RE.lastIndex = 0;
    let pm;
    while ((pm = KT_PKG_RE.exec(stripped)) !== null) {
        if (pm[1]) return normalizeKotlinQualifiedName(pm[1]);
    }
    return '';
}

const KT_MODIFIER_LINE_RE = new RegExp(
    `^(?:(?:@(?:[A-Za-z_]+:)?\\[(?:[A-Za-z_][\\w.:]*${KT_ANNO_GEN}(?:${KT_ANNO_PAREN})?[ \\t]*)+\\]|@[A-Za-z_][\\w.:]*${KT_ANNO_GEN}(?:${KT_ANNO_PAREN}|(?![\\w.:<]))|(?:public|internal|private|protected|open|abstract|final|sealed|data|value|enum|inner|annotation|expect|actual|override|inline|infix|operator|suspend|tailrec|external|const|lateinit)\\b)[ \\t]*)+$`
);
const KT_PRIVATE_MOD_RE = /(?<![@.\w:])private\b/;

function createKotlinLineScopeInspector(stripped) {
    let cursor = 0;
    let lineStart = 0;
    let lastSemi = -1;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let stmtHasPrivate = false;
    let cachedLookbackLineStart = -1;
    let cachedPrevLinesPrivate = false;

    return (matchIndex) => {
        if (matchIndex < cursor) {
            // Reset only if a caller scans out of order.
            cursor = 0;
            lineStart = 0;
            lastSemi = -1;
            braceDepth = 0;
            parenDepth = 0;
            bracketDepth = 0;
            stmtHasPrivate = false;
            cachedLookbackLineStart = -1;
            cachedPrevLinesPrivate = false;
        }
        while (cursor < matchIndex) {
            const ch = stripped[cursor];
            if (ch === '\n') {
                lineStart = cursor + 1;
                lastSemi = -1;
                if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
                    stmtHasPrivate = false;
                }
            } else if (ch === '{') {
                braceDepth += 1;
            } else if (ch === '}') {
                const wasDepthOne = braceDepth === 1 && parenDepth === 0 && bracketDepth === 0;
                braceDepth = Math.max(0, braceDepth - 1);
                if (wasDepthOne) {
                    lastSemi = cursor;
                    stmtHasPrivate = false;
                }
            } else if (ch === '(') {
                parenDepth += 1;
            } else if (ch === ')') {
                parenDepth = Math.max(0, parenDepth - 1);
            } else if (ch === '[') {
                bracketDepth += 1;
            } else if (ch === ']') {
                bracketDepth = Math.max(0, bracketDepth - 1);
            } else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
                if (ch === ';') {
                    lastSemi = cursor;
                    stmtHasPrivate = false;
                } else if (
                    !stmtHasPrivate &&
                    ch === 'p' &&
                    stripped.startsWith('private', cursor) &&
                    (cursor === 0 || !/[@.\w:]/.test(stripped[cursor - 1])) &&
                    !/\w/.test(stripped[cursor + 7] || '')
                ) {
                    stmtHasPrivate = true;
                }
            }
            cursor += 1;
        }
        const isTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
        if (!isTopLevel) {
            return { isTopLevel: false, isPrivate: false };
        }
        const hasSemi = lastSemi >= lineStart;
        let isPrivate = stmtHasPrivate;
        if (!isPrivate && !hasSemi) {
            if (cachedLookbackLineStart !== lineStart) {
                cachedLookbackLineStart = lineStart;
                cachedPrevLinesPrivate = false;
                // Check preceding modifier/annotation lines attached to this declaration (once per line).
                let back = lineStart - 1;
                let checked = 0;
                let blanks = 0;
                while (back > 0 && checked < 6 && blanks < 16) {
                    const prevEnd = stripped[back] === '\n' ? back : back + 1;
                    const prevStart = stripped.lastIndexOf('\n', prevEnd - 1) + 1;
                    const prevLine = stripped.slice(prevStart, prevEnd).trim();
                    if (!prevLine) {
                        blanks += 1;
                        back = prevStart - 1;
                        continue;
                    }
                    if (KT_MODIFIER_LINE_RE.test(prevLine)) {
                        if (KT_PRIVATE_MOD_RE.test(prevLine)) {
                            cachedPrevLinesPrivate = true;
                            break;
                        }
                        back = prevStart - 1;
                        checked += 1;
                        continue;
                    }
                    break;
                }
            }
            isPrivate = cachedPrevLinesPrivate;
        }
        return { isTopLevel: true, isPrivate };
    };
}

/**
 * Extract Kotlin symbols separated into `allSymbols`, public top-level `typeSymbols`,
 * public `topLevelSymbols`, and `ownTopLevelSymbols` (including private top-level declarations
 * so same-package matching can subtract a file's own declarations).
 *
 * @param {string} content
 * @param {string} filePath
 * @param {object|null} [tsData]
 * @param {string} [strippedOverride]
 * @returns {{ allSymbols: string[], typeSymbols: string[], topLevelSymbols: string[], ownTopLevelSymbols: string[] }}
 */
function extractKotlinSymbolsDetailed(content, filePath = '', tsData = undefined, strippedOverride = undefined) {
    const rawStripped = strippedOverride !== undefined ? strippedOverride : stripKotlinCommentsAndStrings(content);
    const stripped = rawStripped.includes('`')
        ? rawStripped.replace(/`[^`\r\n]*`/g, (m) => ' '.repeat(m.length))
        : rawStripped;
    const allSymbols = [];
    const typeSymbols = [];
    const topLevelSymbols = [];
    const ownTopLevelSymbols = [];
    const privateTopLevelSet = new Set();

    const isValidSym = (name) => Boolean(name && /^[A-Za-z_]\w*$/.test(name) && !KOTLIN_KEYWORD_BLOCKLIST.has(name));

    const inspectTypeScope = createKotlinLineScopeInspector(stripped);
    const typeRe = /(?<!::)(?<!`)\b(?:class|interface|object)[ \t]+([A-Za-z_]\w*)\b/g;
    let m;
    while ((m = typeRe.exec(stripped)) !== null) {
        const name = m[1];
        if (!isValidSym(name)) continue;
        allSymbols.push(name);
        const { isTopLevel, isPrivate } = inspectTypeScope(m.index);
        if (isTopLevel) {
            ownTopLevelSymbols.push(name);
            if (isPrivate) {
                privateTopLevelSet.add(name);
            } else {
                typeSymbols.push(name);
            }
        }
    }

    const inspectAliasScope = createKotlinLineScopeInspector(stripped);
    const typealiasRe = /\btypealias[ \t]+([A-Za-z_]\w*)\b/g;
    while ((m = typealiasRe.exec(stripped)) !== null) {
        const name = m[1];
        if (!isValidSym(name)) continue;
        allSymbols.push(name);
        const { isTopLevel, isPrivate } = inspectAliasScope(m.index);
        if (isTopLevel) {
            ownTopLevelSymbols.push(name);
            if (isPrivate) {
                privateTopLevelSet.add(name);
            } else {
                typeSymbols.push(name);
                topLevelSymbols.push(name);
            }
        }
    }

    const inspectFunScope = createKotlinLineScopeInspector(stripped);
    const ktParen = '\\((?:[^()\\r\\n]|\\((?:[^()\\r\\n]|\\([^()\\r\\n]{0,60}\\)){0,80}\\)){1,120}\\)';
    const ktGen = `<(?:->|-(?!>)|[^-<>"{}()\\r\\n]|${KT_ANNO_PAREN}|<(?:->|-(?!>)|[^-<>"{}()\\r\\n]|${KT_ANNO_PAREN}|<(?:->|-(?!>)|[^-<>"{}()\\r\\n]|<(?:->|-(?!>)|[^-<>"{}()\\r\\n]){1,60}>){1,120}>){1,120}>){1,240}>`;
    const ktTypeSeg = `[A-Za-z_]\\w*(?:[ \\t]*${ktGen})?`;
    const ktRecv = `(?:(?:${ktParen}|${ktTypeSeg}(?:[ \\t]*\\.[ \\t]*${ktTypeSeg})*)[ \\t]*(?:\\?[ \\t]*)?\\.[ \\t]*)?`;
    const funRe = new RegExp(`\\bfun(?:[ \\t]*${ktGen}\\s*|[ \\t]+)${ktRecv}([A-Za-z_]\\w*)[ \\t]*\\(`, 'g');
    while ((m = funRe.exec(stripped)) !== null) {
        const name = m[1];
        if (!isValidSym(name)) continue;
        allSymbols.push(name);
        const { isTopLevel, isPrivate } = inspectFunScope(m.index);
        if (isTopLevel) {
            ownTopLevelSymbols.push(name);
            if (isPrivate) {
                privateTopLevelSet.add(name);
            } else {
                topLevelSymbols.push(name);
            }
        }
    }

    const inspectPropScope = createKotlinLineScopeInspector(stripped);
    const topPropRe = new RegExp(`(?<![@.\\w:])\\b(?:val|var)(?:[ \\t]*${ktGen}\\s*|[ \\t]+)${ktRecv}([A-Za-z_]\\w*)(?=[ \\t]*(?:[:=;]|by\\b|get\\b|\\r|\\n|$))`, 'g');
    while ((m = topPropRe.exec(stripped)) !== null) {
        const name = m[1];
        if (!isValidSym(name)) continue;
        const { isTopLevel, isPrivate } = inspectPropScope(m.index);
        if (!isTopLevel) continue;
        allSymbols.push(name);
        ownTopLevelSymbols.push(name);
        if (isPrivate) {
            privateTopLevelSet.add(name);
        } else {
            topLevelSymbols.push(name);
        }
    }

    return {
        allSymbols: uniqueStrings(allSymbols),
        typeSymbols: uniqueStrings(typeSymbols),
        topLevelSymbols: uniqueStrings(topLevelSymbols),
        ownTopLevelSymbols: uniqueStrings(ownTopLevelSymbols),
    };
}

/**
 * Extract body identifiers from Kotlin source after removing comments, string literals
 * (preserving interpolation expressions), `package`, and `import` header lines.
 *
 * @param {string} content
 * @param {string} [strippedOverride]
 * @returns {Set<string>}
 */
function extractKotlinBodyIdentifiers(content, strippedOverride = undefined) {
    const stripped = strippedOverride !== undefined ? strippedOverride : stripKotlinCommentsAndStrings(content);
    KT_HEADER_STRIP_RE.lastIndex = 0;
    const body = stripped.replace(KT_HEADER_STRIP_RE, ' ').replace(/`[^`\r\n]*`/g, ' ');
    return new Set(body.match(/\b[A-Za-z_]\w*\b/g) || []);
}

/**
 * Return high-signal candidate symbols for Kotlin wildcard/same-package matching.
 *
 * @param {{ typeSymbols?: string[], topLevelSymbols?: string[], isScript?: boolean } | undefined} meta
 * @returns {string[]}
 */
function getHighSignalKotlinSymbols(meta) {
    if (!meta || meta.isScript) return [];
    const out = [];
    for (const sym of meta.typeSymbols || []) {
        if (sym.length >= 3 && !KOTLIN_BOILERPLATE_SYMBOLS.has(sym)) {
            out.push(sym);
        }
    }
    for (const sym of meta.topLevelSymbols || []) {
        if (sym.length >= 4 && !KOTLIN_BOILERPLATE_SYMBOLS.has(sym)) {
            out.push(sym);
        }
    }
    return uniqueStrings(out);
}

const CODE_PROBE_EXTS = [
    '',
    '.ts',
    '.mts',
    '.cts',
    '.d.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.py',
    '.pyi',
    '/index.ts',
    '/index.mts',
    '/index.cts',
    '/index.d.ts',
    '/__init__.pyi',
    '/index.tsx',
    '/index.js',
    '/index.mjs',
    '/__init__.py',
];

/**
 * Scrub local home paths, private/Tailscale/loopback IPs, and email addresses per INV-HS-02.
 *
 * @param {unknown} raw - Input string
 * @returns {string}
 */
const MAYBE_SENSITIVE_LINE_RE = /@|localhost|::1|f[cd][0-9a-f]{1,2}:|fe80:|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.|169\.254\.|100\.|Bearer|Basic|hdb_|sk_|sk-|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[baprs]-|eyJ|https?:\/\/|\/(?:home|Users|root)(?:\/|[\s"'<>:;,)\]]|$)/i;
const LINEAR_EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const BOUNDED_IPV6_URL_RE = /https?:\/\/\[(?:::1|(?:f[cd][0-9a-f]{0,2}|fe80):[^\][\s'"]{0,120})\](?::\d{1,5})?(?:\/[^\s"'<>)\]]*)?/gi;
const BOUNDED_IPV6_HOST_RE = /\[(?:::1|(?:f[cd][0-9a-f]{0,2}|fe80):[^\][\s'"]{0,120})\](?::\d{1,5})?/gi;
const LINEAR_AUTH_RE = /(?<![A-Za-z0-9])(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi;
const MULTILINE_AUTH_RE = /(?<![A-Za-z0-9])(Bearer|Basic)[ \t]*\r?\n[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi;
const LINEAR_IPV4_HOST_RE = /(?<![A-Za-z0-9])(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})(?::\d{1,5})?(?![A-Za-z0-9])/g;

function scrubLineBounded(line) {
    if (line.length < 5 || !MAYBE_SENSITIVE_LINE_RE.test(line)) return line;
    let cur = line;
    if (/bearer|basic/i.test(cur)) {
        cur = cur.replace(LINEAR_AUTH_RE, '$1 [REDACTED_TOKEN]');
    }
    if (cur.includes('@')) {
        cur = cur.replace(LINEAR_EMAIL_RE, '[REDACTED_EMAIL]');
    }
    let maskedBracket = false;
    if (cur.includes('[')) {
        cur = cur
            .replace(BOUNDED_IPV6_URL_RE, '[REDACTED_INTERNAL_URL]')
            .replace(BOUNDED_IPV6_HOST_RE, '[REDACTED_INTERNAL_HOST]');
        if (cur.length > 512) {
            cur = cur.replace(/\[(?=(?:f[cd][0-9a-f]{0,2}|fe80):)/gi, '__HS_LBRK__');
            maskedBracket = true;
        }
    }
    if (cur.length <= 512) {
        return scrubSensitiveText(cur);
    }
    cur = cur.replace(LINEAR_IPV4_HOST_RE, '[REDACTED_INTERNAL_HOST]');
    const parts = [];
    let pos = 0;
    while (pos < cur.length) {
        let end = Math.min(cur.length, pos + 512);
        if (end < cur.length) {
            const maxEnd = Math.min(cur.length, pos + 4096);
            while (end < maxEnd && !/[\s,;'"<>()]/.test(cur[end])) end += 1;
        }
        parts.push(scrubSensitiveText(cur.slice(pos, end)));
        pos = end;
    }
    const joined = parts.join('');
    return maskedBracket ? joined.replaceAll('__HS_LBRK__', '[') : joined;
}

function sanitizeMetadataText(raw) {
    const text = String(raw ?? '');
    if (text.length < 5) return text;
    const pre = text.includes('\n') ? text.replace(MULTILINE_AUTH_RE, '$1 [REDACTED_TOKEN]') : text;
    if (!MAYBE_SENSITIVE_LINE_RE.test(pre)) return pre;
    if (!pre.includes('\n')) return scrubLineBounded(pre);
    return pre.split('\n').map(scrubLineBounded).join('\n');
}

/**
 * Deterministically estimate LLM token weight at ~4 UTF-8 bytes per token.
 *
 * @param {unknown} text - Text content
 * @returns {number}
 */
export function estimateTokens(text) {
    return Math.max(1, Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 4));
}

/**
 * Normalize a relative file path to POSIX forward-slash form without leading `./` or `/`.
 *
 * @param {unknown} rawPath - Candidate path
 * @returns {string}
 */
function normalizeRelPath(rawPath) {
    return sanitizeMetadataText(rawPath)
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/^\/+/, '');
}

/**
 * Deduplicate and trim an array of non-empty strings while preserving first-seen order.
 *
 * @param {unknown} list - Candidate string array
 * @returns {string[]}
 */
function uniqueStrings(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const val = String(item ?? '').trim();
        if (!val || seen.has(val)) continue;
        seen.add(val);
        out.push(val);
    }
    return out;
}

/**
 * Split camelCase, PascalCase, acronym runs, snake_case, kebab-case, and punctuation into lowercase tokens.
 *
 * @param {unknown} raw - Identifier or phrase
 * @returns {string[]}
 */
function splitIdentifierTokens(raw) {
    const str = String(raw ?? '').trim();
    if (!str) return [];
    const expanded = str
        .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    const parts = expanded.toLowerCase().split(/[^a-z0-9]+/g);
    const tokens = [];
    for (const part of parts) {
        if (part.length >= 2) {
            tokens.push(part);
        }
    }
    return tokens;
}

function stripPolyglotComments(src, ext, blankStrings = false) {
    const text = String(src || '').replace(/\r\n?/g, '\n');
    const isHashComment = ext === '.yaml' || ext === '.yml' || ext === '.rb' || ext === '.php';
    const isSlashComment = ext !== '.yaml' && ext !== '.yml' && ext !== '.rb';
    const isNestedBlock = ext === '.rs';
    const out = [];
    const len = text.length;
    let i = 0;
    let blockDepth = 0;
    let quote = '';
    while (i < len) {
        const ch = text[i];
        const next = text[i + 1];
        if (blockDepth > 0) {
            if (isNestedBlock && ch === '/' && next === '*') {
                blockDepth += 1;
                out.push('  ');
                i += 2;
            } else if (ch === '*' && next === '/') {
                blockDepth -= 1;
                out.push('  ');
                i += 2;
            } else {
                out.push(ch === '\n' ? '\n' : ' ');
                i += 1;
            }
            continue;
        }
        if (quote) {
            if (ch === '\\' && i + 1 < len && ((ext !== '.yaml' && ext !== '.yml') || quote === '"')) {
                out.push(blankStrings ? ' ' : ch);
                out.push(blankStrings ? (next === '\n' ? '\n' : ' ') : next);
                i += 2;
                continue;
            }
            if (ch === quote) {
                if ((ext === '.yaml' || ext === '.yml') && quote === "'" && next === "'") {
                    out.push(blankStrings ? '  ' : "''");
                    i += 2;
                    continue;
                }
                quote = '';
                out.push(ch);
                i += 1;
                continue;
            }
            out.push(ch === '\n' ? '\n' : (blankStrings ? ' ' : ch));
            i += 1;
            continue;
        }
        if (isSlashComment && ch === '/' && next === '/') {
            while (i < len && text[i] !== '\n') { out.push(' '); i += 1; }
            continue;
        }
        if (isSlashComment && ch === '/' && next === '*') {
            blockDepth = 1;
            out.push('  ');
            i += 2;
            continue;
        }
        if (isHashComment && ch === '#' && !(ext === '.php' && next === '[')) {
            while (i < len && text[i] !== '\n') { out.push(' '); i += 1; }
            continue;
        }
        if (ch === "'" && ext === '.rs') {
            let endIdx = -1;
            if (i + 2 < len && text[i + 1] !== '\\' && text[i + 1] !== '\n' && text[i + 2] === "'") {
                endIdx = i + 2;
            } else if (i + 3 < len && text[i + 1] === '\\') {
                const esc = text[i + 2];
                if ((esc === 'n' || esc === 'r' || esc === 't' || esc === '\\' || esc === "'" || esc === '"' || esc === '0') && text[i + 3] === "'") {
                    endIdx = i + 3;
                } else if (esc === 'x' && i + 5 < len && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 3, i + 5)) && text[i + 5] === "'") {
                    endIdx = i + 5;
                } else if (esc === 'u' && text[i + 3] === '{') {
                    const closeBrace = text.indexOf('}', i + 4);
                    if (closeBrace > i + 4 && closeBrace <= i + 10 && /^[0-9a-fA-F_]{1,6}$/.test(text.slice(i + 4, closeBrace)) && text[closeBrace + 1] === "'") {
                        endIdx = closeBrace + 1;
                    }
                }
            }
            if (endIdx > i) {
                out.push("'");
                if (blankStrings) {
                    for (let k = i + 1; k < endIdx; k++) out.push(text[k] === '\n' ? '\n' : ' ');
                } else {
                    out.push(text.slice(i + 1, endIdx));
                }
                out.push("'");
                i = endIdx + 1;
                continue;
            }
            // Rust lifetime ('a, 'static, '_): emit tick without entering string state.
            out.push(ch);
            i += 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out.push(ch);
            i += 1;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    return out.join('');
}

function stripPolyglotCommentsKeepingStrings(src, ext) {
    return stripPolyglotComments(src, ext, false);
}

function stripPolyglotCommentsAndStrings(src, ext) {
    return stripPolyglotComments(src, ext, true);
}

/**
 * Extract symbols for languages without a dedicated scanner.
 *
 * @param {string} content - Source code text
 * @param {string} filePath - Normalized relative path
 * @returns {string[]}
 */
function extractCodeSymbols(content, filePath = '', tsData = undefined) {
    const src = String(content || '');
    const symbols = [];
    const ext = path.posix.extname(String(filePath || '')).toLowerCase();

    if (isKotlinPath(filePath)) {
        return extractKotlinSymbolsDetailed(src, filePath, tsData).allSymbols;
    }

    const resolvedTs = tsData !== undefined ? tsData : runTreeSitterIfReady(src, filePath);
    if (resolvedTs) {
        for (const sym of resolvedTs.symbols || []) {
            const name = String(sym.symbol_name || '').trim();
            if (name) {
                symbols.push(name);
            }
        }
    }

    if (ext === '.yaml' || ext === '.yml') {
        const cleanedYaml = stripPolyglotCommentsKeepingStrings(src, ext);
        const yamlNameRe = /^name[ \t]*:[ \t]*['"]?([A-Za-z_][\w-]*)['"]?[ \t]*$/gm;
        let m;
        while ((m = yamlNameRe.exec(cleanedYaml)) !== null) {
            symbols.push(m[1]);
        }
        const yamlTopKeyRe = /^([A-Za-z_][\w-]*)[ \t]*:/gm;
        while ((m = yamlTopKeyRe.exec(cleanedYaml)) !== null) {
            symbols.push(m[1]);
        }
        return uniqueStrings(symbols);
    }

    if (ext === '.go') {
        const cleanedGo = stripPolyglotCommentsAndStrings(src, ext);
        for (const m of cleanedGo.matchAll(/\bfunc[ \t]+(?:\([^()\r\n]{1,160}\)[ \t]*)?([A-Za-z_]\w*)(?:[ \t]*\[[^[\]\r\n]{1,160}\])?[ \t]*\(/g)) {
            symbols.push(m[1]);
        }
        for (const m of cleanedGo.matchAll(/\btype[ \t]+([A-Za-z_]\w*)(?:[ \t]*\[[^[\]\r\n]{1,160}\])?[ \t]+(?:struct|interface)\b/g)) {
            symbols.push(m[1]);
        }
        return uniqueStrings(symbols);
    }

    if (ext === '.rs') {
        const cleanedRs = stripPolyglotCommentsAndStrings(src, ext);
        for (const m of cleanedRs.matchAll(/\b(?:pub(?:\([^()\r\n]{1,160}\))?[ \t]+)?(?:async[ \t]+)?fn[ \t]+([A-Za-z_]\w*)\b/g)) {
            symbols.push(m[1]);
        }
        for (const m of cleanedRs.matchAll(/\b(?:pub(?:\([^()\r\n]{1,160}\))?[ \t]+)?(?:struct|enum|trait|mod)[ \t]+([A-Za-z_]\w*)\b/g)) {
            symbols.push(m[1]);
        }
        return uniqueStrings(symbols);
    }

    if (ext === '.java' || ext === '.cs' || ext === '.php') {
        const cleaned = stripPolyglotCommentsAndStrings(src, ext);
        for (const m of cleaned.matchAll(/\b(?:class|interface|enum|record|struct|trait|object)\s+([A-Za-z_]\w*)\b/g)) {
            symbols.push(m[1]);
        }
        for (const m of cleaned.matchAll(/\b(?:function|fun)\s+([A-Za-z_]\w*)\s*\(/g)) {
            symbols.push(m[1]);
        }
        return uniqueStrings(symbols);
    }

    if (ext === '.rb') {
        const cleanedRb = stripPolyglotCommentsAndStrings(src, ext);
        for (const m of cleanedRb.matchAll(/^[ \t]*(?:class|module|def)[ \t]+(?:self\.)?([A-Za-z_][\w?!]*)/gm)) {
            symbols.push(m[1]);
        }
        return uniqueStrings(symbols);
    }

    return uniqueStrings(symbols);
}

/**
 * Extract imports for Kotlin and the remaining polyglot formats.
 *
 * @param {string} content - Source file content
 * @param {string} filePath - Normalized file path
 * @returns {string[]}
 */
function extractRelativeImports(content, filePath = '', tsData = undefined, strippedOverride = undefined) {
    const src = String(content || '');
    const specifiers = [];
    const ext = path.posix.extname(String(filePath || '')).toLowerCase();
    const isKotlin = isKotlinPath(filePath);

    if (isKotlin) {
        // Parse Kotlin imports solely from lossless stripped source so WASM whitespace stripping
        // never collapses quoted segments containing spaces (e.g. ``com.`my pkg`.Collision``).
        const stripped = strippedOverride !== undefined ? strippedOverride : stripKotlinCommentsAndStrings(src);
        const ktImportRe = /`[^`\r\n]*`|(?:^|;)[ \t]*import(?:[ \t]+|(?=`))((?:[A-Za-z_]\w*|`[^`\r\n]+`)(?:\.(?:[A-Za-z_]\w*|`[^`\r\n]+`))*(?:\.\*)?)(?:[ \t]+as(?:[ \t]+|(?=`))(?:[A-Za-z_]\w*|`[^`\r\n]+`))?/gm;
        let m;
        while ((m = ktImportRe.exec(stripped)) !== null) {
            if (!m[1]) continue;
            const cleanSpec = normalizeKotlinQualifiedName(m[1]);
            if (cleanSpec) {
                specifiers.push(`kt:${cleanSpec}`);
            }
        }
        return uniqueStrings(specifiers);
    }

    const resolvedTs = tsData !== undefined ? tsData : runTreeSitterIfReady(src, filePath);
    if (resolvedTs) {
        for (const imp of resolvedTs.imports || []) {
            const rawSpec = String(imp.specifier || '').trim();
            if (!rawSpec) continue;
            if (ext === '.php') {
                if (imp.kind === 'requires') specifiers.push(`phpinc:${rawSpec}`);
            } else if (ext === '.rb') {
                if (imp.kind === 'require_relative') specifiers.push(`rbrel:${rawSpec}`);
            } else if (ext === '.rs' && imp.kind === 'mod') {
                specifiers.push(`rsmod:${rawSpec}`);
            } else if (rawSpec.startsWith('./') || rawSpec.startsWith('../')) {
                specifiers.push(rawSpec);
            }
        }
    }

    if (ext === '.yaml' || ext === '.yml') {
        const cleanedYaml = stripPolyglotCommentsKeepingStrings(src, ext);
        const yamlIncludeRe = /!include[ \t]+['"]?([^\s'"#]+)['"]?/g;
        let m;
        while ((m = yamlIncludeRe.exec(cleanedYaml)) !== null) {
            specifiers.push(`yaml:${m[1]}`);
        }
        const yamlPathKeyRe = /\b(?:config_path|prompt_path|template_path|schema_path)[ \t]*:[ \t]*['"]?([^\s'"#]+)['"]?/g;
        while ((m = yamlPathKeyRe.exec(cleanedYaml)) !== null) {
            specifiers.push(`yaml:${m[1]}`);
        }
        const yamlEntrypointLineRe = /\b(?:serve|entrypoint|script|command|main)[ \t]*:[ \t]*([^\r\n#]+)/g;
        const yamlEntrypointTargetRe = /(?<![A-Za-z0-9_./}-])(?:\{[a-z_]+\}\/)?([A-Za-z0-9_./-]+\.(?:py|js|mjs|cjs|ts|sh))\b/;
        while ((m = yamlEntrypointLineRe.exec(cleanedYaml)) !== null) {
            const hit = yamlEntrypointTargetRe.exec(m[1]);
            if (hit) specifiers.push(`yaml:${hit[1]}`);
        }
        return uniqueStrings(specifiers);
    }

    if (ext === '.php') {
        const cleanedPhp = stripPolyglotCommentsKeepingStrings(src, ext);
        for (const m of cleanedPhp.matchAll(/\b(?:require|require_once|include|include_once)[ \t]*(?:\([ \t]*)?['"]([^'"\r\n]+\.php)['"]/gi)) {
            specifiers.push(`phpinc:${m[1]}`);
        }
        return uniqueStrings(specifiers);
    }

    if (ext === '.rb') {
        const cleanedRb = stripPolyglotCommentsAndStrings(src, ext);
        const rawRb = stripPolyglotCommentsKeepingStrings(src, ext);
        const reqRe = /(?<!\.)\brequire_relative[ \t]*(?:\([ \t]*)?(['"])/g;
        let m;
        while ((m = reqRe.exec(cleanedRb)) !== null) {
            const q = m[1];
            const start = m.index + m[0].length;
            let end = start;
            while (end < rawRb.length && rawRb[end] !== '\n') {
                if (rawRb[end] === '\\' && end + 1 < rawRb.length) {
                    end += 2;
                    continue;
                }
                if (rawRb[end] === q) break;
                end += 1;
            }
            if (end > start && end < rawRb.length && rawRb[end] === q) {
                const target = rawRb.slice(start, end);
                if (target) specifiers.push(`rbrel:${target}`);
            }
        }
        return uniqueStrings(specifiers);
    }

    if (ext === '.rs') {
        const cleanedRs = stripPolyglotCommentsAndStrings(src, ext);
        for (const m of cleanedRs.matchAll(/^[ \t]*(?:pub(?:\([^()\r\n]{1,160}\))?[ \t]+)?mod[ \t]+([A-Za-z_]\w*)[ \t]*;/gm)) {
            specifiers.push(`rsmod:${m[1]}`);
        }
        return uniqueStrings(specifiers);
    }

    return uniqueStrings(specifiers);
}

/**
 * Extract environment keys for files without a dedicated scanner.
 *
 * @param {string} content - Source file content
 * @returns {string[]}
 */
function extractEnvReads(content, filePath = '') {
    const isKt = isKotlinPath(filePath);
    const cleaned = stripCommentsPreservingStrings(String(content || ''), isKt);
    // Replace string literal bodies with indexed placeholders so decoy calls inside
    // raw/line strings never match, while real call-site literal arguments still resolve.
    const masked = [];
    const literalTable = new Map();
    const stack = [];
    for (let i = 0; i < cleaned.length;) {
        const ch = cleaned[i];
        const next = cleaned[i + 1];
        const top = stack.length > 0 ? stack[stack.length - 1] : null;
        if (top && top.type === 'interp') {
            if (ch === '{') top.depth += 1;
            else if (ch === '}') {
                top.depth -= 1;
                if (top.depth === 0) {
                    stack.pop();
                    masked.push(' ');
                    i += 1;
                    continue;
                }
            }
        }
        if (top && top.type === 'raw') {
            if (ch === '$' && next === '{') {
                stack.push({ type: 'interp', depth: 1 });
                masked.push(' ');
                i += 2;
            } else if (ch === '"' && next === '"' && cleaned[i + 2] === '"') {
                while (i + 3 < cleaned.length && cleaned[i + 3] === '"') i += 1;
                stack.pop();
                i += 3;
            } else {
                i += 1;
            }
            continue;
        }
        if (top && top.type === 'line') {
            if (isKt && top.q === '"' && ch === '$' && next === '{') {
                stack.push({ type: 'interp', depth: 1 });
                masked.push(' ');
                i += 2;
            } else if (ch === '\\' && i + 1 < cleaned.length) {
                i += 2;
            } else if (ch === top.q || ch === '\n') {
                stack.pop();
                i += 1;
            } else {
                i += 1;
            }
            continue;
        }
        if (isKt && ch === '`') {
            masked.push(' ');
            i += 1;
            while (i < cleaned.length && cleaned[i] !== '`' && cleaned[i] !== '\n') i += 1;
            if (i < cleaned.length && cleaned[i] === '`') i += 1;
            continue;
        }
        if (isKt && ch === '"' && next === '"' && cleaned[i + 2] === '"') {
            i += 3;
            const start = i;
            let hasInterp = false;
            while (i < cleaned.length) {
                if (cleaned[i] === '$' && cleaned[i + 1] === '{') {
                    hasInterp = true;
                    break;
                }
                if (cleaned[i] === '"' && cleaned[i + 1] === '"' && cleaned[i + 2] === '"') {
                    while (i + 3 < cleaned.length && cleaned[i + 3] === '"') i += 1;
                    break;
                }
                i += 1;
            }
            if (hasInterp) {
                stack.push({ type: 'raw' });
                i += 2;
                stack.push({ type: 'interp', depth: 1 });
                masked.push(' ');
            } else {
                const token = `__LIT_${literalTable.size}__`;
                literalTable.set(token, cleaned.slice(start, i));
                masked.push(token);
                i += 3;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            const q = ch;
            i += 1;
            const start = i;
            let closed = false;
            while (i < cleaned.length && cleaned[i] !== '\n') {
                if (isKt && q === '"' && cleaned[i] === '$' && cleaned[i + 1] === '{') {
                    masked.push(' ');
                    stack.push({ type: 'line', q });
                    stack.push({ type: 'interp', depth: 1 });
                    i += 2;
                    closed = false;
                    break;
                }
                if (cleaned[i] === '\\' && i + 1 < cleaned.length) {
                    i += 2;
                    continue;
                }
                if (cleaned[i] === q) {
                    const token = `__LIT_${literalTable.size}__`;
                    literalTable.set(token, cleaned.slice(start, i));
                    masked.push(token);
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if (!closed && !(stack.length && stack[stack.length - 1].type === 'interp')) {
                masked.push(' ');
            }
            continue;
        }
        masked.push(ch);
        i += 1;
    }
    const src = masked.join('');
    const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,80}$/;
    const keys = [];
    const addLit = (tok) => {
        const val = literalTable.get(tok);
        if (val && ENV_KEY_RE.test(val)) keys.push(val);
    };

    const dotEnvRe = /\bprocess\.env\.([A-Z][A-Z0-9_]{1,80})\b/g;
    let m;
    while ((m = dotEnvRe.exec(src)) !== null) {
        keys.push(m[1]);
    }
    const bracketEnvRe = /\bprocess\.env\[\s*(__LIT_\d+__)\s*\]/g;
    while ((m = bracketEnvRe.exec(src)) !== null) {
        addLit(m[1]);
    }
    const toolkitEnvRe = /\b(?:envOr|envInt|envBool)\s*\(\s*(__LIT_\d+__)\s*(?:,|\))/g;
    while ((m = toolkitEnvRe.exec(src)) !== null) {
        addLit(m[1]);
    }
    const jvmEnvRe = /\bSystem\.(?:getenv|getProperty)\s*\(\s*(__LIT_\d+__)\s*(?:,|\))/g;
    while ((m = jvmEnvRe.exec(src)) !== null) {
        addLit(m[1]);
    }
    const jvmEnvMapRe = /\bSystem\.getenv\s*\(\s*\)\s*(?:\[\s*(__LIT_\d+__)\s*\]|\.get\s*\(\s*(__LIT_\d+__)\s*\))/g;
    while ((m = jvmEnvMapRe.exec(src)) !== null) {
        addLit(m[1] || m[2]);
    }

    return uniqueStrings(keys);
}

/**
 * Extract declared `KEY=...` names from `.env.example` content.
 *
 * @param {string} content - Env file content
 * @returns {string[]}
 */
function extractDefinedEnvKeys(content) {
    const keys = [];
    const lines = String(content || '').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const m = /^(?:export\s+)?([A-Z][A-Z0-9_]{1,80})\s*=/.exec(line);
        if (m) {
            keys.push(m[1]);
        }
    }
    return uniqueStrings(keys);
}

/**
 * Resolve a relative import specifier from `importerPath` to a target `GraphNode`.
 *
 * @param {string} importerPath - Normalized importer path
 * @param {string} specifier - Relative import string (`./x` or `../y`)
 * @param {Map<string, object>} codeByPath - Lookup map from normalized path to GraphNode
 * @returns {object|null}
 */
function isCargoIntegrationTestFile(normalizedImporter, cargoManifestDirs, codeByPath = null) {
    if (!/(?:^|\/)tests\/[^/]+\.rs$/i.test(normalizedImporter)) return false;
    const testsDir = path.posix.dirname(normalizedImporter);
    const parentDir = path.posix.dirname(testsDir);
    const crateCandidate = parentDir === '.' ? '' : parentDir;
    if (cargoManifestDirs && cargoManifestDirs.has(crateCandidate)) {
        return true;
    }
    if (cargoManifestDirs && cargoManifestDirs.size > 0) {
        let sawSrcAncestor = false;
        let cur = crateCandidate;
        while (cur && cur !== '.') {
            if (cargoManifestDirs.has(cur)) {
                return !sawSrcAncestor;
            }
            if (path.posix.basename(cur).toLowerCase() === 'src') {
                sawSrcAncestor = true;
            }
            const next = path.posix.dirname(cur);
            cur = next === '.' || next === cur ? '' : next;
        }
        if (cargoManifestDirs.has('')) {
            return !sawSrcAncestor;
        }
    }
    if (path.posix.basename(crateCandidate).toLowerCase() === 'src') {
        return false;
    }
    if (codeByPath && codeByPath.size > 0) {
        const crateSrcPrefix = crateCandidate ? `${crateCandidate}/src` : 'src';
        if (codeByPath.has(`${crateSrcPrefix}/lib.rs`) || codeByPath.has(`${crateSrcPrefix}/main.rs`)) {
            return true;
        }
    }
    const underSrc = [];
    let srcDir = null;
    let cur = crateCandidate;
    while (cur && cur !== '.') {
        if (path.posix.basename(cur).toLowerCase() === 'src') {
            srcDir = cur;
            break;
        }
        underSrc.push(cur);
        const next = path.posix.dirname(cur);
        cur = next === '.' || next === cur ? '' : next;
    }
    if (!srcDir) {
        return true;
    }
    if (codeByPath && codeByPath.size > 0) {
        if (codeByPath.has(`${srcDir}/lib.rs`) || codeByPath.has(`${srcDir}/main.rs`)) {
            return false;
        }
        if (codeByPath.has(`${testsDir}/mod.rs`) || codeByPath.has(`${testsDir}.rs`)) {
            return false;
        }
        for (const dir of underSrc) {
            if (
                codeByPath.has(`${dir}/mod.rs`) ||
                codeByPath.has(`${dir}/lib.rs`) ||
                codeByPath.has(`${dir}/main.rs`) ||
                codeByPath.has(`${dir}.rs`)
            ) {
                return false;
            }
        }
    }
    // Without Cargo.toml or Rust module ancestry, only multi-segment paths
    // beneath a repo-root `src/` (e.g. `src/rust/crate/tests/smoke.rs`) stay integration roots.
    return srcDir.toLowerCase() === 'src' && underSrc.length >= 2;
}

function resolveImportedCodeNode(importerPath, specifier, codeByPath, nodeByPath = codeByPath, cargoManifestDirs = null) {
    const cleanSpec = String(specifier || '').split('?')[0].split('#')[0].trim();
    if (!cleanSpec) return null;

    const baseDir = path.posix.dirname(importerPath || '.');

    if (cleanSpec.startsWith('yaml:')) {
        const relRef = cleanSpec.slice(5).replace(/^\.\//, '').replace(/^\/+/, '');
        if (!relRef) return null;
        const yamlCandidates = [
            path.posix.normalize(path.posix.join(baseDir, relRef)),
            path.posix.normalize(relRef),
        ];
        for (const candidate of yamlCandidates) {
            const hit = nodeByPath.get(candidate) || codeByPath.get(candidate);
            if (hit) return hit;
        }
        return null;
    }

    if (cleanSpec.startsWith('rbrel:')) {
        const relRef = cleanSpec.slice(6).replace(/^\.\//, '');
        if (!relRef) return null;
        const rbCandidates = relRef.toLowerCase().endsWith('.rb')
            ? [path.posix.normalize(path.posix.join(baseDir, relRef))]
            : [path.posix.normalize(path.posix.join(baseDir, `${relRef}.rb`))];
        for (const candidate of rbCandidates) {
            const hit = codeByPath.get(candidate);
            if (hit) return hit;
        }
        return null;
    }

    if (cleanSpec.startsWith('phpinc:')) {
        const relRef = cleanSpec.slice(7).replace(/^\.\//, '').replace(/^\/+/, '');
        if (!relRef) return null;
        const phpCandidates = [
            path.posix.normalize(path.posix.join(baseDir, relRef)),
            path.posix.normalize(path.posix.join(baseDir, `${relRef}.php`)),
            path.posix.normalize(relRef),
            path.posix.normalize(`${relRef}.php`),
        ].filter((c) => c.toLowerCase().endsWith('.php'));
        for (const candidate of phpCandidates) {
            const hit = codeByPath.get(candidate);
            if (hit) return hit;
        }
        return null;
    }

    if (cleanSpec.startsWith('rsmod:')) {
        const modName = cleanSpec.slice(6).trim();
        if (!modName) return null;
        const fileName = path.posix.basename(importerPath || '');
        const lowerFile = fileName.toLowerCase();
        const normalizedImporter = path.posix.normalize(String(importerPath || '').replace(/\\/g, '/'));
        const isCargoBinRoot = /(?:^|\/)src\/bin\/[^/]+\.rs$/i.test(normalizedImporter);
        const isCargoIntegrationTestRoot = isCargoIntegrationTestFile(normalizedImporter, cargoManifestDirs, codeByPath);
        const isDirRootFile =
            lowerFile === 'lib.rs' ||
            lowerFile === 'main.rs' ||
            lowerFile === 'mod.rs' ||
            isCargoBinRoot ||
            isCargoIntegrationTestRoot;
        const modRoot = isDirRootFile
            ? baseDir
            : path.posix.join(baseDir, path.posix.basename(fileName, path.posix.extname(fileName)));
        const rsCandidates = [
            path.posix.normalize(path.posix.join(modRoot, `${modName}.rs`)),
            path.posix.normalize(path.posix.join(modRoot, modName, 'mod.rs')),
        ];
        for (const candidate of rsCandidates) {
            const hit = codeByPath.get(candidate);
            if (hit) return hit;
        }
        return null;
    }

    if (!cleanSpec.startsWith('.')) return null;

    const joined = path.posix.normalize(path.posix.join(baseDir, cleanSpec));
    const candidates = new Set([joined]);

    for (const ext of CODE_PROBE_EXTS) {
        candidates.add(`${joined}${ext}`);
    }

    for (const candidate of candidates) {
        const hit = codeByPath.get(candidate);
        if (hit) return hit;
    }
    return null;
}

/**
 * Compile an array of normalized or raw engineering artifacts into a HydraScope structural graph.
 *
 * @param {Array<object>} [artifacts=[]] - Engineering artifact descriptors
 * @param {object} [options={}] - Compiler options
 * @param {string} [options.workspaceName='fintech-core'] - Logical workspace identifier
 * @returns {{
 *   workspaceName: string,
 *   nodes: Array<object>,
 *   edges: Array<{ from: string, to: string, type: string, reason: string }>,
 *   ontology: { terms: string[], knownConcepts: string[], synonyms: Record<string, string[]> },
 *   totalRepoTokens: number
 * }}
 */
export function compileArtifactsToGraph(artifacts = [], { workspaceName = 'fintech-core' } = {}) {
    return compileGraph(artifacts, workspaceName, new Map(), '');
}

function compileGraph(artifacts, workspaceName, metadata, workspacePrefix) {
    const safeWorkspace = sanitizeMetadataText(workspaceName || 'fintech-core').trim() || 'fintech-core';
    const rawList = Array.isArray(artifacts) ? artifacts : [];

    const nodeById = new Map();
    const codeByPath = new Map();
    const nodeByPath = new Map();
    const envKeyToNodeIds = new Map();
    const rawMetaById = new Map();
    const kotlinMetaByNodeId = new Map();
    const ktPackageToNodes = new Map();
    const ktFqcnToNodes = new Map();
    const ktTypeFqcnToNodes = new Map();
    let maxKtTypeFqcnParts = 2;
    const nodes = [];

    const pushMapArray = (map, key, val) => {
        if (!key) return;
        let arr = map.get(key);
        if (!arr) {
            arr = [];
            map.set(key, arr);
        }
        // Per-node keys are already unique. Avoid rescanning large packages.
        arr.push(val);
    };

    for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') continue;
        const rawSourcePath = raw.path
            ? String(raw.path).replace(/\\/g, '/').replace(/^[a-z][a-z0-9_+-]+:/i, '')
            : String(raw.id || '').replace(/\\/g, '/').replace(/^[a-z][a-z0-9_+-]+:/i, '');
        if (METADATA_NAME.test(path.posix.basename(rawSourcePath.trim()))) {
            if (!path.posix.isAbsolute(rawSourcePath) && !rawSourcePath.split('/').includes('..')) {
                metadata.set(path.posix.normalize(rawSourcePath), String(raw.rawContent ?? raw.content ?? ''));
            }
            continue;
        }
        if (!raw.id) continue;
        const id = String(raw.id);
        if (!id.trim() || nodeById.has(id)) continue;

        const kind = String(raw.kind || 'code').trim();
        const relPath = normalizeRelPath(raw.path || id);
        // Analyze rawContent (when provided by compileDirectoryToGraph) BEFORE redacting node.content
        // so scrubber regexes never break template backticks or string delimiters during parsing.
        const scanContent = String(raw.rawContent ?? raw.content ?? '');
        const content = String(raw.content ?? '');
        const isKotlinCode = kind === 'code' && isKotlinPath(relPath);
        const ktTsData = undefined;
        const ktStripped = isKotlinCode ? stripKotlinCommentsAndStrings(scanContent) : undefined;
        const ktDetailed = isKotlinCode
            ? extractKotlinSymbolsDetailed(scanContent, relPath, ktTsData, ktStripped)
            : null;
        const python = kind === 'code' && PY_SOURCE.test(relPath);
        const script = kind === 'code' && JS_SOURCE.test(relPath);
        let analysis = null;
        let polyTsData;
        if (python) {
            analysis = scanPython(scanContent);
        } else if (script) {
            analysis = scanTypeScript(scanContent, null, { jsxEnabled: !/\.[cm]?ts$/i.test(relPath) });
        } else if (kind === 'code' && !isKotlinCode) {
            polyTsData = runTreeSitterIfReady(scanContent, relPath);
        }
        const declaredSymbols = uniqueStrings(raw.symbols);
        const symbols =
            declaredSymbols.length > 0
                ? declaredSymbols
                : isKotlinCode
                  ? ktDetailed.allSymbols
                  : kind === 'code'
                    ? uniqueStrings(analysis?.symbols ?? extractCodeSymbols(scanContent, relPath, polyTsData))
                    : kind === 'env'
                      ? extractDefinedEnvKeys(content)
                      : [];
        const synonyms = uniqueStrings(raw.synonyms);
        const validFrom = raw.validFrom ? String(raw.validFrom).trim() : null;
        const retiredAt = raw.retiredAt ? String(raw.retiredAt).trim() : null;

        const node = {
            id,
            kind,
            title: raw.title && raw.title !== relPath && raw.title !== id ? String(raw.title).trim() : String(raw.title || relPath || id),
            path: relPath,
            symbols,
            synonyms,
            content,
            tokens: estimateTokens(content),
            validFrom,
            retiredAt,
            isCurrent: !retiredAt,
            supersededBy: null,
        };

        nodes.push(node);
        nodeById.set(id, node);
        rawMetaById.set(id, {
            supersedesId: raw.supersedesId ? String(raw.supersedesId).trim() : null,
            governsIds: uniqueStrings(raw.governsIds),
            touchesIds: uniqueStrings(raw.touchesIds),
            tunedInIds: uniqueStrings(raw.tunedInIds),
            explicitImpactsIds: uniqueStrings(raw.explicitImpactsIds),
            analysis,
            python,
            ktTsData,
            ktStripped,
            polyTsData,
            scanContent,
        });

        if (isKotlinCode) {
            const isScript = path.posix.extname(relPath).toLowerCase() === '.kts';
            const pkg = extractKotlinPackage(scanContent, relPath, ktTsData, ktStripped);
            const effectiveTypeSymbols = declaredSymbols.length > 0
                ? uniqueStrings([...ktDetailed.typeSymbols, ...declaredSymbols.filter((s) => /^[A-Z]/.test(s))])
                : ktDetailed.typeSymbols;
            const effectiveTopLevel = declaredSymbols.length > 0
                ? uniqueStrings([...ktDetailed.topLevelSymbols, ...declaredSymbols])
                : ktDetailed.topLevelSymbols;
            const effectiveOwnTopLevel = declaredSymbols.length > 0
                ? uniqueStrings([...ktDetailed.ownTopLevelSymbols, ...declaredSymbols])
                : ktDetailed.ownTopLevelSymbols;
            const ktMeta = {
                pkg,
                isScript,
                typeSymbols: effectiveTypeSymbols,
                topLevelSymbols: effectiveTopLevel,
                ownTopLevelSymbols: effectiveOwnTopLevel,
            };
            kotlinMetaByNodeId.set(id, ktMeta);
            if (pkg && !isScript) {
                pushMapArray(ktPackageToNodes, pkg, node);
                const fqcnSyms = uniqueStrings([
                    ...effectiveTypeSymbols,
                    ...effectiveTopLevel,
                ]);
                for (const sym of fqcnSyms) {
                    if (!sym || KOTLIN_KEYWORD_BLOCKLIST.has(sym)) continue;
                    pushMapArray(ktFqcnToNodes, `${pkg}.${sym}`, node);
                }
                for (const sym of effectiveTypeSymbols) {
                    if (!sym || KOTLIN_KEYWORD_BLOCKLIST.has(sym)) continue;
                    const fqcn = `${pkg}.${sym}`;
                    pushMapArray(ktTypeFqcnToNodes, fqcn, node);
                    const segCount = splitKotlinSegments(fqcn).length;
                    if (segCount > maxKtTypeFqcnParts) {
                        maxKtTypeFqcnParts = segCount;
                    }
                }
            }
        }

        if (relPath) {
            nodeByPath.set(relPath, node);
        }
        if (kind === 'code' && relPath) {
            codeByPath.set(relPath, node);
        }
        if (kind === 'env') {
            const envKeys = uniqueStrings([
                ...symbols,
                ...extractDefinedEnvKeys(content),
                ...(id.startsWith('env:') ? [id.slice(4)] : []),
            ]);
            for (const envKey of envKeys) {
                if (!/^[A-Z][A-Z0-9_]{1,80}$/.test(envKey)) continue;
                if (!envKeyToNodeIds.has(envKey)) envKeyToNodeIds.set(envKey, []);
                envKeyToNodeIds.get(envKey).push(id);
            }
        } else if (relPath.endsWith('.yaml') || relPath.endsWith('.yml')) {
            const yamlEnvRe = /^[ \t]{2,}(?:-[ \t]*)?([A-Z][A-Z0-9_]{1,80})[ \t]*[:=]/gm;
            let ym;
            while ((ym = yamlEnvRe.exec(content)) !== null) {
                const envKey = ym[1];
                if (!envKeyToNodeIds.has(envKey)) envKeyToNodeIds.set(envKey, []);
                if (!envKeyToNodeIds.get(envKey).includes(id)) {
                    envKeyToNodeIds.get(envKey).push(id);
                }
            }
        }
    }

    // Pass 2: Resolve temporal supersession chains before emitting edges.
    for (const node of nodes) {
        const meta = rawMetaById.get(node.id);
        if (!meta?.supersedesId) continue;
        const older = nodeById.get(meta.supersedesId);
        if (!older) continue;
        older.isCurrent = false;
        older.supersededBy = node.id;
        if (!older.retiredAt && node.validFrom) {
            older.retiredAt = node.validFrom;
        }
    }

    // Pass 3: Emit deduplicated structural, governance, temporal, and provenance edges.
    const edges = [];
    const seenEdges = new Set();
    const addEdge = (from, to, type, reason) => {
        if (!from || !to || from === to) return;
        if (!nodeById.has(from) || !nodeById.has(to)) return;
        const edgeKey = `${from}|${type}|${to}`;
        if (seenEdges.has(edgeKey)) return;
        seenEdges.add(edgeKey);
        edges.push({
            from,
            to,
            type,
            reason: String(reason || type),
        });
    };

    const ktPkgIndexCache = new Map();
    const getKtPkgIndex = (pkg) => {
        if (ktPkgIndexCache.has(pkg)) return ktPkgIndexCache.get(pkg);
        const symToEntries = new Map();
        const siblings = ktPackageToNodes.get(pkg) || [];
        for (const sib of siblings) {
            const sibMeta = kotlinMetaByNodeId.get(sib.id);
            const typeSet = new Set(sibMeta?.typeSymbols || []);
            const highSignal = getHighSignalKotlinSymbols(sibMeta);
            for (const sym of highSignal) {
                const isTypeOrStem = typeSet.has(sym);
                let list = symToEntries.get(sym);
                if (!list) {
                    list = [];
                    symToEntries.set(sym, list);
                }
                list.push({ node: sib, isTypeOrStem });
            }
        }
        ktPkgIndexCache.set(pkg, symToEntries);
        return symToEntries;
    };

    const resolvePython = createPythonResolver(codeByPath, metadata, workspacePrefix);
    const resolveScript = createTypeScriptResolver(codeByPath, metadata, workspacePrefix);
    const cargoManifestDirs = new Set();
    if (metadata instanceof Map) {
        for (const key of metadata.keys()) {
            const normKey = String(key || '').replace(/\\/g, '/').replace(/^\/+/, '');
            if (/(?:^|\/)cargo\.toml$/i.test(normKey)) {
                const dir = path.posix.dirname(normKey);
                cargoManifestDirs.add(dir === '.' ? '' : dir);
            }
        }
    }
    const envReadsByNodeId = new Map();

    for (const node of nodes) {
        const meta = rawMetaById.get(node.id);
        const scanContent = meta?.scanContent ?? node.content;

        if (node.kind === 'code') {
            const isKotlinCode = isKotlinPath(node.path);
            const relImports = meta.analysis?.imports ?? extractRelativeImports(
                scanContent,
                node.path,
                isKotlinCode ? meta?.ktTsData : meta?.polyTsData,
                isKotlinCode ? meta?.ktStripped : undefined
            );

            if (isKotlinCode) {
                let bodyIdents = null;
                const getBodyIdents = () => {
                    if (bodyIdents === null) {
                        bodyIdents = extractKotlinBodyIdentifiers(scanContent, meta?.ktStripped);
                    }
                    return bodyIdents;
                };

                const explicitImportNames = new Set();
                if (meta?.ktStripped) {
                    const aliasRe = /`[^`\r\n]*`|(?:^|;)[ \t]*import(?:[ \t]+|(?=`))((?:[A-Za-z_]\w*|`[^`\r\n]+`)(?:\.(?:[A-Za-z_]\w*|`[^`\r\n]+`))*(?:\.\*)?)(?:[ \t]+as(?:[ \t]+|(?=`))([A-Za-z_]\w*|`[^`\r\n]+`))?/gm;
                    let am;
                    while ((am = aliasRe.exec(meta.ktStripped)) !== null) {
                        if (!am[1]) continue;
                        if (am[2]) {
                            // Aliased import binds ONLY the alias, never the original name.
                            explicitImportNames.add(am[2].replace(/^`|`$/g, ''));
                        } else if (am[1] && !am[1].endsWith('.*')) {
                            const segs = splitKotlinSegments(am[1]);
                            const lastSeg = segs.at(-1);
                            if (lastSeg) {
                                explicitImportNames.add(lastSeg);
                            }
                        }
                    }
                }

                const ktMeta = kotlinMetaByNodeId.get(node.id);
                const ownTopLevelSet = new Set(ktMeta?.ownTopLevelSymbols || []);
                const samePkgIdx = ktMeta?.pkg && !ktMeta.isScript ? getKtPkgIndex(ktMeta.pkg) : null;
                const isShadowedBySamePkg = (ident) => {
                    const list = samePkgIdx?.get(ident);
                    return Boolean(list && list.some((e) => e.node.id !== node.id));
                };

                for (const spec of relImports) {
                    if (!spec.startsWith('kt:')) continue;
                    const rawSpec = spec.slice(3).trim();
                    if (!rawSpec) continue;

                    if (rawSpec.endsWith('.*')) {
                        const targetPkg = rawSpec.slice(0, -2);
                        const pkgNodes = ktPackageToNodes.get(targetPkg) || [];
                        if (pkgNodes.length === 0) {
                            let typeTargets = ktTypeFqcnToNodes.get(targetPkg) || null;
                            if (!typeTargets || typeTargets.length === 0) {
                                const segs = splitKotlinSegments(targetPkg).map((s) => (s === '*' || /^[A-Za-z_]\w*$/.test(s) ? s : `\`${s}\``));
                                if (segs.length > maxKtTypeFqcnParts + 1) {
                                    segs.length = maxKtTypeFqcnParts + 1;
                                }
                                while (segs.length > 2) {
                                    segs.pop();
                                    const prefix = segs.join('.');
                                    const hit = ktTypeFqcnToNodes.get(prefix);
                                    if (hit && hit.length > 0) {
                                        typeTargets = hit;
                                        break;
                                    }
                                }
                            }
                            if (typeTargets) {
                                for (const dep of typeTargets) {
                                    if (dep.id === node.id) continue;
                                    addEdge(
                                        dep.id,
                                        node.id,
                                        'IMPACTS',
                                        `${node.path} imports ${dep.path} (${targetPkg}.*)`
                                    );
                                }
                            }
                            continue;
                        }
                        const idents = getBodyIdents();
                        const pkgIdx = getKtPkgIndex(targetPkg);
                        for (const ident of idents) {
                            if (ownTopLevelSet.has(ident) || explicitImportNames.has(ident)) continue;
                            if (targetPkg !== ktMeta?.pkg && isShadowedBySamePkg(ident)) continue;
                            const candidates = pkgIdx.get(ident);
                            if (!candidates) continue;
                            for (const { node: dep } of candidates) {
                                if (dep.id === node.id) continue;
                                addEdge(
                                    dep.id,
                                    node.id,
                                    'IMPACTS',
                                    `${node.path} imports ${dep.path} (${targetPkg}.*)`
                                );
                            }
                        }
                        continue;
                    }

                    let targets = ktFqcnToNodes.get(rawSpec) || null;
                    if (!targets || targets.length === 0) {
                        const segs = splitKotlinSegments(rawSpec).map((s) => (s === '*' || /^[A-Za-z_]\w*$/.test(s) ? s : `\`${s}\``));
                        if (segs.length > maxKtTypeFqcnParts + 1) {
                            segs.length = maxKtTypeFqcnParts + 1;
                        }
                        while (segs.length > 2) {
                            segs.pop();
                            const prefix = segs.join('.');
                            const hit = ktTypeFqcnToNodes.get(prefix);
                            if (hit && hit.length > 0) {
                                targets = hit;
                                break;
                            }
                        }
                    }
                    if (targets) {
                        for (const dep of targets) {
                            if (dep.id === node.id) continue;
                            addEdge(
                                dep.id,
                                node.id,
                                'IMPACTS',
                                `${node.path} imports ${dep.path}`
                            );
                        }
                    }
                }

                // Same-package implicit references across sibling Kotlin files (O(|idents|) inverted index).
                if (ktMeta?.pkg && !ktMeta.isScript) {
                    const siblings = ktPackageToNodes.get(ktMeta.pkg) || [];
                    if (siblings.length > 1) {
                        const idents = getBodyIdents();
                        const pkgIdx = getKtPkgIndex(ktMeta.pkg);
                        for (const ident of idents) {
                            if (ownTopLevelSet.has(ident) || explicitImportNames.has(ident)) continue;
                            const candidates = pkgIdx.get(ident);
                            if (!candidates) continue;
                            for (const { node: dep, isTypeOrStem } of candidates) {
                                if (dep.id === node.id) continue;
                                if (!isTypeOrStem && (candidates.length > 2 || (!/^[A-Z]/.test(ident) && candidates.length > 1))) {
                                    continue;
                                }
                                addEdge(
                                    dep.id,
                                    node.id,
                                    'IMPACTS',
                                    `${node.path} references same-package ${ident} from ${dep.path}`
                                );
                            }
                        }
                    }
                }
            } else {
                const importKinds = !meta.python && meta.analysis ? getImportKinds(meta.analysis) : null;
                for (const spec of relImports) {
                    if (meta.analysis && !meta.python) {
                        const kinds = importKinds?.get(spec);
                        const kindList = kinds && kinds.size > 0 ? [...kinds] : ['import'];
                        for (const kind of kindList) {
                            const dependencyNode = resolveScript(node.path, spec, kind);
                            if (dependencyNode) {
                                addEdge(
                                    dependencyNode.id,
                                    node.id,
                                    'IMPACTS',
                                    `${node.path} imports ${dependencyNode.path}`
                                );
                            }
                        }
                    } else {
                        const dependencyNode = meta.analysis
                            ? resolvePython(node.path, spec)
                            : resolveImportedCodeNode(node.path, spec, codeByPath, nodeByPath, cargoManifestDirs);
                        if (dependencyNode) {
                            // File `node` imports `dependencyNode`, so mutating `dependencyNode` impacts caller `node`.
                            addEdge(
                                dependencyNode.id,
                                node.id,
                                'IMPACTS',
                                `${node.path} imports ${dependencyNode.path}`
                            );
                        }
                    }
                }
            }

            const envKeysRead = meta.analysis?.env ?? extractEnvReads(scanContent, node.path);
            envReadsByNodeId.set(node.id, envKeysRead);
            const commonEnvDirPrefixDepth = (aRel, bRel) => {
                const dirA = path.posix.dirname(String(aRel || ''));
                const dirB = path.posix.dirname(String(bRel || ''));
                if (dirA === '.' || dirB === '.') return dirA === dirB ? 1 : 0;
                const segA = dirA.split('/');
                const segB = dirB.split('/');
                let common = 0;
                const limit = Math.min(segA.length, segB.length);
                while (common < limit && segA[common] === segB[common]) common += 1;
                return common;
            };
            const selectNearestEnvIds = (originPath, candidateIds) => {
                if (candidateIds.length <= 1) return candidateIds;
                const originDir = path.posix.dirname(String(originPath || ''));
                const ancestorHits = [];
                let bestAncestorDepth = -1;
                for (const cid of candidateIds) {
                    const cNode = nodeById.get(cid);
                    if (!cNode) continue;
                    const candDir = path.posix.dirname(String(cNode.path || ''));
                    let depth = -1;
                    if (candDir === '.') {
                        depth = 0;
                    } else if (originDir === candDir || originDir.startsWith(`${candDir}/`)) {
                        depth = candDir.split('/').length;
                    }
                    if (depth >= 0) {
                        if (depth > bestAncestorDepth) {
                            bestAncestorDepth = depth;
                            ancestorHits.length = 0;
                            ancestorHits.push(cid);
                        } else if (depth === bestAncestorDepth) {
                            ancestorHits.push(cid);
                        }
                    }
                }
                if (ancestorHits.length > 0) return ancestorHits;
                let bestPrefixDepth = 0;
                const prefixHits = [];
                for (const cid of candidateIds) {
                    const cNode = nodeById.get(cid);
                    if (!cNode) continue;
                    const depth = commonEnvDirPrefixDepth(originPath, cNode.path);
                    if (depth > bestPrefixDepth) {
                        bestPrefixDepth = depth;
                        prefixHits.length = 0;
                        prefixHits.push(cid);
                    } else if (depth === bestPrefixDepth && depth > 0) {
                        prefixHits.push(cid);
                    }
                }
                if (prefixHits.length === 0) return [];
                const dirs = new Set(prefixHits.map((cid) => path.posix.dirname(String(nodeById.get(cid)?.path || ''))));
                return dirs.size === 1 ? prefixHits : [];
            };
            for (const envKey of envKeysRead) {
                const candidateEnvIds = new Set();
                if (nodeById.has(`env:${envKey}`)) {
                    candidateEnvIds.add(`env:${envKey}`);
                }
                for (const mappedId of envKeyToNodeIds.get(envKey) || []) {
                    candidateEnvIds.add(mappedId);
                }
                const envKindIds = [];
                const otherKindIds = [];
                for (const cid of candidateEnvIds) {
                    const cNode = nodeById.get(cid);
                    if (!cNode) continue;
                    if (cNode.kind === 'env') envKindIds.push(cid);
                    else otherKindIds.push(cid);
                }
                const selectedEnvIds = [
                    ...selectNearestEnvIds(node.path, envKindIds),
                    ...selectNearestEnvIds(node.path, otherKindIds),
                ];
                for (const envNodeId of selectedEnvIds) {
                    addEdge(node.id, envNodeId, 'READS_ENV', `reads env key ${envKey}`);
                    addEdge(node.id, envNodeId, 'IMPACTS', `reads env key ${envKey}`);
                }
            }
        }

        if (meta?.explicitImpactsIds) {
            for (const targetId of meta.explicitImpactsIds) {
                addEdge(node.id, targetId, 'IMPACTS', 'explicit structural impact');
            }
        }

        if (meta?.supersedesId) {
            addEdge(
                node.id,
                meta.supersedesId,
                'SUPERSEDES',
                `${node.id} supersedes ${meta.supersedesId}`
            );
        }

        if (meta?.governsIds) {
            for (const targetId of meta.governsIds) {
                addEdge(node.id, targetId, 'GOVERNS', `${node.id} governs ${targetId}`);
            }
        }

        if (meta?.touchesIds) {
            for (const targetId of meta.touchesIds) {
                addEdge(node.id, targetId, 'TOUCHED', `${node.id} touched ${targetId}`);
                addEdge(node.id, targetId, 'IMPACTS', `${node.id} touched ${targetId}`);
            }
        }

        if (meta?.tunedInIds) {
            for (const envId of meta.tunedInIds) {
                addEdge(node.id, envId, 'TUNED_IN', `${node.id} tuned ${envId}`);
                addEdge(envId, node.id, 'IMPACTS', `${envId} tuned in ${node.id}`);
            }
        }
    }

    // Pass 4: Build pre-flight domain ontology (terms, knownConcepts, synonyms).
    const termSet = new Set();
    const conceptSet = new Set();
    const synonymMap = Object.create(null);

    const PATH_NOISE = new Set(['src', 'docs', 'md', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'pyi', 'kt', 'kts']);
    const addIndexedToken = (rawVal, filterNoise = false) => {
        const clean = String(rawVal ?? '').trim();
        if (!clean) return;
        const lowered = clean.toLowerCase();
        if (/^[a-z0-9_:-]{2,}$/.test(lowered) && !FORBIDDEN_OBJECT_KEYS.has(lowered) && (!filterNoise || !PATH_NOISE.has(lowered))) {
            termSet.add(lowered);
        }
        for (const tok of splitIdentifierTokens(clean)) {
            if (!FORBIDDEN_OBJECT_KEYS.has(tok) && !PATH_NOISE.has(tok)) {
                termSet.add(tok);
            }
        }
    };

    const addSynonymLink = (phrase, nodeId) => {
        const key = String(phrase ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (!key || FORBIDDEN_OBJECT_KEYS.has(key) || PATH_NOISE.has(key)) return;
        if (!Object.hasOwn(synonymMap, key)) {
            synonymMap[key] = [];
        }
        // Links for each node are emitted together.
        if (synonymMap[key].at(-1) !== nodeId) {
            synonymMap[key].push(nodeId);
        }
    };

    for (const node of nodes) {
        const idSuffix = node.id.includes(':') ? node.id.split(':').slice(1).join(':') : node.id;
        addIndexedToken(idSuffix, true);

        const codeMatch = /\b((?:ADR|INC|PR|INV)-[A-Z0-9-]+)\b/i.exec(node.id) || /\b((?:ADR|INC|PR|INV)-[A-Z0-9-]+)\b/i.exec(node.title);
        if (codeMatch) {
            const canonicalCode = codeMatch[1].toUpperCase();
            conceptSet.add(canonicalCode);
            addIndexedToken(canonicalCode);
            addSynonymLink(canonicalCode, node.id);
        }

        if (node.path) {
            const base = path.posix.basename(node.path);
            const cleanStem = base.replace(/(?:\.d)?\.[^.]+$/, '').replace(/^\.+/, '');
            if (cleanStem && !PATH_NOISE.has(cleanStem.toLowerCase())) {
                conceptSet.add(cleanStem);
                addIndexedToken(cleanStem, true);
                addSynonymLink(cleanStem, node.id);
            }
            for (const seg of node.path.split('/')) {
                addIndexedToken(seg.replace(/(?:\.d)?\.[^.]+$/, ''), true);
            }
        }

        addIndexedToken(node.title, true);

        for (const sym of node.symbols) {
            if (!PATH_NOISE.has(String(sym).trim().toLowerCase())) conceptSet.add(sym);
            addIndexedToken(sym, true);
            addSynonymLink(sym, node.id);
        }

        if (node.kind === 'code') {
            const isKotlinCode = isKotlinPath(node.path);
            const nodeMeta = rawMetaById.get(node.id);
            const symsForOntology = isKotlinCode
                ? node.symbols
                : nodeMeta.analysis?.symbols ?? extractCodeSymbols(nodeMeta.scanContent ?? node.content, node.path, nodeMeta.polyTsData);
            for (const extractedSym of symsForOntology) {
                if (!PATH_NOISE.has(String(extractedSym).trim().toLowerCase())) conceptSet.add(extractedSym);
                addIndexedToken(extractedSym, true);
                addSynonymLink(extractedSym, node.id);
            }
            for (const envRead of envReadsByNodeId.get(node.id) || extractEnvReads(nodeMeta.scanContent ?? node.content, node.path)) {
                if (!PATH_NOISE.has(String(envRead).trim().toLowerCase())) conceptSet.add(envRead);
                addIndexedToken(envRead, true);
            }
        }

        for (const syn of node.synonyms) {
            if (!PATH_NOISE.has(String(syn).trim().toLowerCase())) conceptSet.add(syn);
            addIndexedToken(syn, true);
            addSynonymLink(syn, node.id);
        }
    }

    const totalRepoTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);

    return {
        workspaceName: safeWorkspace,
        nodes,
        edges,
        ontology: {
            terms: [...termSet].sort(),
            knownConcepts: [...conceptSet].sort(),
            synonyms: synonymMap,
        },
        totalRepoTokens,
    };
}

/**
 * Redact potential secret assignments in `.env.example` files while preserving key names and numeric defaults.
 *
 * @param {string} rawText - Raw env template content
 * @returns {string}
 */
function sanitizeEnvTemplateContent(rawText) {
    return String(rawText || '')
        .split(/\r?\n/)
        .map((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) {
                return sanitizeMetadataText(line);
            }
            const m = /^((?:export\s+)?[A-Z][A-Z0-9_]{1,80}\s*=\s*)(.*)$/.exec(line);
            if (!m) return sanitizeMetadataText(line);
            const prefix = m[1];
            const val = m[2].trim().replace(/^['"]|['"]$/g, '');
            if (val === '' || /^\d+(?:\.\d+)?$/.test(val) || /^(?:true|false|development|production|test)$/i.test(val)) {
                return `${prefix}${val}`;
            }
            return `${prefix}<example>`;
        })
        .join('\n');
}

/**
 * Parse Markdown headings and structured governance headers (`Supersedes:`, `Governs:`, `Touches:`, `Tuned-In:`).
 *
 * @param {string} content - Markdown text
 * @param {string} relPath - Relative file path
 * @returns {object}
 */
function parseMarkdownArtifactMeta(content, relPath) {
    const text = String(content || '');
    const fileStem = path.posix.basename(relPath, path.posix.extname(relPath));

    const headingMatch = /^#[ \t]+(.+)$/m.exec(text);
    const title = headingMatch ? headingMatch[1].trim() : fileStem;

    const adrMatch = /\b(ADR-\d+)\b/i.exec(relPath) || /\b(ADR-\d+)\b/i.exec(title);
    const invMatch = /\b(INV-[A-Z0-9-]+)\b/i.exec(relPath) || /\b(INV-[A-Z0-9-]+)\b/i.exec(title);
    const incMatch = /\b(INC-\d+)\b/i.exec(relPath) || /\b(INC-\d+)\b/i.exec(title);
    const prMatch = /\b(PR-\d+)\b/i.exec(relPath) || /\b(PR-\d+)\b/i.exec(title);

    let id = `doc:${relPath}`;
    let kind = 'doc';
    const symbols = [];

    if (adrMatch) {
        const code = adrMatch[1].toUpperCase();
        id = `adr:${code}`;
        kind = 'adr';
        symbols.push(code);
    } else if (invMatch) {
        const code = invMatch[1].toUpperCase();
        id = `inv:${code}`;
        kind = 'invariant';
        symbols.push(code);
    } else if (incMatch) {
        const code = incMatch[1].toUpperCase();
        id = `inc:${code}`;
        kind = 'incident';
        symbols.push(code);
    } else if (prMatch) {
        const code = prMatch[1].toUpperCase();
        id = `pr:${code}`;
        kind = 'pr';
        symbols.push(code);
    }

    const supersedesMatch = /^[*-]?[ \t]*Supersedes[ \t]*:[ \t]*([^\r\n]+)/im.exec(text);
    let supersedesRef = null;
    if (supersedesMatch) {
        const supRaw = supersedesMatch[1].trim();
        const backtickMatch = /^`([^`]+)`/.exec(supRaw);
        const firstTok = (backtickMatch ? backtickMatch[1] : supRaw.split(/[,\s]/)[0]).trim();
        const isExplicitTypedRef = /^(?:adr|inv|inc|pr|doc):/i.test(firstTok);
        if (isExplicitTypedRef) {
            const colonIdx = firstTok.indexOf(':');
            const prefix = firstTok.slice(0, colonIdx).toLowerCase();
            const rest = firstTok.slice(colonIdx + 1).trim();
            const isPathQualified = rest.includes('/') || /\.[a-z0-9]+$/i.test(rest);
            supersedesRef = isPathQualified
                ? `${prefix}:${rest.replace(/^\.\//, '')}`
                : `${prefix}:${rest.toUpperCase()}`;
        } else {
            const supAdr = /\b(ADR-\d+)\b/i.exec(supRaw);
            const supInv = /\b(INV-[A-Z0-9-]+)\b/i.exec(supRaw);
            const supInc = /\b(INC-\d+)\b/i.exec(supRaw);
            const supPr = /\b(PR-\d+)\b/i.exec(supRaw);
            if (supAdr) supersedesRef = `adr:${supAdr[1].toUpperCase()}`;
            else if (supInv) supersedesRef = `inv:${supInv[1].toUpperCase()}`;
            else if (supInc) supersedesRef = `inc:${supInc[1].toUpperCase()}`;
            else if (supPr) supersedesRef = `pr:${supPr[1].toUpperCase()}`;
            else if (firstTok.includes(':')) supersedesRef = firstTok;
        }
    }

    const validFromMatch = /^[*-]?[ \t]*(?:Valid-From|Effective|Date)[ \t]*:[ \t]*(\d{4}-\d{2}-\d{2})/im.exec(text);
    const retiredAtMatch = /^[*-]?[ \t]*(?:Retired-At|Deprecated-At|Superseded-At)[ \t]*:[ \t]*(\d{4}-\d{2}-\d{2})/im.exec(text);
    const statusSuperseded = /^[*-]?[ \t]*Status[ \t]*:[ \t]*(?:Superseded|Retired|Deprecated)\b/im.test(text);

    const parseTargetList = (headerName) => {
        const re = new RegExp(`^[*-]?[ \\t]*${headerName}[ \\t]*:[ \\t]*([^\\r\\n]+)`, 'gim');
        const refs = [];
        let m;
        while ((m = re.exec(text)) !== null) {
            for (const part of m[1].split(',')) {
                const cleaned = part.trim().replace(/^`|`$/g, '');
                if (cleaned) refs.push(cleaned);
            }
        }
        return refs;
    };

    return {
        id,
        kind,
        title,
        symbols,
        validFrom: validFromMatch ? validFromMatch[1] : null,
        retiredAt: retiredAtMatch ? retiredAtMatch[1] : statusSuperseded ? '1970-01-01' : null,
        supersedesRef,
        rawGoverns: parseTargetList('Governs'),
        rawTouches: parseTargetList('Touches'),
        rawTunedIn: parseTargetList('Tuned-In'),
    };
}

/**
 * Safely scan a local filesystem directory and compile discovered source, `.env.example`,
 * and Markdown governance files into a HydraScope property graph.
 *
 * @param {string} targetDir - Directory path to scan
 * @param {object} [options={}] - Scan options
 * @param {number} [options.maxFiles=120] - Maximum files to ingest (`1..4000`)
 * @param {string} [options.workspaceName] - Optional logical workspace label
 * @returns {{ ok: boolean, tool: string, summary: string, data?: object, error?: object }}
 */
export function compileDirectoryToGraph(
    targetDir,
    { maxFiles = 120, workspaceName, rejectSymlinkRoot = false, workspaceRoot } = {}
) {
    if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
        return errorEnvelope(
            'INVALID_TARGET_DIR',
            'A non-empty target directory path is required.',
            null,
            TOOL_NAME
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
            { directory: path.basename(candidateRoot) || 'unknown' },
            TOOL_NAME
        );
    }

    if (rejectSymlinkRoot && lstat.isSymbolicLink()) {
        return errorEnvelope(
            'SYMLINK_ROOT_REJECTED',
            'Symbolic link directories cannot be compiled via restricted workspace endpoints.',
            { target: path.basename(candidateRoot) },
            TOOL_NAME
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
            { directory: path.basename(candidateRoot) || 'unknown' },
            TOOL_NAME
        );
    }

    if (!rootStat.isDirectory()) {
        return errorEnvelope(
            'NOT_A_DIRECTORY',
            'Target path must be a directory.',
            { target: path.basename(resolvedRoot) },
            TOOL_NAME
        );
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
                TOOL_NAME
            );
        }
        boundedMaxFiles = parsedMax;
    }
    const effectiveWorkspace =
        sanitizeMetadataText(workspaceName || path.basename(resolvedRoot) || 'local-workspace').trim() ||
        'local-workspace';

    const discoveredFiles = [];
    const metadata = new Map();
    const budget = { metadata, files: 0, bytes: 0 };
    let boundary = null;
    if (rejectSymlinkRoot) {
        if (workspaceRoot) {
            let realBoundary;
            try {
                realBoundary = fs.realpathSync(path.resolve(String(workspaceRoot)));
            } catch {
                realBoundary = path.resolve(String(workspaceRoot));
            }
            if (resolvedRoot !== realBoundary && !resolvedRoot.startsWith(realBoundary + path.sep)) {
                return errorEnvelope(
                    'SYMLINK_ROOT_REJECTED',
                    'Target directory resolves outside the allowed workspace root.',
                    { target: path.basename(resolvedRoot) },
                    TOOL_NAME
                );
            }
            boundary = realBoundary;
        } else {
            boundary = resolvedRoot;
        }
    }
    const workspacePrefix = readWorkspaceScope(resolvedRoot, budget, boundary);
    const dataDirCache = new Map();

    const walkDirectory = (currentAbsDir) => {
        const needFiles = discoveredFiles.length < boundedMaxFiles;
        const needMetadata = budget.files < MAX_METADATA_FILES && budget.bytes < MAX_METADATA_BYTES;
        if (!needFiles && !needMetadata) return;
        let entries;
        try {
            entries = fs.readdirSync(currentAbsDir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        readCompilerMetadata(currentAbsDir, resolvedRoot, entries, budget);

        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;

            const name = entry.name;
            const fullPath = path.join(currentAbsDir, name);

            if (entry.isDirectory()) {
                if (
                    discoveredFiles.length >= boundedMaxFiles &&
                    (budget.files >= MAX_METADATA_FILES || budget.bytes >= MAX_METADATA_BYTES)
                ) {
                    continue;
                }
                const relDirPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
                if (
                    SKIPPED_DIRS.has(name) ||
                    name.startsWith('.') ||
                    (name === 'data' && shouldSkipDataDirectory(fullPath, relDirPath, dataDirCache))
                ) {
                    continue;
                }
                walkDirectory(fullPath);
                continue;
            }

            if (discoveredFiles.length >= boundedMaxFiles) continue;
            if (!entry.isFile()) continue;

            const lowerName = name.toLowerCase();
            if (SKIPPED_FILENAMES.has(lowerName)) continue;
            const ext = path.extname(lowerName);
            const isEnvTemplate =
                ENV_TEMPLATE_NAMES.has(lowerName) ||
                lowerName.endsWith('.env.example') ||
                lowerName.endsWith('.env.sample') ||
                lowerName.endsWith('.env.template');
            const isCode = CODE_EXTENSIONS.has(ext);
            const isMarkdown = MARKDOWN_EXTENSIONS.has(ext);

            if (!isEnvTemplate && !isCode && !isMarkdown) continue;

            let fileStat;
            try {
                fileStat = fs.statSync(fullPath);
            } catch {
                continue;
            }
            if (fileStat.size > MAX_FILE_BYTES) continue;
            if (!fileStat.size && !/^__init__\.pyi?$/.test(name)) continue;

            let buf;
            try {
                buf = fs.readFileSync(fullPath);
            } catch {
                continue;
            }
            // Skip binary blobs containing NUL bytes.
            if (buf.includes(0)) continue;

            const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
            discoveredFiles.push({
                relPath,
                isEnvTemplate,
                isCode,
                isMarkdown,
                text: buf.toString('utf8'),
            });
        }
    };

    walkDirectory(resolvedRoot);

    const graph = compileDiscoveredFilesToGraph(discoveredFiles, {
        workspaceName: effectiveWorkspace,
        metadata,
        workspacePrefix,
    });
    return okEnvelope(
        TOOL_NAME,
        `Compiled ${graph.nodes.length} artifacts and ${graph.edges.length} structural edges (${graph.totalRepoTokens} tokens) from ${effectiveWorkspace}`,
        graph
    );
}

/**
 * Determine whether a workspace-relative path is a compiler metadata manifest
 * whose modification invalidates resolution across sibling files.
 *
 * @param {unknown} relPath - Candidate workspace-relative path
 * @returns {boolean}
 */
export function isCompilerMetadataFile(relPath) {
    const clean = String(relPath ?? '').replace(/\\/g, '/');
    if (!clean.trim()) return false;
    const base = path.posix.basename(clean);
    return METADATA_NAME.test(base);
}

/**
 * Classify a workspace-relative file path using HydraScope's exact skip and extension rules.
 * Hidden directories (dot-segments) are rejected while `.env.example`/`.sample`/`.template` files
 * and Kotlin/package `data` source directories are preserved.
 *
 * @param {unknown} rawRelPath - Candidate workspace-relative path
 * @param {object} [options={}]
 * @param {string} [options.resolvedRoot] - Optional resolved workspace root for inspecting `data/` dirs
 * @param {Map<string, boolean>} [options.dataDirCache] - Optional per-batch cache for `shouldSkipDataDirectory`
 * @returns {{ supported: boolean, isCode: boolean, isMarkdown: boolean, isEnvTemplate: boolean, relPath: string }}
 */
export function classifyWorkspaceFile(rawRelPath, { resolvedRoot, dataDirCache = null } = {}) {
    const relPath = String(rawRelPath ?? '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/^\/+/, '');
    const empty = { supported: false, isCode: false, isMarkdown: false, isEnvTemplate: false, relPath };
    if (!relPath) return empty;

    const segments = relPath.split('/').filter(Boolean);
    if (segments.length === 0) return empty;
    if (segments.some((seg) => seg === '..' || seg === '.')) return empty;

    const dirSegments = segments.slice(0, -1);
    let dirPrefix = '';
    for (const seg of dirSegments) {
        dirPrefix = dirPrefix ? `${dirPrefix}/${seg}` : seg;
        if (SKIPPED_DIRS.has(seg) || seg.startsWith('.')) {
            return empty;
        }
        if (seg === 'data') {
            if (resolvedRoot) {
                if (shouldSkipDataDirectory(path.join(resolvedRoot, dirPrefix), dirPrefix, dataDirCache)) {
                    return empty;
                }
            } else if (!KOTLIN_SOURCE_ROOT_RE.test(`${dirPrefix}/`)) {
                return empty;
            }
        }
    }

    const name = segments[segments.length - 1];
    const lowerName = name.toLowerCase();
    if (SKIPPED_FILENAMES.has(lowerName)) return empty;

    const ext = path.posix.extname(lowerName);
    const isEnvTemplate =
        ENV_TEMPLATE_NAMES.has(lowerName) ||
        lowerName.endsWith('.env.example') ||
        lowerName.endsWith('.env.sample') ||
        lowerName.endsWith('.env.template');
    const isCode = CODE_EXTENSIONS.has(ext);
    const isMarkdown = MARKDOWN_EXTENSIONS.has(ext);
    const supported = isEnvTemplate || isCode || isMarkdown;

    return { supported, isCode, isMarkdown, isEnvTemplate, relPath };
}

/**
 * Collect bounded compiler metadata (`package.json`, `tsconfig*.json`, `pyproject.toml`)
 * and repository scope prefix for a resolved workspace root, matching `compileDirectoryToGraph`.
 *
 * @param {string} resolvedRoot
 * @param {object} [options={}]
 * @param {boolean} [options.rejectSymlinkRoot=false]
 * @param {string} [options.workspaceRoot]
 * @returns {{ metadata: Map<string, string>, workspacePrefix: string }}
 */
export function collectWorkspaceCompilerMetadata(
    resolvedRoot,
    { rejectSymlinkRoot = false, workspaceRoot } = {}
) {
    const metadata = new Map();
    const budget = { metadata, files: 0, bytes: 0 };
    let boundary = null;
    if (rejectSymlinkRoot) {
        if (workspaceRoot) {
            let realBoundary;
            try {
                realBoundary = fs.realpathSync(path.resolve(String(workspaceRoot)));
            } catch {
                realBoundary = path.resolve(String(workspaceRoot));
            }
            if (resolvedRoot === realBoundary || resolvedRoot.startsWith(realBoundary + path.sep)) {
                boundary = realBoundary;
            } else {
                boundary = resolvedRoot;
            }
        } else {
            boundary = resolvedRoot;
        }
    }
    const workspacePrefix = readWorkspaceScope(resolvedRoot, budget, boundary);
    const dataDirCache = new Map();

    const walkMetadata = (currentAbsDir) => {
        if (budget.files >= MAX_METADATA_FILES || budget.bytes >= MAX_METADATA_BYTES) return;
        let entries;
        try {
            entries = fs.readdirSync(currentAbsDir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        readCompilerMetadata(currentAbsDir, resolvedRoot, entries, budget);

        for (const entry of entries) {
            if (budget.files >= MAX_METADATA_FILES || budget.bytes >= MAX_METADATA_BYTES) break;
            if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
            const name = entry.name;
            const fullPath = path.join(currentAbsDir, name);
            const relDirPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
            if (
                SKIPPED_DIRS.has(name) ||
                name.startsWith('.') ||
                (name === 'data' && shouldSkipDataDirectory(fullPath, relDirPath, dataDirCache))
            ) {
                continue;
            }
            walkMetadata(fullPath);
        }
    };

    walkMetadata(resolvedRoot);
    return { metadata, workspacePrefix };
}

/**
 * Compile pre-discovered workspace file entries into a deterministic HydraScope property graph.
 * Shared by `compileDirectoryToGraph` and incremental delta updates so both stay 1:1.
 *
 * @param {Array<{ relPath: string, isEnvTemplate?: boolean, isCode?: boolean, isMarkdown?: boolean, text: string }>} discoveredFiles
 * @param {object} [options={}]
 * @param {string} [options.workspaceName='local-workspace']
 * @param {Map<string, string>} [options.metadata=new Map()]
 * @param {string} [options.workspacePrefix='']
 * @returns {object}
 */
export function compileDiscoveredFilesToGraph(
    discoveredFiles = [],
    { workspaceName = 'local-workspace', metadata = new Map(), workspacePrefix = '' } = {}
) {
    const safeFiles = Array.isArray(discoveredFiles)
        ? [...discoveredFiles].sort((a, b) => {
              const pa = String(a?.relPath || '');
              const pb = String(b?.relPath || '');
              return pa < pb ? -1 : pa > pb ? 1 : 0;
          })
        : [];
    const stagedArtifacts = [];
    const deferredMarkdownLinks = [];
    const knownCodeRelPaths = new Set();
    const knownEnvIds = new Set();
    const envPathToId = new Map();
    const knownDocIds = new Set();
    const docPathToId = new Map();
    const envKeyToNodes = new Map();
    const mdCodeToNodes = new Map();

    const commonDirPrefixDepth = (aRel, bRel) => {
        const dirA = path.posix.dirname(String(aRel || ''));
        const dirB = path.posix.dirname(String(bRel || ''));
        if (dirA === '.' || dirB === '.') return dirA === dirB ? 1 : 0;
        const segA = dirA.split('/');
        const segB = dirB.split('/');
        let common = 0;
        const limit = Math.min(segA.length, segB.length);
        while (common < limit && segA[common] === segB[common]) common += 1;
        return common;
    };
    const pickNearestCandidate = (originRelPath, candidates) => {
        if (!Array.isArray(candidates) || candidates.length === 0) return null;
        if (candidates.length === 1) return candidates[0].id;
        let bestDepth = -1;
        let best = null;
        let tied = false;
        for (const cand of candidates) {
            const depth = commonDirPrefixDepth(originRelPath, cand.relPath);
            if (depth > bestDepth) {
                bestDepth = depth;
                best = cand;
                tied = false;
            } else if (depth === bestDepth) {
                tied = true;
            }
        }
        if (tied || bestDepth <= 0 || !best) return null;
        return best.id;
    };

    const envMetaByItem = new Map();
    const envIdCounts = new Map();
    const mdMetaByItem = new Map();
    const mdIdCounts = new Map();
    for (const item of safeFiles) {
        if (item.isEnvTemplate) {
            const sanitizedEnv = sanitizeEnvTemplateContent(item.text);
            const definedKeys = extractDefinedEnvKeys(sanitizedEnv);
            const baseId = definedKeys.length > 0 ? `env:${definedKeys[0]}` : `env:${item.relPath}`;
            envMetaByItem.set(item, { sanitizedEnv, definedKeys, baseId });
            envIdCounts.set(baseId, (envIdCounts.get(baseId) || 0) + 1);
        } else if (item.isMarkdown) {
            const mdMeta = parseMarkdownArtifactMeta(item.text, item.relPath);
            mdMetaByItem.set(item, mdMeta);
            mdIdCounts.set(mdMeta.id, (mdIdCounts.get(mdMeta.id) || 0) + 1);
        }
    }

    for (const item of safeFiles) {
        if (item.isCode) {
            knownCodeRelPaths.add(item.relPath);
            stagedArtifacts.push({
                id: `file:${item.relPath}`,
                kind: 'code',
                title: item.relPath,
                path: item.relPath,
                synonyms: [],
                validFrom: null,
                retiredAt: null,
                supersedesId: null,
                governsIds: [],
                touchesIds: [],
                tunedInIds: [],
                explicitImpactsIds: [],
                rawContent: item.text,
                content: sanitizeMetadataText(item.text),
            });
        } else if (item.isEnvTemplate) {
            const { sanitizedEnv, definedKeys, baseId } = envMetaByItem.get(item);
            const primaryId = (envIdCounts.get(baseId) || 0) > 1 ? `env:${item.relPath}` : baseId;
            knownEnvIds.add(primaryId);
            envPathToId.set(`env:${item.relPath}`, primaryId);
            for (const key of definedKeys) {
                if (!envKeyToNodes.has(key)) envKeyToNodes.set(key, []);
                envKeyToNodes.get(key).push({ relPath: item.relPath, id: primaryId });
            }
            stagedArtifacts.push({
                id: primaryId,
                kind: 'env',
                title: item.relPath,
                path: item.relPath,
                symbols: definedKeys,
                synonyms: [],
                validFrom: null,
                retiredAt: null,
                supersedesId: null,
                governsIds: [],
                touchesIds: [],
                tunedInIds: [],
                explicitImpactsIds: [],
                content: sanitizedEnv,
            });
        } else if (item.isMarkdown) {
            const mdMeta = mdMetaByItem.get(item);
            const isColliding = (mdIdCounts.get(mdMeta.id) || 0) > 1;
            const prefix = mdMeta.id.includes(':') ? mdMeta.id.slice(0, mdMeta.id.indexOf(':')) : 'doc';
            const resolvedId = isColliding ? `${prefix}:${item.relPath}` : mdMeta.id;
            knownDocIds.add(resolvedId);
            docPathToId.set(`${prefix}:${item.relPath}`, resolvedId);
            if (mdMeta.id !== `doc:${item.relPath}`) {
                if (!mdCodeToNodes.has(mdMeta.id)) mdCodeToNodes.set(mdMeta.id, []);
                mdCodeToNodes.get(mdMeta.id).push({ relPath: item.relPath, id: resolvedId });
            }
            const artifact = {
                id: resolvedId,
                kind: mdMeta.kind,
                title: sanitizeMetadataText(mdMeta.title),
                path: item.relPath,
                symbols: mdMeta.symbols,
                synonyms: [],
                validFrom: mdMeta.validFrom,
                retiredAt: mdMeta.retiredAt,
                supersedesId: null,
                governsIds: [],
                touchesIds: [],
                tunedInIds: [],
                explicitImpactsIds: [],
                rawContent: item.text,
                content: sanitizeMetadataText(item.text),
            };
            stagedArtifacts.push(artifact);
            deferredMarkdownLinks.push({ artifact, mdMeta, relPath: item.relPath });
        }
    }

    const resolveDocReferenceToId = (rawRef, originRelPath) => {
        const ref = String(rawRef || '').trim();
        if (!ref) return null;
        if (ref.startsWith('adr:') || ref.startsWith('inv:') || ref.startsWith('inc:') || ref.startsWith('pr:') || ref.startsWith('doc:')) {
            if (knownDocIds.has(ref)) {
                return ref;
            }
            if (docPathToId.has(ref)) {
                return docPathToId.get(ref);
            }
            if (mdCodeToNodes.has(ref)) {
                return pickNearestCandidate(originRelPath, mdCodeToNodes.get(ref));
            }
            return ref;
        }
        if (ref.startsWith('file:')) {
            return ref;
        }
        if (ref.startsWith('env:')) {
            const envTarget = ref.slice(4).trim();
            const isPathQualified = envTarget.includes('/') || envTarget.startsWith('.env') || /\.env/i.test(envTarget);
            if (!isPathQualified && envKeyToNodes.has(envTarget)) {
                return pickNearestCandidate(originRelPath, envKeyToNodes.get(envTarget));
            }
            if (knownEnvIds.has(ref)) {
                return ref;
            }
            if (envPathToId.has(ref)) {
                return envPathToId.get(ref);
            }
            if (envKeyToNodes.has(envTarget)) {
                return pickNearestCandidate(originRelPath, envKeyToNodes.get(envTarget));
            }
            return ref;
        }
        const envKeyHit = /\b([A-Z][A-Z0-9_]{2,80})\b/.exec(ref);
        if (envKeyHit && envKeyToNodes.has(envKeyHit[1])) {
            return pickNearestCandidate(originRelPath, envKeyToNodes.get(envKeyHit[1]));
        }
        const exactPath = ref.replace(/^\.\//, '');
        if (knownCodeRelPaths.has(exactPath)) {
            return `file:${exactPath}`;
        }
        const pathCandidate = ref.split(/\s+/)[0].replace(/^\.\//, '');
        if (knownCodeRelPaths.has(pathCandidate)) {
            return `file:${pathCandidate}`;
        }
        return null;
    };

    for (const { artifact, mdMeta, relPath } of deferredMarkdownLinks) {
        if (mdMeta.supersedesRef) {
            artifact.supersedesId = resolveDocReferenceToId(mdMeta.supersedesRef, relPath);
        }
        artifact.governsIds = uniqueStrings(mdMeta.rawGoverns.map((r) => resolveDocReferenceToId(r, relPath)).filter(Boolean));
        artifact.touchesIds = uniqueStrings(mdMeta.rawTouches.map((r) => resolveDocReferenceToId(r, relPath)).filter(Boolean));
        artifact.tunedInIds = uniqueStrings(mdMeta.rawTunedIn.map((r) => resolveDocReferenceToId(r, relPath)).filter(Boolean));
    }

    return compileGraph(stagedArtifacts, workspaceName, metadata, workspacePrefix);
}
