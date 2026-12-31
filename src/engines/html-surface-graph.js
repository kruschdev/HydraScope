import { extractTsDomAndPayloadContracts } from './html-ts-contracts.js';
export { extractTsDomAndPayloadContracts };
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import { scrubSensitiveStrings, scrubSensitiveText } from '../utils/scrubber.js';

export const HTML_SURFACE_EDGE_TYPES = Object.freeze([
    'BUNDLES_INTO', 'FEEDS_EXPORT', 'EMBEDS_IFRAME', 'EMITS_DOM', 'CONTAINS_DOM',
    'BINDS_DOM', 'CREATES_DOM', 'STYLES_DOM', 'EMITS_PAYLOAD', 'CONTAINS_PAYLOAD',
    'READS_PAYLOAD', 'SENDS_POSTMESSAGE', 'HANDLES_POSTMESSAGE', 'EXPOSES_GLOBAL', 'CALLS_GLOBAL'
]);
export const MAX_HTML_BYTES = 128 * 1024 * 1024;
const suffix = '.hydrascope-manifest.json';
const hash = value => createHash('sha256').update(value).digest('hex');
const distinct = values => [...new Set(values)].sort();
const check = (ok, reason = 'Invalid HTML surface manifest') => {
    if (!ok) throw new Error(reason);
};

function relative(name) {
    check(typeof name === 'string' && name && !/[:\\\p{Cc}]/u.test(name) &&
        !name.split('/').some(x => !x || x === '..' || x === '.') &&
        scrubSensitiveText(name) === name, 'Unsafe workspace path or traversal');
    return name;
}

function isInsideRoot(root, file) {
    const rel = path.relative(root, file);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Never follow intermediate links, even if their targets are inside the workspace.
function resolver(workspaceRoot) {
    const root = path.resolve(workspaceRoot);
    check(fs.lstatSync(root).isDirectory() && fs.realpathSync(root) === root, 'Symlink in workspace root');
    return (rel, directory = false) => {
        let file = root;
        const segments = relative(rel).split('/');
        for (const segment of segments) {
            file = path.join(file, segment);
            const st = fs.lstatSync(file, { throwIfNoEntry: false });
            if (!st) return null;
            check(!st.isSymbolicLink(), 'Symlink or path outside workspace');
        }
        check(isInsideRoot(root, fs.realpathSync.native(file)), 'Path outside workspace');
        const stat = fs.lstatSync(file);
        check(directory ? stat.isDirectory() : stat.isFile(), 'Invalid workspace file type');
        return { file, size: stat.size };
    };
}

function framePath(htmlPath, src) {
    const url = decodeURIComponent(src.split(/[?#]/)[0]);
    check(url && !/^(?:\/|[a-z]+:)/i.test(url) && !url.includes('\\'), 'Unsafe iframe path');
    return relative(path.posix.join(path.posix.dirname(htmlPath), url));
}

function discover(resolve, workspaceRoot) {
    const found = [];
    let budget = 20000;
    function visit(rel, depth) {
        const dir = resolve(rel, true);
        if (!dir) return;
        check(depth < 24, 'Output directory nesting limit');
        for (const item of fs.readdirSync(dir.file, { withFileTypes: true })) {
            check(--budget >= 0, 'Output discovery limit');
            const name = rel + '/' + item.name;
            if (item.isDirectory() && !['node_modules', '.git'].includes(item.name)) visit(name, depth + 1);
            if (item.name.endsWith(suffix)) found.push(name);
        }
    }
    for (const name of ['out', 'folio']) visit(name, 0);
    // Stamped builds share a workspace with their sibling Pascal packages.
    // Only inspect named output trees one project down, never follow links.
    for (const child of fs.readdirSync(workspaceRoot, { withFileTypes: true })) {
        if (!child.isDirectory() || child.name.startsWith('.') ||
            ['out', 'folio', 'node_modules'].includes(child.name)) continue;
        for (const output of ['out', 'folio']) {
            const dir = child.name + '/' + output;
            if (fs.lstatSync(path.join(workspaceRoot, dir), { throwIfNoEntry: false })?.isDirectory()) visit(dir, 0);
        }
    }
    return found.sort();
}

// Validate JSON without materializing the payload. Decode only bounded root keys.
function objectKeys(bytes, start, consumeTrailingSpace = true) {
    let i = start;
    const keys = new Set();
    const valid = ok => check(ok, 'Malformed JSON payload');
    function space() {
        while (bytes[i] === 32 || bytes[i] === 9 || bytes[i] === 10 || bytes[i] === 13) i++;
    }
    // oxlint-disable-next-line no-control-regex -- JSON forbids unescaped U+0000 through U+001F.
    const delimiter = /["\\\x00-\x1f]/g;
    let chunk = '', base = 0;
    function string() {
        valid(bytes[i++] === 34);
        for (;;) {
            // Scan chunks in native code. A key or escape may span multiple chunks.
            if (i >= base + chunk.length) {
                valid(i < bytes.length);
                base = i;
                chunk = bytes.toString('latin1', base, base + 65536);
            }
            delimiter.lastIndex = i - base;
            const match = delimiter.exec(chunk);
            if (!match) { i = base + chunk.length; continue; }
            i = base + delimiter.lastIndex;
            if (match[0] === '"') return;
            valid(match[0] === '\\');
            const escape = bytes[i++];
            if (escape === 117) {
                valid(/^[a-fA-F0-9]{4}$/.test(bytes.toString('latin1', i, i + 4)));
                i += 4;
            } else valid([34, 47, 92, 98, 102, 110, 114, 116].includes(escape));
        }
    }
    function value(depth) {
        check(depth <= 512, 'Payload nesting limit');
        space();
        const c = bytes[i];
        if (c === 34) return string();
        if (c === 123 || c === 91) {
            const end = c === 123 ? 125 : 93;
            i++;
            space();
            if (bytes[i] === end) { i++; return; }
            for (;;) {
                if (c === 123) {
                    const open = i;
                    string();
                    if (depth === 0) {
                        check(i - open <= 4096 && keys.size < 50000, 'Payload key limit');
                        const key = JSON.parse(bytes.toString('utf8', open, i));
                        check(!keys.has(key), 'Duplicate payload key');
                        keys.add(key);
                    }
                    space();
                    valid(bytes[i++] === 58);
                }
                value(depth + 1);
                space();
                if (bytes[i] === end) { i++; return; }
                valid(bytes[i++] === 44);
                space();
            }
        }
        const token = /^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(bytes.toString('latin1', i, i + 512));
        valid(token);
        i += token[0].length;
    }
    space();
    valid(bytes[i] === 123 || bytes[i] === 91);
    value(0);
    if (consumeTrailingSpace) space();
    return { keys: [...keys].sort(), end: i };
}


const HTML_NAMED_ENTITIES = Object.freeze({
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
});

function decodeHtmlEntities(value) {
    if (typeof value !== 'string' || !value.includes('&')) return value;
    return value.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent) => {
        if (ent[0] === '#') {
            const isHex = ent[1] === 'x' || ent[1] === 'X';
            const code = Number.parseInt(ent.slice(isHex ? 2 : 1), isHex ? 16 : 10);
            if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
                return String.fromCodePoint(code);
            }
            return full;
        }
        return Object.hasOwn(HTML_NAMED_ENTITIES, ent) ? HTML_NAMED_ENTITIES[ent] : full;
    });
}

function attrs(raw) {
    const result = Object.create(null);
    for (const m of raw.matchAll(/([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        result[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
    }
    return result;
}

const DATA_SELECTOR_RE = /\[\s*(data-[\w-]+)(?:\s*([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^"'\]\s]+)))?\s*\]/g;
const PARSE_DATA_SELECTOR_RE = /^(data-[\w-]+)(?:([*^$~|]?=)([\s\S]*))?$/;

function dataSelectors(value) {
    return [...value.matchAll(DATA_SELECTOR_RE)]
        .map(([, key, op, dq, sq, uq]) => {
            if (!op) return key;
            const val = dq ?? sq ?? uq ?? '';
            return key + op + val;
        });
}
function cssSelectors(text) {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = dataSelectors(clean);
    let preludeStart = 0;
    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        if (ch === '{') {
            const prelude = clean.slice(preludeStart, i).trim();
            if (prelude && !prelude.startsWith('@')) {
                for (const m of prelude.matchAll(/([#.][\w-]+)/g)) {
                    out.push(m[1]);
                }
            }
            preludeStart = i + 1;
        } else if (ch === '}' || ch === ';') {
            preludeStart = i + 1;
        }
    }
    return out;
}

function lowerBound(arr, target) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid] < target) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function reverseStr(s) {
    let out = '';
    for (let i = s.length - 1; i >= 0; i--) out += s[i];
    return out;
}

function addAttrValue(map, attr, val) {
    let values = map.get(attr);
    if (!values) {
        values = [];
        map.set(attr, values);
    }
    values.push(val);
}

function indexLiveAttrValues(names) {
    const byAttr = new Map();
    const seenByAttr = new Map();
    for (const name of names) {
        if (!name.startsWith('data-')) continue;
        const eq = name.indexOf('=');
        if (eq <= 0) continue;
        const attr = name.slice(0, eq);
        const val = name.slice(eq + 1);
        let seen = seenByAttr.get(attr);
        if (!seen) {
            seen = new Set();
            seenByAttr.set(attr, seen);
        }
        if (seen.has(val)) continue;
        seen.add(val);
        addAttrValue(byAttr, attr, val);
    }
    const metaByAttr = new Map();
    for (const [attr, values] of byAttr.entries()) {
        const entry = {
            values,
            words: null,
            hyphenPrefixes: null,
            sorted: null,
            sortedReversed: null,
            bigrams: null,
        };
        if (values.length > 16) {
            const words = new Set();
            const hyphenPrefixes = new Set();
            const sorted = [...values].sort();
            const sortedReversed = values.map(reverseStr).sort();
            for (const v of values) {
                for (const w of v.split(/\s+/)) if (w) words.add(w);
                hyphenPrefixes.add(v);
                for (let idx = v.indexOf('-'); idx >= 0; idx = v.indexOf('-', idx + 1)) {
                    hyphenPrefixes.add(v.slice(0, idx));
                }
            }
            entry.words = words;
            entry.hyphenPrefixes = hyphenPrefixes;
            entry.sorted = sorted;
            entry.sortedReversed = sortedReversed;
            if (values.length > 32) {
                const bigrams = new Map();
                for (let vi = 0; vi < values.length; vi++) {
                    const v = values[vi];
                    const seenBg = new Set();
                    for (let k = 0; k + 1 < v.length; k++) {
                        const bg = v.slice(k, k + 2);
                        if (seenBg.has(bg)) continue;
                        seenBg.add(bg);
                        let list = bigrams.get(bg);
                        if (!list) {
                            list = [];
                            bigrams.set(bg, list);
                        }
                        list.push(vi);
                    }
                }
                entry.bigrams = bigrams;
            }
        }
        metaByAttr.set(attr, entry);
    }
    return metaByAttr;
}

function matchesDataSelector(selector, live, liveAttrValues) {
    const m = PARSE_DATA_SELECTOR_RE.exec(selector);
    if (!m) return live.has(selector);
    const [, attr, op, val] = m;
    if (!op) return live.has(attr);
    if (op === '=') return live.has(attr + '=' + val);
    const meta = liveAttrValues.get(attr);
    const values = Array.isArray(meta) ? meta : meta?.values;
    if (!values?.length) return false;
    if (op === '~=') {
        if (!val.length || /\s/.test(val)) return false;
        if (meta?.words) return meta.words.has(val);
        return values.some(v => v.split(/\s+/).includes(val));
    }
    if (op === '|=') {
        if (meta?.hyphenPrefixes) return meta.hyphenPrefixes.has(val);
        return values.some(v => v === val || v.startsWith(val + '-'));
    }
    if (!val.length) return false;
    if (op === '^=') {
        if (meta?.sorted) {
            const idx = lowerBound(meta.sorted, val);
            return idx < meta.sorted.length && meta.sorted[idx].startsWith(val);
        }
        return values.some(v => v.startsWith(val));
    }
    if (op === '$=') {
        if (meta?.sortedReversed) {
            const rev = reverseStr(val);
            const idx = lowerBound(meta.sortedReversed, rev);
            return idx < meta.sortedReversed.length && meta.sortedReversed[idx].startsWith(rev);
        }
        return values.some(v => v.endsWith(val));
    }
    if (op === '*=') {
        if (meta?.bigrams && val.length >= 2) {
            let rarest = null;
            for (let k = 0; k + 1 < val.length; k++) {
                const list = meta.bigrams.get(val.slice(k, k + 2));
                if (!list) return false;
                if (!rarest || list.length < rarest.length) rarest = list;
            }
            if (rarest) {
                for (const vi of rarest) {
                    if (values[vi].includes(val)) return true;
                }
                return false;
            }
        }
        return values.some(v => v.includes(val));
    }
    return false;
}

function domNames(a) {
    const names = a.id ? ['#' + a.id] : [];
    for (const key of Object.keys(a)) {
        if (!key.startsWith('data-')) continue;
        names.push(key);
        if (typeof a[key] === 'string' && a[key].length <= 4096) names.push(key + '=' + a[key]);
    }
    if (a.class) {
        for (const cls of a.class.split(/\s+/)) {
            if (cls) names.push('.' + cls);
        }
    }
    return names;
}

// For large artifacts, overlap both SHA-256 streams with structural validation.
// The second worker receives byte ranges only. No script contents are executed.
function startDigest(text, size, input) {
    if (size < 16 * 1024 * 1024) return { bytes: input ?? Buffer.from(text) };
    const bytes = Buffer.from(new SharedArrayBuffer(size));
    function start(scripts) {
        const state = new Int32Array(new SharedArrayBuffer(4));
        const digest = new Uint8Array(new SharedArrayBuffer(32));
        let stopped = false;
        try {
            const worker = new Worker(new URL('./html-digest-worker.js', import.meta.url), {
                workerData: { bytes, state, digest, scripts }, execArgv: []
            });
            const fail = () => {
                if (Atomics.load(state, 0) === 0) {
                    Atomics.store(state, 0, -1);
                    Atomics.notify(state, 0);
                }
            };
            worker.on('error', fail);
            worker.on('exit', fail);
            worker.unref();
            const abort = () => {
                if (stopped) return;
                stopped = true;
                fail();
                void worker.terminate().catch(() => {});
            };
            return {
                send(range) {
                    if (stopped || Atomics.load(state, 0) !== 0) return;
                    try { worker.postMessage(range); } catch { abort(); }
                },
                abort,
                finish(fallback) {
                    if (!stopped) Atomics.wait(state, 0, 0, 1500);
                    if (Atomics.load(state, 0) === 1) return Buffer.from(digest).toString('hex');
                    abort();
                    return fallback();
                }
            };
        } catch { return null; }
    }
    const whole = start(false);
    const bundle = start(true);
    try {
        if (input) bytes.set(input);
        else check(bytes.write(text) === size, 'Incorrect UTF-8 length');
    } catch (error) {
        whole?.abort();
        bundle?.abort();
        throw error;
    }
    whole?.send(null);
    return { bytes, whole, bundle };
}

export function parseExportedViewerHtml(htmlText, relHtmlPath, { bundled = false } = {}) {
    relative(relHtmlPath);
    const input = Buffer.isBuffer(htmlText) ? htmlText : null;
    check((input || typeof htmlText === 'string') && htmlText.length <= MAX_HTML_BYTES, 'HTML exceeds MAX_HTML_BYTES');
    const htmlBytes = input?.length ?? Buffer.byteLength(htmlText);
    check(htmlBytes <= MAX_HTML_BYTES, 'HTML size exceeds MAX_HTML_BYTES');
    const digest = startDigest(htmlText, htmlBytes, input);
    const bytes = digest.bytes ?? input ?? Buffer.from(htmlText);
    const ranges = [];
    function scriptHash() {
        const hash = createHash('sha256');
        for (const [first, last] of ranges) hash.update(bytes.subarray(first, last));
        return hash.digest('hex');
    }
    const payloadSources = [], embeddedIframes = [], dom = [], styles = [], scripts = [], commands = [];
    const close = { script: /^<\/script\s*>/i, style: /^<\/style\s*>/i };
    const viewerUrls = new Set(), assetKeys = new Set();
    const REGEX_PREFIX_KEYWORDS = new Set([
        'return', 'throw', 'case', 'default', 'typeof', 'void', 'delete',
        'in', 'instanceof', 'new', 'yield', 'await', 'of', 'else', 'do',
        'const', 'let', 'var'
    ]);
    const canStartRegex = prev => !prev || /^[([{,;:?=!&|^~+\-*%<>]$/.test(prev) ||
        prev === '=>' || prev === '&&' || prev === '||' || prev === '??' ||
        prev === '==' || prev === '===' || prev === '!=' || prev === '!==' ||
        REGEX_PREFIX_KEYWORDS.has(prev);
    const skipJsTrivia = (buf, start) => {
        let p = start;
        let sawNewline = false;
        while (p < buf.length) {
            const b = buf[p];
            if (b === 32 || b === 9) { p++; continue; }
            if (b === 10 || b === 13) { sawNewline = true; p++; continue; }
            if (b === 47 && buf[p + 1] === 47) {
                const nl = buf.indexOf(10, p + 2);
                if (nl < 0) { p = buf.length; break; }
                sawNewline = true;
                p = nl + 1;
                continue;
            }
            if (b === 47 && buf[p + 1] === 42) {
                const closeIdx = buf.indexOf('*/', p + 2);
                check(closeIdx >= 0, 'Unclosed comment after payload assignment');
                for (let k = p + 2; k < closeIdx; k++) {
                    if (buf[k] === 10 || buf[k] === 13) { sawNewline = true; break; }
                }
                p = closeIdx + 2;
                continue;
            }
            break;
        }
        return { pos: p, sawNewline };
    };
    const isAsiContinuationToken = (buf, pos) => {
        const b = buf[pos];
        const b2 = buf[pos + 1];
        // Standalone prefix update `++x` / `--x` starts a new statement after a newline (ASI applies).
        if ((b === 43 && b2 === 43) || (b === 45 && b2 === 45)) {
            return false;
        }
        // Binary inequality operators `!=` / `!==` continue the expression, unlike unary `!x`.
        if (b === 33) {
            return b2 === 61;
        }
        if (b === 46 || b === 91 || b === 40 || b === 63 || b === 44 || b === 58 ||
            b === 43 || b === 45 || b === 42 || b === 47 || b === 37 || b === 61 ||
            b === 60 || b === 62 || b === 38 || b === 124 || b === 94) {
            return true;
        }
        const word = /^(?:instanceof|in)\b/.exec(buf.toString('latin1', pos, pos + 16));
        return Boolean(word);
    };
    let cursor = 0, templateDepth = 0;
    try {
        scanTags();
        digest.bundle?.send(null);
        const inline = extractTsDomAndPayloadContracts([{ relPath: relHtmlPath, text: scripts.join('\n') }]);
        for (const key of assetKeys) inline.reads.push({ container: 'folio-inline-assets', key });
        const htmlCommands = distinct(commands);
        return scrubSensitiveStrings({ htmlPath: relHtmlPath, htmlBytes,
            htmlSha256: digest.whole?.finish(() => hash(bytes)) ?? hash(bytes),
            scriptBundleSha256: digest.bundle?.finish(scriptHash) ?? scriptHash(),
            payloadSources, embeddedIframes, viewerUrls: [...viewerUrls], dom, styles, htmlCommands, inline });
    } catch (error) {
        digest.whole?.abort();
        digest.bundle?.abort();
        throw error;
    }
    function scanTags() {
        for (;;) {
            const start = bytes.indexOf(60, cursor);
            if (start < 0) break;
            cursor = start + 1;
            if (bytes[cursor] === 47 && templateDepth && /^\/template[\s>]/i.test(bytes.toString('latin1', cursor, cursor + 10))) {
                templateDepth--;
                continue;
            }
            if (bytes[cursor] === 33 && bytes.toString('latin1', cursor, cursor + 3) === '!--') {
                const end = bytes.indexOf('-->', cursor + 3);
                if (end < 0) break;
                cursor = end + 3;
                continue;
            }
            if ((bytes[cursor] | 32) < 97 || (bytes[cursor] | 32) > 122) continue;
            let quote = 0;
            for (; cursor < bytes.length; cursor++) {
                const c = bytes[cursor];
                if (quote) { if (quote === c) quote = 0; }
                else if (c === 34 || c === 39) quote = c;
                else if (c === 62) break;
            }
            check(cursor < bytes.length, 'Unclosed HTML tag');
            const raw = bytes.toString('utf8', start + 1, cursor++);
            const tagName = /^[\w:-]+/.exec(raw)[0].toLowerCase();
            if (tagName === 'template') templateDepth++;
            const inert = templateDepth > 0;
            const a = attrs(raw.slice(tagName.length));
            const names = domNames(a);
            if (!inert) {
                if (names.length) dom.push({ tagName, id: a.id || '', names, interactive: /^(button|input|select|textarea)$/.test(tagName) });
                for (const cmd of [a['data-vcmd'], a['data-viewer-cmd']]) if (cmd) commands.push(cmd);
                for (const value of Object.values(a)) {
                    const key = /^folio-asset:([\w.-]+)$/.exec(value);
                    if (key) assetKeys.add(key[1]);
                }
                if ('data-viewer-model-btn' in a && a['data-viewer-url']) {
                    framePath(relHtmlPath, a['data-viewer-url']);
                    viewerUrls.add(a['data-viewer-url']);
                }
                if (tagName === 'iframe' && a.src) {
                    framePath(relHtmlPath, a.src);
                    embeddedIframes.push({ iframeId: a.id || '', relSrc: a.src, viewer: 'data-viewer-iframe' in a });
                }
            }
            if (['textarea', 'title', 'noscript', 'iframe', 'xmp'].includes(tagName)) {
                const closeText = new RegExp('^</' + tagName + '\\s*>', 'i');
                for (;;) {
                    cursor = bytes.indexOf(60, cursor);
                    if (cursor === -1) return;
                    const end = closeText.exec(bytes.toString('latin1', cursor, cursor + 128));
                    if (end) { cursor += end[0].length; break; }
                    cursor++;
                }
                continue;
            }

            if (tagName !== 'script' && tagName !== 'style') continue;
            const first = cursor;
            let match;
            while (!match) {
                cursor = bytes.indexOf(60, cursor);
                check(cursor !== -1, 'Unclosed script or style');
                if (bytes[cursor + 1] === 47) match = close[tagName].exec(bytes.toString('latin1', cursor, cursor + 128));
                if (!match) cursor++;
            }
            const body = bytes.subarray(first, cursor);
            cursor += match[0].length;
            if (tagName === 'style') {
                if (!inert) for (const selector of cssSelectors(body.toString())) styles.push(selector);
                continue;
            }
            check(ranges.length < 16384, 'Script count limit');
            ranges.push([first, first + body.length]);
            digest.bundle?.send(ranges.at(-1));
            if (inert) continue;
            if (/^application\/json(?:\s*;|$)/i.test((a.type || '').trim())) {
                if (a.id) {
                    const { keys, end } = objectKeys(body, 0);
                    check(end === body.length, 'Trailing JSON payload content');
                    payloadSources.push({ kind: 'json_script_id', container: a.id, keys });
                }
                continue;
            }
            if ('src' in a || (a.type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)(?:\s*;|$)/i.test(a.type.trim()))) continue;
            // Only executable assignments count. Skip quoted strings, nested templates, regex literals and comments before a candidate.
            let offset = 0, scan = 0, prevToken = '';
            const templateStack = [];
            let inTemplateBody = false;
            for (;;) {
                const candidate = body.indexOf('window.__', scan);
                if (candidate < 0) break;
                while (scan < candidate) {
                    if (inTemplateBody) {
                        const b = body[scan++];
                        if (b === 92) { scan++; continue; }
                        if (b === 96) {
                            inTemplateBody = false;
                            prevToken = '__str__';
                            continue;
                        }
                        if (b === 36 && body[scan] === 123) {
                            scan++;
                            templateStack.push(0);
                            inTemplateBody = false;
                            prevToken = '{';
                        }
                        continue;
                    }
                    const c = body[scan++];
                    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
                    if (c === 47 && body[scan] === 47) {
                        const end = body.indexOf(10, scan + 1);
                        scan = end < 0 ? body.length : end + 1;
                    } else if (c === 47 && body[scan] === 42) {
                        const end = body.indexOf('*/', scan + 1);
                        scan = end < 0 ? body.length : end + 2;
                    } else if (c === 34 || c === 39) {
                        while (scan < body.length) {
                            const b = body[scan++];
                            if (b === 92) scan++;
                            else if (b === c) break;
                        }
                        prevToken = '__str__';
                    } else if (c === 96) {
                        inTemplateBody = true;
                        prevToken = '__tpl__';
                    } else if (c === 123 && templateStack.length > 0) {
                        templateStack[templateStack.length - 1] += 1;
                        prevToken = '{';
                    } else if (c === 125 && templateStack.length > 0) {
                        if (templateStack[templateStack.length - 1] === 0) {
                            templateStack.pop();
                            inTemplateBody = true;
                            prevToken = '__tpl__';
                        } else {
                            templateStack[templateStack.length - 1] -= 1;
                            prevToken = '}';
                        }
                    } else if (c === 47 && canStartRegex(prevToken)) {
                        let inClass = false;
                        while (scan < body.length) {
                            const b = body[scan++];
                            if (b === 92) { scan++; continue; }
                            if (b === 10 || b === 13) break;
                            if (b === 91) inClass = true;
                            else if (b === 93) inClass = false;
                            else if (b === 47 && !inClass) break;
                        }
                        prevToken = '__regex__';
                    } else if ((c === 43 || c === 45) && body[scan] === c) {
                        scan++;
                        prevToken = c === 43 ? '++' : '--';
                    } else if ((c === 61 || c === 33) && body[scan] === 61) {
                        scan++;
                        if (body[scan] === 61) {
                            scan++;
                            prevToken = c === 61 ? '===' : '!==';
                        } else {
                            prevToken = c === 61 ? '==' : '!=';
                        }
                    } else if (c === 61 && body[scan] === 62) {
                        scan++;
                        prevToken = '=>';
                    } else if ((c === 38 || c === 124 || c === 63) && body[scan] === c) {
                        scan++;
                        prevToken = String.fromCharCode(c, c);
                    } else if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36) {
                        const wStart = scan - 1;
                        while (scan < candidate) {
                            const b = body[scan];
                            if ((b >= 97 && b <= 122) || (b >= 65 && b <= 90) || (b >= 48 && b <= 57) || b === 95 || b === 36) scan++;
                            else break;
                        }
                        prevToken = body.toString('latin1', wStart, scan);
                    } else {
                        prevToken = String.fromCharCode(c);
                    }
                }
                if (inTemplateBody) {
                    if (scan <= candidate) scan = candidate + 9;
                    continue;
                }
                if (scan !== candidate) continue;
                const assignment = /^window\.(__[A-Z0-9_]+__)\s*=\s*\{/.exec(body.toString('latin1', candidate, candidate + 512));
                if (!assignment || (candidate && /[\w$.]/.test(String.fromCharCode(body[candidate - 1])))) { scan++; prevToken = 'window'; continue; }
                const { keys, end } = objectKeys(body, candidate + assignment[0].length - 1, false);
                const { pos: term, sawNewline } = skipJsTrivia(body, end);
                const validTermination =
                    term === body.length ||
                    body[term] === 59 ||
                    (sawNewline && !isAsiContinuationToken(body, term));
                check(validTermination, 'Invalid payload assignment');
                payloadSources.push({ kind: 'window_global', container: assignment[1], keys });
                if (!bundled) scripts.push(body.toString('utf8', offset, candidate));
                offset = scan = term;
                prevToken = '}';
            }
            if (!bundled) scripts.push(body.toString('utf8', offset));
        }

    }
}

function contracts() {
    return { bindings: [], creates: [], styles: [], reads: [], sends: [], handles: [], exposes: [], calls: [] };
}


const issues = {
    missingRequiredDom: 'ERROR', missingPayloadKeys: 'ERROR', brokenIframes: 'ERROR',
    unmatchedPostMessages: 'ERROR', unmatchedGlobals: 'ERROR', driftFiles: 'ERROR',
    missingOptionalDom: 'WARNING', orphanHtmlControls: 'WARNING',
    unmatchedCssSelectors: 'WARNING', unusedPayloadKeys: 'WARNING'
};

function validateManifest(m, name) {
    check(m.schemaVersion === 'hydrascope-html-manifest/1' && relative(m.htmlPath) + suffix === name);
    check(/\.html$/i.test(m.htmlPath) && ['spatial-viewer','folio-editorial','folio-deck','folio-selections'].includes(m.surfaceKind));
    check(m.emitterMode === (m.surfaceKind === 'spatial-viewer' ? 'bun_bundle' : 'template_emitter'));
    check(typeof m.projectId === 'string' && m.projectId && Number.isFinite(Date.parse(m.builtAt)));
    check(['new-construction','pre-remodel','after-remodel'].includes(m.variant));
    check(Number.isSafeInteger(m.htmlBytes) && m.htmlBytes >= 0 && m.htmlBytes <= MAX_HTML_BYTES);
    const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/i.test(x);
    check(digest(m.htmlSha256) && digest(m.scriptBundleSha256));
    relative(m.builderFile);
    relative(m.entrypoint);
    check(Array.isArray(m.sourceModules) && m.sourceModules.filter(x => x.isEntrypoint).length === 1);
    check(Array.isArray(m.dataInputs) && Array.isArray(m.embeddedIframes) && Array.isArray(m.payloadSources));
    for (const inputs of [m.sourceModules, m.dataInputs]) {
        check(distinct(inputs.map(x => x.relPath)).length === inputs.length);
        for (const input of inputs) {
            relative(input.relPath);
            check(digest(input.sha256));
            if (input.consumedSha256 !== undefined) check(digest(input.consumedSha256));
            if (inputs === m.sourceModules) {
                check(input.isEntrypoint === (input.relPath === m.entrypoint));
                check(Number.isSafeInteger(input.bytes) && input.bytes >= 0);
            }
        }
    }
    for (const frame of m.embeddedIframes) {
        check(typeof frame.iframeId === 'string' && typeof frame.relSrc === 'string');
        framePath(m.htmlPath, frame.relSrc);
    }
    check(distinct(m.payloadSources.map(p => p.container)).length === m.payloadSources.length);
    for (const p of m.payloadSources) {
        check(['window_global', 'json_script_id'].includes(p.kind) && typeof p.container === 'string' && p.container);
        check(Array.isArray(p.keys) && p.keys.every(k => typeof k === 'string') && distinct(p.keys).length === p.keys.length);
    }

}


// Render and verification probes run outside the browser bundle. Read only
// viewer method calls from these files, never merge their DOM or payloads.
function renderProbes(m, resolve) {
    if (m.surfaceKind !== 'spatial-viewer') return [];
    const project = path.posix.dirname(path.posix.dirname(m.entrypoint));
    const probes = [];
    for (const name of ['scripts', 'src']) {
        const dir = path.posix.join(project, name);
        const folder = resolve(dir, true);
        if (!folder) continue;
        for (const file of fs.readdirSync(folder.file).sort()) {
            if (!/^(?:render|verify)[\w.-]*\.[cm]?[jt]sx?$/.test(file)) continue;
            const relPath = dir + '/' + file;
            const probe = resolve(relPath);
            check(probe.size <= 4 * 1024 * 1024, 'Oversized render probe');
            probes.push({ relPath, text: fs.readFileSync(probe.file, 'utf8'), probe: true });
        }
    }
    return probes;
}

function analyze(parsed, entries, m, add, report) {
    const html = 'html:' + m.htmlPath;
    const builder = 'file:' + m.builderFile;
    const dom = name => 'dom:' + m.htmlPath + ':' + name;
    const payloadId = (container, key) => 'payload:' + m.htmlPath + ':' + encodeURIComponent(container) + (key ? '#' + encodeURIComponent(key) : '');
    const payloadIdentity = (container, key) => JSON.stringify([container, key]);
    const payloadLabel = (container, key) => key ? container + '.' + key : container;
    const global = name => 'global:' + m.htmlPath + ':' + name;
    const live = new Set(), bound = new Set(), styled = new Set(parsed.styles);
    const required = new Set(), optional = new Set();
    const reads = new Map(), available = new Map();
    const calls = new Set(), exposes = new Set(), sends = [], handles = [];
    for (const el of parsed.dom) {
        for (const name of el.names) {
            live.add(name);
            add(html, dom(name), 'CONTAINS_DOM');
            add(builder, dom(name), 'EMITS_DOM');
        }
    }
    for (const p of parsed.payloadSources) {
        for (const key of ['', ...p.keys]) {
            const pKey = payloadIdentity(p.container, key);
            const pId = payloadId(p.container, key);
            available.set(pKey, { container: p.container, key, label: payloadLabel(p.container, key) });
            add(html, pId, 'CONTAINS_PAYLOAD');
            add(builder, pId, 'EMITS_PAYLOAD');
        }
    }
    function collect(from, c) {
        for (const { name, required: hard } of c.bindings) {
            bound.add(name);
            add(from, dom(name), 'BINDS_DOM');
            if (name.startsWith('#')) (hard ? required : optional).add(name);
        }
        for (const name of c.creates) {
            live.add(name);
            add(from, dom(name), 'CREATES_DOM');
        }
        for (const name of c.styles) {
            styled.add(name);
            add(from, dom(name), 'STYLES_DOM');
        }
        for (const { container, key = '' } of c.reads) {
            const pKey = payloadIdentity(container, key);
            reads.set(pKey, { container, key, label: payloadLabel(container, key) });
            add(from, payloadId(container, key), 'READS_PAYLOAD');
        }
        const targetedByCmd = new Map();
        for (const ts of c.targetedSends || []) {
            let list = targetedByCmd.get(ts.cmd);
            if (!list) {
                list = [];
                targetedByCmd.set(ts.cmd, list);
            }
            list.push(ts.iframeId);
        }
        const guardedSet = new Set(c.guardedSends || []);
        for (const cmd of new Set(c.sends)) {
            const frames = targetedByCmd.get(cmd);
            for (const iframeId of frames?.length ? frames : ['']) {
                sends.push({ from, cmd, iframeId, guarded: guardedSet.has(cmd) });
            }
        }
        for (const cmd of c.handles) handles.push({ from, cmd });
        for (const method of c.calls) {
            calls.add(method);
            add(from, global(method), 'CALLS_GLOBAL');
        }
        for (const method of c.exposes) {
            exposes.add(method);
            add(from, global(method), 'EXPOSES_GLOBAL');
        }
    }
    collect(html, parsed.inline);
    // HTML data-vcmd / data-viewer-cmd attributes are independent unguarded sends.
    for (const cmd of parsed.htmlCommands || []) {
        sends.push({ from: html, cmd, iframeId: '', guarded: false });
    }
    for (const selector of parsed.styles) add(html, dom(selector), 'STYLES_DOM');
    for (const entry of entries) {
        const extracted = extractTsDomAndPayloadContracts([entry]);
        collect('file:' + entry.relPath, entry.probe ? { ...contracts(), calls: extracted.calls } : extracted);
    }
    const missing = (set, other, category) => {
        for (const key of set) if (!other.has(key)) report(category, key);
    };
    missing(required, live, 'missingRequiredDom');
    missing(optional, new Set([...live, ...required]), 'missingOptionalDom');
    missing(calls, exposes, 'unmatchedGlobals');
    for (const [pKey, meta] of reads.entries()) {
        if (!available.has(pKey)) report('missingPayloadKeys', meta.label);
    }
    for (const [pKey, meta] of available.entries()) {
        if (meta.key && !reads.has(pKey)) report('unusedPayloadKeys', meta.label);
    }
    const liveAttrValues = indexLiveAttrValues(live);
    for (const selector of styled) {
        if (selector.startsWith('data-') && !matchesDataSelector(selector, live, liveAttrValues)) {
            report('unmatchedCssSelectors', selector);
        }
    }
    const dataMatchersByAttr = new Map();
    for (const s of new Set([...bound, ...styled])) {
        const match = /^(data-[\w-]+)[*^$~|]=/.exec(s);
        if (!match) continue;
        let list = dataMatchersByAttr.get(match[1]);
        if (!list) {
            list = [];
            dataMatchersByAttr.set(match[1], list);
        }
        list.push(s);
    }
    for (const el of parsed.dom) {
        if (!el.interactive || !el.names.some(n => n.startsWith('#') || n.startsWith('data-'))) continue;
        if (el.names.some(n => bound.has(n) || styled.has(n))) continue;
        if (dataMatchersByAttr.size > 0) {
            let matched = false;
            const elLive = new Set(el.names);
            let elAttrs = null;
            for (const n of el.names) {
                if (!n.startsWith('data-') || n.includes('=')) continue;
                const matchers = dataMatchersByAttr.get(n);
                if (!matchers) continue;
                elAttrs ??= indexLiveAttrValues(elLive);
                if (matchers.some(s => matchesDataSelector(s, elLive, elAttrs))) {
                    matched = true;
                    break;
                }
            }
            if (matched) continue;
        }
        report('orphanHtmlControls', el.id || el.names[0]);
    }
    return { sends, handles };
}

export function compileHtmlSurfaceGraph({ repoGraph = {}, workspaceRoot, htmlPaths = [], manifestPaths = [], autoDiscover = false, retainedPaths = [] }) {
    const resolve = resolver(workspaceRoot);
    check(Array.isArray(htmlPaths) && Array.isArray(manifestPaths), 'Expected HTML path arrays');
    const pending = new Set(distinct([...manifestPaths, ...htmlPaths.map(p => relative(p) + suffix)]));
    const requested = new Set(pending);
    const discoveryErrors = [];
    if (autoDiscover || !pending.size) for (const file of retainedPaths) pending.add(relative(file) + suffix);
    if (!requested.size || autoDiscover) {
        for (const file of discover(resolve, workspaceRoot)) pending.add(file);
    }
    const nodes = new Map((repoGraph.nodes || []).map(n => [n.id, n]));
    const edges = new Map(), surfaces = new Map();
    const findings = Object.fromEntries(Object.keys(issues).map(k => [k, new Set()]));
    function node(id) {
        if (nodes.has(id)) return;
        const [kind, file, symbol] = id.split(':');
        const title = symbol || path.posix.basename(file);
        nodes.set(id, { id, path: file, kind: kind === 'file' ? 'code' : kind, title,
            symbols: [title], synonyms: [], content: id, tokens: Math.ceil(id.length / 4), isCurrent: true });
    }
    function add(from, to, type) {
        node(from);
        node(to);
        edges.set(JSON.stringify([from, to, type]), { from, to, type, reason: type });
    }
    // Buffer edges until the complete sidecar, HTML and every dependency have been checked.
    function compileOne(name, queueEdge, queueFile) {
        const sidecar = resolve(name);
        check(sidecar && sidecar.size <= 4 * 1024 * 1024 && name.endsWith(suffix), 'Missing or oversized HTML sidecar');
        const m = JSON.parse(fs.readFileSync(sidecar.file, 'utf8'));
        validateManifest(m, name);
        const rel = m.htmlPath, html = 'html:' + rel;
        const report = (category, value) => findings[category].add(category === 'driftFiles' ? value : rel + ' → ' + value);
        const entries = renderProbes(m, resolve);
        const viewerInputs = new Map();
        if (!resolve(m.builderFile)) report('driftFiles', m.builderFile);
        queueEdge('file:' + m.builderFile, html, 'FEEDS_EXPORT');
        for (const [inputs, type] of [[m.sourceModules, 'BUNDLES_INTO'], [m.dataInputs, 'FEEDS_EXPORT']]) {
            for (const input of inputs) {
                const file = resolve(input.relPath);
                queueEdge('file:' + input.relPath, html, type);
                if (!file) {
                    report('driftFiles', input.relPath);
                    continue;
                }
                check(file.size <= MAX_HTML_BYTES, 'Oversized graph input');
                const bytes = fs.readFileSync(file.file);
                const actualHash = hash(bytes);
                if (type === 'FEEDS_EXPORT' && /\.html$/i.test(input.relPath) && actualHash === input.sha256 &&
                    resolve(input.relPath + suffix)) viewerInputs.set(actualHash, input.relPath);
                if (actualHash !== input.sha256 || (type === 'BUNDLES_INTO' && bytes.length !== input.bytes))
                    report('driftFiles', input.relPath);
                if (type === 'BUNDLES_INTO') entries.push({ relPath: input.relPath, text: bytes.toString('utf8') });
            }
        }
        const output = resolve(rel);
        if (!output) {
            report('driftFiles', rel);
            return false;
        }
        check(output.size <= MAX_HTML_BYTES, 'HTML size exceeds MAX_HTML_BYTES');
        const parsed = parseExportedViewerHtml(fs.readFileSync(output.file), rel, { bundled: m.emitterMode === 'bun_bundle' });
        if (parsed.htmlSha256 !== m.htmlSha256 || parsed.htmlBytes !== m.htmlBytes ||
            parsed.scriptBundleSha256 !== m.scriptBundleSha256) report('driftFiles', rel);
        const frameNames = frames => frames.map(x => JSON.stringify([x.iframeId || '', x.relSrc])).sort();
        if (JSON.stringify(frameNames(m.embeddedIframes)) !== JSON.stringify(frameNames(parsed.embeddedIframes)))
            report('driftFiles', rel);
        if (parsed.payloadSources.length !== m.payloadSources.length ||
            new Set(parsed.payloadSources.map(p => p.container)).size !== parsed.payloadSources.length) report('driftFiles', rel);
        const parsedPayloadsByKey = new Map();
        for (const p of parsed.payloadSources) {
            parsedPayloadsByKey.set(`${p.kind}\0${p.container}`, p);
        }
        for (const source of m.payloadSources) {
            const found = parsedPayloadsByKey.get(`${source.kind}\0${source.container}`);
            if (!found) report('missingPayloadKeys', source.container);
            else {
                const keys = new Set(found.keys);
                for (const key of source.keys) if (!keys.has(key)) report('missingPayloadKeys', source.container + '.' + key);
                if (keys.size !== source.keys.length || source.keys.some(k => !keys.has(k))) report('driftFiles', rel);
            }
        }
        const { sends, handles } = analyze(parsed, entries, m, queueEdge, report);
        const targets = [];
        const frames = [...parsed.embeddedIframes];
        if (parsed.viewerUrls.length) {
            let switchable = frames.filter(frame => frame.viewer);
            if (!switchable.length) {
                const byId = frames.filter(frame => frame.iframeId === 'viewerFrame');
                switchable = byId.length ? byId : (frames.length === 1 ? frames : []);
            }
            if (switchable.length) {
                const seen = new Set(frames.map(f => JSON.stringify([f.iframeId || '', f.relSrc, Boolean(f.viewer)])));
                for (const base of switchable) {
                    for (const relSrc of parsed.viewerUrls) {
                        const key = JSON.stringify([base.iframeId || '', relSrc, Boolean(base.viewer)]);
                        if (relSrc !== base.relSrc && !seen.has(key)) {
                            seen.add(key);
                            frames.push({ ...base, relSrc });
                        }
                    }
                }
            } else {
                for (const relSrc of parsed.viewerUrls) {
                    frames.push({ iframeId: '', relSrc, viewer: true });
                }
            }
        }
        for (const { relSrc, iframeId, viewer } of frames) {
            const target = framePath(rel, relSrc);
            const output = resolve(target);
            let contractPath = target;
            queueEdge(html, 'html:' + target, 'EMBEDS_IFRAME');
            if (!output) report('brokenIframes', target);
            else if (resolve(target + suffix)) queueFile(target + suffix);
            else if (viewerInputs.size) {
                // A site may copy a viewer under a role name. Reuse provenance only
                // for byte-identical copies of an explicitly recorded input.
                check(output.size <= MAX_HTML_BYTES, 'Oversized iframe');
                const source = viewerInputs.get(hash(fs.readFileSync(output.file)));
                if (source) {
                    queueFile(source + suffix);
                    contractPath = source;
                    queueEdge('html:' + source, 'html:' + target, 'FEEDS_EXPORT');
                }
            }
            targets.push({ target, contractPath, iframeId, viewer });
        }
        for (const { cmd, from } of handles) queueEdge(from, 'message:' + rel + ':' + cmd, 'HANDLES_POSTMESSAGE');
        surfaces.set(rel, { htmlPath: rel, surfaceKind: m.surfaceKind, targets, sends, handles });
        return true;
    }
    for (const name of pending) {
        check(pending.size <= 512, 'Too many HTML surfaces');
        const queued = [], dependencies = [];
        try {
            const exists = compileOne(name, (...edge) => queued.push(edge), file => dependencies.push(file));
            if (!exists && autoDiscover) {
                discoveryErrors.push(name);
                continue;
            }
            for (const edge of queued) add(...edge);
            for (const file of dependencies) pending.add(file);
        } catch (error) {
            if (!autoDiscover || requested.has(name)) throw error;
            discoveryErrors.push(name);
        }
    }
    for (const surface of surfaces.values()) {
        for (const { cmd, from, iframeId, guarded } of surface.sends) {
            const targets = surface.targets.filter(t => iframeId ? t.iframeId === iframeId :
                t.viewer || t.iframeId === 'viewerFrame' || surface.targets.length === 1);
            if (!targets.length && !guarded) findings.unmatchedPostMessages.add(surface.htmlPath + ' → ' + (iframeId || '?') + ':' + cmd);
            for (const { target, contractPath } of targets) {
                add(from, 'message:' + contractPath + ':' + cmd, 'SENDS_POSTMESSAGE');
                if (!surfaces.get(contractPath)?.handles.some(c => c.cmd === cmd)) {
                    findings.unmatchedPostMessages.add(surface.htmlPath + ' → ' + target + ':' + cmd);
                }
            }
        }
    }
    return scrubSensitiveStrings({
        nodes: [...nodes.values()], edges: [...(repoGraph.edges || []), ...edges.values()],
        surfaces: [...surfaces.values()], discoveryErrors,
        findings: Object.fromEntries(Object.entries(findings).map(([key, set]) => [key, distinct(set)]))
    });
}

export function verifyHtmlSurfaceParity(graph, { strict = false } = {}) {
    const errors = [], warnings = [];
    const stats = { surfaces: graph.surfaces.length, nodes: graph.nodes.length, edges: graph.edges.length };
    for (const [code, severity] of Object.entries(issues)) {
        for (const detail of graph.findings[code])
            (severity === 'ERROR' ? errors : warnings).push({ severity, code, detail });
    }
    for (const detail of graph.discoveryErrors || []) {
        errors.push({ severity: 'ERROR', code: 'INVALID_SIDECAR', detail });
    }
    if (!stats.surfaces) errors.push({ severity: 'ERROR', code: 'NO_HTML_SURFACES', detail: 'No exported HTML found' });
    const passed = !errors.length && (!strict || !warnings.length);
    const data = scrubSensitiveStrings({ passed, strict, stale: !!graph.findings.driftFiles.length,
        errors, warnings, stats, ...graph.findings, discoveryErrors: graph.discoveryErrors || [] });
    const tool = 'hydrascope.verify_html';
    const summary = stats.surfaces + ' surfaces, ' + errors.length + ' errors, ' + warnings.length + ' warnings';
    return passed ? okEnvelope(tool, summary, data)
        : { ...errorEnvelope('HTML_PARITY_FAILED', summary, null, tool), tool, summary, data };
}

export function traceTsChangeToHtml(graph, changedRelPaths) {
    const affected = new Set();
    const paths = new Set(changedRelPaths.map(p => 'file:' + relative(p)));
    const feedsOut = new Map();
    const embedsIn = new Map();
    const pushAdj = (map, k, v) => {
        let list = map.get(k);
        if (!list) {
            list = [];
            map.set(k, list);
        }
        list.push(v);
    };
    for (const edge of graph.edges) {
        if (edge.type === 'CALLS_GLOBAL' && paths.has(edge.from)) {
            affected.add('html:' + edge.to.split(':')[1]);
        }
        if (['BUNDLES_INTO', 'FEEDS_EXPORT'].includes(edge.type) && paths.has(edge.from)) {
            affected.add(edge.to);
        }
        if (edge.type === 'FEEDS_EXPORT') {
            pushAdj(feedsOut, edge.from, edge.to);
        } else if (edge.type === 'EMBEDS_IFRAME') {
            pushAdj(embedsIn, edge.to, edge.from);
        }
    }
    const queue = [...affected];
    let qi = 0;
    while (qi < queue.length) {
        const cur = queue[qi++];
        for (const next of feedsOut.get(cur) || []) {
            if (!affected.has(next)) {
                affected.add(next);
                queue.push(next);
            }
        }
        for (const parent of embedsIn.get(cur) || []) {
            if (!affected.has(parent)) {
                affected.add(parent);
                queue.push(parent);
            }
        }
    }
    const affectedHtml = distinct([...affected].map(id => id.slice(5)));
    return okEnvelope('hydrascope.trace_html', affected.size + ' affected HTML files',
        scrubSensitiveStrings({ ...verifyHtmlSurfaceParity(graph).data, affectedHtml }));
}
