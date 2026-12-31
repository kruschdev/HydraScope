import path from 'node:path';

// Python's WASM grammar omits stubs and can flatten relative imports. Use the
// same logical statements in both modes, keeping literal values out of syntax.
const identifier = value => typeof value === 'string' && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(value);

const PYTHON_KEYWORDS = new Set([
    'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
    'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
    'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
    'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

const SUITE_KEYWORDS = new Set([
    'if', 'elif', 'else', 'for', 'while', 'with', 'try', 'except', 'finally',
    'match', 'case', 'def', 'async', 'class',
]);

function isStringPrefix(word) {
    return typeof word === 'string' && /^(?:[rRuUbBfF]|[fF][rR]|[rR][fF]|[bB][rR]|[rR][bB])$/.test(word);
}

function* statements(source) {
    const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const token = /[\p{ID_Start}_][\p{ID_Continue}]*|(?:==|!=|<=|>=|:=|\+=|-=|\*=|\/=|%=|\|=|&=|\^=)|./yu;
    let words = [];
    let depth = 0;
    let start = 0;
    let top = false;
    let afterSuiteColon = false;
    let stmtLambdaColons = 0;
    const fstack = [];

    const flush = () => {
        stmtLambdaColons = 0;
        if (words.length) {
            yieldWords.push({ words, top });
            words = [];
        }
    };
    const yieldWords = [];

    for (let i = 0; i < text.length;) {
        // Inside an f-string literal segment (outside `{...}`).
        if (fstack.length && fstack.at(-1).inLiteral) {
            const frame = fstack.at(-1);
            const q = frame.quote;
            if (text.startsWith(q, i)) {
                const raw = frame.buf.join('');
                words.push({ literal: frame.interpolated ? '' : raw, prefix: frame.prefix });
                fstack.pop();
                i += q.length;
                continue;
            }
            if (q.length === 1 && text[i] === '\n') {
                words.push({ literal: '', prefix: frame.prefix });
                fstack.pop();
                if (!depth) {
                    flush();
                    start = i + 1;
                    afterSuiteColon = false;
                    stmtLambdaColons = 0;
                }
                i++;
                continue;
            }
            if (text[i] === '\\' && i + 1 < text.length) {
                if (!frame.prefix.includes('r') && text[i + 1] === 'N' && text[i + 2] === '{') {
                    let end = i + 3;
                    const maxEnd = Math.min(text.length, end + 128);
                    while (end < maxEnd && /[A-Za-z0-9 -]/.test(text[end])) end++;
                    if (end > i + 3 && text[end] === '}') {
                        frame.buf.push(text.slice(i, end + 1));
                        i = end + 1;
                    } else {
                        frame.buf.push('\\N{');
                        i += 3;
                    }
                    continue;
                }
                if (text[i + 1] !== '{' && text[i + 1] !== '}') {
                    frame.buf.push(text[i], text[i + 1]);
                    i += 2;
                    continue;
                }
                frame.buf.push(text[i++]);
                continue;
            }
            if (text[i] === '{') {
                if (text[i + 1] === '{') {
                    frame.buf.push('{');
                    i += 2;
                    continue;
                }
                frame.inLiteral = false;
                frame.interpolated = true;
                frame.exprDepth = 0;
                frame.inFormat = false;
                frame.formatBraceDepth = 0;
                words.push('{');
                depth++;
                i++;
                continue;
            }
            if (text[i] === '}' && text[i + 1] === '}') {
                frame.buf.push('}');
                i += 2;
                continue;
            }
            frame.buf.push(text[i++]);
            continue;
        }

        const ch = text[i];
        if (ch === '#' && !(fstack.length && fstack.at(-1).inFormat)) {
            while (i < text.length && text[i] !== '\n') i++;
        } else if (ch === '\\' && text[i + 1] === '\n') {
            i += 2;
        } else if (fstack.length && !fstack.at(-1).inLiteral) {
            const frame = fstack.at(-1);
            if (frame.inFormat) {
                if (frame.quote.length === 1 && ch === '\n') {
                    const drop = 1 + (frame.formatBraceDepth || 0);
                    depth = Math.max(0, depth - drop);
                    for (let c = 0; c < drop; c++) words.push('}');
                    fstack.pop();
                    if (!depth) {
                        flush();
                        start = i + 1;
                        afterSuiteColon = false;
                        stmtLambdaColons = 0;
                    }
                    i++;
                } else if (ch === '{') {
                    frame.inFormat = false;
                    frame.exprDepth = 0;
                    frame.formatBraceDepth = (frame.formatBraceDepth || 0) + 1;
                    words.push('{');
                    depth++;
                    i++;
                } else if (ch === '}') {
                    if (depth) depth--;
                    words.push('}');
                    if (frame.formatBraceDepth > 0) {
                        frame.formatBraceDepth--;
                        frame.inFormat = true;
                    } else {
                        frame.inFormat = false;
                        frame.inLiteral = true;
                    }
                    i++;
                } else {
                    i++;
                }
                continue;
            }
            if (ch === '}' && frame.exprDepth === 0) {
                if (depth) depth--;
                words.push('}');
                if (frame.formatBraceDepth > 0) {
                    frame.formatBraceDepth--;
                    frame.inFormat = true;
                } else {
                    frame.inLiteral = true;
                }
                i++;
                continue;
            }
            if (ch === ':' && frame.exprDepth === 0) {
                frame.inFormat = true;
                i++;
                continue;
            }
            if (ch === '=' && frame.exprDepth === 0 && !'!<>=:+-*/%&|^'.includes(text[i - 1] || '') && text[i + 1] !== '=') {
                i++;
                continue;
            }
            if (ch === '\n') {
                i++;
                continue;
            }
            if (/\s/.test(ch)) {
                i++;
                continue;
            }
            if (ch === '"' || ch === "'") {
                const quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
                let prefix = '';
                if (words.length && isStringPrefix(words.at(-1)) && text[i - 1] === words.at(-1).at(-1)) {
                    prefix = words.pop().toLowerCase();
                }
                if (prefix.includes('f')) {
                    fstack.push({ quote, prefix, inLiteral: true, buf: [], exprDepth: 0, inFormat: false });
                    i += quote.length;
                    continue;
                }
                i += quote.length;
                const begin = i;
                while (i < text.length && !text.startsWith(quote, i)) {
                    if (quote.length === 1 && text[i] === '\n') break;
                    i += text[i] === '\\' ? 2 : 1;
                }
                const closed = text.startsWith(quote, i);
                words.push({ literal: closed ? text.slice(begin, i) : '', prefix });
                if (closed) i += quote.length;
                continue;
            }
            if ('([{'.includes(ch)) {
                depth++;
                frame.exprDepth++;
            } else if (')]}'.includes(ch)) {
                if (depth) depth--;
                if (frame.exprDepth > 0) frame.exprDepth--;
            }
            token.lastIndex = i;
            words.push(token.exec(text)[0]);
            i = token.lastIndex;
        } else if (ch === '\n' || ch === ';') {
            if (!depth && words.length) flush();
            if (ch === '\n') {
                start = i + 1;
                afterSuiteColon = false;
                stmtLambdaColons = 0;
            } else if (top && !afterSuiteColon) {
                start = -1;
            }
            i++;
        } else if (/\s/.test(ch)) {
            i++;
        } else {
            if (!words.length) top = !afterSuiteColon && (start === -1 || i === start);
            if (ch !== '"' && ch !== "'") {
                if ('([{'.includes(ch)) depth++;
                if (')]}'.includes(ch) && depth) depth--;
                token.lastIndex = i;
                const tok = token.exec(text)[0];
                if (!depth && tok === 'lambda') {
                    stmtLambdaColons++;
                } else if (ch === ':' && !depth) {
                    if (stmtLambdaColons > 0) {
                        stmtLambdaColons--;
                    } else if (words[0] === 'def' || words[0] === 'class' || (words[0] === 'async' && words[1] === 'def')) {
                        afterSuiteColon = true;
                    }
                }
                words.push(tok);
                i = token.lastIndex;
                continue;
            }
            const quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
            let prefix = '';
            if (words.length && isStringPrefix(words.at(-1)) && text[i - 1] === words.at(-1).at(-1)) {
                prefix = words.pop().toLowerCase();
            }
            if (prefix.includes('f')) {
                fstack.push({ quote, prefix, inLiteral: true, buf: [], exprDepth: 0, inFormat: false });
                i += quote.length;
                continue;
            }
            i += quote.length;
            const begin = i;
            while (i < text.length && !text.startsWith(quote, i)) {
                if (quote.length === 1 && text[i] === '\n') break;
                i += text[i] === '\\' ? 2 : 1;
            }
            const closed = text.startsWith(quote, i);
            words.push({ literal: closed ? text.slice(begin, i) : '', prefix });
            if (closed) i += quote.length;
        }
    }
    flush();

    for (const stmt of yieldWords) {
        const w = stmt.words;
        if (SUITE_KEYWORDS.has(w[0]) && w[0] !== 'match' && !(w[0] === 'case' && (stmt.top || w[1] === ':' || w[1] === '.'))) {
            let d = 0;
            let lambdaColons = 0;
            let colonIdx = -1;
            for (let k = 0; k < w.length; k++) {
                const tok = w[k];
                if (tok === '(' || tok === '[' || tok === '{') d++;
                else if ((tok === ')' || tok === ']' || tok === '}') && d) d--;
                else if (tok === '=' && d === 0) break;
                else if (tok === 'lambda' && d === 0) lambdaColons++;
                else if (tok === ':' && d === 0) {
                    if (lambdaColons > 0) lambdaColons--;
                    else {
                        colonIdx = k;
                        break;
                    }
                }
            }
            if (colonIdx >= 0 && colonIdx + 1 < w.length) {
                const head = w[0] === 'async' ? w[1] : w[0];
                yield { words: w.slice(0, colonIdx + 1), top: stmt.top };
                const inlineTop = stmt.top && head !== 'def' && head !== 'class';
                yield { words: w.slice(colonIdx + 1), top: inlineTop, inlineFromDefOrClass: head === 'def' || head === 'class' };
                continue;
            }
        }
        yield stmt;
    }
}

function collectImports(words, imports) {
    let i = 1;
    const dotted = () => {
        const parts = [];
        if (identifier(words[i])) {
            parts.push(words[i++]);
            while (words[i] === '.' && identifier(words[i + 1])) {
                parts.push(words[i + 1]);
                i += 2;
            }
        }
        return parts;
    };
    let base;
    if (words[0] === 'from') {
        let level = 0;
        while (words[i] === '.') { level++; i++; }
        const parts = words[i] === 'import' ? [] : dotted();
        if ((!level && !parts.length) || words[i++] !== 'import') return;
        base = { level, parts };
        imports.push({ base });
        if (words[i] === '(') i++;
    }
    while (identifier(words[i])) {
        if (base) imports.push({ base, name: words[i++] });
        else imports.push({ base: { level: 0, parts: dotted() } });
        if (words[i] === 'as') i += 2;
        if (words[i++] !== ',') break;
    }
}

function literalArgument(words, i) {
    const tok = words[i];
    if (!tok || typeof tok !== 'object' || tok.prefix?.includes('b')) return undefined;
    return words[i + 1] === ',' || words[i + 1] === ')' ? tok.literal : undefined;
}

const OPEN_TO_CLOSE = new Map([['(', ')'], ['[', ']'], ['{', '}']]);

// Identify `os.environ["KEY"]` occurrences that are assignment or `del` targets in O(|words|).
// Reads inside calls, subscripts, lambdas, expressions, and depth-0 type annotations are excluded.
function findEnvWriteTargets(words) {
    const writes = new Set();
    const n = words.length;
    if (n < 6) return writes;
    const matchClose = new Map();
    const bstack = [];
    for (let k = 0; k < n; k++) {
        const t = words[k];
        if (OPEN_TO_CLOSE.has(t)) {
            bstack.push(k);
        } else if ((t === ')' || t === ']' || t === '}') && bstack.length) {
            if (OPEN_TO_CLOSE.get(words[bstack.at(-1)]) === t) {
                matchClose.set(bstack.pop(), k);
            }
        }
    }

    const markTargetRanges = (initialRanges) => {
        const stack = initialRanges.slice();
        while (stack.length) {
            let [lo, hi] = stack.pop();
            while (lo < hi && words[lo] === '*') lo++;
            if (lo >= hi) continue;
            const closeIdx = matchClose.get(lo);
            if ((words[lo] === '(' || words[lo] === '[') && closeIdx === hi - 1) {
                stack.push([lo + 1, hi - 1]);
                continue;
            }
            const parts = [];
            let segStart = lo;
            for (let k = lo; k < hi; k++) {
                const c = matchClose.get(k);
                if (c !== undefined && c < hi) {
                    k = c;
                } else if (words[k] === ',') {
                    parts.push([segStart, k]);
                    segStart = k + 1;
                }
            }
            if (parts.length > 0) {
                parts.push([segStart, hi]);
                for (let p = parts.length - 1; p >= 0; p--) stack.push(parts[p]);
                continue;
            }
            if (
                hi - lo === 6 &&
                words[lo] === 'os' &&
                words[lo + 1] === '.' &&
                words[lo + 2] === 'environ' &&
                words[lo + 3] === '[' &&
                words[lo + 5] === ']'
            ) {
                writes.add(lo);
            }
        }
    };

    if (words[0] === 'del') {
        markTargetRanges([[1, n]]);
        return writes;
    }
    const isSoftSuite = words[0] === 'match' || words[0] === 'case';
    if (SUITE_KEYWORDS.has(words[0]) && !isSoftSuite) return writes;

    let firstColon = -1;
    const lhsRanges = [];
    let segStart = 0;
    for (let k = 0; k < n; k++) {
        const t = words[k];
        const c = matchClose.get(k);
        if (c !== undefined) {
            k = c;
            continue;
        }
        if (t === '=') {
            lhsRanges.push([segStart, k]);
            segStart = k + 1;
        } else if (t === ':' && lhsRanges.length === 0) {
            firstColon = k;
            break;
        } else if (PYTHON_KEYWORDS.has(t)) {
            break;
        }
    }
    if (firstColon >= 0 && !isSoftSuite) {
        markTargetRanges([[0, firstColon]]);
    } else if (lhsRanges.length > 0) {
        markTargetRanges(lhsRanges);
    }
    return writes;
}

function collectAllStrings(words, startIdx, symbols) {
    let i = startIdx;
    while (i < words.length) {
        const t = words[i];
        if (t && typeof t === 'object' && !t.prefix?.includes('b') && identifier(t.literal)) {
            symbols.add(t.literal);
        } else if (t === '+' || t === '[' || t === ']' || t === '(' || t === ')' || t === ',') {
            // Keep scanning concatenated / parenthesized __all__ segments.
        } else {
            break;
        }
        i++;
    }
}

export function scanPython(content) {
    const symbols = new Set();
    const env = new Set();
    const imports = [];
    function add(name) {
        if (identifier(name) && !name.startsWith('_') && !PYTHON_KEYWORDS.has(name)) {
            symbols.add(name);
        }
    }
    for (const { words: w, top } of statements(content)) {
        if (w[0] === 'import' || w[0] === 'from') collectImports(w, imports);
        const head = w[0] === 'async' ? 1 : 0;
        if (w[head] === 'def' || w[head] === 'class') add(w[head + 1]);
        if (top && w[0] === '__all__') {
            if (w[1] === '=' || w[1] === '+=') {
                collectAllStrings(w, 2, symbols);
            } else if (w[1] === ':' ) {
                let d = 0;
                let eqIdx = -1;
                for (let k = 2; k < w.length; k++) {
                    if (w[k] === '(' || w[k] === '[' || w[k] === '{') d++;
                    else if ((w[k] === ')' || w[k] === ']' || w[k] === '}') && d) d--;
                    else if (w[k] === '=' && d === 0) {
                        eqIdx = k;
                        break;
                    }
                }
                if (eqIdx > 2) collectAllStrings(w, eqIdx + 1, symbols);
            } else if (w[1] === '.' && (w[2] === 'extend' || w[2] === 'append') && w[3] === '(') {
                collectAllStrings(w, 4, symbols);
            }
        } else if (top && w[0] === 'type' && identifier(w[1])) {
            let k = 2;
            if (w[k] === '[') {
                let d = 1;
                k++;
                while (k < w.length && d > 0) {
                    if (w[k] === '[') d++;
                    else if (w[k] === ']') d--;
                    k++;
                }
            }
            if (w[k] === '=') add(w[1]);
            else if (w[1] === '=' || (w[1] === ':' && !PYTHON_KEYWORDS.has(w[0]))) {
                add(w[0]);
            }
        } else if (top && (w[1] === '=' || (w[1] === ':' && !PYTHON_KEYWORDS.has(w[0])))) {
            add(w[0]);
            // Chained assignment: A = B = value
            if (w[1] === '=') {
                let k = 2;
                while (identifier(w[k]) && w[k + 1] === '=') {
                    add(w[k]);
                    k += 2;
                }
            }
        } else if (top && w[1] === ',') {
            // Tuple-unpacking assignment: HOST, PORT = "127.0.0.1", 8080
            let k = 0;
            const lhsNames = [];
            while (k < w.length && identifier(w[k])) {
                lhsNames.push(w[k]);
                if (w[k + 1] === ',') k += 2;
                else if (w[k + 1] === '=') {
                    for (const name of lhsNames) add(name);
                    break;
                } else break;
            }
        }
        let writeTargets = null;
        for (let i = 0; i < w.length; i++) {
            if (w[i] !== 'os' || w[i - 1] === '.' || w[i + 1] !== '.') continue;
            let key;
            if (w[i + 2] === 'getenv' && w[i + 3] === '(') {
                key = literalArgument(w, i + 4);
            } else if (w[i + 2] === 'environ') {
                if (w[i + 3] === '[' && w[i + 5] === ']') {
                    if (writeTargets === null) writeTargets = findEnvWriteTargets(w);
                    if (!writeTargets.has(i) && !w[i + 4]?.prefix?.includes('b')) key = w[i + 4]?.literal;
                } else if (w[i + 3] === '.' && ['get', 'setdefault'].includes(w[i + 4]) && w[i + 5] === '(') {
                    key = literalArgument(w, i + 6);
                }
            }
            if (key && /^[A-Z][A-Z0-9_]{1,80}$/.test(key)) env.add(key);
        }
    }
    return { symbols: [...symbols], imports, env: [...env] };
}

// Python 3.12 top-level standard library names (prevent cross-service & stdlib collisions).
const stdlib = new Set([
    '__future__', '_thread', 'abc', 'aifc', 'antigravity', 'argparse', 'array', 'ast', 'asyncio',
    'atexit', 'audioop', 'base64', 'bdb', 'binascii', 'bisect', 'builtins', 'bz2',
    'calendar', 'cgi', 'cgitb', 'chunk', 'cmath', 'cmd', 'code', 'codecs', 'codeop',
    'collections', 'colorsys', 'compileall', 'concurrent', 'configparser', 'contextlib',
    'contextvars', 'copy', 'copyreg', 'cProfile', 'crypt', 'csv', 'ctypes', 'curses',
    'dataclasses', 'datetime', 'dbm', 'decimal', 'difflib', 'dis', 'doctest', 'email',
    'encodings', 'ensurepip', 'enum', 'errno', 'faulthandler', 'fcntl', 'filecmp',
    'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools', 'gc', 'genericpath',
    'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'grp', 'gzip', 'hashlib', 'heapq',
    'hmac', 'html', 'http', 'idlelib', 'imaplib', 'imghdr', 'importlib', 'inspect',
    'io', 'ipaddress', 'itertools', 'json', 'keyword', 'lib2to3', 'linecache', 'locale',
    'logging', 'lzma', 'mailbox', 'mailcap', 'marshal', 'math', 'mimetypes', 'mmap',
    'modulefinder', 'msilib', 'msvcrt', 'multiprocessing', 'netrc', 'nis', 'nntplib', 'nt',
    'ntpath', 'nturl2path', 'numbers', 'opcode', 'operator', 'optparse', 'os', 'ossaudiodev',
    'pathlib', 'pdb', 'pickle', 'pickletools', 'pipes', 'pkgutil', 'platform', 'plistlib',
    'poplib', 'posix', 'posixpath', 'pprint', 'profile', 'pstats', 'pty', 'pwd',
    'py_compile', 'pyclbr', 'pydoc', 'pydoc_data', 'pyexpat', 'queue', 'quopri',
    'random', 're', 'readline', 'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched',
    'secrets', 'select', 'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site',
    'smtplib', 'sndhdr', 'socket', 'socketserver', 'spwd', 'sqlite3', 'sre_compile',
    'sre_constants', 'sre_parse', 'ssl', 'stat', 'statistics', 'string', 'stringprep',
    'struct', 'subprocess', 'sunau', 'symtable', 'sys', 'sysconfig', 'syslog', 'tabnanny',
    'tarfile', 'telnetlib', 'tempfile', 'termios', 'test', 'textwrap', 'this', 'threading',
    'time', 'timeit', 'tkinter', 'token', 'tokenize', 'tomllib', 'trace', 'traceback',
    'tracemalloc', 'tty', 'turtle', 'turtledemo', 'types', 'typing', 'unicodedata',
    'unittest', 'urllib', 'uu', 'uuid', 'venv', 'warnings', 'wave', 'weakref',
    'webbrowser', 'winreg', 'winsound', 'wsgiref', 'xdrlib', 'xml', 'xmlrpc', 'zipapp',
    'zipfile', 'zipimport', 'zlib', 'zoneinfo',
]);

const roots = new Set(['src', 'lib-py', 'backend', 'python', 'app']);
const SERVICE_CONTAINERS = new Set(['services', 'apps']);
const SHARED_CONTAINERS = new Set(['packages', 'libs', 'lib-py']);

function branch(parent, name) {
    return {
        parent,
        name,
        depth: parent ? parent.depth + 1 : 0,
        children: new Map(),
        root: roots.has(name),
        service: false,
        sharedPkg: false,
        sourceRoot: roots.has(name),
    };
}

function enclosingService(dir) {
    let cur = dir;
    while (cur) {
        if (cur.service) return cur;
        cur = cur.parent;
    }
    return null;
}

function hasEnclosingExplicitSourceRoot(dir, minDepth = 0) {
    let cur = dir;
    while (cur && cur.depth > minDepth) {
        if (cur.sourceRoot) return true;
        cur = cur.parent;
    }
    return false;
}

function isInsideService(dir) {
    return enclosingService(dir) !== null;
}

function isUnderSharedRoot(dir) {
    let cur = dir.parent;
    while (cur) {
        if (cur.service) return false;
        if (SHARED_CONTAINERS.has(cur.name)) return true;
        cur = cur.parent;
    }
    return false;
}

export function createPythonResolver(codeByPath, metadata = new Map(), workspacePrefix = '') {
    const cleanPrefix = String(workspacePrefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const prefixParts = cleanPrefix && cleanPrefix !== '.' ? cleanPrefix.split('/').filter(Boolean) : [];
    const tree = branch(null, '');
    tree.root = false;
    const dirs = new Map();
    const all = [tree];
    let workspaceRoot = tree;
    for (const part of prefixParts) {
        if (!workspaceRoot.children.has(part)) {
            const next = branch(workspaceRoot, part);
            workspaceRoot.children.set(part, next);
            all.push(next);
        }
        workspaceRoot = workspaceRoot.children.get(part);
    }
    const isTopRoot = (node) => node === tree || node === workspaceRoot;

    function insert(filePath, node, isRootRelativeMeta = false) {
        let fullParts;
        if (!node) {
            if (filePath.includes('\\') || filePath.startsWith('/')) return;
            const joined = !isRootRelativeMeta && prefixParts.length ? `${prefixParts.join('/')}/${filePath}` : filePath;
            const rel = path.posix.normalize(joined);
            if (!rel || rel === '.' || rel === '..' || rel.startsWith('../')) return;
            fullParts = rel.split('/');
        } else {
            const parts = filePath.split('/');
            if (parts.includes('..') || parts.includes('') || parts.includes('.')) return;
            fullParts = !isRootRelativeMeta && prefixParts.length ? [...prefixParts, ...parts] : parts;
        }
        const file = fullParts.pop();
        const stem = file.replace(/\.pyi?$/i, '');
        const init = stem === '__init__';
        if (node && !init) fullParts.push(stem);
        let current = tree;
        for (const part of fullParts) {
            if (!current.children.has(part)) {
                const next = branch(current, part);
                current.children.set(part, next);
                all.push(next);
            }
            current = current.children.get(part);
        }
        if (!node) {
            current.root = true;
            current.projectRoot = true;
            return;
        }
        const dir = init ? current : current.parent;
        dirs.set(filePath, dir);
        if (file === 'setup.py') {
            dir.setupPy = true;
        }
        const slot = init ? 'init' : 'module';
        const isPy = /\.py$/i.test(file);
        if (!current[slot] || isPy) {
            current[slot] = node;
            if (init && isPy) current.realInit = true;
            if (!init && isPy) current.realModule = true;
        }
    }
    for (const [filePath, node] of codeByPath) if (/\.pyi?$/i.test(filePath)) insert(filePath, node, false);
    for (const filePath of metadata.keys()) {
        if (/(?:^|\/)pyproject\.toml$/.test(filePath)) {
            insert(filePath, null, false);
        }
    }
    if (!workspaceRoot.init) workspaceRoot.root = true;
    if ((workspaceRoot.init || workspaceRoot.sourceRoot) && workspaceRoot.parent && !workspaceRoot.parent.init) {
        workspaceRoot.parent.root = true;
    }
    const canClimbAboveWorkspace = (() => {
        if (workspaceRoot.init || workspaceRoot.sourceRoot) return true;
        for (let anc = workspaceRoot.parent; anc; anc = anc.parent) {
            if (anc.root) return true;
        }
        return false;
    })();

    // Clear auto-assigned root/sourceRoot/setupPy flags on directories nested inside explicit __init__.py packages.
    for (const dir of all) {
        if (isTopRoot(dir)) {
            if (dir.setupPy && !dir.init) {
                dir.root = true;
                dir.projectRoot = true;
            }
            continue;
        }
        let anc = dir.parent;
        let underInit = false;
        while (anc && anc.depth >= prefixParts.length) {
            if (anc.init) {
                underInit = true;
                break;
            }
            anc = anc.parent;
        }
        if (underInit) {
            dir.root = false;
            dir.sourceRoot = false;
            dir.projectRoot = false;
        } else if (dir.setupPy && !dir.init) {
            dir.root = true;
            dir.projectRoot = true;
        }
    }

    // Classify top-level monorepo services/*, apps/*, and packages/* ONLY when not nested inside
    // an existing Python package/source/service tree (e.g. FastAPI app/services/billing or Django backend/apps/users).
    const prefixDepth = prefixParts.length;
    const hasBoundaryAncestor = (node) => {
        let anc = node;
        while (anc && anc.depth > prefixDepth) {
            if (anc.service || anc.sharedPkg || anc.sourceRoot || anc.init || (!isTopRoot(anc) && anc.projectRoot)) {
                return true;
            }
            anc = anc.parent;
        }
        if (anc && anc.depth === prefixDepth && Boolean(anc.init)) return true;
        return false;
    };
    const orderedDirs = [...all].sort((a, b) => a.depth - b.depth);
    for (const dir of orderedDirs) {
        if (!dir.parent || dir.parent.init || dir.depth <= prefixDepth) continue;
        if (dir.module && !dir.init && !dir.children.size) {
            if ((dir.parent.name === 'packages' || dir.parent.name === 'libs') && !hasBoundaryAncestor(dir.parent)) {
                dir.parent.root = true;
            }
            continue;
        }
        if (hasBoundaryAncestor(dir.parent)) continue;
        if (SERVICE_CONTAINERS.has(dir.parent.name)) {
            dir.service = true;
            dir.root = true;
        } else if (dir.parent.name === 'packages' || dir.parent.name === 'libs') {
            dir.sharedPkg = true;
            if (!dir.init) dir.root = true;
        }
    }

    const isWrapperDir = (node) => Boolean(
        node && !node.init && !node.module && (node.sharedPkg || node.projectRoot || node.service)
    );
    const isTopContainer = (node) => Boolean(
        node && node.depth > prefixDepth && (node.name === 'packages' || node.name === 'libs' || SERVICE_CONTAINERS.has(node.name)) &&
        !hasBoundaryAncestor(node.parent)
    );
    const hasExplicitSubpkg = (parentDir) => {
        const srcChild = parentDir.children.get('src');
        if (srcChild?.sourceRoot && srcChild.children.size) return true;
        for (const c of parentDir.children.values()) {
            if (c.init && c.name !== 'tests' && c.name !== 'test') return true;
        }
        return false;
    };

    const isUnderInit = (node) => {
        let anc = node;
        while (anc && anc.depth >= prefixDepth) {
            if (anc.init) return true;
            anc = anc.parent;
        }
        return false;
    };
    const packages = new Map();
    for (const dir of all) {
        if (dir.init && dir.parent && !dir.parent.init && dir.depth > prefixDepth && !hasEnclosingExplicitSourceRoot(dir.parent, prefixDepth) && !isUnderInit(dir.parent)) {
            dir.parent.root = true;
        }
    }
    for (const dir of all) {
        if (dir.depth <= prefixDepth) continue;
        if (isInsideService(dir)) continue;
        if (!dir.parent?.root || dir.parent.init) continue;
        if ((dir.sharedPkg || dir.projectRoot || dir.service || dir.name === 'src') && !dir.init) continue;
        const inSubproject = dir.parent.sharedPkg || (dir.parent.projectRoot && !isTopRoot(dir.parent));
        const parentSrc = dir.parent.children.get('src');
        if (inSubproject && parentSrc?.sourceRoot && parentSrc.children.size) continue;
        if (inSubproject && !dir.init && hasExplicitSubpkg(dir.parent)) continue;
        if (dir.name === 'tests' || dir.name === 'test') continue;
        const isExplicitPkgOrChild = Boolean(dir.init || dir.children.size);
        const isSharedModule = Boolean(dir.module && isUnderSharedRoot(dir));
        if (!isExplicitPkgOrChild && !isSharedModule) continue;
        if (!packages.has(dir.name)) packages.set(dir.name, []);
        packages.get(dir.name).push(dir);
    }

    // A concrete foo.py wins over an implicit foo/ namespace or stub-only foo/__init__.pyi.
    // Only a real package (foo/__init__.py) can supersede it and expose children.
    function child(dir, part) {
        if (!dir) return null;
        if (dir.realModule && !dir.realInit) return null;
        if (dir.module && !dir.init) return null;
        return dir.children.get(part);
    }

    function pickNode(target) {
        if (!target) return null;
        if (target.realModule && !target.realInit) return target.module;
        return target.init || target.module || null;
    }

    function isRelativeBoundary(node) {
        if (!node || isTopRoot(node)) return true;
        if (node.service || node.sharedPkg || node.projectRoot || isTopContainer(node)) return true;
        return false;
    }

    function isRegularPkgOrModule(node) {
        return Boolean(node && (node.init || node.realInit || node.module || node.realModule));
    }

    function lookup(dir, { parts, level }) {
        if (level) {
            for (let i = 1; i < level && dir; i++) {
                // Stop relative imports from climbing past an enclosing service/project root.
                if (isRelativeBoundary(dir)) return { hit: null, shadowed: false, localNamespaceMiss: false };
                dir = dir.parent;
            }
            for (const part of parts) dir = child(dir, part);
            return { hit: dir || null, shadowed: false, localNamespaceMiss: false };
        }
        const first = parts[0];
        const serviceRoot = enclosingService(dir);
        const enclosedBySource = hasEnclosingExplicitSourceRoot(dir, prefixDepth);
        const isEffectiveTop = (n) => isTopRoot(n) || n.depth <= prefixDepth;
        let scope = dir;
        while (scope) {
            if (stdlib.has(first) && isEffectiveTop(scope)) {
                scope = null;
                break;
            }
            const allowDirectSibling = scope === dir && !enclosedBySource;
            const hit = child(scope, first);
            if (!scope.init && (allowDirectSibling || scope.root) && hit && !isWrapperDir(hit)) {
                if (!stdlib.has(first) || !isEffectiveTop(scope)) break;
            }
            if (!stdlib.has(first) && (scope.init || scope.sourceRoot) && first === scope.name && !scope.parent?.init && scope.parent?.root) {
                scope = scope.parent;
                break;
            }
            // A sibling tests/ directory can use a project's src/ layout,
            // including a single-file module without an __init__.py.
            const src = scope.children.get('src');
            if (src?.sourceRoot && !stdlib.has(first) && child(src, first)) {
                scope = src;
                break;
            }
            if (serviceRoot && scope === serviceRoot) {
                scope = null;
                break;
            }
            if (scope.sharedPkg || isTopContainer(scope)) {
                scope = null;
                break;
            }
            if (scope.projectRoot && scope.depth > prefixDepth) {
                scope = null;
                break;
            }
            if (scope.depth <= prefixDepth && ((scope === workspaceRoot && !canClimbAboveWorkspace) || scope.projectRoot || !scope.parent)) {
                scope = null;
                break;
            }
            scope = scope.parent;
        }
        dir = scope;
        if (!dir && !stdlib.has(first)) {
            const sharedList = packages.get(first);
            if (sharedList?.length === 1) {
                const shared = sharedList[0];
                if (parts.length > 1 || isUnderSharedRoot(shared) || shared.init || !shared.module) {
                    dir = shared.parent;
                }
            } else if (sharedList?.length > 1 && parts.length > 1) {
                const matches = [];
                for (const shared of sharedList) {
                    let cur = shared.parent;
                    for (const part of parts) cur = child(cur, part);
                    if (cur && pickNode(cur)) matches.push(cur);
                }
                return {
                    hit: matches.length === 1 ? matches[0] : null,
                    shadowed: false,
                    localNamespaceMiss: false,
                };
            }
            if (!dir) return { hit: null, shadowed: false, localNamespaceMiss: false };
            for (const part of parts) dir = child(dir, part);
            return { hit: dir || null, shadowed: false, localNamespaceMiss: false };
        }
        if (!dir) return { hit: null, shadowed: false, localNamespaceMiss: false };
        let shadowed = false;
        let sawImplicitNamespace = false;
        for (const part of parts) {
            const nextDir = child(dir, part);
            if (!nextDir) {
                return {
                    hit: null,
                    shadowed,
                    localNamespaceMiss: !shadowed && sawImplicitNamespace,
                };
            }
            if (isRegularPkgOrModule(nextDir)) {
                shadowed = true;
            } else {
                sawImplicitNamespace = true;
            }
            dir = nextDir;
        }
        return { hit: dir, shadowed, localNamespaceMiss: false };
    }

    function resolveSharedCandidates(parts, name, { namespaceOnly = false } = {}) {
        const first = parts[0];
        if (!first || stdlib.has(first)) return null;
        const sharedList = packages.get(first);
        if (!sharedList?.length) return null;
        const walkPath = name ? [...parts, name] : parts;
        const namespacePrefixLen = Math.max(0, walkPath.length - 1);
        const matches = [];
        const seenDirs = new Set();
        for (const shared of sharedList) {
            if (!(walkPath.length > 1 || isUnderSharedRoot(shared) || shared.init || !shared.module)) continue;
            let cur = shared.parent;
            let blockedByRegular = false;
            for (let idx = 0; idx < walkPath.length; idx++) {
                cur = child(cur, walkPath[idx]);
                if (!cur) break;
                if (namespaceOnly && idx < namespacePrefixLen && isRegularPkgOrModule(cur)) {
                    blockedByRegular = true;
                    break;
                }
            }
            if (blockedByRegular || !cur || seenDirs.has(cur)) continue;
            const node = name || parts.length ? pickNode(cur) : (cur.init || null);
            if (!node) continue;
            seenDirs.add(cur);
            matches.push({ dir: cur, node });
        }
        return matches.length === 1 ? matches[0].node : null;
    }

    // The base of a parenthesized "from" statement is shared by every alias.
    const resolved = new WeakMap();
    return (filePath, { base, name }) => {
        const dir = dirs.get(filePath);
        if (!dir) return null;
        if (resolved.get(base)?.dir !== dir) {
            const res = lookup(dir, base);
            resolved.set(base, { dir, ...res });
        }
        const { hit: parent, shadowed, localNamespaceMiss } = resolved.get(base);
        if (!parent) {
            if (!shadowed && !base.level && base.parts.length) {
                return resolveSharedCandidates(base.parts, name, { namespaceOnly: Boolean(localNamespaceMiss) });
            }
            return null;
        }
        const target = name ? child(parent, name) : parent;
        if (!name && !base.parts.length) return target?.init || null;
        const node = pickNode(target);
        if (node) return node;
        if (!shadowed && !base.level && base.parts.length && name) {
            return resolveSharedCandidates(base.parts, name, { namespaceOnly: true });
        }
        return null;
    };
}
