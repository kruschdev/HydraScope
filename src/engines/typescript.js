// Keep a single dependency grammar for WASM and fallback. The toolkit only
// reports a subset of TS export forms, and can recover bogus imports on syntax
// errors. Literal payloads must never be interpreted as executable tokens.
const identifier = /^[A-Za-z_$][\w$]*$/;
const viteBuiltins = new Set(['MODE', 'BASE_URL', 'PROD', 'DEV', 'SSR']);
const declarations = new Set(['class', 'function', 'interface', 'type', 'enum', 'namespace', 'module']);
const regexBefore = new Set([
    '=', '(', '[', '{', ',', ';', ':', '?', '??', 'return', 'throw', 'case', '=>',
    '&', '|', '^', '~', '==', '!=', '<<', 'await', 'yield', 'default',
    '+', '-', '*', '%', '<', 'else', 'do', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'of', 'new',
]);
const controlParenKeywords = new Set(['if', 'while', 'for', 'with']);
const JS_HARD_RESERVED = new Set([
    'import', 'export', 'const', 'let', 'var', 'function', 'class', 'return',
    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break',
    'continue', 'try', 'catch', 'finally', 'throw', 'new', 'delete', 'typeof',
    'void', 'in', 'instanceof', 'this', 'super', 'extends', 'implements',
    'debugger', 'with', 'enum',
]);
const EXPR_OBJECT_PREDECESSORS = new Set([
    '=', ':', ',', '(', '[', '?', '??', 'return', 'yield', 'await', 'default', '&', '|',
    '<', '<<', 'as', 'satisfies', 'extends', '+', '-', '*', '/', '%', '^', '~', '!',
    '==', '!=', 'typeof', 'void', 'delete', 'throw', 'in', 'instanceof',
]);
const QUOTE_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'typeof', 'void', 'delete', 'await', 'yield', 'else', 'do',
]);
const ASI_PREV_CONTINUES = new Set([
    '=', ',', '?', '??', ':', '<', '<<', '=>', '+', '-', '*', '/', '%', '&', '|', '^',
    '==', '!=', '~', '.', 'as', 'satisfies', 'extends', 'implements', 'class', 'enum',
    'interface', 'typeof', 'keyof', 'readonly', 'infer', 'unique', 'await', 'yield',
    'new', 'in', 'instanceof', 'void', 'delete', 'throw',
]);
const ASI_NEXT_CONTINUES = new Set([
    '.', '?', '??', ':', '=', ',', '=>', '*', '%', '&', '|', '^', '==', '!=', '<<',
    'as', 'satisfies', 'extends', 'implements', 'in', 'instanceof', '>',
]);
const ASI_EXPR_NEXT_CONTINUES = new Set(['+', '-', '/', '<', '(', '[', 'template-start', 'template-value']);
function continuesAcrossNewline(prevTok, nextTok, inOpenGeneric = false, canContinueExpr = false, prevIsPrefixBang = false, prevPrevTok = '') {
    const prevIsMemberProp = prevPrevTok === '.' && identifier.test(prevTok || '');
    if ((!prevIsMemberProp && ASI_PREV_CONTINUES.has(prevTok)) || ASI_NEXT_CONTINUES.has(nextTok)) return true;
    if (prevTok === '!' && prevIsPrefixBang) return true;
    if (!prevIsMemberProp && prevTok === 'async' && (nextTok === '(' || nextTok === 'function' || nextTok === '<' || nextTok === '<<')) return true;
    if ((inOpenGeneric || canContinueExpr) && ASI_EXPR_NEXT_CONTINUES.has(nextTok)) return true;
    return inOpenGeneric && !prevIsMemberProp && (prevTok === 'const' || prevTok === 'out');
}
const closing = new Map([['(', ')'], ['{', '}'], ['[', ']']]);

function skipCommentOrString(src, i) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < src.length && !/[\r\n\u2028\u2029]/.test(src[i])) i++;
        return i;
    }
    if (c === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        return end < 0 ? src.length : end + 2;
    }
    if (c === '"' || c === "'") {
        i++;
        while (i < src.length && src[i] !== c && src[i] !== '\n' && src[i] !== '\r') {
            if (src[i] === '\\') i += (src[i + 1] === '\r' && src[i + 2] === '\n') ? 3 : 2;
            else i++;
        }
        return src[i] === c ? i + 1 : i;
    }
    return -1;
}

function scanQuotedLiteral(src, i, limit, allowEscape) {
    const ch = src[i++];
    while (i < limit && src[i] !== ch) {
        if (allowEscape && src[i] === '\\') i += (src[i + 1] === '\r' && src[i + 2] === '\n') ? 3 : 2;
        else i++;
    }
    return i < limit && src[i] === ch ? i + 1 : i;
}

function skipWsAndComments(src, i, limit = src.length) {
    while (i < limit) {
        const ch = src[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '/' && src[i + 1] === '/') {
            i += 2;
            while (i < limit && !/[\r\n\u2028\u2029]/.test(src[i])) i++;
            continue;
        }
        if (ch === '/' && src[i + 1] === '*') {
            const end = src.indexOf('*/', i + 2);
            if (end < 0 || end + 2 > limit) return limit;
            i = end + 2;
            continue;
        }
        break;
    }
    return i;
}

function findLastCloseTag(src, tag, lastCloseCache = null) {
    if (lastCloseCache) {
        if (!lastCloseCache._indexed) {
            lastCloseCache._indexed = true;
            let pos = src.indexOf('</');
            while (pos >= 0) {
                let j = pos + 2;
                while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
                const after = src[j];
                if (after === '>' || after === '/' || /\s/.test(after || '')) {
                    lastCloseCache.set(src.slice(pos + 2, j), pos);
                }
                pos = src.indexOf('</', pos + 2);
            }
        }
        return lastCloseCache.get(tag) ?? -1;
    }
    const needle = '</' + tag;
    let idx = src.lastIndexOf(needle);
    while (idx >= 0) {
        const after = src[idx + needle.length];
        if (after === '>' || after === '/' || /\s/.test(after || '')) {
            return idx;
        }
        idx = idx === 0 ? -1 : src.lastIndexOf(needle, idx - 1);
    }
    return -1;
}

function isValidJsxTag(src, tag, afterIdx) {
    return tag === '' ? src[skipWsAndComments(src, afterIdx)] === '>' : /^[A-Za-z_$]/.test(tag);
}

const RET_PREV_CONTINUES = new Set(['|', '&', '?', ':', 'extends', '=>', '.', '<', ',', '(']);
const RET_NEXT_CONTINUES = new Set(['|', '&', '?', ':', '.', '<', '=']);

function findTsGenericBoundaryStart(src, tagName, afterIdx, tagEndCache = null) {
    let tsGenericCache = tagEndCache?.tsGenericCache;
    if (tagEndCache && !tsGenericCache) {
        tsGenericCache = new Map();
        tagEndCache.tsGenericCache = tsGenericCache;
    }
    if (tsGenericCache?.has(afterIdx)) {
        return { decided: true, value: tsGenericCache.get(afterIdx) };
    }
    const cacheRes = (val) => {
        if (tsGenericCache) tsGenericCache.set(afterIdx, val);
        return { decided: true, value: val };
    };
    if (tagName === '') {
        const k = skipWsAndComments(src, afterIdx);
        return cacheRes(src[k] !== '>');
    }
    const maxHeader = Math.min(src.length, afterIdx + 2048);
    let k = afterIdx;
    let angleDepth = 1;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let prevSlash = false;
    while (k < maxHeader && angleDepth > 0) {
        k = skipWsAndComments(src, k, maxHeader);
        if (k >= maxHeader) break;
        const ch = src[k];
        if (ch === '"' || ch === "'") {
            k = Math.min(maxHeader, skipCommentOrString(src, k));
            prevSlash = false;
            continue;
        }
        if (ch === '`') {
            const end = findClosedTemplate(src, k, maxHeader, tagEndCache);
            if (end < 0) return cacheRes(false);
            k = end;
            prevSlash = false;
            continue;
        }
        if (ch === '{') { braceDepth++; prevSlash = false; k++; continue; }
        if (ch === '}') { if (braceDepth === 0) return cacheRes(false); braceDepth--; prevSlash = false; k++; continue; }
        if (ch === '(') { parenDepth++; prevSlash = false; k++; continue; }
        if (ch === ')') { if (parenDepth === 0) return cacheRes(false); parenDepth--; prevSlash = false; k++; continue; }
        if (ch === '[') { bracketDepth++; prevSlash = false; k++; continue; }
        if (ch === ']') { if (bracketDepth === 0) return cacheRes(false); bracketDepth--; prevSlash = false; k++; continue; }
        if (ch === ';') {
            if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return cacheRes(false);
            prevSlash = false;
            k++;
            continue;
        }
        if (ch === '<') {
            angleDepth++;
            if (angleDepth > 64) return cacheRes(false);
            prevSlash = false;
            k++;
            continue;
        }
        if (ch === '>') {
            if (src[k - 1] === '=') { prevSlash = false; k++; continue; }
            if (angleDepth === 1 && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && prevSlash) return cacheRes(false);
            if (angleDepth > 1 || (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0)) {
                angleDepth--;
            }
            prevSlash = false;
            k++;
            continue;
        }
        prevSlash = angleDepth === 1 && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && ch === '/';
        k++;
    }
    if (angleDepth !== 0 || braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) return cacheRes(false);
    const m = skipWsAndComments(src, k);
    if (src[m] !== '(') return cacheRes(false);
    const limit = Math.min(src.length, m + 4096);
    let i = m + 1;
    let pDepth = 1;
    while (i < limit && pDepth > 0) {
        const ch = src[i];
        if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
            i = skipCommentOrString(src, i);
            continue;
        }
        if (ch === '"' || ch === "'") {
            i = Math.min(limit, skipCommentOrString(src, i));
            continue;
        }
        if (ch === '`') {
            const end = findClosedTemplate(src, i, limit, tagEndCache);
            if (end < 0) return cacheRes(false);
            i = end;
            continue;
        }
        if (ch === '(') pDepth++;
        else if (ch === ')') pDepth--;
        i++;
    }
    if (pDepth !== 0) return cacheRes(false);
    i = skipWsAndComments(src, i, limit);
    if (src.startsWith('=>', i)) {
        return { decided: false, fromIdx: i + 2 };
    }
    if (src[i] === ';' || src[i] === '}' || src[i] === ',') {
        return { decided: false, fromIdx: i };
    }
    if (src[i] === ':') {
        let q = i + 1;
        let dParen = 0;
        let dBracket = 0;
        let dBrace = 0;
        let dAngle = 0;
        let hasReturnToken = false;
        let prevRetTok = '';
        while (q < limit) {
            const ch = src[q];
            if (ch === '/' && (src[q + 1] === '/' || src[q + 1] === '*')) {
                q = skipCommentOrString(src, q);
                continue;
            }
            if (ch === '"' || ch === "'") {
                q = Math.min(limit, skipCommentOrString(src, q));
                hasReturnToken = true;
                prevRetTok = 'lit';
                continue;
            }
            if (ch === '`') {
                const end = findClosedTemplate(src, q, limit, tagEndCache);
                if (end < 0) return cacheRes(false);
                q = end;
                hasReturnToken = true;
                prevRetTok = 'lit';
                continue;
            }
            if (dParen === 0 && dBracket === 0 && dBrace === 0 && dAngle === 0) {
                if (ch === '=' && src[q + 1] === '>') {
                    return { decided: false, fromIdx: q + 2 };
                }
                if (ch === '<' && src[q + 1] === '/') return cacheRes(false);
                if (ch === ';' || ch === ',' || ch === '}' || ch === ')') {
                    return { decided: false, fromIdx: q };
                }
                if (ch === '\n' || ch === '\r') {
                    const nx = skipWsAndComments(src, q + 1, limit);
                    if (src[nx] === '<' && src[nx + 1] === '/') return cacheRes(false);
                    if (hasReturnToken && !RET_PREV_CONTINUES.has(prevRetTok) && !RET_NEXT_CONTINUES.has(src[nx] || '')) {
                        return { decided: false, fromIdx: nx };
                    }
                    q = nx;
                    continue;
                }
            }
            if (/\s/.test(ch)) { q++; continue; }
            if (ch === '(') dParen++;
            else if (ch === ')' && dParen > 0) dParen--;
            else if (ch === '[') dBracket++;
            else if (ch === ']' && dBracket > 0) dBracket--;
            else if (ch === '{') dBrace++;
            else if (ch === '}' && dBrace > 0) dBrace--;
            else if (ch === '<') dAngle++;
            else if (ch === '>' && src[q - 1] !== '=' && dAngle > 0) dAngle--;
            else if (/[\w$]/.test(ch)) {
                const ws = q;
                while (q < limit && /[\w$]/.test(src[q])) q++;
                hasReturnToken = true;
                prevRetTok = src.slice(ws, q);
                continue;
            } else {
                hasReturnToken = true;
                prevRetTok = ch;
            }
            q++;
        }
    }
    return cacheRes(false);
}

// Unified iterative heap-stack engine for JSX opening-tag scanning and TS generic-arrow
// boundary lookahead so neither can recurse indirectly on the JS call stack.
function runJsxAndGenericScanner(src, initialMode, initialStart, initialMeta = null, cache = null) {
    if (initialMode === 'tag' && cache?.has(initialStart)) return cache.get(initialStart);
    let unclosedAt = cache?.unclosedAt;
    let unclosedExprZeroCtrl = cache?.unclosedExprZeroCtrl;
    let unclosedExprAnyParen = cache?.unclosedExprAnyParen;
    let closedExprZeroCtrl = cache?.closedExprZeroCtrl;
    let closedExprAnyParen = cache?.closedExprAnyParen;
    let braceEnd = cache?.braceEnd;
    let lastCloseCache = cache?.lastCloseCache;
    let tsGenericCache = cache?.tsGenericCache;
    if (cache) {
        if (!unclosedAt) {
            unclosedAt = new Set();
            cache.unclosedAt = unclosedAt;
        }
        if (!unclosedExprZeroCtrl) {
            unclosedExprZeroCtrl = new Set();
            cache.unclosedExprZeroCtrl = unclosedExprZeroCtrl;
        }
        if (!unclosedExprAnyParen) {
            unclosedExprAnyParen = new Set();
            cache.unclosedExprAnyParen = unclosedExprAnyParen;
        }
        if (!closedExprZeroCtrl) {
            closedExprZeroCtrl = new Map();
            cache.closedExprZeroCtrl = closedExprZeroCtrl;
        }
        if (!closedExprAnyParen) {
            closedExprAnyParen = new Map();
            cache.closedExprAnyParen = closedExprAnyParen;
        }
        if (!braceEnd) {
            braceEnd = new Map();
            cache.braceEnd = braceEnd;
        }
        if (!lastCloseCache) {
            lastCloseCache = new Map();
            cache.lastCloseCache = lastCloseCache;
        }
        if (!tsGenericCache) {
            tsGenericCache = new Map();
            cache.tsGenericCache = tsGenericCache;
        }
        if (cache.noCommentEndFrom === undefined) {
            cache.noCommentEndFrom = Infinity;
        }
        if (cache.noGtFrom === undefined) {
            cache.noGtFrom = Infinity;
        }
    }
    const callStack = [];
    let frameKind = initialMode;
    let curStart = initialStart;
    let exprStack = [];
    let parenStack = [];
    let inTemplate = false;
    let templatePos = -1;
    let i = initialStart;
    let angleDepth = 0;
    let prevSlash = false;
    let seenAttr = false;
    let exprCanStartRegex = true;
    let exprPendingNewline = false;
    let exprPrevPrevWord = '';
    let exprPrevWord = '';
    let bState = initialMode === 'boundary'
        ? {
            tagName: initialMeta.tagName,
            i: initialStart,
            limit: Math.min(src.length, initialStart + 4096),
            braceDepth: 0,
            tagDepth: 0,
            tsGenericAfterIdx: initialMeta.tsGenericAfterIdx,
        }
        : null;
    const exprStateId = (top) => {
        if (top.kind === 'jsx-text') return 58;
        const base = top.kind === 'interp' ? 29 : 0;
        if (inTemplate) return base + 28;
        let wClass = 0;
        if (exprPrevWord === 'new') wClass = 1;
        else if (exprPrevWord === 'for') wClass = 2;
        else if (exprPrevWord === 'if' || exprPrevWord === 'while' || exprPrevWord === 'with') wClass = 3;
        else if (exprPrevWord === 'await' && exprPrevPrevWord === 'for') wClass = 4;
        else if (exprPrevWord === 'await') wClass = 5;
        else if (['=', ':', ',', '(', '[', '?', '??', 'return', 'yield', 'default', '&', '|'].includes(exprPrevWord)) wClass = 6;
        return base + wClass * 4 + (exprCanStartRegex ? 2 : 0) + (exprPendingNewline ? 1 : 0);
    };
    const checkOrRecordExprState = (pos) => {
        if (!cache || !exprStack.length) return '';
        const top = exprStack.at(-1);
        const key = pos * 64 + exprStateId(top);
        if (unclosedExprAnyParen.has(key) || (top.ctrlParenCount === 0 && unclosedExprZeroCtrl.has(key))) {
            return 'unclosed';
        }
        const nextIdx = closedExprAnyParen.get(key) ?? (top.ctrlParenCount === 0 ? closedExprZeroCtrl.get(key) : undefined);
        if (nextIdx !== undefined) {
            const closed = exprStack.pop();
            parenStack.length = Math.min(parenStack.length, closed.parenDepth ?? 0);
            if (closed.kind === 'interp') {
                inTemplate = true;
                templatePos = -1;
                setExprWord('}', false);
            } else if (closed.kind === 'jsx-text') {
                setExprWord(')', false);
            } else {
                if (braceEnd) braceEnd.set(closed.pos, nextIdx - 1);
                setExprWord('}', !closed.exprObject);
            }
            i = nextIdx;
            return 'jumped';
        }
        (top.seenAny ??= []).push({ key, parenLen: parenStack.length });
        if (top.ctrlParenCount === 0) (top.seenZero ??= []).push(key);
        return '';
    };
    const commitClosedFrameStates = (closed, nextIdx) => {
        if (!cache) return;
        if (closed.seenZero) {
            for (const k of closed.seenZero) closedExprZeroCtrl.set(k, nextIdx);
        }
        if (closed.seenAny) {
            for (const e of closed.seenAny) closedExprAnyParen.set(e.key, nextIdx);
        }
    };
    const commitFrameStates = (frames) => {
        for (const f of frames) {
            unclosedAt.add(f.pos);
            if (f.seenZero) {
                for (const k of f.seenZero) unclosedExprZeroCtrl.add(k);
            }
            if (f.seenAny) {
                for (const e of f.seenAny) unclosedExprAnyParen.add(e.key);
            }
        }
    };
    const setExprWord = (w, nextRegex = regexBefore.has(w)) => {
        exprPrevPrevWord = exprPrevWord;
        exprPrevWord = w;
        exprCanStartRegex = nextRegex;
        exprPendingNewline = false;
    };
    const pushTagCaller = (meta) => {
        callStack.push({
            frameKind: 'tag',
            curStart, exprStack, parenStack, inTemplate, templatePos,
            angleDepth, prevSlash, seenAttr, exprCanStartRegex, exprPendingNewline,
            exprPrevPrevWord, exprPrevWord, ...meta,
        });
    };
    const resetTagState = (nestedStart) => {
        frameKind = 'tag';
        curStart = nestedStart;
        i = nestedStart;
        exprStack = [];
        parenStack = [];
        inTemplate = false;
        templatePos = -1;
        angleDepth = 0;
        prevSlash = false;
        seenAttr = false;
        exprCanStartRegex = true;
        exprPendingNewline = false;
        exprPrevPrevWord = '';
        exprPrevWord = '';
    };
    const pushFrame = (nestedStart, meta) => {
        pushTagCaller(meta);
        resetTagState(nestedStart);
    };
    const pushBoundaryFromTag = (fromIdx, bMeta, tagCallerMeta) => {
        pushTagCaller(tagCallerMeta);
        frameKind = 'boundary';
        bState = {
            tagName: bMeta.tagName,
            i: fromIdx,
            limit: Math.min(src.length, fromIdx + 4096),
            braceDepth: 0,
            tagDepth: 0,
            tsGenericAfterIdx: bMeta.tsGenericAfterIdx,
        };
    };
    const pushTagFromBoundary = (openIdx, backTo) => {
        callStack.push({ frameKind: 'boundary', bState, backTo });
        resetTagState(openIdx);
    };
    const restoreTagCaller = (caller) => {
        frameKind = 'tag';
        curStart = caller.curStart;
        exprStack = caller.exprStack;
        parenStack = caller.parenStack;
        inTemplate = caller.inTemplate;
        templatePos = caller.templatePos;
        angleDepth = caller.angleDepth;
        prevSlash = caller.prevSlash;
        seenAttr = caller.seenAttr;
        exprCanStartRegex = caller.exprCanStartRegex;
        exprPendingNewline = caller.exprPendingNewline;
        exprPrevPrevWord = caller.exprPrevPrevWord;
        exprPrevWord = caller.exprPrevWord;
    };
    const probeNestedJsxInExpr = (j, nestedTag, hasCloseAfter, validTag, backTo) => {
        if (cache && cache.lastGtPos === undefined) {
            cache.lastGtPos = src.lastIndexOf('>');
        }
        const hasGtAfter = cache ? j <= cache.lastGtPos : src.indexOf('>', j) >= 0;
        if (!hasGtAfter) {
            setExprWord('<');
            i = backTo + 1;
            return { done: false };
        }
        if (unclosedAt?.has(j)) {
            return finishUnclosed();
        }
        if (cache?.has(j)) {
            const nestedEnd = cache.get(j);
            const hasPair = Boolean(nestedEnd && !nestedEnd.selfClosing && hasCloseAfter && validTag);
            const selfClose = Boolean(nestedEnd && nestedEnd.selfClosing && /^[A-Za-z_$]/.test(nestedTag));
            if (hasPair || selfClose) {
                i = nestedEnd.end;
                if (selfClose) setExprWord(')', false);
                else exprStack.push({ kind: 'jsx-text', pos: j, ctrlParenCount: 0 });
            } else {
                setExprWord('<');
                i = backTo + 1;
            }
            return { done: false };
        }
        if (j < src.length && /[\s/<>]/.test(src[j])) {
            pushFrame(j, { fromMode: 'inExpr', nestedStart: j, nestedTag, hasCloseAfter, validTag, backTo });
            return { done: false };
        }
        setExprWord('<');
        i = backTo + 1;
        return { done: false };
    };
    const finishBoundary = (unmatchedClose) => {
        const isGeneric = !unmatchedClose;
        if (tsGenericCache && bState.tsGenericAfterIdx !== undefined) {
            tsGenericCache.set(bState.tsGenericAfterIdx, isGeneric);
        }
        if (!callStack.length) return { done: true, val: isGeneric };
        const caller = callStack.pop();
        restoreTagCaller(caller);
        if (isGeneric) {
            setExprWord('<');
            i = caller.backTo + 1;
            return { done: false };
        }
        return probeNestedJsxInExpr(caller.nestedStart, caller.nestedTag, caller.hasCloseAfter, caller.validTag, caller.backTo);
    };
    // Returns { done: true, val } when root frame exits, or { done: false } to continue caller.
    const finishFrame = (val, wasUnclosed = false) => {
        if (wasUnclosed && unclosedAt) {
            unclosedAt.add(curStart);
            commitFrameStates(exprStack);
            if (inTemplate && templatePos >= 0) unclosedAt.add(templatePos);
        }
        if (cache) cache.set(curStart, val);
        if (wasUnclosed) {
            while (callStack.length && callStack.at(-1).frameKind === 'tag') {
                const caller = callStack.pop();
                if (unclosedAt) {
                    unclosedAt.add(caller.curStart);
                    commitFrameStates(caller.exprStack);
                    if (caller.inTemplate && caller.templatePos >= 0) unclosedAt.add(caller.templatePos);
                }
                if (cache) cache.set(caller.curStart, null);
            }
            if (!callStack.length) return { done: true, val: null };
            // Stop unwinding at a speculative generic-boundary frame so it cannot poison outer valid JSX.
            const bCaller = callStack.pop();
            frameKind = 'boundary';
            bState = bCaller.bState;
            bState.i = bCaller.backTo + 1;
            return { done: false };
        }
        if (!callStack.length) return { done: true, val };
        const caller = callStack.pop();
        if (caller.frameKind === 'boundary') {
            frameKind = 'boundary';
            bState = caller.bState;
            if (val && !val.selfClosing) bState.tagDepth++;
            bState.i = val ? val.end : caller.backTo + 1;
            return { done: false };
        }
        restoreTagCaller(caller);
        if (caller.fromMode === 'inJsxText') {
            if (val) {
                i = val.end;
                if (val.selfClosing) setExprWord(')', false);
                else exprStack.push({ kind: 'jsx-text', pos: caller.nestedStart, ctrlParenCount: 0 });
            } else {
                i = caller.backTo + 1;
            }
        } else {
            const hasPair = Boolean(val && !val.selfClosing && caller.hasCloseAfter && caller.validTag);
            const selfClose = Boolean(val && val.selfClosing && /^[A-Za-z_$]/.test(caller.nestedTag));
            if (hasPair || selfClose) {
                i = val.end;
                if (selfClose) setExprWord(')', false);
                else exprStack.push({ kind: 'jsx-text', pos: caller.nestedStart, ctrlParenCount: 0 });
            } else {
                setExprWord('<');
                i = caller.backTo + 1;
            }
        }
        return { done: false };
    };
    const finish = (val) => finishFrame(val, false);
    const finishUnclosed = () => finishFrame(null, true);

    if (initialMode === 'tag' && (curStart >= src.length || !/[\s/<>]/.test(src[curStart]))) {
        if (cache) cache.set(curStart, null);
        return null;
    }

    while (true) {
        if (frameKind === 'boundary') {
            if (!bState.tagName || bState.i >= bState.limit) {
                const r = finishBoundary(false);
                if (r.done) return r.val;
                continue;
            }
            const bi = bState.i;
            const bch = src[bi];
            if (bch === '/' && (src[bi + 1] === '/' || src[bi + 1] === '*')) {
                bState.i = skipCommentOrString(src, bi);
                continue;
            }
            if (bch === '"' || bch === "'") {
                const end = findClosedSameLineQuote(src, bi, bState.limit);
                bState.i = end >= 0 ? end : bi + 1;
                continue;
            }
            if (bch === '`') {
                const end = findClosedTemplate(src, bi, src.length, cache);
                bState.i = end >= 0 ? end : bi + 1;
                continue;
            }
            if (bch === '{') { bState.braceDepth++; bState.i++; continue; }
            if (bch === '}') {
                if (bState.braceDepth === 0) {
                    const r = finishBoundary(false);
                    if (r.done) return r.val;
                    continue;
                }
                bState.braceDepth--;
                bState.i++;
                continue;
            }
            if (bState.braceDepth === 0 && bch === '<') {
                const tagName = bState.tagName;
                if (src[bi + 1] === '/' && src.startsWith(tagName, bi + 2)) {
                    const after = src[bi + 2 + tagName.length];
                    if (after === '>' || after === '/' || /\s/.test(after || '')) {
                        if (bState.tagDepth === 0) {
                            const r = finishBoundary(true);
                            if (r.done) return r.val;
                            continue;
                        }
                        bState.tagDepth--;
                        bState.i = bi + 2 + tagName.length;
                        continue;
                    }
                } else if (src.startsWith(tagName, bi + 1)) {
                    const after = src[bi + 1 + tagName.length];
                    if (after === '>' || after === '/' || after === '<' || /\s/.test(after || '')) {
                        const openIdx = bi + 1 + tagName.length;
                        if (cache?.has(openIdx)) {
                            const end = cache.get(openIdx);
                            if (end && !end.selfClosing) bState.tagDepth++;
                            bState.i = end ? end.end : bi + 1;
                            continue;
                        }
                        if (openIdx < src.length && /[\s/<>]/.test(src[openIdx])) {
                            pushTagFromBoundary(openIdx, bi);
                            continue;
                        }
                    }
                }
            }
            bState.i++;
            continue;
        }
        if (i >= src.length) {
            const r = finishUnclosed();
            if (r.done) return r.val;
            continue;
        }
        const ch = src[i];
        if (inTemplate) {
            if (ch === '\\') { i += (src[i + 1] === '\r' && src[i + 2] === '\n') ? 3 : 2; continue; }
            if (ch === '$' && src[i + 1] === '{') {
                exprStack.push({ kind: 'interp', pos: i + 1, parenDepth: parenStack.length, ctrlParenCount: 0 });
                inTemplate = false;
                templatePos = -1;
                setExprWord('{', true);
                i += 2;
                continue;
            }
            if (ch === '`') {
                inTemplate = false;
                templatePos = -1;
                setExprWord('template-end', false);
                i++;
                const st = checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                }
                continue;
            }
            i++;
            continue;
        }
        const inExpr = exprStack.length > 0;
        const inJsxText = inExpr && exprStack.at(-1).kind === 'jsx-text';
        if (inJsxText) {
            if (ch === '{') {
                if (unclosedAt?.has(i)) {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                    continue;
                }
                if (braceEnd?.has(i)) {
                    i = braceEnd.get(i) + 1;
                    continue;
                }
                exprStack.push({ kind: 'brace', pos: i, parenDepth: parenStack.length, ctrlParenCount: 0, exprObject: false });
                setExprWord('{', true);
                i++;
                continue;
            }
            if (ch === '<') {
                const st = checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                    continue;
                }
                if (st === 'jumped') continue;
                if (src[i + 1] === '/') {
                    let j = i + 2;
                    while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
                    let hitCommentEof = false;
                    while (j < src.length) {
                        if (/\s/.test(src[j])) { j++; continue; }
                        if (src[j] === '/' && (src[j + 1] === '/' || src[j + 1] === '*')) {
                            if (src[j + 1] === '*') {
                                if (j + 2 >= (cache?.noCommentEndFrom ?? Infinity)) { hitCommentEof = true; break; }
                                const end = src.indexOf('*/', j + 2);
                                if (end < 0) {
                                    if (cache) cache.noCommentEndFrom = Math.min(cache.noCommentEndFrom, j + 2);
                                    hitCommentEof = true;
                                    break;
                                }
                                j = end + 2;
                            } else {
                                j = skipCommentOrString(src, j);
                            }
                            continue;
                        }
                        break;
                    }
                    if (hitCommentEof) {
                        const r = finishUnclosed();
                        if (r.done) return r.val;
                        continue;
                    }
                    if (src[j] === '>') {
                        const closed = exprStack.pop();
                        commitClosedFrameStates(closed, j + 1);
                        setExprWord(')', false);
                        i = j + 1;
                        continue;
                    }
                } else {
                    let j = i + 1;
                    while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
                    const nestedTag = src.slice(i + 1, j);
                    if (isValidJsxTag(src, nestedTag, j)) {
                        if (unclosedAt?.has(j)) {
                            const r = finishUnclosed();
                            if (r.done) return r.val;
                            continue;
                        }
                        if (cache?.has(j)) {
                            const nestedEnd = cache.get(j);
                            if (nestedEnd) {
                                i = nestedEnd.end;
                                if (nestedEnd.selfClosing) setExprWord(')', false);
                                else exprStack.push({ kind: 'jsx-text', pos: j, ctrlParenCount: 0 });
                                continue;
                            }
                        } else if (j < src.length && /[\s/<>]/.test(src[j])) {
                            pushFrame(j, { fromMode: 'inJsxText', nestedStart: j, backTo: i });
                            continue;
                        }
                    }
                }
            }
            i++;
            continue;
        }
        if (ch === '/' && src[i + 1] === '/') {
            i += 2;
            while (i < src.length && !/[\r\n\u2028\u2029]/.test(src[i])) i++;
            continue;
        }
        if (ch === '/' && src[i + 1] === '*') {
            if (i + 2 >= (cache?.noCommentEndFrom ?? Infinity)) {
                const r = finishUnclosed();
                if (r.done) return r.val;
                continue;
            }
            const end = src.indexOf('*/', i + 2);
            if (end < 0) {
                if (cache) cache.noCommentEndFrom = Math.min(cache.noCommentEndFrom, i + 2);
                const r = finishUnclosed();
                if (r.done) return r.val;
                continue;
            }
            if (inExpr && /[\r\n\u2028\u2029]/.test(src.slice(i + 2, end))) exprPendingNewline = true;
            i = end + 2;
            continue;
        }
        if (inExpr) {
            if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
                exprPendingNewline = true;
                i++;
                const st = checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                }
                continue;
            }
            if (/\s/.test(ch)) {
                i++;
                continue;
            }
            if (ch === '`') {
                const st = unclosedAt?.has(i) ? 'unclosed' : checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                    continue;
                }
                if (st === 'jumped') continue;
                inTemplate = true;
                templatePos = i;
                setExprWord('template-start', false);
                i++;
                continue;
            }
            if (ch === '/' && exprCanStartRegex) {
                i++;
                let inClass = false;
                while (i < src.length) {
                    const rc = src[i++];
                    if (rc === '\\') { if (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++; }
                    else if (rc === '[') inClass = true;
                    else if (rc === ']') inClass = false;
                    else if ((rc === '/' && !inClass) || rc === '\n' || rc === '\r') break;
                }
                setExprWord('regex', false);
                const st = checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                }
                continue;
            }
            if (ch === '"' || ch === "'") {
                i = skipCommentOrString(src, i);
                setExprWord('literal', false);
                const st = checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                }
                continue;
            }
            if (ch === '<' && exprCanStartRegex && exprPrevWord !== 'new' && src[i + 1] !== '<' && src[i + 1] !== '/') {
                const st = checkOrRecordExprState(i);
                if (st === 'unclosed') {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                    continue;
                }
                if (st === 'jumped') continue;
                let j = i + 1;
                while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
                const nestedTag = src.slice(i + 1, j);
                const validTag = isValidJsxTag(src, nestedTag, j);
                const hasCloseAfter = validTag && findLastCloseTag(src, nestedTag, lastCloseCache) > j;
                if (validTag && src[j] !== ',') {
                    if (hasCloseAfter) {
                        const gen = findTsGenericBoundaryStart(src, nestedTag, j, cache);
                        if (!gen.decided) {
                            pushBoundaryFromTag(gen.fromIdx, { tagName: nestedTag, tsGenericAfterIdx: j }, { fromMode: 'afterTsGeneric', nestedStart: j, nestedTag, hasCloseAfter, validTag, backTo: i });
                            continue;
                        }
                        if (gen.value) {
                            setExprWord('<');
                            i += 1;
                            continue;
                        }
                    }
                    const r = probeNestedJsxInExpr(j, nestedTag, hasCloseAfter, validTag, i);
                    if (r.done) return r.val;
                    continue;
                }
            }
            if (ch === '(') {
                const isCtrl = controlParenKeywords.has(exprPrevWord) || (exprPrevWord === 'await' && exprPrevPrevWord === 'for');
                if (isCtrl && exprStack.length) exprStack.at(-1).ctrlParenCount++;
                parenStack.push(isCtrl);
                setExprWord('(', true);
                i++;
                continue;
            }
            if (ch === ')') {
                const top = exprStack.at(-1);
                const minParen = top?.parenDepth ?? 0;
                if (parenStack.length > minParen) {
                    const isCtrl = parenStack.pop();
                    if (isCtrl && top) top.ctrlParenCount--;
                    if (top?.seenAny) {
                        while (top.seenAny.length && top.seenAny.at(-1).parenLen > parenStack.length) {
                            top.seenAny.pop();
                        }
                    }
                    setExprWord(')', Boolean(isCtrl));
                } else {
                    if (top?.seenAny) top.seenAny.length = 0;
                    setExprWord(')', false);
                }
                i++;
                continue;
            }
            if (ch === '{') {
                if (unclosedAt?.has(i)) {
                    const r = finishUnclosed();
                    if (r.done) return r.val;
                    continue;
                }
                const isObj = EXPR_OBJECT_PREDECESSORS.has(exprPrevWord);
                if (braceEnd?.has(i)) {
                    i = braceEnd.get(i) + 1;
                    setExprWord('}', !isObj);
                    continue;
                }
                exprStack.push({ kind: 'brace', pos: i, parenDepth: parenStack.length, ctrlParenCount: 0, exprObject: isObj });
                setExprWord('{', true);
                i++;
                continue;
            }
            if (ch === '}') {
                const top = exprStack.pop();
                commitClosedFrameStates(top, i + 1);
                parenStack.length = Math.min(parenStack.length, top.parenDepth ?? 0);
                if (top.kind === 'interp') {
                    inTemplate = true;
                    setExprWord('}', false);
                } else {
                    if (braceEnd) braceEnd.set(top.pos, i);
                    setExprWord('}', !top.exprObject);
                }
                i++;
                continue;
            }
            if (/[\w$]/.test(ch)) {
                const ws = i;
                while (i < src.length && /[\w$]/.test(src[i])) i++;
                setExprWord(src.slice(ws, i));
                continue;
            }
            if (ch === '?' && src[i + 1] === '?') {
                setExprWord('??', true);
                i += 2;
                continue;
            }
            if (ch === '=' && (src[i + 1] === '>' || src[i + 1] === '=')) {
                setExprWord(ch + src[i + 1], true);
                i += 2;
                continue;
            }
            if ((ch === '+' || ch === '-') && src[i + 1] === ch) {
                setExprWord(ch + ch, false);
                i += 2;
                continue;
            }
            if (ch === '<' && src[i + 1] === '<') {
                setExprWord('<<', true);
                i += 2;
                continue;
            }
            if (ch === '!') {
                if (src[i + 1] === '=') {
                    setExprWord('!=', true);
                    i += 2;
                } else {
                    const prefixBang = Boolean(exprCanStartRegex || exprPendingNewline);
                    setExprWord('!', prefixBang);
                    i++;
                }
                continue;
            }
            setExprWord(ch);
            i++;
            continue;
        }
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (ch === '"' || ch === "'") {
            // In JSX attribute strings (`!inExpr && angleDepth === 0`), `\` is literal (no escape).
            // Inside TS generic args (`angleDepth > 0`), stop at line terminators.
            i = angleDepth > 0 ? skipCommentOrString(src, i) : scanQuotedLiteral(src, i, src.length, false);
            prevSlash = false;
            if (angleDepth === 0) seenAttr = true;
            continue;
        }
        if (ch === '`') {
            if (angleDepth > 0) {
                const end = findClosedTemplate(src, i, src.length, cache);
                if (end < 0) {
                    const r = finish(null);
                    if (r.done) return r.val;
                    continue;
                }
                i = end;
                prevSlash = false;
                continue;
            }
            const r = finish(null);
            if (r.done) return r.val;
            continue;
        }
        if (ch === '{') {
            if (unclosedAt?.has(i)) {
                const r = finishUnclosed();
                if (r.done) return r.val;
                continue;
            }
            if (braceEnd?.has(i)) {
                i = braceEnd.get(i) + 1;
                prevSlash = false;
                seenAttr = true;
                continue;
            }
            exprStack.push({ kind: 'brace', pos: i, parenDepth: parenStack.length, ctrlParenCount: 0, exprObject: false });
            setExprWord('{', true);
            prevSlash = false;
            seenAttr = true;
            i++;
            continue;
        }
        if (ch === ';' || ch === '}') {
            const r = finish(null);
            if (r.done) return r.val;
            continue;
        }
        if (ch === '<') {
            if (seenAttr && angleDepth === 0) {
                const r = finish(null);
                if (r.done) return r.val;
                continue;
            }
            angleDepth++;
            if (angleDepth > 64) {
                const r = finish(null);
                if (r.done) return r.val;
                continue;
            }
            prevSlash = false;
            i++;
            continue;
        }
        if (ch === '>') {
            if (src[i - 1] === '=') {
                prevSlash = false;
                i++;
                continue;
            }
            if (angleDepth > 0) {
                angleDepth--;
                if (angleDepth === 0) seenAttr = true;
                prevSlash = false;
                i++;
                continue;
            }
            const r = finish({ end: i + 1, selfClosing: prevSlash });
            if (r.done) return r.val;
            continue;
        }
        if (ch === '/' && angleDepth === 0) {
            prevSlash = true;
            i++;
            continue;
        }
        prevSlash = false;
        seenAttr = true;
        i++;
    }
}

function findClosedSameLineQuote(src, i, limit) {
    if (src[i] === "'" && i > 0 && /[\w$]/.test(src[i - 1])) {
        let ws = i - 1;
        while (ws > 0 && /[\w$]/.test(src[ws - 1])) ws--;
        if (!QUOTE_PREFIX_KEYWORDS.has(src.slice(ws, i))) return -1;
    }
    const q = src[i++];
    while (i < limit && src[i] !== '\n' && src[i] !== '\r') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) return i + 1;
        i++;
    }
    return -1;
}

function findClosedTemplate(src, start, limit, cache = null) {
    let tplCache = cache?.templateEnd;
    if (cache && !tplCache) {
        tplCache = new Map();
        cache.templateEnd = tplCache;
    }
    if (tplCache?.has(start)) {
        const cached = tplCache.get(start);
        return cached >= 0 && cached <= limit ? cached : -1;
    }
    const makeBrace = (pos, exprObject = false) => ({
        kind: 'brace',
        pos,
        exprObject,
        canStartRegex: true,
        pendingNewline: false,
        prevWord: '{',
        prevPrevWord: '',
        parenStack: [],
    });
    const setBraceWord = (frame, w, nextRegex = regexBefore.has(w)) => {
        frame.prevPrevWord = frame.prevWord;
        frame.prevWord = w;
        frame.canStartRegex = nextRegex;
        frame.pendingNewline = false;
    };
    const stack = [{ kind: 'template', pos: start }];
    let i = start + 1;
    while (i < src.length && stack.length) {
        const top = stack.at(-1);
        const ch = src[i];
        if (top.kind === 'template') {
            if (ch === '\\') { i += (src[i + 1] === '\r' && src[i + 2] === '\n') ? 3 : 2; continue; }
            if (ch === '$' && src[i + 1] === '{') { stack.push(makeBrace(i + 1, false)); i += 2; continue; }
            if (ch === '`') {
                stack.pop();
                i++;
                if (tplCache) tplCache.set(top.pos, i);
                if (!stack.length) return i <= limit ? i : -1;
                const parent = stack.at(-1);
                if (parent?.kind === 'brace') setBraceWord(parent, 'template-end', false);
                continue;
            }
            i++;
            continue;
        }
        if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
            top.pendingNewline = true;
            i++;
            continue;
        }
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
            if (src[i + 1] === '*' && /[\r\n\u2028\u2029]/.test(src.slice(i + 2, Math.max(i + 2, src.indexOf('*/', i + 2))))) {
                top.pendingNewline = true;
            }
            i = skipCommentOrString(src, i);
            continue;
        }
        if (ch === '/' && top.canStartRegex) {
            i++;
            let inClass = false;
            while (i < src.length) {
                const rc = src[i++];
                if (rc === '\\') { if (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++; }
                else if (rc === '[') inClass = true;
                else if (rc === ']') inClass = false;
                else if ((rc === '/' && !inClass) || rc === '\n' || rc === '\r') break;
            }
            setBraceWord(top, 'regex', false);
            continue;
        }
        if (ch === '"' || ch === "'") {
            i = skipCommentOrString(src, i);
            setBraceWord(top, 'literal', false);
            continue;
        }
        if (ch === '`') {
            if (tplCache?.has(i)) {
                const cached = tplCache.get(i);
                if (cached < 0) {
                    for (const f of stack) if (f.kind === 'template') tplCache.set(f.pos, -1);
                    return -1;
                }
                i = cached;
                setBraceWord(top, 'template-end', false);
                continue;
            }
            stack.push({ kind: 'template', pos: i });
            i++;
            continue;
        }
        if (ch === '(') {
            const isCtrl = controlParenKeywords.has(top.prevWord) || (top.prevWord === 'await' && top.prevPrevWord === 'for');
            top.parenStack.push(isCtrl);
            setBraceWord(top, '(', true);
            i++;
            continue;
        }
        if (ch === ')') {
            const isCtrl = top.parenStack.length ? top.parenStack.pop() : false;
            setBraceWord(top, ')', Boolean(isCtrl));
            i++;
            continue;
        }
        if (ch === '{') {
            const isObj = EXPR_OBJECT_PREDECESSORS.has(top.prevWord);
            stack.push(makeBrace(i, isObj));
            i++;
            continue;
        }
        if (ch === '}') {
            const closed = stack.pop();
            i++;
            const parent = stack.at(-1);
            if (parent?.kind === 'brace') setBraceWord(parent, '}', !closed.exprObject);
            continue;
        }
        if (/[\w$]/.test(ch)) {
            const ws = i;
            while (i < src.length && /[\w$]/.test(src[i])) i++;
            setBraceWord(top, src.slice(ws, i));
            continue;
        }
        if (ch === '?' && src[i + 1] === '?') { setBraceWord(top, '??', true); i += 2; continue; }
        if (ch === '=' && (src[i + 1] === '>' || src[i + 1] === '=')) { setBraceWord(top, ch + src[i + 1], true); i += 2; continue; }
        if ((ch === '+' || ch === '-') && src[i + 1] === ch) { setBraceWord(top, ch + ch, false); i += 2; continue; }
        if (ch === '<' && src[i + 1] === '<') { setBraceWord(top, '<<', true); i += 2; continue; }
        if (ch === '!') {
            if (src[i + 1] === '=') { setBraceWord(top, '!=', true); i += 2; }
            else { setBraceWord(top, '!', Boolean(top.canStartRegex || top.pendingNewline)); i++; }
            continue;
        }
        setBraceWord(top, ch);
        i++;
    }
    if (tplCache) {
        for (const f of stack) if (f.kind === 'template') tplCache.set(f.pos, -1);
    }
    return -1;
}

function scanJsxOpeningTagEnd(src, initialStart, cache = null) {
    return runJsxAndGenericScanner(src, 'tag', initialStart, null, cache);
}

function looksLikeTsGenericTag(src, tagName, afterIdx, tagEndCache = null) {
    const gen = findTsGenericBoundaryStart(src, tagName, afterIdx, tagEndCache);
    if (gen.decided) return gen.value;
    return runJsxAndGenericScanner(src, 'boundary', gen.fromIdx, { tagName, tsGenericAfterIdx: afterIdx }, tagEndCache);
}

// Index closing JSX tags while tracking comments, strings, regex literals,
// template `${...}` interpolations, pendingNewline, and JSX text/tag states so
// apostrophes, URLs, backticks, and multiline JSX attributes never corrupt jsxEnds.
function indexJsxCloseTags(src, tagEndCache = new Map()) {
    const jsxEnds = new Map();
    const lastCloseCache = (tagEndCache.lastCloseCache ??= new Map());
    const lastCloseAfter = (tag) => findLastCloseTag(src, tag, lastCloseCache);
    const stack = [];
    const angleRegexStack = [];
    const angleStackDepths = [];
    const angleHasExtends = [];
    const pushAngle = (allowRegex) => {
        angleRegexStack.push(Boolean(allowRegex));
        angleStackDepths.push(stack.length);
        angleHasExtends.push(false);
    };
    const popAngle = () => {
        angleStackDepths.pop();
        angleHasExtends.pop();
        return angleRegexStack.pop();
    };
    const trimAngles = (len) => {
        angleRegexStack.length = len;
        angleStackDepths.length = len;
        angleHasExtends.length = len;
    };
    let i = 0;
    let template = false;
    let pendingNewline = false;
    let canStartRegex = true;
    let prevPrevWord = '';
    let prevWord = '';
    let jsx = '';
    let jsxGenericDepth = 0;
    let jsxPrevSlash = false;
    let closeTag = '';
    let closeStart = -1;
    let atStmtStart = true;
    let inCaseClause = false;
    let caseStackDepth = 0;
    let caseAngleDepth = 0;
    let caseTernaryDepth = 0;
    let labelCandidate = false;
    let afterBlockColon = false;
    let pendingTypeHeader = '';
    let inClassHeritage = false;
    let heritageOuterCount = 0;
    let prevIsPrefixBang = false;
    let curIsPrefixBang = false;
    let prevWasJumpKw = false;
    let asiRegexAfterNewline = false;
    const clearTypeHeader = () => {
        pendingTypeHeader = '';
        inClassHeritage = false;
        heritageOuterCount = 0;
    };
    const restoreTypeHeader = (open) => {
        pendingTypeHeader = open?.savedTypeHeader || '';
        inClassHeritage = Boolean(open?.savedInClassHeritage);
        heritageOuterCount = open?.savedHeritageOuterCount || 0;
    };
    const setWord = (w, nextRegex = regexBefore.has(w), isOptionalChain = false) => {
        const top = stack.at(-1);
        const curExprObj = Boolean(top && top.kind === '{' && top.exprObject);
        const curTypeBody = Boolean(top && top.isTypeBody);
        const inBlockOrTopScope = !curExprObj && !curTypeBody && (!top || top.kind === '{');
        const effectiveStmtStart = atStmtStart || (pendingNewline && inBlockOrTopScope && !continuesAcrossNewline(prevWord, w, angleRegexStack.length > 0, Boolean(pendingTypeHeader), prevIsPrefixBang, prevPrevWord));
        const isJumpKw = prevWord !== '.' && (w === 'break' || w === 'continue' || w === 'debugger');
        const nextAsiRegex = Boolean(
            (!pendingNewline && prevWasJumpKw && identifier.test(w)) ||
            (w === 'literal' && (prevWord === 'import' || prevWord === 'from') && prevPrevWord !== '.')
        );
        if (isJumpKw) nextRegex = true;
        if (w === 'extends' && prevWord !== '.' && angleStackDepths.length > 0 && angleStackDepths.at(-1) === stack.length) {
            angleHasExtends[angleHasExtends.length - 1] = true;
        }
        if ((w === '?' && !isOptionalChain) || w === ':') {
            while (angleStackDepths.length > 0 && angleStackDepths.at(-1) === stack.length && !angleHasExtends.at(-1)) {
                popAngle();
            }
        }
        const atCaseDepth = inCaseClause && stack.length === caseStackDepth && angleRegexStack.length === caseAngleDepth;
        if (w === '??' || w === '==' || w === '!=' || (prevWord === '&' && w === '&') || (prevWord === '|' && w === '|')) {
            while (angleStackDepths.length > 0 && angleStackDepths.at(-1) === stack.length) {
                popAngle();
            }
        }
        if (w === ':') {
            if (atCaseDepth && caseTernaryDepth > 0) {
                caseTernaryDepth--;
                afterBlockColon = false;
            } else if ((atCaseDepth && caseTernaryDepth === 0) || labelCandidate) {
                afterBlockColon = true;
                if (atCaseDepth) inCaseClause = false;
            } else {
                afterBlockColon = false;
            }
            if (angleRegexStack.length === 0) {
                pendingTypeHeader = '';
                inClassHeritage = false;
                if (afterBlockColon) heritageOuterCount = 0;
            }
            labelCandidate = false;
            atStmtStart = afterBlockColon;
        } else {
            if (w === 'case' || (w === 'default' && inBlockOrTopScope && prevWord !== 'export' && prevWord !== '.')) {
                inCaseClause = true;
                caseStackDepth = stack.length;
                caseAngleDepth = angleRegexStack.length;
                caseTernaryDepth = 0;
                afterBlockColon = false;
                labelCandidate = false;
                atStmtStart = false;
            } else if (w === '?' && atCaseDepth && !isOptionalChain) {
                caseTernaryDepth++;
                afterBlockColon = false;
                labelCandidate = false;
                atStmtStart = false;
            } else if (w === ';') {
                trimAngles(0);
                inCaseClause = false;
                caseTernaryDepth = 0;
                afterBlockColon = false;
                labelCandidate = false;
                clearTypeHeader();
                atStmtStart = true;
            } else if (w === '{') {
                afterBlockColon = false;
                labelCandidate = false;
            } else if (w === '}') {
                if (stack.length < caseStackDepth) {
                    inCaseClause = false;
                    caseTernaryDepth = 0;
                }
                afterBlockColon = false;
                labelCandidate = false;
            } else if ((w === 'else' || w === 'do') && prevWord !== '.') {
                clearTypeHeader();
                afterBlockColon = false;
                labelCandidate = false;
                atStmtStart = true;
            } else {
                if (effectiveStmtStart) clearTypeHeader();
                if (angleRegexStack.length === 0) {
                    if (w === '=' || w === '=>' || (w === '(' && (prevWord === 'class' || prevWord === 'enum'))) {
                        clearTypeHeader();
                    } else if (w === 'function') {
                        if (prevWord !== '.' && inClassHeritage) {
                            heritageOuterCount++;
                            pendingTypeHeader = '';
                            inClassHeritage = false;
                        } else {
                            clearTypeHeader();
                        }
                    } else if (w === 'extends' && pendingTypeHeader === 'class') {
                        inClassHeritage = true;
                    } else if (w === 'implements') {
                        inClassHeritage = false;
                    }
                }
                if (pendingTypeHeader === 'contextual' && angleRegexStack.length === 0 &&
                    !identifier.test(w) && w !== '.' && w !== ',' && w !== 'extends' && w !== '<' && w !== '>' && w !== 'literal') {
                    clearTypeHeader();
                }
                if (w === 'class' || w === 'enum') {
                    if (prevWord !== '.' && (!(curExprObj || curTypeBody) || prevWord === ':' || prevWord === '=')) {
                        if (angleRegexStack.length === 0 && w === 'class' && inClassHeritage) {
                            heritageOuterCount++;
                        }
                        pendingTypeHeader = 'class';
                        inClassHeritage = false;
                    }
                } else if (w === 'interface' && prevWord !== '.') {
                    if (effectiveStmtStart || prevWord === 'export' || prevWord === 'declare' || prevWord === 'abstract') {
                        pendingTypeHeader = 'contextual';
                        inClassHeritage = false;
                    }
                }
                labelCandidate = inBlockOrTopScope && effectiveStmtStart && identifier.test(w) && !JS_HARD_RESERVED.has(w);
                afterBlockColon = false;
                atStmtStart = false;
            }
        }
        prevIsPrefixBang = curIsPrefixBang;
        curIsPrefixBang = false;
        prevWasJumpKw = prevWord !== '.' && (w === 'break' || w === 'continue');
        asiRegexAfterNewline = nextAsiRegex;
        prevPrevWord = prevWord;
        prevWord = w;
        canStartRegex = nextRegex;
        pendingNewline = false;
    };
    while (i < src.length) {
        const c = src[i];
        if (template) {
            if (c === '\\') { i += 2; continue; }
            if (c === '$' && src[i + 1] === '{') {
                i += 2;
                template = false;
                stack.push({ kind: 'interp', exprObject: false, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
                clearTypeHeader();
                setWord('{', true);
                continue;
            }
            if (c === '`') {
                i++;
                template = false;
                setWord('template-end', false);
                continue;
            }
            i++;
            continue;
        }
        if (c === '<' && (jsx === 'text' || (!jsx && canStartRegex && prevWord !== 'new'))) {
            if (jsx === 'text' && src[i + 1] === '/') {
                closeStart = i;
                i += 2;
                let j = i;
                while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
                closeTag = src.slice(i, j);
                i = j;
                jsx = 'close';
                jsxGenericDepth = 0;
                jsxPrevSlash = false;
                continue;
            }
            if (jsx === 'tag') {
                jsxGenericDepth++;
                jsxPrevSlash = false;
                i++;
                continue;
            }
            if (!jsx && src[i + 1] === '<') {
                i += 2;
                setWord('<<', true);
                continue;
            }
            let j = i + 1;
            while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
            const tagName = src.slice(i + 1, j);
            const validTag = isValidJsxTag(src, tagName, j);
            const hasCloseAfter = jsx !== 'text' && validTag && lastCloseAfter(tagName) > j;
            const tsGeneric = hasCloseAfter && looksLikeTsGenericTag(src, tagName, j, tagEndCache);
            const tagEnd = validTag && !tsGeneric && src[j] !== ',' ? scanJsxOpeningTagEnd(src, j, tagEndCache) : null;
            const hasPair = Boolean(tagEnd && !tagEnd.selfClosing && hasCloseAfter);
            const selfClose = Boolean(tagEnd && tagEnd.selfClosing && jsx !== 'text' && /^[A-Za-z_$]/.test(tagName));
            const inTextTag = Boolean(jsx === 'text' && tagEnd && validTag);
            if (inTextTag || hasPair || selfClose) {
                stack.push({ kind: 'jsx', resume: jsx, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
                clearTypeHeader();
                jsx = 'tag';
                jsxGenericDepth = 0;
                jsxPrevSlash = false;
                i = j;
                pendingNewline = false;
                continue;
            }
        }
        if (jsx) {
            if (jsx !== 'text') {
                if (c === '/' && src[i + 1] === '/') {
                    i = skipCommentOrString(src, i);
                    continue;
                }
                if (c === '/' && src[i + 1] === '*') {
                    const end = src.indexOf('*/', i + 2);
                    if (end < 0) break;
                    i = end + 2;
                    continue;
                }
                if (/\s/.test(c)) {
                    i++;
                    continue;
                }
            }
            if (jsx === 'tag' && c === '<') {
                jsxGenericDepth++;
                jsxPrevSlash = false;
                i++;
            } else if (c === '{') {
                stack.push({ kind: 'jsx-expr', resume: jsx, jsxGenericDepth, exprObject: false, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
                clearTypeHeader();
                jsx = '';
                jsxGenericDepth = 0;
                jsxPrevSlash = false;
                setWord('{', true);
                i++;
            } else if (jsx !== 'text' && (c === '"' || c === "'")) {
                i = jsxGenericDepth > 0 ? skipCommentOrString(src, i) : scanQuotedLiteral(src, i, src.length, false);
                jsxPrevSlash = false;
            } else if (jsx === 'tag' && jsxGenericDepth > 0 && c === '`') {
                const end = findClosedTemplate(src, i, src.length, tagEndCache);
                i = end >= 0 ? end : i + 1;
                jsxPrevSlash = false;
            } else if (jsx !== 'text' && c === '>') {
                if (jsx === 'tag' && src[i - 1] === '=') {
                    jsxPrevSlash = false;
                    i++;
                    continue;
                }
                if (jsx === 'tag' && jsxGenericDepth > 0) {
                    jsxGenericDepth--;
                    jsxPrevSlash = false;
                    i++;
                    continue;
                }
                if (jsx === 'close' || jsxPrevSlash) {
                    if (jsx === 'close' && closeStart >= 0) {
                        jsxEnds.set(closeTag, closeStart);
                        closeStart = -1;
                        closeTag = '';
                    }
                    const open = stack.length && stack.at(-1).kind === 'jsx' ? stack.pop() : null;
                    jsx = open?.resume || '';
                    jsxGenericDepth = 0;
                    jsxPrevSlash = false;
                    setWord(')', false);
                    restoreTypeHeader(open);
                } else {
                    jsx = 'text';
                    jsxPrevSlash = false;
                }
                i++;
            } else if (jsx === 'tag' && jsxGenericDepth === 0 && c === '/') {
                jsxPrevSlash = true;
                i++;
            } else {
                jsxPrevSlash = false;
                i++;
            }
            continue;
        }
        if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') {
            pendingNewline = true;
            i++;
            continue;
        }
        if (/\s/.test(c)) {
            i++;
            continue;
        }
        if (c === '/' && src[i + 1] === '/') {
            i = skipCommentOrString(src, i);
            continue;
        }
        if (c === '/' && src[i + 1] === '*') {
            const end = src.indexOf('*/', i + 2);
            if (end < 0) break;
            if (/[\r\n\u2028\u2029]/.test(src.slice(i + 2, end))) pendingNewline = true;
            i = end + 2;
            continue;
        }
        if (c === '"' || c === "'") {
            i = skipCommentOrString(src, i);
            setWord('literal', false);
            continue;
        }
        if (c === '`') {
            i++;
            template = true;
            setWord('template-start', false);
            continue;
        }
        if (c === '/' && (canStartRegex || (pendingNewline && asiRegexAfterNewline))) {
            i++;
            let inClass = false;
            while (i < src.length) {
                const ch = src[i++];
                if (ch === '\\') { if (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++; }
                else if (ch === '[') inClass = true;
                else if (ch === ']') inClass = false;
                else if ((ch === '/' && !inClass) || ch === '\n' || ch === '\r') break;
            }
            setWord('regex', false);
            continue;
        }
        if (c === '<' && src[i + 1] === '/' && canStartRegex) {
            let j = i + 2;
            while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
            const tag = src.slice(i + 2, j);
            let k = j;
            while (k < src.length) {
                if (/\s/.test(src[k])) { k++; continue; }
                if (src[k] === '/' && (src[k + 1] === '/' || src[k + 1] === '*')) {
                    k = skipCommentOrString(src, k);
                    continue;
                }
                break;
            }
            if (src[k] === '>') {
                jsxEnds.set(tag, i);
                i = k + 1;
                setWord(')', false);
                continue;
            }
        }
        if (/[\w$]/.test(c)) {
            const start = i;
            while (i < src.length && /[\w$]/.test(src[i])) i++;
            setWord(src.slice(start, i));
            continue;
        }
        if (c === '?' && src[i + 1] === '?') {
            setWord('??', true);
            i += 2;
            continue;
        }
        if (c === '?') {
            setWord('?', true, src[i + 1] === '.' && !/\d/.test(src[i + 2] || ''));
            i++;
            continue;
        }
        if (c === '=' && (src[i + 1] === '>' || src[i + 1] === '=')) {
            setWord(c + src[i + 1], true);
            i += 2;
            continue;
        }
        if ((c === '+' || c === '-') && src[i + 1] === c) {
            setWord(c + c, false);
            i += 2;
            continue;
        }
        if (c === '<' && src[i + 1] === '<') {
            if (angleRegexStack.length > 0) {
                pushAngle(false);
                pushAngle(false);
            }
            setWord('<<', true);
            i += 2;
            continue;
        }
        if (c === '<' && src[i + 1] === '=') {
            setWord('<', true);
            setWord('=', true);
            i += 2;
            continue;
        }
        if (c === '<') {
            pushAngle(canStartRegex || (pendingNewline && !identifier.test(prevWord) && prevWord !== ')' && prevWord !== ']'));
            setWord('<', true);
            i++;
            continue;
        }
        if (c === '>' && src[i + 1] === '=') {
            if (angleRegexStack.length > 0) popAngle();
            setWord('>', true);
            setWord('=', true);
            i += 2;
            continue;
        }
        if (c === '>') {
            const allowRegex = angleRegexStack.length > 0 ? popAngle() : true;
            setWord('>', Boolean(allowRegex));
            i++;
            continue;
        }
        if (c === '!') {
            if (src[i + 1] === '=') {
                setWord('!=', true);
                i += 2;
            } else {
                const prefixBang = canStartRegex || pendingNewline;
                curIsPrefixBang = prefixBang;
                setWord('!', prefixBang);
                i++;
            }
            continue;
        }
        if (c === '(') {
            const isCtrl = controlParenKeywords.has(prevWord) || (prevWord === 'await' && prevPrevWord === 'for');
            if (angleRegexStack.length === 0 && (prevWord === 'class' || prevWord === 'enum')) clearTypeHeader();
            stack.push({ kind: '(', controlParen: isCtrl, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
            clearTypeHeader();
            setWord('(', true);
            i++;
            continue;
        }
        if (c === '[') {
            stack.push({ kind: '[', angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
            clearTypeHeader();
            setWord('[', true);
            i++;
            continue;
        }
        if (c === '{') {
            const isTypeBody = angleRegexStack.length === 0 && Boolean(pendingTypeHeader) && prevWord !== 'extends';
            const exprObject = !afterBlockColon && !isTypeBody && EXPR_OBJECT_PREDECESSORS.has(prevWord);
            let nextSavedTypeHeader = pendingTypeHeader;
            let nextSavedInHeritage = inClassHeritage;
            let nextSavedHeritageCount = heritageOuterCount;
            if (angleRegexStack.length === 0) {
                if (heritageOuterCount > 0 && !exprObject) {
                    nextSavedTypeHeader = 'class';
                    nextSavedInHeritage = false;
                    nextSavedHeritageCount = heritageOuterCount - 1;
                } else if (!exprObject) {
                    nextSavedTypeHeader = '';
                    nextSavedInHeritage = false;
                    nextSavedHeritageCount = 0;
                }
            }
            stack.push({ kind: '{', exprObject, isTypeBody, angleDepth: angleRegexStack.length, savedTypeHeader: nextSavedTypeHeader, savedInClassHeritage: nextSavedInHeritage, savedHeritageOuterCount: nextSavedHeritageCount });
            clearTypeHeader();
            setWord('{', true);
            atStmtStart = !exprObject && !isTypeBody;
            i++;
            continue;
        }
        if ((c === ')' || c === ']') && stack.length && stack.at(-1).kind === (c === ')' ? '(' : '[')) {
            const open = stack.pop();
            trimAngles(Math.min(angleRegexStack.length, open.angleDepth ?? 0));
            setWord(c, c === ')' ? Boolean(open.controlParen) : false);
            if (c === ')' && open.controlParen) {
                clearTypeHeader();
                atStmtStart = true;
            } else {
                restoreTypeHeader(open);
            }
            i++;
            continue;
        }
        if (c === '}' && stack.length && (stack.at(-1).kind === '{' || stack.at(-1).kind === 'interp' || stack.at(-1).kind === 'jsx-expr')) {
            const open = stack.pop();
            trimAngles(Math.min(angleRegexStack.length, open.angleDepth ?? 0));
            if (open.kind === 'interp') {
                template = true;
                setWord('}', false);
            } else if (open.kind === 'jsx-expr') {
                jsx = open.resume || '';
                jsxGenericDepth = open.jsxGenericDepth || 0;
                jsxPrevSlash = false;
                setWord('}', false);
            } else {
                setWord('}', !open.exprObject);
                atStmtStart = !open.exprObject;
            }
            restoreTypeHeader(open);
            i++;
            continue;
        }
        setWord(c);
        i++;
    }
    return jsxEnds;
}

function tokenize(src, jsxEnabled = true) {
    const words = [];
    const newlineBefore = [];
    const prefixBangAt = new Set();
    const literals = new Map();
    const ends = new Map();
    const stack = [];
    const angleRegexStack = [];
    const angleStackDepths = [];
    const angleHasExtends = [];
    const pushAngle = (allowRegex) => {
        angleRegexStack.push(Boolean(allowRegex));
        angleStackDepths.push(stack.length);
        angleHasExtends.push(false);
    };
    const popAngle = () => {
        angleStackDepths.pop();
        angleHasExtends.pop();
        return angleRegexStack.pop();
    };
    const trimAngles = (len) => {
        angleRegexStack.length = len;
        angleStackDepths.length = len;
        angleHasExtends.length = len;
    };
    const tagEndCache = new Map();
    let i = 0;
    let template = false;
    let templateStart = -1;
    let templateInterpolated = false;
    let templateBuf = '';
    let pendingNewline = false;
    let canStartRegex = true;
    let jsxGenericDepth = 0;
    let jsxPrevSlash = false;
    const jsxEnds = jsxEnabled ? indexJsxCloseTags(src, tagEndCache) : new Map();
    let jsx = '';
    let atStmtStart = true;
    let inCaseClause = false;
    let caseStackDepth = 0;
    let caseAngleDepth = 0;
    let caseTernaryDepth = 0;
    let labelCandidate = false;
    let afterBlockColon = false;
    let pendingTypeHeader = '';
    let inClassHeritage = false;
    let heritageOuterCount = 0;
    let prevWasJumpKw = false;
    let asiRegexAfterNewline = false;
    const clearTypeHeader = () => {
        pendingTypeHeader = '';
        inClassHeritage = false;
        heritageOuterCount = 0;
    };
    const restoreTypeHeader = (open) => {
        pendingTypeHeader = open?.savedTypeHeader || '';
        inClassHeritage = Boolean(open?.savedInClassHeritage);
        heritageOuterCount = open?.savedHeritageOuterCount || 0;
    };

    const pushWord = (tok, nextCanStartRegex = regexBefore.has(tok), isOptionalChain = false) => {
        const prev = words.at(-1);
        const top = stack.at(-1);
        const curExprObj = Boolean(top && words[top.start] === '{' && top.exprObject);
        const curTypeBody = Boolean(top && top.isTypeBody);
        const inBlockOrTopScope = !curExprObj && !curTypeBody && (!top || (words[top.start] === '{' && !top.interpolation && top.resume === undefined));
        const effectiveStmtStart = atStmtStart || (pendingNewline && inBlockOrTopScope && !continuesAcrossNewline(prev, tok, angleRegexStack.length > 0, Boolean(pendingTypeHeader), prefixBangAt.has(words.length - 1), words.at(-2)));
        const isJumpKw = prev !== '.' && (tok === 'break' || tok === 'continue' || tok === 'debugger');
        const nextAsiRegex = Boolean(
            (!pendingNewline && prevWasJumpKw && identifier.test(tok)) ||
            (tok === 'literal-value' && (prev === 'import' || prev === 'from') && words.at(-2) !== '.')
        );
        if (isJumpKw) nextCanStartRegex = true;
        if (tok === 'extends' && prev !== '.' && angleStackDepths.length > 0 && angleStackDepths.at(-1) === stack.length) {
            angleHasExtends[angleHasExtends.length - 1] = true;
        }
        if ((tok === '?' && !isOptionalChain) || tok === ':') {
            while (angleStackDepths.length > 0 && angleStackDepths.at(-1) === stack.length && !angleHasExtends.at(-1)) {
                popAngle();
            }
        }
        const atCaseDepth = inCaseClause && stack.length === caseStackDepth && angleRegexStack.length === caseAngleDepth;
        if (tok === '??' || tok === '==' || tok === '!=' || (prev === '&' && tok === '&') || (prev === '|' && tok === '|')) {
            while (angleStackDepths.length > 0 && angleStackDepths.at(-1) === stack.length) {
                popAngle();
            }
        }
        if (tok === ':') {
            if (atCaseDepth && caseTernaryDepth > 0) {
                caseTernaryDepth--;
                afterBlockColon = false;
            } else if ((atCaseDepth && caseTernaryDepth === 0) || labelCandidate) {
                afterBlockColon = true;
                if (atCaseDepth) inCaseClause = false;
            } else {
                afterBlockColon = false;
            }
            if (angleRegexStack.length === 0) {
                pendingTypeHeader = '';
                inClassHeritage = false;
                if (afterBlockColon) heritageOuterCount = 0;
            }
            labelCandidate = false;
            atStmtStart = afterBlockColon;
        } else if (tok === 'case' || (tok === 'default' && inBlockOrTopScope && prev !== 'export' && prev !== '.')) {
            inCaseClause = true;
            caseStackDepth = stack.length;
            caseAngleDepth = angleRegexStack.length;
            caseTernaryDepth = 0;
            afterBlockColon = false;
            labelCandidate = false;
            atStmtStart = false;
        } else if (tok === '?' && atCaseDepth && !isOptionalChain) {
            caseTernaryDepth++;
            afterBlockColon = false;
            labelCandidate = false;
            atStmtStart = false;
        } else if (tok === ';') {
            trimAngles(0);
            inCaseClause = false;
            caseTernaryDepth = 0;
            afterBlockColon = false;
            labelCandidate = false;
            clearTypeHeader();
            atStmtStart = true;
        } else if (tok === '{') {
            afterBlockColon = false;
            labelCandidate = false;
        } else if (tok === '}') {
            if (stack.length < caseStackDepth) {
                inCaseClause = false;
                caseTernaryDepth = 0;
            }
            afterBlockColon = false;
            labelCandidate = false;
        } else if ((tok === 'else' || tok === 'do') && prev !== '.') {
            clearTypeHeader();
            afterBlockColon = false;
            labelCandidate = false;
            atStmtStart = true;
        } else {
            if (effectiveStmtStart) clearTypeHeader();
            if (angleRegexStack.length === 0) {
                if (tok === '=' || tok === '=>' || (tok === '(' && (prev === 'class' || prev === 'enum'))) {
                    clearTypeHeader();
                } else if (tok === 'function') {
                    if (prev !== '.' && inClassHeritage) {
                        heritageOuterCount++;
                        pendingTypeHeader = '';
                        inClassHeritage = false;
                    } else {
                        clearTypeHeader();
                    }
                } else if (tok === 'extends' && pendingTypeHeader === 'class') {
                    inClassHeritage = true;
                } else if (tok === 'implements') {
                    inClassHeritage = false;
                }
            }
            if (pendingTypeHeader === 'contextual' && angleRegexStack.length === 0 &&
                !identifier.test(tok) && tok !== '.' && tok !== ',' && tok !== 'extends' && tok !== '<' && tok !== '>' && tok !== 'literal-value') {
                clearTypeHeader();
            }
            if (tok === 'class' || tok === 'enum') {
                if (prev !== '.' && (!(curExprObj || curTypeBody) || prev === ':' || prev === '=')) {
                    if (angleRegexStack.length === 0 && tok === 'class' && inClassHeritage) {
                        heritageOuterCount++;
                    }
                    pendingTypeHeader = 'class';
                    inClassHeritage = false;
                }
            } else if (tok === 'interface' && prev !== '.') {
                if (effectiveStmtStart || prev === 'export' || prev === 'declare' || prev === 'abstract') {
                    pendingTypeHeader = 'contextual';
                    inClassHeritage = false;
                }
            }
            labelCandidate = inBlockOrTopScope && effectiveStmtStart && identifier.test(tok) && !JS_HARD_RESERVED.has(tok);
            afterBlockColon = false;
            atStmtStart = false;
        }
        prevWasJumpKw = prev !== '.' && (tok === 'break' || tok === 'continue');
        asiRegexAfterNewline = nextAsiRegex;
        newlineBefore.push(pendingNewline);
        pendingNewline = false;
        words.push(tok);
        canStartRegex = nextCanStartRegex;
    };

    const prevToken = () => words.at(-1);

    while (i < src.length) {
        const c = src[i++];
        if (template) {
            if (c === '\\') {
                if (!templateInterpolated && i < src.length) {
                    const esc = src[i];
                    templateBuf += esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
                }
                i++;
            } else if (c === '$' && src[i] === '{') {
                i++;
                template = false;
                if (!templateInterpolated) {
                    pushWord('template-start', false);
                }
                templateInterpolated = true;
                templateStart = -1;
                templateBuf = '';
                stack.push({ start: words.length, interpolation: true, exprObject: false, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
                clearTypeHeader();
                pushWord('{', true);
            } else if (c === '`') {
                template = false;
                if (!templateInterpolated && templateStart >= 0) {
                    literals.set(words.length, templateBuf);
                    pushWord('template-value', false);
                } else {
                    pushWord('template-end', false);
                }
                templateStart = -1;
                templateInterpolated = false;
                templateBuf = '';
            } else if (!templateInterpolated) {
                templateBuf += c;
            }
            continue;
        }
        if (jsxEnabled && c === '<' && (jsx === 'text' || (!jsx && canStartRegex && prevToken() !== 'new'))) {
            if (jsx === 'text' && src[i] === '/') {
                jsx = 'close';
                jsxGenericDepth = 0;
                jsxPrevSlash = false;
                continue;
            }
            if (jsx === 'tag') {
                jsxGenericDepth++;
                jsxPrevSlash = false;
                continue;
            }
            if (!jsx && src[i] === '<') {
                i++;
                pushWord('<<', true);
                continue;
            }
            let j = i;
            while (j < src.length && /[\w$.:-]/.test(src[j])) j++;
            const tagName = src.slice(i, j);
            const validTag = isValidJsxTag(src, tagName, j);
            const hasCloseAfter = jsx !== 'text' && validTag && jsxEnds.get(tagName) > j;
            const tsGeneric = hasCloseAfter && looksLikeTsGenericTag(src, tagName, j, tagEndCache);
            const tagEnd = validTag && !tsGeneric && src[j] !== ',' ? scanJsxOpeningTagEnd(src, j, tagEndCache) : null;
            const hasPair = Boolean(tagEnd && !tagEnd.selfClosing && hasCloseAfter);
            const selfClose = Boolean(tagEnd && tagEnd.selfClosing && jsx !== 'text' && /^[A-Za-z_$]/.test(tagName));
            const inTextTag = Boolean(jsx === 'text' && tagEnd && validTag);
            if (inTextTag || hasPair || selfClose) {
                stack.push({ start: words.length, resume: jsx, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
                clearTypeHeader();
                pushWord('(', true);
                jsx = 'tag';
                jsxGenericDepth = 0;
                jsxPrevSlash = false;
                continue;
            }
        }
        if (jsx) {
            if (jsx !== 'text') {
                if (c === '/' && src[i] === '/') {
                    while (i < src.length && !/[\r\n\u2028\u2029]/.test(src[i])) i++;
                    continue;
                }
                if (c === '/' && src[i] === '*') {
                    const end = src.indexOf('*/', i + 1);
                    if (end < 0) break;
                    i = end + 2;
                    continue;
                }
                if (/\s/.test(c)) continue;
            }
            if (jsx === 'tag' && c === '<') {
                jsxGenericDepth++;
                jsxPrevSlash = false;
            } else if (c === '{') {
                // Expression containers in tags and children are executable.
                stack.push({ start: words.length, resume: jsx, jsxGenericDepth, exprObject: false, angleDepth: angleRegexStack.length, savedTypeHeader: pendingTypeHeader, savedInClassHeritage: inClassHeritage, savedHeritageOuterCount: heritageOuterCount });
                clearTypeHeader();
                pushWord('{', true);
                jsx = '';
                jsxGenericDepth = 0;
                jsxPrevSlash = false;
            } else if (jsx !== 'text' && (c === '"' || c === "'")) {
                i = jsxGenericDepth > 0 ? skipCommentOrString(src, i - 1) : scanQuotedLiteral(src, i - 1, src.length, false);
                jsxPrevSlash = false;
            } else if (jsx === 'tag' && jsxGenericDepth > 0 && c === '`') {
                const end = findClosedTemplate(src, i - 1, src.length, tagEndCache);
                if (end >= 0) i = end;
                jsxPrevSlash = false;
            } else if (jsx !== 'text' && c === '>') {
                if (jsx === 'tag' && src[i - 2] === '=') {
                    jsxPrevSlash = false;
                    continue;
                }
                if (jsx === 'tag' && jsxGenericDepth > 0) {
                    jsxGenericDepth--;
                    jsxPrevSlash = false;
                    continue;
                }
                if (jsx === 'close' || jsxPrevSlash) {
                    const open = stack.pop();
                    if (open) {
                        ends.set(open.start, words.length);
                        pushWord(')', false);
                        restoreTypeHeader(open);
                        jsx = open.resume || '';
                    } else {
                        jsx = '';
                    }
                    jsxGenericDepth = 0;
                    jsxPrevSlash = false;
                } else {
                    jsx = 'text';
                    jsxPrevSlash = false;
                }
            } else if (jsx === 'tag' && jsxGenericDepth === 0 && c === '/') {
                jsxPrevSlash = true;
            } else {
                jsxPrevSlash = false;
            }
            continue;
        }
        if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') {
            pendingNewline = true;
            continue;
        }
        if (/\s/.test(c)) continue;
        if (c === '/' && src[i] === '/') {
            while (i < src.length && !/[\r\n\u2028\u2029]/.test(src[i])) i++;
            continue;
        }
        if (c === '/' && src[i] === '*') {
            const end = src.indexOf('*/', i + 1);
            if (end < 0) break;
            if (/[\r\n\u2028\u2029]/.test(src.slice(i + 1, end))) pendingNewline = true;
            i = end + 2;
            continue;
        }
        if (c === '`') {
            template = true;
            templateStart = i;
            templateInterpolated = false;
            templateBuf = '';
            continue;
        }
        if (c === '"' || c === "'") {
            const start = i;
            while (i < src.length && src[i] !== c && src[i] !== '\n' && src[i] !== '\r') {
                if (src[i] === '\\') i += (src[i + 1] === '\r' && src[i + 2] === '\n') ? 3 : 2;
                else i++;
            }
            if (src[i] === c) literals.set(words.length, src.slice(start, i++));
            pushWord('literal-value', false);
            continue;
        }
        if (c === '/' && (canStartRegex || (pendingNewline && asiRegexAfterNewline))) {
            let inClass = false;
            while (i < src.length) {
                const ch = src[i++];
                if (ch === '\\') { if (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++; }
                else if (ch === '[') inClass = true;
                else if (ch === ']') inClass = false;
                else if ((ch === '/' && !inClass) || ch === '\n' || ch === '\r') break;
            }
            pushWord('regex-value', false);
            continue;
        }
        if (/[\w$]/.test(c)) {
            const start = i - 1;
            while (i < src.length && /[\w$]/.test(src[i])) i++;
            pushWord(src.slice(start, i));
            continue;
        }
        if (c === '?' && src[i] === '?') {
            i++;
            pushWord('??', true);
            continue;
        }
        if (c === '?') {
            pushWord('?', true, src[i] === '.' && !/\d/.test(src[i + 1] || ''));
            continue;
        }
        if (c === '=' && (src[i] === '>' || src[i] === '=')) {
            pushWord(c + src[i++]);
            continue;
        }
        if ((c === '+' || c === '-') && src[i] === c) {
            pushWord(c + src[i++], false);
            continue;
        }
        if (c === '<' && src[i] === '<') {
            if (angleRegexStack.length > 0) {
                pushAngle(false);
                pushAngle(false);
            }
            pushWord('<<', true);
            i++;
            continue;
        }
        if (c === '<' && src[i] === '=') {
            pushWord('<', true);
            pushWord('=', true);
            i++;
            continue;
        }
        if (c === '<') {
            const prev = prevToken() || '';
            pushAngle(canStartRegex || (pendingNewline && !identifier.test(prev) && prev !== ')' && prev !== ']'));
            pushWord('<', true);
            continue;
        }
        if (c === '>' && src[i] === '=') {
            if (angleRegexStack.length > 0) popAngle();
            pushWord('>', true);
            pushWord('=', true);
            i++;
            continue;
        }
        if (c === '>') {
            const allowRegex = angleRegexStack.length > 0 ? popAngle() : true;
            pushWord('>', Boolean(allowRegex));
            continue;
        }
        if (c === '!') {
            if (src[i] === '=') {
                i++;
                pushWord('!=', true);
            } else {
                // Prefix `!` allows regex (`!/re/.test(s)`); postfix TS non-null assertion `x!` does not.
                const prefixBang = canStartRegex || pendingNewline;
                if (prefixBang) prefixBangAt.add(words.length);
                pushWord('!', prefixBang);
            }
            continue;
        }
        if (closing.has(c)) {
            const entry = { start: words.length, angleDepth: angleRegexStack.length };
            const prev = prevToken();
            let nextSavedTypeHeader = pendingTypeHeader;
            let nextSavedInHeritage = inClassHeritage;
            let nextSavedHeritageCount = heritageOuterCount;
            if (c === '(') {
                if (controlParenKeywords.has(prev) || (prev === 'await' && words.at(-2) === 'for')) {
                    entry.controlParen = true;
                }
                if (angleRegexStack.length === 0 && (prev === 'class' || prev === 'enum')) {
                    clearTypeHeader();
                    nextSavedTypeHeader = '';
                    nextSavedInHeritage = false;
                    nextSavedHeritageCount = 0;
                }
            } else if (c === '{') {
                entry.isTypeBody = angleRegexStack.length === 0 && Boolean(pendingTypeHeader) && prev !== 'extends';
                entry.exprObject = !afterBlockColon && !entry.isTypeBody && EXPR_OBJECT_PREDECESSORS.has(prev);
                if (angleRegexStack.length === 0) {
                    if (heritageOuterCount > 0 && !entry.exprObject) {
                        nextSavedTypeHeader = 'class';
                        nextSavedInHeritage = false;
                        nextSavedHeritageCount = heritageOuterCount - 1;
                    } else if (!entry.exprObject) {
                        nextSavedTypeHeader = '';
                        nextSavedInHeritage = false;
                        nextSavedHeritageCount = 0;
                    }
                }
            }
            entry.savedTypeHeader = nextSavedTypeHeader;
            entry.savedInClassHeritage = nextSavedInHeritage;
            entry.savedHeritageOuterCount = nextSavedHeritageCount;
            clearTypeHeader();
            stack.push(entry);
            pushWord(c, true);
            if (c === '{') atStmtStart = !entry.exprObject && !entry.isTypeBody;
            continue;
        }
        if (stack.length && closing.get(words[stack.at(-1).start]) === c) {
            const open = stack.pop();
            trimAngles(Math.min(angleRegexStack.length, open.angleDepth ?? 0));
            ends.set(open.start, words.length);
            template = !!open.interpolation;
            if (template) {
                templateInterpolated = true;
                templateStart = -1;
                templateBuf = '';
            }
            jsx = open.resume || '';
            jsxGenericDepth = open.jsxGenericDepth || 0;
            jsxPrevSlash = false;
            if (c === ')') {
                pushWord(')', Boolean(open.controlParen));
                if (open.controlParen) {
                    clearTypeHeader();
                    atStmtStart = true;
                } else {
                    restoreTypeHeader(open);
                }
                continue;
            }
            if (c === ']') {
                pushWord(']', false);
                restoreTypeHeader(open);
                continue;
            }
            if (c === '}') {
                pushWord('}', !open.exprObject);
                restoreTypeHeader(open);
                atStmtStart = !open.exprObject;
                continue;
            }
        }
        pushWord(c);
    }
    return { words, newlineBefore, prefixBangAt, literals, ends };
}

// List members are visited once. Skip whole nested expressions using delimiter
// pairs, so neither huge import lists nor pathological nesting require recursion.
function members(words, ends, start, visit, skipGenericFn = null) {
    const end = ends.get(start);
    for (let j = start + 1; j < end;) {
        if (words[j] !== ',') visit(j);
        let sawValueOrType = false;
        while (j < end && words[j] !== ',') {
            const tok = words[j];
            if (tok === '=' || tok === ':') sawValueOrType = true;
            if (skipGenericFn && sawValueOrType && (tok === '<' || tok === '<<')) {
                const skipped = skipGenericFn(j);
                if (skipped > j && skipped < end) {
                    j = skipped + 1;
                    continue;
                }
            }
            j = (ends.get(j) ?? j) + 1;
        }
        j++;
    }
}

const importKindsByResult = new WeakMap();

export function getImportKinds(analysis) {
    return analysis && typeof analysis === 'object' ? (importKindsByResult.get(analysis) || null) : null;
}

export function scanTypeScript(content, _tsData, options = {}) {
    const jsxEnabled = options?.jsxEnabled !== false;
    const { words: w, newlineBefore: nl, prefixBangAt, literals, ends } = tokenize(content, jsxEnabled);
    const imports = new Set();
    const importKinds = new Map();
    const symbols = new Set();
    const env = new Set();
    const symbol = (name, allowReserved = false) => {
        if (name && name !== 'default' && identifier.test(name) && (allowReserved || !JS_HARD_RESERVED.has(name))) {
            symbols.add(name);
        }
    };
    const variable = (name, vite = false) => {
        if (name && /^[A-Z][A-Z0-9_]{1,80}$/.test(name) && !(vite && viteBuiltins.has(name))) env.add(name);
    };
    const literal = (j, kind = 'import') => {
        const value = literals.get(j);
        if (value) {
            imports.add(value);
            let kinds = importKinds.get(value);
            if (!kinds) {
                kinds = new Set();
                importKinds.set(value, kinds);
            }
            kinds.add(kind);
        }
    };
    const firstArgument = j => w[j] === '(' && (w[j + 2] === ')' || w[j + 2] === ',')
        ? literals.get(j + 1) : undefined;

    const visited = new Set();
    function bindings(start) {
        const pending = [start];
        while (pending.length) {
            const open = pending.pop();
            if (visited.has(open)) continue;
            visited.add(open);
            members(w, ends, open, j => {
                if (w[j] === '.' && w[j + 1] === '.' && w[j + 2] === '.') j += 3; // Rest binding.
                if (w[open] === '{') {
                    if (w[j] === '[') {
                        const close = ends.get(j);
                        if (close === undefined || w[close + 1] !== ':') return;
                        j = close + 2;
                    } else if (w[j + 1] === ':') {
                        j += 2;
                    }
                }
                if (w[j] === '[' || w[j] === '{') pending.push(j);
                else symbol(w[j]);
            }, (j) => skipGeneric(j, open));
        }
    }

    const genericScannedByScope = new Map();
    const genericClose = new Map();
    function ensureGenericsScanned(start, scopeKey = -1) {
        const scannedTo = genericScannedByScope.get(scopeKey) ?? -1;
        if (start <= scannedTo) return;
        const openAngles = [];
        let k = start;
        while (k < w.length) {
            const t = w[k];
            if ([';', '}', ']', ')'].includes(t)) break;
            if (k > start && (t === 'export' || (t === 'import' && w[k + 1] !== '(' && w[k + 1] !== '.'))) {
                genericScannedByScope.set(scopeKey, k - 1);
                return;
            }
            if (k > start && nl[k] && !continuesAcrossNewline(w[k - 1], t, openAngles.length > 0, true, prefixBangAt.has(k - 1), w[k - 2])) {
                genericScannedByScope.set(scopeKey, k - 1);
                return;
            }
            if (closing.has(t)) {
                if (!ends.has(k)) break;
                k = ends.get(k) + 1;
                continue;
            }
            if (t === '<' || t === '<<') {
                const prev = w[k - 1] || '';
                const allowDefaultEq = prev === ':' || prev === 'as' || prev === 'satisfies' || regexBefore.has(prev) || prev === 'async';
                openAngles.push({ idx: k, isOuter: true, allowDefaultEq, hasExtends: false, hasQuestion: false });
                if (t === '<<') {
                    const nx = w[k + 1] || '';
                    if (nx === 'const' || nx === 'in' || nx === 'out' || nx === '{' || nx === '[' || nx === '(' ||
                        nx === 'literal-value' || nx === 'template-start' || nx === 'template-value' || nx === '|' || nx === '&' ||
                        /^[\w$]+$/.test(nx) || (nx === '-' && /^\d/.test(w[k + 2] || ''))) {
                        openAngles.push({ idx: k, isOuter: false, allowDefaultEq: true, hasExtends: false, hasQuestion: false, sawEq: false });
                    }
                }
            } else if (t === '>') {
                const open = openAngles.pop();
                if (open) {
                    if (open.isOuter !== false) {
                        genericClose.set(open.idx, k);
                    } else {
                        const afterParen = w[k + 1] === '(' && ends.has(k + 1) ? w[ends.get(k + 1) + 1] : '';
                        if (afterParen !== '=>' && afterParen !== ':' && openAngles.at(-1)?.idx === open.idx) {
                            openAngles.pop();
                            if (open.sawEq) {
                                while (openAngles.length && !openAngles.at(-1).allowDefaultEq) openAngles.pop();
                                if (openAngles.at(-1)?.isOuter === false) openAngles.at(-1).sawEq = true;
                            }
                        }
                    }
                }
            } else if (t === 'extends' && openAngles.length) {
                openAngles.at(-1).hasExtends = true;
            } else if (t === '?') {
                while (openAngles.length && !openAngles.at(-1).hasExtends) openAngles.pop();
                if (openAngles.length) openAngles.at(-1).hasQuestion = true;
            } else if (t === ':') {
                while (openAngles.length && !openAngles.at(-1).hasQuestion) openAngles.pop();
            } else if (t === '=') {
                while (openAngles.length && !openAngles.at(-1).allowDefaultEq) openAngles.pop();
                if (openAngles.at(-1)?.isOuter === false) openAngles.at(-1).sawEq = true;
            } else if ((t === '&' && w[k + 1] === '&') || (t === '|' && w[k + 1] === '|')) {
                openAngles.length = 0;
            }
            k++;
        }
        genericScannedByScope.set(scopeKey, k);
    }

    function skipGeneric(start, scopeKey = -1) {
        ensureGenericsScanned(start, scopeKey);
        return genericClose.get(start) ?? start;
    }

    let maxVarScanned = -1;
    function variables(start) {
        if (start <= maxVarScanned) return;
        let binding = true;
        let inInitializer = false;
        let inType = false;
        let lastGenericClose = -1;
        for (let j = start; j < w.length; j++) {
            maxVarScanned = j;
            const token = w[j];
            if ([';', '}', ']', ')'].includes(token)) break;
            if (j > start && (token === 'export' || (token === 'import' && w[j + 1] !== '(' && w[j + 1] !== '.'))) {
                maxVarScanned = j - 1;
                break;
            }
            const relGtContinues = w[j - 1] === '>' && j - 1 !== lastGenericClose && (inInitializer || inType);
            if (j > start && !binding && nl[j] && !relGtContinues && !continuesAcrossNewline(w[j - 1], token, false, inInitializer || inType, prefixBangAt.has(j - 1), w[j - 2])) {
                maxVarScanned = j - 1;
                break;
            }
            if (binding) {
                if (token === '{' || token === '[') bindings(j);
                else symbol(token);
                binding = false;
                inInitializer = false;
                inType = false;
            } else if (token === '=') {
                inInitializer = true;
                inType = false;
            } else if ((token === ':' && !inInitializer) || token === 'as' || token === 'satisfies') {
                inType = true;
            }
            if (closing.has(token)) {
                if (!ends.has(j)) break;
                j = ends.get(j);
                maxVarScanned = Math.max(maxVarScanned, j);
            } else if (token === '<' || token === '<<') {
                const next = w[j + 1] || '';
                const canStartGeneric = next === '>' || next === 'const' || next === 'in' || next === 'out' ||
                    next === '{' || next === '[' || next === '(' || next === 'literal-value' ||
                    next === 'template-start' || next === 'template-value' || next === '|' || next === '&' ||
                    /^[\w$]+$/.test(next) || (next === '-' && /^\d/.test(w[j + 2] || ''));
                if (inType || (inInitializer && canStartGeneric)) {
                    const skipped = skipGeneric(j);
                    if (skipped > j) {
                        lastGenericClose = skipped;
                        j = skipped;
                        maxVarScanned = Math.max(maxVarScanned, j);
                    }
                }
            } else if (token === ',') {
                binding = true;
                inInitializer = false;
                inType = false;
            }
        }
    }

    for (let i = 0; i < w.length; i++) {
        const word = w[i];
        if (word === 'exports' && (w[i - 1] !== '.' || w[i - 2] === 'module')) {
            if (w[i + 1] === '.' && w[i + 3] === '=') symbol(w[i + 2]);
            if (w[i + 1] === '=' && w[i + 2] === '{' && w[i - 2] === 'module') {
                members(w, ends, i + 2, j => {
                    if (w[j] === '.' && w[j + 1] === '.' && w[j + 2] === '.') return;
                    if (w[j] === '[') return;
                    if (
                        (w[j] === 'async' || w[j] === 'get' || w[j] === 'set') &&
                        (w[j + 1] === '*' || w[j + 1] === '[' || w[j + 1] === 'literal-value' || identifier.test(w[j + 1] || ''))
                    ) {
                        j++;
                    }
                    if (w[j] === '*') j++;
                    if (w[j] === '[') return;
                    symbol(literals.get(j) ?? w[j], literals.has(j));
                }, (j) => skipGeneric(j, i + 2));
            }
        }
        if (w[i - 1] === '.') continue;
        if (word === 'import' || word === 'export') {
            const exporting = word === 'export';
            let j = i + 1;
            if (!exporting) literal(j); // Side effects.
            if (w[j] === 'type' && w[j + 1] !== 'from' && w[j + 1] !== ',' &&
                (!exporting || w[j + 1] === '{' || w[j + 1] === '*')) j++;
            if (!exporting && identifier.test(w[j] || '')) {
                j++; // Default import, possibly followed by named imports.
                if (w[j] === ',') j++;
            }
            if (w[j] === '{') {
                if (exporting) members(w, ends, j, k => {
                    if (w[k] === 'type' && identifier.test(w[k + 1] || '') && w[k + 1] !== 'as') k++;
                    symbol(w[k + 1] === 'as' ? w[k + 2] : w[k], w[k + 1] === 'as');
                });
                j = (ends.get(j) ?? j) + 1;
            } else if (w[j] === '*') {
                j++;
                if (w[j] === 'as') {
                    if (exporting) symbol(w[j + 1]);
                    j += 2;
                }
            } else if (exporting) {
                while (['default', 'declare', 'abstract', 'async'].includes(w[j]) || w[j] === '@') {
                    if (w[j] !== '@') { j++; continue; }
                    j++;
                    if (w[j] === '(') {
                        j = (ends.get(j) ?? j) + 1;
                    } else if (identifier.test(w[j] || '')) {
                        j++;
                        while (w[j] === '.' && identifier.test(w[j + 1] || '')) j += 2;
                        if (w[j] === '<' || w[j] === '<<') {
                            const sk = skipGeneric(j);
                            if (sk > j) j = sk + 1;
                        }
                    }
                    while (w[j] === '(' || w[j] === '.') {
                        if (w[j] === '(') j = (ends.get(j) ?? j) + 1;
                        else if (identifier.test(w[j + 1] || '')) j += 2;
                        else break;
                    }
                }
                if (w[j] === 'const' && w[j + 1] === 'enum') j++;
                if (declarations.has(w[j])) symbol(w[j + (w[j + 1] === '*' ? 2 : 1)]);
                if (['const', 'let', 'var'].includes(w[j])) variables(j + 1);
            }
            if (w[j] === 'from') literal(j + 1);
        }
        let call;
        let callKind = 'import';
        if (word === 'import' || word === 'require') {
            call = i + 1;
            callKind = word === 'require' ? 'require' : 'import';
        }
        if (w[i + 1] === '.' && (
            (word === 'require' && w[i + 2] === 'resolve') ||
            (word === 'vi' && (w[i + 2] === 'mock' || w[i + 2] === 'importActual')) ||
            (word === 'jest' && w[i + 2] === 'mock')
        )) {
            call = i + 3;
            callKind = (word === 'require' || word === 'jest') ? 'require' : 'import';
        }
        if (call && firstArgument(call)) literal(call + 1, callKind);

        const vite = word === 'import' && w[i + 1] === '.' && w[i + 2] === 'meta';
        if (vite || word === 'process' || word === 'Deno') {
            const j = i + (vite ? 3 : 1);
            if (w[j] !== '.' || w[j + 1] !== 'env') continue;
            const advanceEnvPostfix = (startAfter, stopIdx = w.length) => {
                let k = startAfter;
                while (k < stopIdx) {
                    if (nl[k]) break;
                    if (w[k] === '!' && !prefixBangAt.has(k)) {
                        k++;
                        continue;
                    }
                    if ((w[k] === 'as' || w[k] === 'satisfies') && w[k - 1] !== '.') {
                        k++;
                        let angleDepth = 0;
                        let typeToks = 0;
                        while (k < stopIdx) {
                            const tk = w[k];
                            if (angleDepth === 0 && typeToks > 0 && nl[k] &&
                                !continuesAcrossNewline(w[k - 1], tk, false, false, prefixBangAt.has(k - 1), w[k - 2])) {
                                break;
                            }
                            if (tk === '(' || tk === '[' || tk === '{') {
                                const pairEnd = ends.get(k);
                                k = pairEnd !== undefined ? pairEnd + 1 : k + 1;
                                typeToks++;
                                continue;
                            }
                            if (tk === '<') { angleDepth++; k++; typeToks++; continue; }
                            if (tk === '<<') { angleDepth += 2; k++; typeToks++; continue; }
                            if (tk === '>' && angleDepth > 0) { angleDepth--; k++; typeToks++; continue; }
                            if (angleDepth === 0) {
                                if (((tk === 'as' || tk === 'satisfies') && w[k - 1] !== '.') ||
                                    tk === '=' || tk === '==' || tk === '!=' ||
                                    tk === '>' ||
                                    tk === ';' || tk === ',' || tk === '?' || tk === ':' || tk === '+' || tk === '-' ||
                                    tk === '*' || tk === '/' || tk === '%' || tk === '??' || tk === ')' ||
                                    tk === ']' || tk === '}' || (tk === '&' && w[k + 1] === '&') || (tk === '|' && w[k + 1] === '|')) {
                                    break;
                                }
                                if (tk === '!' && typeToks > 0) break;
                            }
                            k++;
                            typeToks++;
                        }
                        if (typeToks === 0) break;
                        continue;
                    }
                    break;
                }
                return k;
            };
            const envTargetBounds = (startIdx, endIdx) => {
                let before = startIdx - 1;
                let after = endIdx + 1;
                while (before >= 0 && after < w.length) {
                    if (w[before] === '(') {
                        const closeIdx = ends.get(before);
                        if (closeIdx !== undefined && closeIdx >= after && advanceEnvPostfix(after, closeIdx) === closeIdx) {
                            before--;
                            after = closeIdx + 1;
                            continue;
                        }
                    }
                    break;
                }
                after = advanceEnvPostfix(after, w.length);
                return { before, after };
            };
            const isOptionalChainAt = (idx) => w[idx] === '?' && w[idx + 1] === '.';
            if (word === 'Deno') {
                if (w[j + 2] === '.' && w[j + 3] === 'get') variable(firstArgument(j + 4));
            } else if (w[j + 2] === '.') {
                const { before, after: afterIdx } = envTargetBounds(i, j + 3);
                const isDirectAssign = w[afterIdx] === '=';
                const isDeleteTarget = w[before] === 'delete' && w[afterIdx] !== '.' && w[afterIdx] !== '[' && !isOptionalChainAt(afterIdx);
                if (!isDirectAssign && !isDeleteTarget) variable(w[j + 3], vite);
            } else if (w[j + 2] === '[' && w[j + 4] === ']') {
                const { before, after: afterIdx } = envTargetBounds(i, j + 4);
                const isDirectAssign = w[afterIdx] === '=';
                const isDeleteTarget = w[before] === 'delete' && w[afterIdx] !== '.' && w[afterIdx] !== '[' && !isOptionalChainAt(afterIdx);
                if (!isDirectAssign && !isDeleteTarget) variable(literals.get(j + 3), vite);
            }
        } else if (word === 'envOr' || word === 'envInt' || word === 'envBool') {
            variable(firstArgument(i + 1));
        }
    }
    const result = { symbols: [...symbols], imports: [...imports], env: [...env] };
    importKindsByResult.set(result, importKinds);
    return result;
}
