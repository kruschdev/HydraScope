import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTsDomAndPayloadContracts as extract } from '../src/engines/html-ts-contracts.js';

const scan = (text, relPath = 'app.ts') => extract([{ text, relPath }]);

test('strings, comments and record IDs neither create nodes nor execute contracts', () => {
    const c = scan(`
        const example = "window.__citrusViewer.fake(); document.getElementById('ghost')!";
        const note = '<div id="ghost" data-vcmd="pretend">';
        const other = \`<aside id="fake">sendViewerCommand("pretend")</aside>\`;
        const item = {};
        item.id = 'ghost';
        /* sendViewerCommand("bad") */
        // document.getElementById('missing')!
        const re = /postMessage('inert')/;
        const id = 'hud';
        const hud = document.createElement('aside');
        hud.id = id;
        hud.dataset.modeName = 'paper';
        hud.innerHTML = rows.map(row => '<button id="open" data-vcmd="live"></button>').join('');
        document.getElementById('ghost')!.focus();
    `);
    assert.deepEqual(c.bindings.map(x => x.name), ['#ghost']);
    assert.deepEqual(c.calls, []);
    assert.deepEqual(c.sends, ['live']);
    assert.deepEqual(c.creates, ['tag-aside', '#hud', 'data-mode-name', 'data-mode-name=paper', '#open', 'data-vcmd', 'data-vcmd=live']);
});

test('typed aliases, nested destructuring and projections read only the container’s top-level keys', () => {
    const c = scan(`
        const DATA: Readonly<Payload> = (window as any).__EXAMPLE_DATA__;
        const { title: label, scene: { node } }: Payload = DATA;
        const copy: Payload = DATA as Payload;
        const meta = copy.meta;
        console.log(meta.internal, DATA?.['sku'], (DATA as any).missing);
        const script = document.querySelector<HTMLScriptElement>('#boot')!;
        const boot: Boot = JSON.parse(script.textContent!);
        const { fromJson } = boot;
        JSON.parse(document.getElementById('other').textContent).more;
    `);
    assert.deepEqual(c.reads.map(x => x.container + '.' + x.key), [
        '__EXAMPLE_DATA__.', '__EXAMPLE_DATA__.title', '__EXAMPLE_DATA__.scene',
        '__EXAMPLE_DATA__.meta', '__EXAMPLE_DATA__.sku', '__EXAMPLE_DATA__.missing',
        'boot.', 'boot.fromJson', 'other.', 'other.more'
    ]);
});

test('only command checks in actual message callbacks constitute handlers', () => {
    const c = scan(`
        switch (cmd) { case 'outside': break; }
        if (command === 'outside') return;
        button.addEventListener('message', () => { if (cmd === 'wrong') return; });
        function install(host: Window) {
            host.addEventListener('message', (event: MessageEvent) => {
                const { command, payload } = event.data;
                switch (command) {
                    case 'setPreset':
                        switch (payload) { case 'roof': break; }
                        break;
                }
                switch (theme) { case 'light': break; }
            });
        }
        window.addEventListener('message', onMessage);
        function onMessage(ev) {
            if (ev.data.cmd === 'show') return;
        }
        window.onmessage = e => { if (e.data.command === 'hide') return; };
    `);
    assert.deepEqual(c.handles, ['setPreset', 'show', 'hide']);
});

test('global methods must be callable, including shorthand and simple spreads', () => {
    const c = scan(`
        function reset() {}
        const api = { reset, camera: () => 1, name: 'viewer', count: 3, hidden: { internal() {} } };
        const extra = { api: { draw() {} } };
        window.__citrusViewer = { ...api, ...extra.api, focus() {}, active: false, disabled: null };
        (window as any).__citrusViewer?.reset();
        window.__citrusViewer.name();
    `);
    assert.deepEqual(c.exposes, ['reset', 'camera', 'draw', 'focus']);
    assert.deepEqual(c.calls, ['reset', 'name']);
});

test('bind sends to their own frame, distinguishing a guarded helper from a required send', () => {
    const c = scan(`
        const frame = document.getElementById('primary');
        frame.contentWindow.postMessage({ nested: { cmd: 'no' }, cmd: 'open' }, '*');
        document.getElementById('secondary').contentWindow.postMessage({command:'focus'}, '*');
        viewerFrame.contentWindow.postMessage({command:'hide'}, '*');
        function postToViewer(payload) {
            if (!frame || !frame.contentWindow) return false;
            frame.contentWindow.postMessage(payload, '*');
        }
        postToViewer({command: 'show'});
        sendViewerCommand('unconditional');
    `);
    assert.deepEqual(c.sends, ['open', 'focus', 'hide', 'show', 'unconditional']);
    assert.deepEqual(c.targetedSends, [
        { cmd: 'open', iframeId: 'primary' }, { cmd: 'focus', iframeId: 'secondary' },
        { cmd: 'hide', iframeId: 'viewerFrame' }, { cmd: 'show', iframeId: 'primary' }
    ]);
    assert.deepEqual(c.guardedSends, ['show']);
});

test('large escaped literals are inert and scanning resumes at real code', () => {
    const text = 'const binary = "data:,' + 'a'.repeat(25 * 1024 * 1024) +
        '\\\" document.getElementById(\'inside\')"; document.getElementById("outside")!.focus();';
    const c = scan(text);
    assert.deepEqual(c.bindings, [{ name: '#outside', relPath: 'app.ts', required: true }]);
});

test('attribute selector operators are preserved and CSS comments in tokens.ts are ignored', () => {
    const c = scan(
        'export const css = `/* [data-ignored="ghost"] { color: blue; } */\n' +
        'body[data-mode="showcase"] .s:not([data-modes~="showcase"]) { display: none; }\n' +
        '[data-lang|="en"] [data-kind^="card-"] [data-end$="-v2"] [data-part*="mid"] {}`;',
        'src/design-system/tokens.ts'
    );
    assert.deepEqual(c.styles, [
        'data-mode=showcase',
        'data-modes~=showcase',
        'data-lang|=en',
        'data-kind^=card-',
        'data-end$=-v2',
        'data-part*=mid'
    ]);
});

test('allowlisted setAttribute wrapper emits only provably accepted literal values', () => {
    const c = scan(`
        function setMode(mode) {
            if (!mode) return;
            document.body.setAttribute('data-mode', mode);
        }
        const initial = new URLSearchParams(location.search).get('mode');
        if (initial && ['showcase', 'presentation', 'technical'].includes(initial)) {
            setMode(initial);
        }
        if (!['denied'].includes(initial)) {
            setMode(initial);
        }
        function setOther(x) {
            document.body.setAttribute('data-other', x);
        }
        if (['ok', dynamicVar].includes(initial)) {
            setOther(initial);
        }
    `);
    assert.ok(c.creates.includes('data-mode=showcase'));
    assert.ok(c.creates.includes('data-mode=presentation'));
    assert.ok(c.creates.includes('data-mode=technical'));
    assert.ok(!c.creates.includes('data-mode=denied'));
    assert.ok(!c.creates.includes('data-other=ok'));
});

test('dynamic DOM creation covers createElement, id, className, setAttribute, dataset, outerHTML and insertAdjacentHTML', () => {
    const c = scan(`
        const box = document.createElement('section');
        box.id = 'panel';
        box.className = 'card  active';
        box.setAttribute('data-state', 'open');
        box.dataset.viewMode = 'split';
        box.outerHTML = \`<div class="\${kind}" id="outer-id" data-role="shell"></div>\`;
        box.insertAdjacentHTML('beforeend', '<span id="adj-id" data-badge="new"></span>');
    `);
    for (const expected of [
        'tag-section', '#panel', '.card', '.active',
        'data-state', 'data-state=open',
        'data-view-mode', 'data-view-mode=split',
        '#outer-id', 'data-role', 'data-role=shell',
        '#adj-id', 'data-badge', 'data-badge=new'
    ]) {
        assert.ok(c.creates.includes(expected), 'missing ' + expected);
    }
});

test('P1-2: attrSetters support TS annotations, arrow functions, identifier arrays, nested-body isolation, and negated conditions', () => {
    const c = scan(`
        const MODES = ['alpha', 'beta'] as const;
        function setTyped(mode: string): void {
            document.body.addEventListener('click', () => {
                document.body.setAttribute('data-leaked-arrow', mode);
            });
            function inner(other: string) {
                document.body.setAttribute('data-leaked-fn', mode);
            }
            document.body.setAttribute('data-typed', mode);
        }
        const setBlock = (view: string): void => {
            const nested = () => document.body.setAttribute('data-leaked-expr', view);
            document.body.setAttribute('data-block', view);
        };
        const setExpr = (tab: string) => document.body.setAttribute('data-tab', tab);

        const raw = new URLSearchParams(location.search).get('m');
        if (MODES.includes(raw)) {
            setTyped(raw);
            setBlock(raw);
            setExpr(raw);
        }
        if (!(MODES.includes(raw))) {
            setTyped('never-paren-not');
        }
        if (!(['excl-a'].includes(raw))) {
            setTyped(raw);
        }
        if (['excl-b'].includes(raw) === false) {
            setTyped(raw);
        }
        if (['excl-c'].includes(raw) !== true) {
            setTyped(raw);
        }
        if (['excl-d'].includes(raw) == false) {
            setTyped(raw);
        }
        if (['excl-e'].includes(raw) != true) {
            setTyped(raw);
        }
        if (false === ['excl-f'].includes(raw)) {
            setTyped(raw);
        }
        if (true !== ['excl-g'].includes(raw)) {
            setTyped(raw);
        }
    `);
    for (const expected of [
        'data-typed=alpha', 'data-typed=beta',
        'data-block=alpha', 'data-block=beta',
        'data-tab=alpha', 'data-tab=beta'
    ]) {
        assert.ok(c.creates.includes(expected), 'missing ' + expected);
    }
    for (const forbidden of [
        'data-leaked-arrow=alpha', 'data-leaked-fn=alpha', 'data-leaked-expr=alpha',
        'data-typed=excl-a', 'data-typed=excl-b', 'data-typed=excl-c',
        'data-typed=excl-d', 'data-typed=excl-e', 'data-typed=excl-f', 'data-typed=excl-g'
    ]) {
        assert.ok(!c.creates.includes(forbidden), 'unexpected ' + forbidden);
    }
});

test('P1-3: create preserves empty data-* values and >256-char values up to 4096 chars', () => {
    const longVal = 'abc-' + 'x'.repeat(400) + '-end';
    const hugeVal = 'z'.repeat(4100);
    const c = scan(`
        const el = document.createElement('div');
        el.setAttribute('data-empty', '');
        el.dataset.flag = '';
        el.setAttribute('data-long', '${longVal}');
        el.setAttribute('data-huge', '${hugeVal}');
    `);
    assert.ok(c.creates.includes('data-empty='));
    assert.ok(c.creates.includes('data-flag='));
    assert.ok(c.creates.includes('data-long=' + longVal));
    assert.ok(c.creates.includes('data-huge'));
    assert.ok(!c.creates.includes('data-huge=' + hugeVal));
});

test('R01 html-ts-contracts regressions: scoped iframe/payload aliases, template ${} DOM, regex prefix, querySelectorAll & comma selectors', () => {
    // 1. Function-local iframe aliases do not overwrite each other.
    const cFrames = scan(`
        function a() {
            const f = document.getElementById('one');
            f.contentWindow.postMessage({ cmd: 'goOne' }, '*');
        }
        function b() {
            const f = document.getElementById('two');
            f.contentWindow.postMessage({ cmd: 'goTwo' }, '*');
        }
    `);
    assert.deepEqual(cFrames.targetedSends, [
        { cmd: 'goOne', iframeId: 'one' },
        { cmd: 'goTwo', iframeId: 'two' },
    ]);

    // 2. Payload aliases stay lexically scoped and honor parameter shadowing.
    const cPayload = scan(`
        function a() {
            const data = window.__EXAMPLE_DATA__;
            return data.realKey;
        }
        function b(data) {
            return data.elsewhere;
        }
    `);
    const readKeys = cPayload.reads.map((r) => r.container + '.' + r.key);
    assert.ok(readKeys.includes('__EXAMPLE_DATA__.realKey'));
    assert.ok(!readKeys.includes('__EXAMPLE_DATA__.elsewhere'));

    // 3. innerHTML scans nested template literals inside ${...} interpolations.
    const cTpl = scan('el.innerHTML = `<ul>${items.map(x => `<li id="row-item">${x}</li>`).join("")}</ul>`;');
    assert.ok(cTpl.creates.includes('#row-item'));

    // 4. Expanded regex prefix heuristic keeps quote-bearing regexes from swallowing DOM bindings.
    const cRegex = scan(`
        const rx = cond ? /"/ : /'/;
        const r2 = typeof /"/;
        const r3 = a + /'/;
        document.getElementById('after-regex')!.focus();
    `);
    assert.deepEqual(cRegex.bindings.map((b) => b.name), ['#after-regex']);

    // 5. querySelectorAll and comma-separated selectors are not hard required.
    const cSel = scan(`
        document.querySelectorAll('#list-item').forEach(() => {});
        document.querySelector('#ok, #missing')!.focus();
        document.querySelector('#solo')!.focus();
    `);
    assert.equal(cSel.bindings.find((b) => b.name === '#list-item')?.required, false);
    assert.equal(cSel.bindings.find((b) => b.name === '#ok')?.required, false);
    assert.equal(cSel.bindings.find((b) => b.name === '#missing')?.required, false);
    assert.equal(cSel.bindings.find((b) => b.name === '#solo')?.required, true);
});

test('R02 html-ts-contracts regressions: param binding depths, generic fn, return-typed arrow, concise arrow ASI, nested generic DOM call', () => {
    // #19: Destructured rename, typed params, generic function declarations, and return-typed arrows shadow outer payload aliases.
    const cParams = scan(`
        const data = window.__TEST_DATA__;
        function f1(x: { a: string }, { raw: data }: { raw: number }) {
            return data.shadowedByRename;
        }
        function f2<T>(data: T) {
            return data.shadowedByGenericFn;
        }
        const f3 = (data: HTMLElement): void => {
            console.log(data.shadowedByReturnTypedArrow);
        };
        console.log(data.realOuter);
    `);
    const keys19 = cParams.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keys19.includes('__TEST_DATA__.realOuter'));
    assert.ok(!keys19.includes('__TEST_DATA__.shadowedByRename'));
    assert.ok(!keys19.includes('__TEST_DATA__.shadowedByGenericFn'));
    assert.ok(!keys19.includes('__TEST_DATA__.shadowedByReturnTypedArrow'));

    // #20: Concise arrow scope stops at ASI newline boundary.
    const cAsi = scan(`
        const data = window.__TEST_DATA__;
        const f = data => data.key
        console.log(data.row)
    `);
    const keys20 = cAsi.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keys20.includes('__TEST_DATA__.row'));
    assert.ok(!keys20.includes('__TEST_DATA__.key'));

    // #21: Nested generic DOM call with combined >> / >>> closing tokens.
    const cGen = scan(`
        document.querySelector<Box<Item>>('#missing')!.focus();
        document.querySelector<A<B<C>>>('#deep-missing')!.focus();
    `);
    assert.deepEqual(
        cGen.bindings.map((b) => ({ name: b.name, required: b.required })),
        [
            { name: '#missing', required: true },
            { name: '#deep-missing', required: true },
        ]
    );
});

test('R03 html-ts-contracts regressions: ternary arrow colon, generic fn object return type, multiline concise arrow continuations', () => {
    // #14: Conditional-expression colon must not be mistaken for a return-typed arrow parameter list.
    const cTernary = scan(`
        const data = window.__TEST_DATA__;
        const f = enabled ? makeFn() : data => data.local;
        console.log(data.outer);
    `);
    const keys14 = cTernary.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keys14.includes('__TEST_DATA__.outer'));
    assert.ok(!keys14.includes('__TEST_DATA__.local'));

    // #15: Generic function with object-literal return type must bind parameter scope to body `{`, not return type `{`.
    const cObjRet = scan(`
        const data = window.__TEST_DATA__;
        function f<T extends { name: string }>(data: T): { name: string } {
            return { name: data.name };
        }
        console.log(data.outerRead);
    `);
    const keys15 = cObjRet.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keys15.includes('__TEST_DATA__.outerRead'));
    assert.ok(!keys15.includes('__TEST_DATA__.name'));

    // #16: Multiline concise arrow continuations across division `/` and prefix `await`.
    const cMulti = scan(`
        const data = window.__TEST_DATA__;
        const ratio = data => data.value /
            data.total;
        const load = async data => await
            data.load();
        console.log(data.afterArrows);
    `);
    const keys16 = cMulti.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keys16.includes('__TEST_DATA__.afterArrows'));
    assert.ok(!keys16.includes('__TEST_DATA__.value'));
    assert.ok(!keys16.includes('__TEST_DATA__.total'));
    assert.ok(!keys16.includes('__TEST_DATA__.load'));
});

test('R04 html-ts-contracts regressions: return-type brace boundary, ternary paren branch, export default typed arrow', () => {
    // #9: Standalone `[...]` or `{...}` after a typed function body must NOT cause the body `{` to be skipped.
    const cAfterArr = scan(`
        const data = window.__TEST_DATA__;
        function f(data: any): string {
            return data.local;
        }
        [1, 2].forEach(() => console.log(data.afterArray));
    `);
    const keysArr = cAfterArr.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysArr.includes('__TEST_DATA__.afterArray'));
    assert.ok(!keysArr.includes('__TEST_DATA__.local'));

    const cAfterBlock = scan(`
        const data = window.__TEST_DATA__;
        function f(data: any): string {
            return data.local;
        }
        {
            console.log(data.afterBlock);
        }
    `);
    const keysBlock = cAfterBlock.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysBlock.includes('__TEST_DATA__.afterBlock'));
    assert.ok(!keysBlock.includes('__TEST_DATA__.local'));

    // #10: Ternary parenthesized branches must not misbind as arrow params; unambiguous typed arrow in true branch still binds.
    for (const expr of [
        'enabled ? (a) : data => data.local',
        'enabled ? (a + b) : data => data.local',
        'enabled ? (x => x.id) : data => data.local',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
            console.log(data.outer);
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer read missing for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `data.local leaked for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.id'), `x.id leaked for: ${expr}`);
    }

    const cTypedTrueBranch = scan(`
        const data = window.__TEST_DATA__;
        const f = enabled ? (data: Payload): string => data.typedLocal : fallback;
        console.log(data.outerAfterTernary);
    `);
    const keysTrue = cTypedTrueBranch.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysTrue.includes('__TEST_DATA__.outerAfterTernary'));
    assert.ok(!keysTrue.includes('__TEST_DATA__.typedLocal'));

    // #11: Default-exported typed arrows keep parameter shadowing.
    const cExportDefault = scan(`
        const data = window.__TEST_DATA__;
        export default (data: Payload): string => data.local;
        console.log(data.outer);
    `);
    const keysDefault = cExportDefault.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysDefault.includes('__TEST_DATA__.outer'));
    assert.ok(!keysDefault.includes('__TEST_DATA__.local'));

    const cExportDefaultObj = scan(`
        const data = window.__TEST_DATA__;
        export default (data: Payload): { id: string } => data.localObj;
        console.log(data.outerObj);
    `);
    const keysDefaultObj = cExportDefaultObj.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysDefaultObj.includes('__TEST_DATA__.outerObj'));
    assert.ok(!keysDefaultObj.includes('__TEST_DATA__.localObj'));
});

test('R05 html-ts-contracts regressions: object type predicates, generic ternary params, assignment vs param ternary disambiguation', () => {
    // #5: Object type predicates (`is { ... }`, `asserts ... is { ... }`) skip the predicate object as part of return type.
    for (const src of [
        `
        const data = window.__TEST_DATA__;
        function isRow(data: any): data is { id: string } {
            return typeof data.id === 'string';
        }
        console.log(data.outer);
        `,
        `
        const data = window.__TEST_DATA__;
        function assertRow(data: any): asserts data is { id: string } {
            if (!data?.id) throw new Error('invalid');
        }
        console.log(data.outer);
        `,
        `
        const data = window.__TEST_DATA__;
        const isRowArrow = (data: any): data is { id: string } => typeof data.id === 'string';
        console.log(data.outer);
        `,
    ]) {
        const c = scan(src);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing in: ${src}`);
        assert.ok(!keys.includes('__TEST_DATA__.id'), `predicate param leaked in: ${src}`);
    }

    // #6: Generic commas inside typed ternary arrow parameter annotations preserve shadowing.
    for (const expr of [
        'enabled ? (data: Record<string, string>): string => data.local : fallback',
        'ok ? (data: Map<string, number>): void => data.local : fallback',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
            console.log(data.outer);
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `generic ternary param leaked for: ${expr}`);
    }

    // #7: Ternary assignment vs parenthesized param list disambiguation.
    for (const expr of [
        'enabled ? (cached = pick()) : data => data.local',
        'ok ? ({a: 1} = x) : data => data.local',
        'enabled ? (data): string => data.local : fallback',
        'ok ? (data = 1): string => data.local : other',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
            console.log(data.outer);
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `data.local leaked for: ${expr}`);
    }

    // Assignment consequent must NOT shadow `a` inside the alternate arrow body.
    const cAssign = scan(`
        const data = window.__TEST_DATA__;
        const a = window.__A_DATA__;
        const f = ok ? (a = fallback) : data => { console.log(a.realRead); return data.local; };
        console.log(data.outer);
    `);
    const keysAssign = cAssign.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysAssign.includes('__A_DATA__.realRead'), `expected __A_DATA__.realRead, got ${JSON.stringify(keysAssign)}`);
    assert.ok(keysAssign.includes('__TEST_DATA__.outer'));
    assert.ok(!keysAssign.includes('__TEST_DATA__.local'));

    // Alternate branch after a ternary parenthesized arrow must NOT be shadowed by the true-branch param.
    const cAlt = scan(`
        const data = window.__TEST_DATA__;
        const f = enabled ? (data): string => data.local : data.outer;
    `);
    const keysAlt = cAlt.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysAlt.includes('__TEST_DATA__.outer'), `expected __TEST_DATA__.outer, got ${JSON.stringify(keysAlt)}`);
    assert.ok(!keysAlt.includes('__TEST_DATA__.local'), `data.local leaked, got ${JSON.stringify(keysAlt)}`);
});

test('R06 html-ts-contracts regressions: multiline as/satisfies, async ternary clamp, qualified .is, destructured generics, nested ternaries & arrows', () => {
    // Carbon #1: Multiline `as` / `satisfies` inside ternary arrow body preserves shadowing of `(data = 1): T => ... : ...`.
    for (const expr of [
        'ok ? (data = 1): string => data.local\n  as string : data.outer',
        'ok ? (data = 1): string => data.local\n  satisfies string : data.outer',
        'ok ? (data = 1): string => data.local as\n  string : data.outer',
        'ok ? (data): string => data.local\n  as string : data.outer',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `local leaked for: ${expr}, got ${JSON.stringify(keys)}`);
    }

    // Carbon #2: `async` ternary arrow clamps arrowEnd before alternate branch.
    for (const expr of [
        'ok ? async (data: Map<string, string>): Promise<void> => data.local : data.outer',
        'ok ? async (data = 1): Promise<void> => data.local : data.outer',
        'ok ? async (data = 1) => data.local : data.outer',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `local leaked for: ${expr}, got ${JSON.stringify(keys)}`);
    }

    // Astra #4: Qualified `.is` / `?.is` return types (and type named `is`) do NOT consume function body `{`.
    for (const src of [
        `
        const data = window.__TEST_DATA__;
        function copy(data: any): typeof schema.is {
            return data.local;
        }
        console.log(data.outer);
        `,
        `
        const data = window.__TEST_DATA__;
        function copy(data: any): typeof schema?.is {
            return data.local;
        }
        console.log(data.outer);
        `,
        `
        const data = window.__TEST_DATA__;
        function copy(data: any): is {
            return data.local;
        }
        console.log(data.outer);
        `,
    ]) {
        const c = scan(src);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${src}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `local leaked for: ${src}`);
    }

    // Real predicate and asserts predicate still skip predicate object `{ id: string }`.
    for (const src of [
        `
        const data = window.__TEST_DATA__;
        function isRow(data: any): data is { id: string } {
            return typeof data.id === 'string';
        }
        console.log(data.outer);
        `,
        `
        const data = window.__TEST_DATA__;
        function assertRow(data: any): asserts data is { id: string } {
            return data.id;
        }
        console.log(data.outer);
        `,
    ]) {
        const c = scan(src);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${src}`);
        assert.ok(!keys.includes('__TEST_DATA__.id'), `predicate param leaked for: ${src}`);
    }

    // Astra #5: Destructured generic annotations (and generic defaults) must NOT register phantom parameters.
    for (const expr of [
        'ok ? ({ x }: Record<string, typeof data>): string => data.real : fallback',
        'ok ? ([x]: Record<string, typeof data>): string => data.real : fallback',
        'ok ? ({ x = 1 }: Record<string, typeof data> = make<A, typeof data>()): string => data.real : fallback',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.real'), `expected __TEST_DATA__.real for: ${expr}, got ${JSON.stringify(keys)}`);
    }

    // Astra #6: Enclosing ternary colon must NOT validate an invalid or unbalanced inner param list.
    for (const expr of [
        'on ? a ? (cached + 1) : data => data.local : other',
        'on ? a ? (cached = pick()) : data => data.local : other',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
            console.log(data.outer);
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${expr}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `data.local leaked for: ${expr}, got ${JSON.stringify(keys)}`);
    }
    const cNestedValid = scan(`
        const data = window.__TEST_DATA__;
        const f = on ? a ? (data = 1): string => data.local : data.outer : fallback;
    `);
    const keysNestedValid = cNestedValid.reads.map((r) => `${r.container}.${r.key}`);
    assert.ok(keysNestedValid.includes('__TEST_DATA__.outer'), `expected __TEST_DATA__.outer, got ${JSON.stringify(keysNestedValid)}`);
    assert.ok(!keysNestedValid.includes('__TEST_DATA__.local'), `data.local leaked, got ${JSON.stringify(keysNestedValid)}`);

    // Astra #7: Nested arrow return annotation must NOT prematurely end outer ternary arrow shadowing.
    for (const expr of [
        'ok ? (data: Row) => (row: Row): string => data.local : data.outer',
        'ok ? (data: Row) => (row: Row): { id: string } => data.local : data.outer',
        'ok ? (data: Row) => (row: Row): string => { return data.local; } : data.outer',
        'ok ? (data: Row) => flag ? (a) : b => b.local : data.outer',
        'ok ? (data: Row) => flag ? (row: Row): string => data.local : data.alt : data.outer',
    ]) {
        const c = scan(`
            const data = window.__TEST_DATA__;
            const f = ${expr};
        `);
        const keys = c.reads.map((r) => `${r.container}.${r.key}`);
        assert.ok(keys.includes('__TEST_DATA__.outer'), `outer missing for: ${expr}, got ${JSON.stringify(keys)}`);
        assert.ok(!keys.includes('__TEST_DATA__.local'), `local leaked for: ${expr}, got ${JSON.stringify(keys)}`);
    }
});
