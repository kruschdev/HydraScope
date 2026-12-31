import { scrubSensitiveStrings } from '../utils/scrubber.js';

// Keep literals out of the token stream. Jump to escapes and delimiters instead
// of backtracking through (potentially multi-megabyte) embedded model strings.
const REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'default', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'new', 'yield', 'await', 'of', 'else', 'do',
    'const', 'let', 'var'
]);
const canStartRegex = (prev) => !prev || /^[([{,;:?=!&|^~+\-*%<>]$/.test(prev) ||
    prev === '=>' || prev === '&&' || prev === '||' || prev === '??' || prev === '+=' ||
    prev === '==' || prev === '===' || prev === '!=' || prev === '!==' ||
    prev === '<=' || prev === '>=' || prev === '<<' || prev === '>>' || prev === '>>>' ||
    REGEX_PREFIX_KEYWORDS.has(prev);

function tokenize(src) {
    const t = [], pair = [], scope = [], nl = [], literals = new Map(), stack = [];
    const end = { '(': ')', '[': ']', '{': '}' };
    const atom = /\s+|[\w$]+|\.\.\.|\?\.|===?|!==?|<=|>=|<<|>>>?|\+\+|--|=>|\+=|&&|\|\||\?\?|./gy;
    const stops = { '"': /["\\\r\n]/g, "'": /['\\\r\n]/g, '\x60': /[\x60\\]|\$\{/g, '/': /[/\\[\]\r\n]/g };
    let offset = 0, block = -1, pendingNl = false;
    function push(word) {
        const i = t.length;
        if (i >= 1_000_000) throw new Error('Script token limit exceeded');
        scope.push(block);
        nl.push(pendingNl);
        pendingNl = false;
        t.push(word);
        if (Object.hasOwn(end, word)) {
            if (stack.length >= 512) throw new Error('Script nesting limit exceeded');
            stack.push(i);
            if (word === '{') block = i;
        } else if (stack.length && end[t[stack.at(-1)]] === word) {
            const open = stack.pop();
            pair[open] = i;
            pair[i] = open;
            if (word === '}') block = scope[open];
        }
        return i;
    }
    const templates = new Set();
    function literal(quote) {
        let inClass = false;
        const start = offset, stop = stops[quote];
        while (offset < src.length) {
            stop.lastIndex = offset;
            const m = stop.exec(src);
            if (!m) break;
            offset = stop.lastIndex;
            if (m[0] === '\\') { offset++; continue; }
            if (quote === '/') {
                if (m[0] === '[') inClass = true;
                if (m[0] === ']') inClass = false;
                if (inClass || m[0] === ']') continue;
                break;
            }
            const part = m[0] === '${';
            const i = push(part ? 'chunk"' : '"');
            if (m.index - start <= 131072 && (part || m[0] === quote)) {
                literals.set(i, src.slice(start, m.index).replace(/\\(["'\\\x60])/g, '$1'));
            }
            if (part) templates.add(push('{'));
            return;
        }
        if (quote !== '/') offset = src.length;
        push('/');
    }
    while (offset < src.length) {
        atom.lastIndex = offset;
        const word = atom.exec(src)[0];
        offset = atom.lastIndex;
        if (/\s/.test(word[0])) {
            if (/[\r\n\u2028\u2029]/.test(word)) pendingNl = true;
            continue;
        }
        if (word === '/' && src[offset] === '/') {
            const newline = src.slice(offset).search(/[\n\r\u2028\u2029]/);
            offset = newline < 0 ? src.length : offset + newline;
            pendingNl = true;
        } else if (word === '/' && src[offset] === '*') {
            const start = offset + 1;
            const close = src.indexOf('*/', start);
            const endPos = close < 0 ? src.length : close + 2;
            if (/[\r\n\u2028\u2029]/.test(src.slice(start, endPos))) pendingNl = true;
            offset = endPos;
        } else if (word === '/' && canStartRegex(t.at(-1))) {
            literal('/');
        } else if (word === '"' || word === "'" || word === '\x60') {
            literal(word);
        } else {
            const i = push(word);
            if (word === '}' && templates.delete(pair[i])) literal('\x60');
        }
    }
    return { t, pair, scope, nl, literals };
}

const identifier = word => !!word && /^[a-zA-Z_$][\w$]*$/.test(word);
const isDot = word => word === '.' || word === '?.';
const validCommand = value => value && /^[\w.-]{1,128}$/.test(value);
const DATA_SELECTOR_RE = /\[\s*(data-[\w-]+)(?:\s*([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^"'\]\s]+)))?\s*\]/g;
const dataSelectors = text => Array.from(text.matchAll(DATA_SELECTOR_RE),
    ([, name, op, dq, sq, uq]) => op ? name + op + (dq ?? sq ?? uq ?? '') : name);

function scan(src, relPath, c, unguarded) {
    if (/\.css$/i.test(relPath)) {
        for (const name of dataSelectors(src.replace(/\/\*[\s\S]*?\*\//g, ''))) c.styles.push(name);
        return;
    }
    const { t, pair, scope, nl, literals } = tokenize(src);
    const at = i => t[i] === '"' ? literals.get(i) : undefined;
    const next = i => pair[i] > i ? pair[i] + 1 : i + 1;
    const declarations = new Map(), functions = new Map(), fnStarts = new Map(), windows = new Set(['window', 'self', 'globalThis']);
    const aliases = new Map(), elements = new Map(), nodes = new Set();
    const scopedElements = new Map(); // varName -> Map<scopeId, string>
    const scopedSources = new Map(); // varName -> Map<scopeId, string|null>
    const scopedDeclared = new Map(); // varName -> Set<scopeId>
    const conciseParamSpans = []; // { name, start, end }
    const markDeclared = (name, scopeId) => {
        if (!identifier(name)) return;
        let set = scopedDeclared.get(name);
        if (!set) {
            set = new Set();
            scopedDeclared.set(name, set);
        }
        set.add(scopeId);
    };
    const setScoped = (map, name, scopeId, value) => {
        if (!identifier(name)) return;
        let byScope = map.get(name);
        if (!byScope) {
            byScope = new Map();
            map.set(name, byScope);
        }
        byScope.set(scopeId, value);
    };
    const getScoped = (map, name, atIdx) => {
        if (!identifier(name)) return undefined;
        for (const span of conciseParamSpans) {
            if (span.name === name && atIdx >= span.start && atIdx < span.end) {
                return undefined;
            }
        }
        const byScope = map.get(name);
        const decls = scopedDeclared.get(name);
        let cur = scope[atIdx];
        for (let guard = 0; guard < 512; guard++) {
            if (byScope?.has(cur)) return byScope.get(cur) ?? undefined;
            if (decls?.has(cur)) return undefined;
            if (cur === -1 || cur === undefined) break;
            cur = scope[cur];
        }
        return undefined;
    };
    const registerParamBindings = (openParen, targetScope, conciseEnd = -1) => {
        if (t[openParen] !== '(' || !pair[openParen]) return;
        const close = pair[openParen];
        const register = (tok) => {
            if (targetScope >= 0) markDeclared(tok, targetScope);
            else if (conciseEnd > openParen) conciseParamSpans.push({ name: tok, start: close + 1, end: conciseEnd });
        };
        let braceDepth = 0;
        let bracketDepth = 0;
        for (let k = openParen + 1; k < close; k++) {
            const tok = t[k];
            if (tok === '{') { braceDepth++; continue; }
            if (tok === '}') { if (braceDepth > 0) braceDepth--; continue; }
            if (tok === '[') { bracketDepth++; continue; }
            if (tok === ']') { if (bracketDepth > 0) bracketDepth--; continue; }
            if (tok === ':') {
                if (braceDepth === 0 && bracketDepth === 0) {
                    k = skipTypeAnnotation(k + 1, close, true);
                    if (k < close && t[k] === '=') {
                        k = skipTypeAnnotation(k + 1, close, false);
                    }
                }
                continue;
            }
            if (tok === '=') {
                if (braceDepth === 0 && bracketDepth === 0) {
                    k = skipTypeAnnotation(k + 1, close, false);
                } else {
                    k = skipTypeAnnotation(k + 1, close, false, true);
                    if (k < close && (t[k] === '}' || t[k] === ']')) k--;
                }
                continue;
            }
            if (identifier(tok) && !isDot(t[k - 1])) {
                const hasOptional = t[k + 1] === '?' && (t[k + 2] === ':' || t[k + 2] === ',' || t[k + 2] === ')' || t[k + 2] === '=');
                const colonIdx = hasOptional ? k + 2 : k + 1;
                if (t[colonIdx] === ':') {
                    if (braceDepth === 0 && bracketDepth === 0) {
                        register(tok);
                        k = skipTypeAnnotation(colonIdx + 1, close, true);
                        if (k < close && t[k] === '=') {
                            k = skipTypeAnnotation(k + 1, close, false);
                        }
                        continue;
                    }
                    // Inside destructuring `{ raw: data }`, `raw` is a property key; advance only past `:`.
                    k = colonIdx;
                    continue;
                }
                register(tok);
            }
        }
    };
    const skipTypeAnnotation = (k, limit, stopAtEquals = true, stopAtPatternClose = false) => {
        let angleDepth = 0;
        while (k < limit) {
            const tt = t[k];
            if (tt === '<') { angleDepth++; k++; continue; }
            if (tt === '<<') { angleDepth += 2; k++; continue; }
            if (tt === '>' && angleDepth > 0) { angleDepth--; k++; continue; }
            if (tt === '>>' && angleDepth > 0) { angleDepth = Math.max(0, angleDepth - 2); k++; continue; }
            if (tt === '>>>' && angleDepth > 0) { angleDepth = Math.max(0, angleDepth - 3); k++; continue; }
            if (angleDepth === 0 && (
                tt === ',' ||
                (stopAtEquals && tt === '=') ||
                (stopAtPatternClose && (tt === '}' || tt === ']'))
            )) break;
            k = next(k);
        }
        return k;
    };
    const senders = new Map(), receivers = new Set();
    const read = (container, key = '') => c.reads.push({ container, key, relPath });

    // Step over balanced expressions when looking for top-level fields, never
    // treating a value's nested object as part of the outer contract.
    function* fields(open) {
        for (let i = open + 1; i < pair[open];) {
            if (t[i] !== ',') yield i;
            while (i < pair[open] && t[i] !== ',') i = next(i);
            i++;
        }
    }
    function call(i) {
        if (t[i] === '?.') i++;
        if (t[i] === '<' || t[i] === '<<') {
            const limit = i + 48;
            let depth = t[i] === '<<' ? 2 : 1;
            while (++i < limit && depth > 0) {
                if (t[i] === '<') depth++;
                else if (t[i] === '<<') depth += 2;
                else if (t[i] === '>') depth--;
                else if (t[i] === '>>') depth -= 2;
                else if (t[i] === '>>>') depth -= 3;
                if (depth < 0) return -1;
            }
        }
        return t[i] === '(' && pair[i] ? i : -1;
    }
    function body(start) {
        if (t[start] === 'async') start++;
        if (t[start] === 'function') start += identifier(t[start + 1]) ? 2 : 1;
        if (t[start] === '<' || t[start] === '<<') {
            const p = call(start);
            if (p < 0) return -1;
            start = p;
        }
        let i = next(start);
        if (t[i] === ':') {
            const RETURN_TYPE_JOIN_TOKS = new Set([':', '|', '&', '?', 'extends', 'infer', 'readonly', 'keyof', 'typeof']);
            const RETURN_TYPE_AFTER_BRACE = new Set(['=>', '|', '&', 'extends', 'as', 'satisfies']);
            i = next(i);
            const typeStart = i;
            let angleDepth = 0;
            let expectTypeOperand = true;
            for (let n = 0; n < 80 && i < t.length && t[i]; n++) {
                const tok = t[i];
                if (tok === '<') { angleDepth++; expectTypeOperand = true; i++; continue; }
                if (tok === '<<') { angleDepth += 2; expectTypeOperand = true; i++; continue; }
                if (tok === '>' && angleDepth > 0) { angleDepth--; expectTypeOperand = false; i++; continue; }
                if (tok === '>>' && angleDepth > 0) { angleDepth = Math.max(0, angleDepth - 2); expectTypeOperand = false; i++; continue; }
                if (tok === '>>>' && angleDepth > 0) { angleDepth = Math.max(0, angleDepth - 3); expectTypeOperand = false; i++; continue; }
                if (angleDepth === 0) {
                    if (tok === '=>' || tok === ';') break;
                    if (tok === '{') {
                        const afterBrace = pair[i] !== undefined ? t[pair[i] + 1] : undefined;
                        if (expectTypeOperand || (afterBrace !== undefined && RETURN_TYPE_AFTER_BRACE.has(afterBrace))) {
                            i = next(i);
                            expectTypeOperand = false;
                            continue;
                        }
                        break;
                    }
                    const isPredicateOp = tok === 'is' && !isDot(t[i - 1]) && (
                        (i === typeStart + 1 && identifier(t[typeStart])) ||
                        (i === typeStart + 2 && t[typeStart] === 'asserts' && identifier(t[typeStart + 1]))
                    );
                    expectTypeOperand = isPredicateOp || (!isDot(t[i - 1]) && RETURN_TYPE_JOIN_TOKS.has(tok)) || (tok === '(' && pair[i] === undefined);
                }
                i = next(i);
            }
        }
        if (t[i] === '=>') return i + 1;
        return t[start] === '(' && t[i] === '{' ? i : -1;
    }
    function member(i) {
        if (t[i] === '!') i++;
        if (t[i] === 'as' && identifier(t[i + 1])) i += 2;
        if (t[i] === ')') i++;
        if (isDot(t[i])) i++;
        else if (t[i] !== '[') return;
        return t[i] === '[' ? at(i + 1) : identifier(t[i]) ? t[i] : undefined;
    }
    function assigned(i) {
        if (isDot(t[i - 1])) i -= 2;
        if (t[i - 1] === '(') i--;
        if (t[i - 1] === '=') return declarations.get(i - 1) ?? i - 2;
    }
    function globalAt(i) {
        return isDot(t[i - 1]) && (windows.has(t[i - 2]) ||
            (t[i - 2] === ')' && windows.has(t[pair[i - 2] + 1])));
    }
    function hasGuard(i, name) {
        for (let n = 0; n < 5 && i >= 0; n++, i = scope[i]) {
            const open = scope[i];
            const cond = pair[open - 1];
            if (t[cond - 1] === 'if' && t[cond + 1] === name &&
                [')', '&&', '.', '?.'].includes(t[cond + 2])) return true;
        }
        return false;
    }
    function send(cmd, iframeId, guarded = false) {
        if (!validCommand(cmd)) return;
        c.sends.push(cmd);
        if (iframeId) c.targetedSends.push({ cmd, iframeId });
        if (guarded) c.guardedSends.push(cmd);
        else unguarded.add(cmd);
    }
    function create(name, value) {
        if (name === 'id' && value && /^[\w:.-]+$/.test(value)) c.creates.push('#' + value);
        if (name === 'class' && value) {
            for (const word of value.split(/\s+/)) if (word) c.creates.push('.' + word);
        }
        if (!name?.startsWith('data-')) return;
        c.creates.push(name);
        if (typeof value === 'string' && value.length <= 4096) c.creates.push(name + '=' + value);
        if (name === 'data-vcmd' || name === 'data-viewer-cmd') send(value);
    }
    function markup(value) {
        if (!value?.includes('<')) return;
        for (const tag of value.matchAll(/<[\w-]+\s+([^<>]{1,4096})(?:>|$)/g)) {
            for (const attr of tag[1].matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
                create(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4]);
            }
        }
    }
    if (/(?:^|\/)tokens\.ts$/.test(relPath)) {
        for (const text of literals.values()) {
            for (const name of dataSelectors(text.replace(/\/\*[\s\S]*?\*\//g, ''))) c.styles.push(name);
        }
    }

    // Split top-level comma-separated CSS selectors (ignoring commas inside [...] and (...)).
    function splitSelectorList(sel) {
        const parts = [];
        let start = 0;
        let bracket = 0;
        let paren = 0;
        let quote = '';
        for (let idx = 0; idx < sel.length; idx++) {
            const ch = sel[idx];
            if (quote) {
                if (ch === '\\') idx++;
                else if (ch === quote) quote = '';
                continue;
            }
            if (ch === '"' || ch === "'") { quote = ch; continue; }
            if (ch === '[') bracket++;
            else if (ch === ']' && bracket > 0) bracket--;
            else if (ch === '(') paren++;
            else if (ch === ')' && paren > 0) paren--;
            else if (ch === ',' && bracket === 0 && paren === 0) {
                const part = sel.slice(start, idx).trim();
                if (part) parts.push(part);
                start = idx + 1;
            }
        }
        const tail = sel.slice(start).trim();
        if (tail) parts.push(tail);
        return parts;
    }

    // Index declarations before visiting uses so named listeners and function
    // declarations are visible even if declared after their registration.
    for (let i = 0; i < t.length; i++) {
        const name = t[i];
        if (name === 'const' || name === 'var' || name === 'let') {
            const declScope = scope[i];
            if (identifier(t[i + 1])) {
                markDeclared(t[i + 1], declScope);
            } else if (t[i + 1] === '{' || t[i + 1] === '[') {
                for (let dk = i + 2; dk < (pair[i + 1] ?? i + 2); dk++) {
                    if (identifier(t[dk]) && t[dk + 1] !== ':' && !isDot(t[dk - 1])) {
                        markDeclared(t[dk], declScope);
                    }
                }
            }
            let eq = next(i + 1);
            if (t[eq] === ':') {
                for (let n = 0; n < 80 && t[eq] && !['=', ';'].includes(t[eq]); n++) eq = next(eq);
            }
            if (t[eq] === '=') {
                declarations.set(eq, i + 1);
                if (identifier(t[i + 1])) {
                    aliases.set(t[i + 1], eq + 1);
                    const fn = body(eq + 1);
                    if (fn >= 0) { functions.set(t[i + 1], fn); fnStarts.set(t[i + 1], eq + 1); }
                }
            }
        }
        if (name === 'function') {
            if (identifier(t[i + 1])) {
                markDeclared(t[i + 1], scope[i]);
                const fn = body(i);
                if (fn >= 0) { functions.set(t[i + 1], fn); fnStarts.set(t[i + 1], i); }
                const pOpen = call(i + 2);
                if (pOpen >= 0 && t[pOpen] === '(' && fn >= 0 && t[fn] === '{') {
                    registerParamBindings(pOpen, fn);
                }
            } else if (t[i + 1] === '(') {
                const fn = body(i);
                if (fn >= 0 && t[fn] === '{') registerParamBindings(i + 1, fn);
            }
        }
        if (name === '=>' && i > 0) {
            const isBlockArrow = t[i + 1] === '{' && Boolean(pair[i + 1]);
            const targetScope = isBlockArrow ? i + 1 : -1;
            const isAsiBoundary = (prevTok, curTok, prevPrevTok) => {
                if (!prevTok || !curTok) return true;
                if (/^[([{,;:?=!&|^~+\-*%<>/]$/.test(prevTok) ||
                    prevTok === '=>' || prevTok === '.' || prevTok === '?.' ||
                    prevTok === '&&' || prevTok === '||' || prevTok === '??' ||
                    prevTok === '==' || prevTok === '===' || prevTok === '!=' || prevTok === '!==' ||
                    prevTok === '<=' || prevTok === '>=' || prevTok === '<<' || prevTok === '>>' || prevTok === '>>>' ||
                    prevTok === '+=') {
                    return false;
                }
                if (!isDot(prevPrevTok) && (
                    prevTok === 'return' || prevTok === 'throw' ||
                    prevTok === 'await' || prevTok === 'yield' ||
                    prevTok === 'typeof' || prevTok === 'void' ||
                    prevTok === 'delete' || prevTok === 'new' ||
                    prevTok === 'in' || prevTok === 'instanceof' ||
                    prevTok === 'as' || prevTok === 'satisfies'
                )) {
                    return false;
                }
                if (curTok === '.' || curTok === '?.' || curTok === '[' || curTok === '(' ||
                    curTok === '?' || curTok === ':' || curTok === ',' || curTok === '&&' ||
                    curTok === '||' || curTok === '??' || curTok === '+' || curTok === '-' ||
                    curTok === '*' || curTok === '/' || curTok === '%' || curTok === '=' ||
                    curTok === '==' || curTok === '===' || curTok === '!=' || curTok === '!==' ||
                    curTok === '<' || curTok === '>' || curTok === '<=' || curTok === '>=' ||
                    curTok === '<<' || curTok === '>>' || curTok === '>>>' || curTok === '&' ||
                    curTok === '|' || curTok === '^' || curTok === 'in' || curTok === 'instanceof' ||
                    curTok === 'as' || curTok === 'satisfies') {
                    return false;
                }
                return true;
            };
            const ARROW_PARAM_PREV_OK = new Set([
                '=', ',', ';', ':', '{', '(', '[', '=>', '?', '&&', '||', '??',
                'return', 'throw', 'async', '>', '>>', '>>>', 'await', 'yield',
            ]);
            const isAllowedArrowPrev = (openIdx) => {
                const beforeOpen = t[openIdx - 1];
                return beforeOpen === undefined ||
                    ARROW_PARAM_PREV_OK.has(beforeOpen) ||
                    (beforeOpen === 'default' && t[openIdx - 2] === 'export');
            };
            const isTernaryTrueOpen = (openIdx) =>
                openIdx >= 0 && (t[openIdx - 1] === '?' || (t[openIdx - 1] === 'async' && t[openIdx - 2] === '?'));
            const classifyParamList = (openIdx, closeIdx) => {
                if (closeIdx <= openIdx) return 'invalid';
                if (closeIdx === openIdx + 1) return 'unambiguous';
                let sawParamMarker = false;
                let k = openIdx + 1;
                while (k < closeIdx) {
                    const itemStart = k;
                    if (t[k] === '...') {
                        sawParamMarker = true;
                        k++;
                    }
                    const head = t[k];
                    if (identifier(head) || ((head === '{' || head === '[') && pair[k] !== undefined && pair[k] < closeIdx)) {
                        k = (head === '{' || head === '[') ? pair[k] + 1 : k + 1;
                    } else {
                        return 'invalid';
                    }
                    if (t[k] === '?' && (t[k + 1] === ':' || t[k + 1] === ',' || k + 1 === closeIdx)) {
                        sawParamMarker = true;
                        k++;
                    }
                    if (t[k] === ':') {
                        sawParamMarker = true;
                        k = skipTypeAnnotation(k + 1, closeIdx, true);
                    }
                    if (t[k] === '=') {
                        k = skipTypeAnnotation(k + 1, closeIdx, false);
                    }
                    if (k === itemStart) return 'invalid';
                    if (k < closeIdx) {
                        if (t[k] !== ',') return 'invalid';
                        k++;
                        if (k === closeIdx) break;
                    }
                }
                return sawParamMarker ? 'unambiguous' : 'ambiguous';
            };
            const skipNestedArrowReturnType = (colonIdx) => {
                if (t[colonIdx] !== ':' || t[colonIdx - 1] !== ')' || pair[colonIdx - 1] === undefined) {
                    return -1;
                }
                const RETURN_TYPE_JOIN_TOKS = new Set([':', '|', '&', '?', 'extends', 'infer', 'readonly', 'keyof', 'typeof']);
                const RETURN_TYPE_AFTER_BRACE = new Set(['=>', '|', '&', 'extends', 'as', 'satisfies']);
                let p = colonIdx + 1;
                let angleDepth = 0;
                let expectTypeOperand = true;
                for (let n = 0; n < 80 && p < t.length && t[p]; n++) {
                    const tok = t[p];
                    if (tok === '<') { angleDepth++; expectTypeOperand = true; p++; continue; }
                    if (tok === '<<') { angleDepth += 2; expectTypeOperand = true; p++; continue; }
                    if (tok === '>' && angleDepth > 0) { angleDepth--; expectTypeOperand = false; p++; continue; }
                    if (tok === '>>' && angleDepth > 0) { angleDepth = Math.max(0, angleDepth - 2); expectTypeOperand = false; p++; continue; }
                    if (tok === '>>>' && angleDepth > 0) { angleDepth = Math.max(0, angleDepth - 3); expectTypeOperand = false; p++; continue; }
                    if (angleDepth === 0) {
                        if (tok === '=>') return p + 1;
                        if (tok === ';' || tok === ',' || tok === ')' || tok === ']' || tok === '}') return -1;
                        if (tok === ':' && !expectTypeOperand) return -1;
                        if (tok === '{') {
                            const afterBrace = pair[p] !== undefined ? t[pair[p] + 1] : undefined;
                            if (expectTypeOperand || (afterBrace !== undefined && RETURN_TYPE_AFTER_BRACE.has(afterBrace))) {
                                p = next(p);
                                expectTypeOperand = false;
                                continue;
                            }
                            return -1;
                        }
                        if (p > colonIdx + 1 && nl[p] && isAsiBoundary(t[p - 1], tok, t[p - 2])) {
                            return -1;
                        }
                        const isPredOp = tok === 'is' && !isDot(t[p - 1]) && (
                            (p === colonIdx + 2 && identifier(t[colonIdx + 1])) ||
                            (p === colonIdx + 3 && t[colonIdx + 1] === 'asserts' && identifier(t[colonIdx + 2]))
                        );
                        expectTypeOperand = isPredOp || (!isDot(t[p - 1]) && RETURN_TYPE_JOIN_TOKS.has(tok)) || (tok === '(' && pair[p] === undefined);
                    }
                    p = next(p);
                }
                return -1;
            };
            const scanTernaryColonsAfterArrow = (arrowIdx, maxCount = 1) => {
                const colons = [];
                if (t[arrowIdx + 1] === '{' && pair[arrowIdx + 1] !== undefined) {
                    const afterBlock = pair[arrowIdx + 1] + 1;
                    if (t[afterBlock] === ':') colons.push(afterBlock);
                    return colons;
                }
                let k = arrowIdx + 1;
                let ternaryDepth = 0;
                while (k < t.length && ![';', ',', ')', ']', '}'].includes(t[k])) {
                    const tok = t[k];
                    if (tok === '?') {
                        ternaryDepth++;
                    } else if (tok === ':') {
                        if (t[k - 1] === ')' && pair[k - 1] !== undefined &&
                            (ternaryDepth === 0 || classifyParamList(pair[k - 1], k - 1) === 'unambiguous')) {
                            const afterNestedReturn = skipNestedArrowReturnType(k);
                            if (afterNestedReturn >= 0) {
                                k = afterNestedReturn;
                                continue;
                            }
                        }
                        if (ternaryDepth === 0) {
                            colons.push(k);
                            if (colons.length >= maxCount) return colons;
                        } else {
                            ternaryDepth--;
                        }
                    } else if (k > arrowIdx + 1 && nl[k] && isAsiBoundary(t[k - 1], tok, t[k - 2])) {
                        break;
                    }
                    k = next(k);
                }
                return colons;
            };
            const findTernaryColonAfterArrow = (arrowIdx) => {
                const colons = scanTernaryColonsAfterArrow(arrowIdx, 1);
                return colons.length > 0 ? colons[0] : -1;
            };
            const countPendingTernariesBefore = (openIdx) => {
                let pendingQ = 0;
                let pendingColon = 0;
                let k = t[openIdx - 1] === 'async' ? openIdx - 2 : openIdx - 1;
                while (k >= 0) {
                    const tok = t[k];
                    if (tok === ')' || tok === ']' || tok === '}') {
                        if (pair[k] !== undefined) { k = pair[k] - 1; continue; }
                        break;
                    }
                    if (tok === '(' || tok === '[' || tok === '{' || tok === ';' || tok === ',' ||
                        tok === '=' || tok === '=>' || tok === 'return' || tok === 'throw' || tok === 'case') {
                        break;
                    }
                    if (tok === ':') {
                        pendingColon++;
                    } else if (tok === '?') {
                        if (pendingColon > 0) pendingColon--;
                        else pendingQ++;
                    }
                    k--;
                }
                return pendingQ;
            };
            const isValidTernaryArrowParam = (openIdx, closeIdx, arrowIdx) => {
                if (!isTernaryTrueOpen(openIdx)) return true;
                const paramKind = classifyParamList(openIdx, closeIdx);
                if (paramKind === 'unambiguous') return true;
                if (paramKind === 'invalid') return false;
                const requiredColons = countPendingTernariesBefore(openIdx);
                if (requiredColons <= 0) return findTernaryColonAfterArrow(arrowIdx) >= 0;
                return scanTernaryColonsAfterArrow(arrowIdx, requiredColons).length >= requiredColons;
            };
            const findArrowParamOpen = (arrowIdx) => {
                if (t[arrowIdx - 1] === ')' && pair[arrowIdx - 1] !== undefined) {
                    return pair[arrowIdx - 1];
                }
                // Immediate single-identifier parameter (`enabled ? makeFn() : data => data.local`):
                // never walk backward across a ternary `:` to grab a preceding call expression's `(...)`.
                if (identifier(t[arrowIdx - 1]) && t[arrowIdx - 2] === ':') {
                    const beforeColon = t[arrowIdx - 3];
                    if (beforeColon === ')' && pair[arrowIdx - 3] !== undefined) {
                        const open = pair[arrowIdx - 3];
                        const close = arrowIdx - 3;
                        if (!isAllowedArrowPrev(open)) {
                            return -1;
                        }
                        if (!isValidTernaryArrowParam(open, close, arrowIdx)) {
                            return -1;
                        }
                        if (identifier(t[open + 1]) && t[open + 2] === '(') {
                            return -1;
                        }
                        return open;
                    }
                    return -1;
                }
                let depth = 0;
                let k = arrowIdx - 1;
                for (let guard = 0; k >= 0 && guard < 64; k--, guard++) {
                    const tok = t[k];
                    if (tok === ')' || tok === ']' || tok === '}') {
                        if (pair[k] !== undefined) {
                            k = pair[k];
                            continue;
                        }
                        break;
                    }
                    if (tok === '>') { depth++; continue; }
                    if (tok === '>>') { depth += 2; continue; }
                    if (tok === '>>>') { depth += 3; continue; }
                    if (tok === '<') { if (depth > 0) depth--; continue; }
                    if (tok === '<<') { if (depth > 0) depth = Math.max(0, depth - 2); continue; }
                    if (depth === 0) {
                        if (tok === ':' && t[k - 1] === ')' && pair[k - 1] !== undefined) {
                            const open = pair[k - 1];
                            if (!isAllowedArrowPrev(open)) {
                                break;
                            }
                            if (!isValidTernaryArrowParam(open, k - 1, arrowIdx)) {
                                break;
                            }
                            if (identifier(t[open + 1]) && t[open + 2] === '(') {
                                break;
                            }
                            return open;
                        }
                        if (tok === ';' || tok === ',' || tok === '=' || tok === '=>' || tok === '{' || tok === '(' || tok === '[') {
                            break;
                        }
                    }
                }
                return -1;
            };
            let arrowEnd = -1;
            if (!isBlockArrow) {
                arrowEnd = i + 1;
                while (arrowEnd < t.length && ![';', ',', ')', ']', '}'].includes(t[arrowEnd])) {
                    if (arrowEnd > i + 1 && nl[arrowEnd] && isAsiBoundary(t[arrowEnd - 1], t[arrowEnd], t[arrowEnd - 2])) {
                        break;
                    }
                    arrowEnd = next(arrowEnd);
                }
            }
            const arrowParamOpen = findArrowParamOpen(i);
            if (isTernaryTrueOpen(arrowParamOpen) && !isBlockArrow) {
                const ternaryColon = findTernaryColonAfterArrow(i);
                if (ternaryColon > i && ternaryColon < arrowEnd) arrowEnd = ternaryColon;
            }
            if (arrowParamOpen >= 0) {
                registerParamBindings(arrowParamOpen, targetScope, arrowEnd);
            } else if (identifier(t[i - 1])) {
                if (targetScope >= 0) markDeclared(t[i - 1], targetScope);
                else if (arrowEnd > i) conciseParamSpans.push({ name: t[i - 1], start: i + 1, end: arrowEnd });
            }
        }
        if (t[i + 1] === ':' && t[i + 2] === 'Window') windows.add(name);
        if ((name === 'innerHTML' || name === 'outerHTML' || name === 'setAttribute') && isDot(t[i - 1])) {
            nodes.add(t[i - 2]);
        }
        const byId = name === 'getElementById';
        if (!byId && name !== 'querySelector' && name !== 'querySelectorAll' && name !== 'createElement') continue;
        const open = call(i + 1);
        if (open < 0) continue;
        const value = at(open + 1);
        const variable = t[assigned(i)];
        if (variable) nodes.add(variable);
        if (!value || ![',', ')'].includes(t[open + 2])) continue;
        if (name === 'createElement') {
            c.creates.push('tag-' + value);
            continue;
        }
        const isQueryAll = name === 'querySelectorAll';
        const selectorBranches = byId ? [value] : splitSelectorList(value);
        const isMultiBranch = selectorBranches.length > 1;
        const names = byId ? ['#' + value] :
            [...(value.replace(/\[[^\]]*\]/g, '').match(/[#.][\w-]+/g) || []), ...dataSelectors(value)];
        const after = pair[open] + 1;
        const required = !isQueryAll && !isMultiBranch && (
            t[after] === '!' || t[after] === '.' ||
            (t[after] === 'as' && /^HTML\w+/.test(t[after + 1]) && t[after + 2] !== '|')
        );
        for (const key of names) c.bindings.push({ name: key, required, relPath });
        if (names[0]?.startsWith('#')) {
            elements.set(pair[open], names[0].slice(1));
            if (variable) setScoped(scopedElements, variable, scope[i], names[0].slice(1));
        }
    }
    function frameAt(i) {
        if (t[i] === '!') i--;
        if (t[i] === ')' && !elements.has(i)) i -= t[i - 2] === 'as' ? 3 : 1;
        return elements.get(i) ?? getScoped(scopedElements, t[i], i) ?? (identifier(t[i]) ? t[i] : undefined);
    }
    function wrapper(fn) {
        let guard;
        for (let j = fn + 1; j < pair[fn]; j++) {
            if (t[j] === 'if' && t[j + 2] === '!') {
                const branch = pair[j + 1] + 1;
                if (t[branch] === 'return' || (t[branch] === '{' && t[branch + 1] === 'return')) guard = t[j + 3];
            }
            if (t[j] === 'postMessage' && t[j - 2] === 'contentWindow') {
                const name = t[j - 4];
                return { iframeId: getScoped(scopedElements, name, j - 4), guarded: guard === name || hasGuard(j, name) };
            }
        }
    }
    for (const name of ['postToViewer', 'sendViewerCommand']) {
        if (functions.has(name)) senders.set(name, wrapper(functions.get(name)));
    }
    function singleParam(start) {
        if (start === undefined) return undefined;
        if (t[start] === 'async') start++;
        if (t[start] === 'function') start += identifier(t[start + 1]) ? 2 : 1;
        if (identifier(t[start]) && t[start + 1] === '=>') return t[start];
        if (t[start] !== '(' || !pair[start]) return undefined;
        const close = pair[start];
        const paramName = t[start + 1];
        if (!identifier(paramName)) return undefined;
        let i = start + 2;
        if (t[i] === '?' && (t[i + 1] === ':' || t[i + 1] === ')')) i++;
        if (i === close) return paramName;
        if (t[i] === ':') {
            let angle = 0;
            for (i++; i < close; i = next(i)) {
                if (t[i] === '<') angle++;
                else if (t[i] === '>' && angle > 0) angle--;
                else if (t[i] === ',' && angle === 0) return undefined;
            }
            return i === close ? paramName : undefined;
        }
        return undefined;
    }
    // Map single-parameter functions that forward their parameter to setAttribute('data-*', param)
    // so call sites guarded by literal allowlists (`['a', 'b'].includes(x)` or `MODES.includes(x)`) emit exact dynamic states.
    const attrSetters = new Map();
    for (const [fnName, fnBody] of functions.entries()) {
        const paramName = singleParam(fnStarts.get(fnName));
        if (!paramName) continue;
        const isBlock = t[fnBody] === '{' && Boolean(pair[fnBody]);
        let endBody;
        if (isBlock) {
            endBody = pair[fnBody];
        } else {
            endBody = fnBody;
            while (endBody < t.length && endBody < fnBody + 256) {
                const w = t[endBody];
                if (w === ';' || w === '}' || w === ')' || w === ']' || w === ',') break;
                if (endBody > fnBody && ['const', 'let', 'var', 'function', 'if', 'for', 'while', 'return', 'export', 'import'].includes(w)) break;
                endBody = next(endBody);
            }
        }
        const targets = [];
        for (let j = isBlock ? fnBody + 1 : fnBody; j < endBody; j++) {
            if (t[j] === 'function') {
                const nested = body(j);
                if (nested >= 0 && t[nested] === '{' && pair[nested]) { j = pair[nested]; continue; }
                if (nested >= 0) { j = nested; continue; }
            }
            if (t[j] === '=>') {
                if (t[j + 1] === '{' && pair[j + 1]) { j = pair[j + 1]; continue; }
                let k = j + 1;
                while (k < endBody && ![';', ',', ')', ']', '}'].includes(t[k])) k = next(k);
                j = k;
                continue;
            }
            if (t[j] === 'setAttribute' && isDot(t[j - 1]) && t[j + 1] === '(' && t[j + 3] === ',') {
                const attrName = at(j + 2);
                if (attrName?.startsWith('data-') && t[j + 4] === paramName && t[j + 5] === ')') {
                    targets.push(attrName);
                }
            }
        }
        if (targets.length) attrSetters.set(fnName, targets);
    }
    function isNegatedIncludes(exprStart, callClose, condOpen, condClose) {
        let left = exprStart;
        let right = callClose;
        for (;;) {
            let bangs = 0;
            while (left - 1 - bangs > condOpen && t[left - 1 - bangs] === '!') bangs++;
            if (bangs % 2 === 1) return true;
            if ((t[right + 1] === '===' || t[right + 1] === '==') && t[right + 2] === 'false') return true;
            if ((t[right + 1] === '!==' || t[right + 1] === '!=') && t[right + 2] === 'true') return true;
            if ((t[left - 1] === '===' || t[left - 1] === '==') && t[left - 2] === 'false') return true;
            if ((t[left - 1] === '!==' || t[left - 1] === '!=') && t[left - 2] === 'true') return true;
            let foundOuter = false;
            for (let p = left - 1; p > condOpen; p--) {
                if (t[p] === '(' && pair[p] > right && pair[p] <= condClose) {
                    let pb = 0;
                    while (p - 1 - pb > condOpen && t[p - 1 - pb] === '!') pb++;
                    if (pb % 2 === 1) return true;
                    left = p;
                    right = pair[p];
                    foundOuter = true;
                    break;
                }
            }
            if (!foundOuter) break;
        }
        return false;
    }
    function allowlistedValues(i, argName) {
        const values = [];
        for (let n = 0; n < 4 && i >= 0; n++, i = scope[i]) {
            const open = scope[i];
            if (open === undefined || open < 0) break;
            const condClose = open - 1;
            const condOpen = pair[condClose];
            if (t[condOpen - 1] !== 'if') continue;
            for (let j = condOpen + 1; j < condClose; j++) {
                let arrOpen = -1, incDot = -1;
                if (t[j] === '[' && pair[j]) {
                    arrOpen = j;
                    incDot = pair[j] + 1;
                    if (t[incDot] === 'as' && t[incDot + 1] === 'const') incDot += 2;
                } else if (identifier(t[j]) && !isDot(t[j - 1]) && isDot(t[j + 1]) && t[j + 2] === 'includes') {
                    const resolved = resolve(j);
                    if (t[resolved] === '[' && pair[resolved]) {
                        arrOpen = resolved;
                        incDot = j + 1;
                    }
                }
                if (arrOpen < 0) continue;
                const arrClose = pair[arrOpen];
                if (!isDot(t[incDot]) || t[incDot + 1] !== 'includes' || t[incDot + 2] !== '(') continue;
                if (t[incDot + 3] !== argName || t[incDot + 4] !== ')') continue;
                if (isNegatedIncludes(j, incDot + 4, condOpen, condClose)) continue;
                const cand = [];
                for (let k = arrOpen + 1; k < arrClose; k += 2) {
                    const lit = at(k);
                    if (lit !== undefined && lit.length <= 128 && (t[k + 1] === ',' || t[k + 1] === ']')) {
                        cand.push(lit);
                    } else {
                        cand.length = 0;
                        break;
                    }
                }
                for (const lit of cand) values.push(lit);
            }
        }
        return values;
    }

    // Restrict command evidence to a registered callback and a command
    // comparison or command switch inside it, excluding nested switch cases.
    function listener(i) {
        const fn = functions.get(t[i]) ?? body(i);
        if (fn < 0 || receivers.has(fn)) return;
        receivers.add(fn);
        const limit = t[fn] === '{' ? pair[fn] : Math.min(pair[i - 3] || t.length, fn + 80);
        const command = new Set(['cmd', 'command']);
        const switches = new Set();
        for (let j = fn; j < limit; j++) {
            if (t[fn] !== '{' && [';', ','].includes(t[j])) break;
            if (t[j] === 'function' || t[j] === '=>') {
                const nested = t[j] === 'function' ? body(j) : j + 1;
                if (t[nested] === '{') { j = pair[nested]; continue; }
            }
            if (command.has(t[j]) && t[j + 1] === ':' && identifier(t[j + 2])) command.add(t[j + 2]);
            if (command.has(t[j]) && t[j - 1] === '.' && t[j - 3] === '=') command.add(t[j - 4]);
            if (t[j] === 'switch' && t[j + 1] === '(' && command.has(t[pair[j + 1] - 1])) {
                switches.add(pair[j + 1] + 1);
            }
            let value;
            if (t[j] === 'case' && switches.has(scope[j]) && t[j + 2] === ':') value = at(j + 1);
            if (t[j] === '===' || t[j] === '==') {
                if (command.has(t[j - 1])) value = at(j + 1);
                if (command.has(t[j + 1])) value = at(j - 1);
            }
            if (validCommand(value)) c.handles.push(value);
        }
    }
    function resolve(i) {
        for (let n = 0; n < 12 && aliases.has(t[i]); n++) i = aliases.get(t[i]);
        return i;
    }
    function expose(start) {
        const methods = new Set(), visited = new Set();
        function spread(i, depth) {
            if (t[i] !== '{' || visited.has(i) || depth > 16) return;
            visited.add(i);
            for (let j of fields(i)) {
                if (t[j] === '...') {
                    let obj = resolve(j + 1);
                    if (isDot(t[j + 2]) && t[obj] === '{') {
                        const prop = Array.from(fields(obj)).find(k => t[k] === t[j + 3]);
                        obj = prop === undefined ? -1 : resolve(t[prop + 1] === ':' ? prop + 2 : prop);
                    }
                    spread(obj, depth + 1);
                    continue;
                }
                if (t[j] === 'async' && identifier(t[j + 1])) j++;
                const key = at(j) ?? t[j];
                const value = t[j + 1] === ':' ? j + 2 : j;
                if (t[j + 1] === '(' || functions.has(t[value]) || body(resolve(value)) >= 0) methods.add(key);
                else methods.delete(key);
            }
        }
        spread(resolve(start), 0);
        for (const name of methods) c.exposes.push(name);
    }
    function payload(i, after, container) {
        const key = member(after);
        if (key) read(container, key);
        const variable = assigned(i);
        if (variable === undefined || key || t[after] === '[') return;
        if (t[variable] === '{') {
            for (const field of fields(variable)) {
                if (t[field] !== '...') read(container, at(field) ?? t[field]);
            }
        } else if (identifier(t[variable])) {
            setScoped(scopedSources, t[variable], scope[variable], container);
        }
    }

    for (let i = 0; i < t.length; i++) {
        const name = t[i];
        if (name.startsWith('__') && /^__[A-Z0-9_]+_DATA__$/.test(name) && globalAt(i) && t[i + 1] !== '=') {
            read(name);
            payload(t[i - 2] === ')' ? pair[i - 2] : i - 2, i + 1, name);
        }
        if (name === 'JSON' && t[i + 2] === 'parse' && t[i + 3] === '(') {
            const close = pair[i + 3];
            for (let j = i + 4; j < Math.min(close, i + 40); j++) {
                if (t[j] !== 'textContent' || !isDot(t[j - 1])) continue;
                const index = t[j - 2] === '!' ? j - 3 : j - 2;
                const container = elements.get(index) ?? getScoped(scopedElements, t[index], index);
                if (!container) break;
                if (!hasGuard(i, t[index])) read(container);
                payload(i, close + 1, container);
                break;
            }
        }
        const scopedContainer = !isDot(t[i - 1]) && t[i + 1] !== '=' ? getScoped(scopedSources, name, i) : undefined;
        if (scopedContainer && !(t[i + 1] === ':' && t[i - 1] !== '?')) {
            payload(i, i + 1, scopedContainer);
        }
        if (name === '__citrusViewer' && globalAt(i)) {
            if (t[i + 1] === '=') expose(i + 2);
            else {
                let k = t[i + 1] === '!' ? i + 2 : i + 1;
                if (isDot(t[k])) k++;
                const method = t[k] === '[' ? at(k + 1) : t[k];
                if (method && call(next(k)) >= 0) c.calls.push(method);
            }
        }
        if (!isDot(t[i - 1]) || globalAt(i)) {
            if (name === 'addEventListener' && t[i + 1] === '(' && at(i + 2) === 'message' && t[i + 3] === ',') listener(i + 4);
            if (name === 'onmessage' && t[i + 1] === '=') listener(i + 2);
        }
        if (['postMessage', 'sendViewerCommand', 'postToViewer'].includes(name) && t[i + 1] === '(' && t[i - 1] !== 'function') {
            const argument = resolve(i + 2);
            let cmd = at(argument);
            if (t[argument] === '{') {
                for (const j of fields(argument)) {
                    if (['cmd', 'command'].includes(at(j) ?? t[j])) cmd = at(resolve(t[j + 1] === ':' ? j + 2 : j));
                }
            }
            if (name === 'postMessage' && t[i - 2] === 'contentWindow') {
                send(cmd, frameAt(i - 4), t[i - 3] === '?.' || hasGuard(i, t[i - 4]));
            } else {
                const sender = senders.get(name);
                send(cmd, sender?.iframeId, sender?.guarded);
            }
        }
        if (attrSetters.has(name) && !isDot(t[i - 1]) && t[i + 1] === '(' && identifier(t[i + 2]) && t[i + 3] === ')') {
            for (const val of allowlistedValues(i, t[i + 2])) {
                for (const attrName of attrSetters.get(name)) create(attrName, val);
            }
        }
        if (!isDot(t[i - 1])) continue;
        if ((name === 'id' || name === 'className') && t[i + 1] === '=' && (nodes.has(t[i - 2]) || elements.has(i - 2))) {
            create(name === 'id' ? 'id' : 'class', at(resolve(i + 2)));
        }
        if (name === 'setAttribute' && t[i + 1] === '(' && t[i + 3] === ',') {
            create(at(i + 2), at(resolve(i + 4)));
        }
        if (name === 'dataset' && isDot(t[i + 1]) && identifier(t[i + 2]) && t[i + 3] === '=') {
            create('data-' + t[i + 2].replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()), at(resolve(i + 4)));
        }
        if ((name === 'innerHTML' || name === 'outerHTML') && ['=', '+='].includes(t[i + 1])) {
            const start = i + 2;
            if (aliases.has(t[start])) markup(literals.get(resolve(start)));
            let stop = start;
            // Include markup returned by map callbacks in the RHS, but stop
            // before the next statement even in semicolon-free TypeScript.
            while (stop < t.length && stop < start + 4096 && ![';', '}', 'const', 'let', 'var'].includes(t[stop])) {
                if (stop > start && identifier(t[stop]) && !isDot(t[stop - 1]) && !['+', '?', ':'].includes(t[stop - 1])) break;
                stop = next(stop);
            }
            const ranges = [[start, stop]];
            while (ranges.length) {
                const [rStart, rEnd] = ranges.pop();
                for (let j = rStart; j < rEnd; j++) {
                    if (t[j] !== 'chunk"') { markup(literals.get(j)); continue; }
                    // Keep the static parts of a template tag together. Holes never supply a literal ID.
                    // Also scan `${...}` interpolation ranges so nested templates inside map callbacks emit CREATES_DOM.
                    const pieces = [];
                    let k = j;
                    while (k < rEnd && t[k] === 'chunk"' && pair[k + 1] > k) {
                        pieces.push(literals.get(k));
                        ranges.push([k + 2, pair[k + 1]]);
                        k = pair[k + 1] + 1;
                    }
                    pieces.push(literals.get(k));
                    markup(pieces.join('~'));
                    if (k > j) j = k;
                }
            }
        }
        if (name === 'insertAdjacentHTML' && t[i + 3] === ',') markup(literals.get(resolve(i + 4)));
    }
}

export function extractTsDomAndPayloadContracts(fileEntries) {
    const c = { bindings: [], creates: [], styles: [], reads: [], sends: [], handles: [], exposes: [], calls: [],
        targetedSends: [], guardedSends: [] };
    const unguarded = new Set();
    for (const { relPath, text, content } of fileEntries) {
        const raw = text ?? content ?? '';
        if (!/getElementById|querySelector|createElement|setAttribute|\.id\s*=|innerHTML|outerHTML|insertAdjacentHTML|data-|dataset|_DATA__|__citrusViewer|JSON|postMessage|sendViewerCommand|postToViewer|onmessage|addEventListener/.test(raw)) continue;
        scan(raw, relPath, c, unguarded);
    }
    c.guardedSends = [...new Set(c.guardedSends)].filter(cmd => !unguarded.has(cmd));
    return scrubSensitiveStrings(c);
}
