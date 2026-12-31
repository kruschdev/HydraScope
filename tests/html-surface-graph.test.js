import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    HTML_SURFACE_EDGE_TYPES,
    MAX_HTML_BYTES,
    compileHtmlSurfaceGraph,
    parseExportedViewerHtml,
    traceTsChangeToHtml,
    verifyHtmlSurfaceParity
} from '../src/engines/html-surface-graph.js';
import { createWorkspaceWatcher } from '../src/engines/workspace-watcher.js';
import { HYDRASCOPE_MCP_TOOLS } from '../src/mcp/hydrascope-mcp.js';
import { createHydraScopeRuntime } from '../src/runtime.js';

const viewer = 'out/clark-3d-spatial-map.html';
const companion = 'folio/selections.html';
const suffix = '.hydrascope-manifest.json';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const viewerTs = `
    const DATA = window.__EXAMPLE_DATA__;
    const { title } = DATA;
    document.getElementById('scene')!.textContent = title + DATA.count;
    window.__citrusViewer = { setPreset(name) { return name; } };
    window.addEventListener('message', event => {
        const cmd = event.data.cmd;
        switch (cmd) {
            case 'setPreset': window.__citrusViewer.setPreset(event.data.name); break;
        }
    });
`;

// Construct independent sidecars so a regression in the parser can't alter expected hashes or keys.
function workspace(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-html-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const absolute = (rel) => path.join(root, rel);
    const manifests = new Set();
    function write(rel, text) {
        fs.mkdirSync(path.dirname(absolute(rel)), { recursive: true });
        fs.writeFileSync(absolute(rel), text);
        return { relPath: rel, sha256: sha(text) };
    }
    function emit({
        htmlPath = viewer, kind = 'spatial-viewer', source = viewerTs,
        body = '<div id="scene"></div>', scripts = [], payloadSources = [], embeddedIframes = [], extra = {}
    } = {}) {
        const entrypoint = 'src/' + kind + '.ts';
        const modules = { [entrypoint]: source, ...extra };
        const html = body + scripts.map(([attrs, text]) => '<script' + attrs + '>' + text + '</script>').join('');
        write(htmlPath, html);
        const manifest = {
            schemaVersion: 'hydrascope-html-manifest/1',
            surfaceKind: kind,
            emitterMode: kind === 'spatial-viewer' ? 'bun_bundle' : 'template_emitter',
            builtAt: '2026-12-22T00:00:00.000Z',
            projectId: 'clark',
            variant: 'new-construction',
            builderFile: entrypoint, entrypoint, htmlPath,
            htmlSha256: sha(html), htmlBytes: Buffer.byteLength(html),
            scriptBundleSha256: sha(scripts.map(([, text]) => text).join('')),
            payloadSources, embeddedIframes,
            sourceModules: Object.entries(modules).map(([rel, text]) => ({
                ...write(rel, text), bytes: Buffer.byteLength(text), isEntrypoint: rel === entrypoint
            })),
            dataInputs: [write('data/' + kind + '.json', '{"title":"Clark","count":1}')]
        };
        manifests.add(htmlPath + suffix);
        write(htmlPath + suffix, JSON.stringify(manifest));
        return manifest;
    }
    function spatial(options = {}) {
        return emit({
            scripts: [['', 'window.__EXAMPLE_DATA__ = {"title":"Clark","count":1};'], ['', 'void 0;']],
            payloadSources: [{ kind: 'window_global', container: '__EXAMPLE_DATA__', keys: ['count', 'title'] }],
            ...options
        });
    }
    function selections(command = 'setPreset', relSrc = '../' + viewer) {
        return emit({
            htmlPath: companion, kind: 'folio-selections', source: 'export const selections = true;',
            body: `<iframe id="viewerFrame" src="${relSrc}"></iframe><button data-vcmd="${command}"></button>`,
            embeddedIframes: [{ iframeId: 'viewerFrame', relSrc }],
            scripts: [
                [' id="selections-bootstrap" type="application/json"', '{"choices":[]}'],
                ['', `const boot = JSON.parse(document.getElementById('selections-bootstrap').textContent);
                    document.querySelectorAll('[data-vcmd]').forEach(el => {
                        el.onclick = () => sendViewerCommand('${command}', boot.choices);
                    });`]
            ],
            payloadSources: [{ kind: 'json_script_id', container: 'selections-bootstrap', keys: ['choices'] }]
        });
    }
    const compile = (opts = {}) => compileHtmlSurfaceGraph({
        workspaceRoot: root, manifestPaths: [...manifests], ...opts
    });
    return { root, absolute, write, emit, spatial, selections, compile };
}

function verify(graph, strict = false) {
    const result = verifyHtmlSurfaceParity(graph, { strict });
    assert.equal(result.data.strict, strict);
    assert.equal(result.ok, result.data.passed);
    return result.data;
}

test('spatial viewer connects sources, data, static controls and exposed methods deterministically', t => {
    const fixture = workspace(t);
    fixture.spatial();
    const graph = fixture.compile();
    assert.deepEqual(graph.edges, fixture.compile().edges);
    const report = verify(graph, true);
    assert.equal(report.passed, true, JSON.stringify(report));
    assert.equal(report.stale, false);
    const types = new Set(graph.edges.map(edge => edge.type));
    for (const type of ['BUNDLES_INTO', 'FEEDS_EXPORT', 'BINDS_DOM', 'CONTAINS_DOM',
        'CONTAINS_PAYLOAD', 'READS_PAYLOAD', 'EXPOSES_GLOBAL', 'CALLS_GLOBAL', 'HANDLES_POSTMESSAGE']) {
        assert.ok(types.has(type), type);
    }
    assert.equal(new Set(HTML_SURFACE_EDGE_TYPES).size, 15);
    assert.ok(!JSON.stringify(graph).includes(fixture.root));
});

test('Folio inline assets, token CSS, deck controls and selections resolve to the correct viewer', t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.emit({
        htmlPath: 'folio/index.html', kind: 'folio-editorial',
        source: 'export const editorial = true;',
        extra: { 'src/design-system/tokens.ts': 'export const css = `body[data-mode="print"] { color: red; }`;' },
        body: '<body data-mode="print"><div id="cover"></div></body>',
        scripts: [
            [' type="application/json" id="folio-inline-assets"', '{"cover":"a.png"}'],
            ['', `const assets = JSON.parse(document.getElementById('folio-inline-assets').textContent);
                document.getElementById('cover').textContent = assets.cover;`]
        ],
        payloadSources: [{ kind: 'json_script_id', container: 'folio-inline-assets', keys: ['cover'] }]
    });
    fixture.emit({
        htmlPath: 'folio/deck.html', kind: 'folio-deck', source: 'export const deck = true;',
        body: '<style>[data-deck-next] { color: red; }</style><button data-deck-next="1"></button>' +
            '<section class="deck-slide"></section>',
        scripts: [['', `document.querySelector('[data-deck-next]').onclick = () => document.querySelectorAll('.deck-slide');`]]
    });
    fixture.selections();
    const graph = fixture.compile();
    const report = verify(graph, true);
    assert.equal(report.passed, true, JSON.stringify(report));
    for (const type of ['EMBEDS_IFRAME', 'SENDS_POSTMESSAGE', 'STYLES_DOM']) {
        assert.ok(graph.edges.some(edge => edge.type === type), type);
    }
});

test('iframe existence and command handlers are checked against the actual target', t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.selections('setWallMode');
    const mismatch = verify(fixture.compile());
    assert.equal(mismatch.passed, false);
    assert.equal(mismatch.brokenIframes.length, 0);
    assert.match(JSON.stringify(mismatch.unmatchedPostMessages), /setWallMode/);
    fixture.selections('setPreset', '../out/missing.html');
    const missing = verify(fixture.compile());
    assert.equal(missing.passed, false);
    assert.match(JSON.stringify(missing.brokenIframes), /missing\.html/);
});

test('dynamic HUDs satisfy required bindings, while non-null and guarded lookups differ', t => {
    const fixture = workspace(t);
    const source = `
        // document.getElementById('comment')!
        /* document.getElementById('alsoComment').click() */
        const drawer = document.createElement('aside');
        drawer.id = 'drawer';
        drawer.setAttribute('data-overlay', 'markup');
        drawer.innerHTML = \`<span id="choice"></span>\`;
        document.getElementById('drawer')!.hidden = false;
        document.getElementById('choice').textContent = 'oak';
        const optional = document.getElementById('hint') as HTMLElement | null;
        if (optional) optional.hidden = false;
        document.getElementById('subtitle')?.remove();
    `;
    fixture.emit({ source });
    const graph = fixture.compile();
    const warning = verify(graph);
    assert.ok(graph.edges.some(edge => edge.type === 'CREATES_DOM'));
    assert.equal(warning.passed, true, JSON.stringify(warning));
    assert.equal(warning.missingRequiredDom.length, 0);
    assert.equal(warning.missingOptionalDom.length, 2);
    assert.equal(verify(graph, true).passed, false);
    fixture.emit({ source: source + `
        document.getElementById('absent')!.click();
        const canvas = document.getElementById('canvas') as HTMLCanvasElement;
        document.getElementById('status').hidden = true;
    ` });
    const report = verify(fixture.compile());
    assert.equal(report.passed, false);
    assert.equal(report.missingRequiredDom.length, 3);
    for (const name of ['absent', 'canvas', 'status']) assert.ok(JSON.stringify(report.missingRequiredDom).includes(name));
});

test('payload reads must match top-level keys in their own window or JSON container', t => {
    const fixture = workspace(t);
    fixture.spatial({ source: `
        const data = window.__EXAMPLE_DATA__;
        const { missingTitle } = data;
        console.log(data.choices);
    ` });
    fixture.emit({
        htmlPath: companion, kind: 'folio-selections', source: 'export const selections = true;',
        scripts: [
            [' id="selections-bootstrap" type="application/json"', '{"choices":[{"title":"nested"}]}'],
            ['', `const boot = JSON.parse(document.getElementById('selections-bootstrap').textContent);
                console.log(boot.title);`]
        ],
        payloadSources: [{ kind: 'json_script_id', container: 'selections-bootstrap', keys: ['choices'] }]
    });
    const report = verify(fixture.compile());
    assert.equal(report.passed, false);
    assert.equal(report.missingPayloadKeys.length, 3);
    fixture.emit({
        htmlPath: companion, kind: 'folio-selections',
        source: `const boot = JSON.parse(document.getElementById('selections-bootstrap').textContent);`
    });
    fixture.emit({ source: 'const data = window.__EXAMPLE_DATA__; console.log(data.title);' });
    const absent = verify(fixture.compile());
    assert.equal(absent.passed, false);
    for (const container of ['__EXAMPLE_DATA__', 'selections-bootstrap']) {
        assert.ok(JSON.stringify(absent.missingPayloadKeys).includes(container));
    }
});

test('missing viewer API is a hard error even if other methods are present', t => {
    const fixture = workspace(t);
    fixture.spatial({ extra: { 'src/render.ts': 'window.__citrusViewer.captureFrame();' } });
    const report = verify(fixture.compile());
    assert.equal(report.passed, false);
    assert.match(JSON.stringify(report.unmatchedGlobals), /captureFrame/);
});

test('unused keys, orphan controls and unmounted token selectors become blocking only in strict mode', t => {
    const fixture = workspace(t);
    fixture.spatial({
        source: 'const data = window.__EXAMPLE_DATA__; console.log(data.title);',
        body: '<button id="abandoned">Go</button>',
        extra: { 'src/design-system/tokens.ts': 'export const css = `[data-section-id="missing"] { color: red; }`;' }
    });
    const graph = fixture.compile();
    const report = verify(graph);
    assert.equal(report.passed, true, JSON.stringify(report));
    assert.equal(report.orphanHtmlControls.length, 1);
    assert.equal(report.unmatchedCssSelectors.length, 1);
    assert.equal(report.unusedPayloadKeys.length, 1);
    assert.equal(verify(graph, true).passed, false);
});

test('on-disk drift is detected independently for TS, JSON and HTML even at the same byte count', t => {
    const fixture = workspace(t);
    const manifest = fixture.spatial();
    for (const file of [manifest.entrypoint, manifest.dataInputs[0].relPath, viewer]) {
        const text = fs.readFileSync(fixture.absolute(file), 'utf8');
        fixture.write(file, text.replace(/Clark|title/, token => token === 'Clark' ? 'Clerk' : 'label'));
        const report = verify(fixture.compile());
        assert.equal(report.stale, true, file);
        assert.equal(report.passed, false, file);
        assert.ok(JSON.stringify(report.driftFiles).includes(file), file);
        fixture.write(file, text);
        assert.equal(verify(fixture.compile()).stale, false);
    }
});

test('reverse impact follows a viewer through its embedding companion, excluding unrelated deck', t => {
    const fixture = workspace(t);
    const manifest = fixture.spatial();
    fixture.selections();
    fixture.emit({ htmlPath: 'folio/deck.html', kind: 'folio-deck', source: 'export const slide = 1;' });
    const trace = traceTsChangeToHtml(fixture.compile(), [manifest.entrypoint]);
    assert.equal(trace.ok, true);
    assert.deepEqual([...trace.data.affectedHtml].sort(), [companion, viewer].sort());
});

test('ingestDirectory adds TS to HTML edges without expanding the MCP surface', async t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.selections();
    assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);
    const runtime = await createHydraScopeRuntime({
        preferOllama: false, projectRoot: fixture.root, hydraClient: { isConfigured: () => false }
    });
    const result = await runtime.ingestDirectory('.');
    assert.equal(result.ok, true, result.summary);
    const graph = runtime.getGraph();
    assert.ok(graph.edges.some(edge => edge.type === 'BUNDLES_INTO'));
    assert.ok(graph.edges.some(edge => edge.type === 'EMBEDS_IFRAME'));
    assert.equal(new Set(graph.nodes.map(node => node.id)).size, graph.nodes.length);
});

test('25 MiB GLB payload is scanned without executing scripts or collecting nested keys', t => {
    assert.equal(MAX_HTML_BYTES, 128 * 1024 * 1024);
    const raw = 'window.__EXAMPLE_DATA__ = {"model":"data:model/gltf-binary;base64,' +
        'A'.repeat(25 * 1024 * 1024) + '","meta":[{"nested":1}],"title":"Clark"};';
    const other = 'throw new Error("exported JavaScript must not run");';
    const html = '<script>' + raw + '</script><script>' + other + '</script>';
    const expectedHtml = sha(html);
    const expectedScript = sha(raw + other);
    const start = performance.now();
    const parsed = parseExportedViewerHtml(html, viewer);
    const elapsed = performance.now() - start;
    t.diagnostic('25 MiB HTML parse: ' + elapsed.toFixed(1) + ' ms');
    assert.ok(elapsed < 250, '25 MiB parse took ' + elapsed.toFixed(1) + ' ms');
    assert.equal(parsed.htmlSha256, expectedHtml);
    assert.equal(parsed.scriptBundleSha256, expectedScript);
    assert.deepEqual([...parsed.payloadSources[0].keys].sort(), ['meta', 'model', 'title']);
    assert.ok(!JSON.stringify(parsed).includes('AAAA'.repeat(16)));
});

test('rejects traversal, an in-root symlink, and symlinked ancestors of source inputs', t => {
    const fixture = workspace(t);
    const manifest = fixture.spatial();
    assert.equal(verify(fixture.compile()).passed, true);
    const rewrite = () => fixture.write(viewer + suffix, JSON.stringify(manifest));
    assert.throws(() => fixture.compile({ manifestPaths: ['../outside.json'] }));
    manifest.dataInputs[0].relPath = '../outside.json';
    rewrite();
    assert.throws(() => fixture.compile());
    manifest.dataInputs[0].relPath = 'data/spatial-viewer.json';
    rewrite();
    const data = fixture.absolute(manifest.dataInputs[0].relPath);
    fs.renameSync(data, data + '.real');
    fs.symlinkSync(data + '.real', data);
    assert.throws(() => fixture.compile());
    fs.unlinkSync(data);
    fs.renameSync(data + '.real', data);
    const sourceDir = fixture.absolute('src');
    fs.renameSync(sourceDir, sourceDir + '.real');
    fs.symlinkSync(sourceDir + '.real', sourceDir, 'dir');
    assert.throws(() => fixture.compile());
});

test('external render probes check globals without treating their own DOM as viewer bindings', t => {
    const fixture = workspace(t);
    fixture.spatial();
    const probe = 'scripts/render-3d-views.ts';
    fixture.write(probe, "(window as any).__citrusViewer.setPreset('top'); document.getElementById('external')!");
    assert.equal(verify(fixture.compile(), true).passed, true);
    fixture.write(probe, '(window as any).__citrusViewer.noSuchMethod()');
    const graph = fixture.compile();
    assert.match(JSON.stringify(verify(graph).unmatchedGlobals), /noSuchMethod/);
    assert.deepEqual(traceTsChangeToHtml(graph, [probe]).data.affectedHtml, [viewer]);
});

test('role-named Folio copies resolve only against byte-identical viewer inputs', t => {
    const fixture = workspace(t);
    fixture.spatial();
    const target = 'folio/site/viewer/primary.html';
    const original = fs.readFileSync(fixture.absolute(viewer), 'utf8');
    fixture.write(target, original);
    const manifest = fixture.selections('setPreset', './site/viewer/primary.html');
    manifest.dataInputs.push({ relPath: viewer, sha256: sha(original) });
    fixture.write(companion + suffix, JSON.stringify(manifest));
    const compile = () => fixture.compile({ manifestPaths: [companion + suffix] });
    assert.equal(verify(compile(), true).passed, true);
    fixture.write(target, original + '<div>changed</div>');
    assert.equal(verify(compile()).unmatchedPostMessages.length, 1);
});

test('offline traversal and runtime operations reach HTML from the TS source without stale caches', async t => {
    const fixture = workspace(t);
    const manifest = fixture.spatial();
    const runtime = await createHydraScopeRuntime({
        preferOllama: false, projectRoot: fixture.root, hydraClient: { isConfigured: () => false }
    });
    assert.equal((await runtime.ingestDirectory('.')).ok, true);
    const result = await runtime.traverse({ query: 'spatial-viewer.ts', maxHops: 2 });
    assert.ok(result.data.selectedNodeIds.includes('html:' + viewer), JSON.stringify(result.data.selectedNodeIds));
    assert.equal((await runtime.ingestHtmlSurface({ htmlPaths: [viewer] })).ok, true);
    assert.deepEqual((await runtime.traceHtmlImpact({ changedRelPaths: [manifest.entrypoint] })).data.affectedHtml, [viewer]);
    assert.equal((await runtime.verifyHtmlSurface({ strict: true })).ok, true);
    fixture.write(manifest.entrypoint, 'export const changed = true');
    assert.equal((await runtime.verifyHtmlSurface()).data.stale, true);
    assert.equal((await runtime.verifyHtmlSurface({ manifestPaths: ['../outside'] })).ok, false);
});

test('editorial command attributes resolve independently from JS fallback globals', t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.emit({
        htmlPath: 'folio/index.html', kind: 'folio-editorial', source: 'export const editorial = 1;',
        body: '<iframe src="../' + viewer + '"></iframe><button data-viewer-cmd="setSectionCut"></button>',
        embeddedIframes: [{ iframeId: '', relSrc: '../' + viewer }]
    });
    const result = verify(fixture.compile());
    assert.equal(result.unmatchedPostMessages.length, 1);
    assert.match(result.unmatchedPostMessages[0], /setSectionCut/);
});

test('UTF-8 byte offsets preserve non-ASCII HTML and exact script body hashes', () => {
    const html = '<h1>Étage 🙂</h1><script>const s = "家"</script>★<script>/* fin */</script>';
    const parsed = parseExportedViewerHtml(Buffer.from(html), viewer);
    assert.equal(parsed.htmlSha256, sha(html));
    assert.equal(parsed.scriptBundleSha256, sha('const s = "家"/* fin */'));
    assert.equal(parsed.htmlBytes, Buffer.byteLength(html));
});

test('shared workspace discovery includes sibling project outputs and rejects malformed payload depth', t => {
    const fixture = workspace(t);
    const htmlPath = 'house/' + viewer;
    fixture.spatial({ htmlPath });
    const graph = compileHtmlSurfaceGraph({ workspaceRoot: fixture.root });
    assert.equal(verify(graph, true).passed, true);
    assert.deepEqual(graph.surfaces.map(s => s.htmlPath), [htmlPath]);
    assert.throws(() => parseExportedViewerHtml('<script>window.__EXAMPLE_DATA__={"bad":[1}}</script>', viewer));
});

test('malformed, duplicate, missing and inert payload evidence cannot pass parity', t => {
    for (const json of ['{"choices":}', '{"choices":1,}', '{"choices":1,"choices":2}', '{"a":"x\ny"}', '{"a":[0]} false']) {
        assert.throws(() => parseExportedViewerHtml('<script id="config" type="application/json">' + json + '</script>', viewer));
    }
    const inert = parseExportedViewerHtml('<script>/* window.__FAKE__ = {"a":3}; */ const x = "window.__FAKE__ = {}";</script>', viewer);
    assert.deepEqual(inert.payloadSources, []);
    const fixture = workspace(t);
    const manifest = fixture.spatial();
    const save = change => fixture.write(viewer + suffix, JSON.stringify({ ...manifest, ...change }));
    save({ payloadSources: [] });
    assert.equal(verify(fixture.compile()).stale, true);
    save({ payloadSources: [{ ...manifest.payloadSources[0], keys: ['title', 'title'] }] });
    assert.throws(() => fixture.compile());
    save({ sourceModules: [{ ...manifest.sourceModules[0], isEntrypoint: 'false' }] });
    assert.throws(() => fixture.compile());
    save({ dataInputs: [...manifest.dataInputs, ...manifest.dataInputs] });
    assert.throws(() => fixture.compile());
});

test('sends resolve their addressed iframe only and fail when an unguarded target is absent', t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.emit({ htmlPath: 'folio/deck.html', kind: 'folio-deck', source: 'export const slide=1;' });
    const message = id => "document.getElementById('" + id + "').contentWindow.postMessage({command:'setPreset'}, '*');";
    const publish = id => fixture.emit({
        htmlPath: companion, kind: 'folio-selections', source: 'export const page=1;',
        body: '<iframe id="house" src="../' + viewer + '"></iframe><iframe id="deck" src="deck.html"></iframe>',
        embeddedIframes: [{ iframeId: 'house', relSrc: '../' + viewer }, { iframeId: 'deck', relSrc: 'deck.html' }],
        scripts: [['', message(id)]]
    });
    publish('house');
    assert.deepEqual(verify(fixture.compile()).unmatchedPostMessages, []);
    publish('deck');
    assert.match(verify(fixture.compile()).unmatchedPostMessages[0], /deck.html:setPreset/);
    publish('unknown');
    assert.match(verify(fixture.compile()).unmatchedPostMessages[0], /unknown:setPreset/);
});

test('one broken sidecar does not evict siblings, explicit ingestion and HTML-only deltas preserve coverage', async t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.selections();
    fixture.write('out/bad.html' + suffix, '{');
    const runtime = await createHydraScopeRuntime({
        preferOllama: false, projectRoot: fixture.root, hydraClient: { isConfigured: () => false }
    });
    const result = await runtime.ingestDirectory('.');
    assert.equal(result.data.htmlDiscoveryErrors, 1);
    assert.equal((await runtime.verifyHtmlSurface()).ok, false);
    const has = file => runtime.getGraph().nodes.some(n => n.id === 'html:' + file);
    assert.ok(has(viewer) && has(companion));
    assert.ok((await runtime.ingestHtmlSurface({ htmlPaths: [viewer] })).ok);
    assert.ok(has(companion));
    const page = 'folio/deck.html';
    fixture.emit({ htmlPath: page, kind: 'folio-deck', source: 'export const slide=1;' });
    assert.equal((await runtime.applyWorkspaceDelta({ changedPaths: [page, page + suffix] })).data.mode, 'delta');
    assert.ok(has(page));
    fs.unlinkSync(fixture.absolute(page + suffix));
    await runtime.applyWorkspaceDelta({ deletedPaths: [page + suffix] });
    assert.ok(!has(page) && has(companion) && has(viewer));
});

test('inert HTML and non-executable script blocks cannot satisfy live contracts', () => {
    const page = '<textarea><input id="ghost"></textarea><template><div id="ghost"></div></template>' +
        '<script type="text/plain">window.__FAKE__={"choices":[]};</script><div id="live"></div>';
    const parsed = parseExportedViewerHtml(page, viewer);
    assert.deepEqual(parsed.payloadSources, []);
    assert.deepEqual(parsed.dom.map(el => el.id), ['live']);
});

test('checks every switchable viewer and inline image key in editorial pages', t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const a=1;',
        body: '<iframe data-viewer-iframe="true" src="../' + viewer + '"></iframe>' +
            '<button data-viewer-model-btn="true" data-viewer-url="./other.html"></button>' +
            '<img data-mood-src-evening="folio-asset:k0">'
    });
    const result = verify(fixture.compile());
    assert.match(result.brokenIframes[0], /other.html/);
    assert.match(result.missingPayloadKeys[0], /folio-inline-assets.k0/);
});

test('manual surfaces are included in default verify, trace and source-only deltas', async t => {
    const fixture = workspace(t);
    const manual = 'custom/index.html';
    const m = fixture.spatial({ htmlPath: manual, source: viewerTs + ' '.repeat(150000) });
    const runtime = await createHydraScopeRuntime({
        preferOllama: false, projectRoot: fixture.root, hydraClient: { isConfigured: () => false }
    });
    await runtime.ingestDirectory('.');
    assert.ok((await runtime.ingestHtmlSurface({ htmlPaths: [manual] })).ok);
    assert.deepEqual((await runtime.traceHtmlImpact({ changedRelPaths: [m.entrypoint] })).data.affectedHtml, [manual]);
    fs.appendFileSync(fixture.absolute(m.entrypoint), '\n');
    const delta = await runtime.applyWorkspaceDelta({ changedPaths: [m.entrypoint] });
    assert.equal(delta.data.mode, 'delta');
    assert.equal((await runtime.verifyHtmlSurface()).data.stale, true);
    fixture.write(manual + suffix, '{');
    await runtime.applyWorkspaceDelta({ changedPaths: [manual + suffix] });
    assert.equal((await runtime.verifyHtmlSurface()).ok, false);
    fixture.write(manual + suffix, JSON.stringify(m));
    await runtime.applyWorkspaceDelta({ changedPaths: [manual + suffix] });
    assert.deepEqual((await runtime.traceHtmlImpact({ changedRelPaths: [m.entrypoint] })).data.affectedHtml, [manual]);
});

test('an interpolated attribute does not hide a later static HUD id', t => {
    const fixture = workspace(t);
    fixture.spatial({ source: 'const app = document.createElement("div"); app.innerHTML = `<div class="${kind}" id="hud"></div>`; document.getElementById("hud")!.focus();' });
    assert.deepEqual(verify(fixture.compile()).missingRequiredDom, []);
});

test('CSS attribute selector operators match accurately while exact equality stays strict', t => {
    const fixture = workspace(t);
    fixture.spatial({
        body: '<section data-modes="showcase architectural technical" data-lang="en-US" data-kind="card-hero"></section>' +
            '<button data-modes="primary secondary"></button>' +
            '<style>' +
            '/* [data-commented="ghost"] { display: none; } */' +
            '.s:not([data-modes~="showcase"]) { display: none; }' +
            '.s:not([data-modes~="primary"]) { display: none; }' +
            '.s:not([data-modes~="show"]) { display: none; }' +
            '.s:not([data-modes="showcase"]) { display: none; }' +
            '[data-lang|="en"] { color: red; }' +
            '[data-lang|="fr"] { color: blue; }' +
            '[data-kind^="card-"] { color: green; }' +
            '[data-kind$="hero"] { color: teal; }' +
            '[data-kind*="d-h"] { color: gray; }' +
            '[data-kind^=""] { color: black; }' +
            '</style>'
    });
    const report = verify(fixture.compile());
    assert.deepEqual(report.orphanHtmlControls, []);
    assert.deepEqual(
        report.unmatchedCssSelectors.map(x => x.split(' → ')[1]).sort(),
        ['data-kind^=', 'data-lang|=fr', 'data-modes=showcase', 'data-modes~=show']
    );
});

test('duplicate unicode-escaped JSON keys, MIME parameters, trailing garbage, and nested duplicates behave as designed', () => {
    assert.throws(() => parseExportedViewerHtml('<script id="cfg" type="application/json">{"a":1,"\\u0061":2}</script>', viewer));
    assert.throws(() => parseExportedViewerHtml('<script id="cfg" type="application/json; charset=utf-8">{"bad":}</script>', viewer));
    assert.throws(() => parseExportedViewerHtml('<script id="cfg" type="application/json">{"a":1} trailing</script>', viewer));
    assert.throws(() => parseExportedViewerHtml('<script id="cfg" type="application/json">{"a":"bad\x01char"}</script>', viewer));
    const okMime = parseExportedViewerHtml('<script id="cfg" type="application/json; charset=utf-8">{"a":{"x":1,"x":2},"b":3}</script>', viewer);
    assert.deepEqual(okMime.payloadSources, [{ kind: 'json_script_id', container: 'cfg', keys: ['a', 'b'] }]);
});

test('all inert HTML containers and non-executable script variants cannot leak live DOM or payloads', () => {
    const page = [
        '<!-- <div id="from-comment"></div><script>window.__GHOST__={"a":1}</script> -->',
        '<template><div id="tpl-outer"><template><span id="tpl-inner"></span></template><script>window.__TPL__={"a":1}</script></div></template>',
        '<textarea><input id="in-textarea"></textarea>',
        '<noscript><img id="in-noscript" src="x"></noscript>',
        '<xmp><button id="in-xmp"></button><script>window.__XMP__={"a":1}</script></xmp>',
        '<script type="text/plain">window.__PLAIN__={"a":1}</script>',
        '<script src="./external.js">window.__EXT__={"a":1}</script>',
        '<div id="still-live"></div>'
    ].join('');
    const parsed = parseExportedViewerHtml(page, viewer);
    assert.deepEqual(parsed.dom.map(el => el.id), ['still-live']);
    assert.deepEqual(parsed.payloadSources, []);
    assert.equal(parsed.htmlSha256, sha(page));
});

test('multiple iframe targets, switchable secondary models, and missing inline asset keys are verified', t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.emit({ htmlPath: 'folio/alt.html', kind: 'folio-deck', source: 'export const alt = 1;' });
    fixture.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const ed = 1;',
        body: '<iframe id="primary" data-viewer-iframe="true" src="../' + viewer + '"></iframe>' +
            '<iframe id="alt" src="./alt.html"></iframe>' +
            '<button data-viewer-model-btn="true" data-viewer-url="./alt.html"></button>' +
            '<button data-viewer-model-btn="true" data-viewer-url="./missing-model.html"></button>' +
            '<img data-mood-src-daylight="folio-asset:present" data-mood-src-evening="folio-asset:absent">',
        embeddedIframes: [
            { iframeId: 'primary', relSrc: '../' + viewer },
            { iframeId: 'alt', relSrc: './alt.html' }
        ],
        scripts: [
            [' id="folio-inline-assets" type="application/json"', '{"present":"data:image/png;base64,AA"}'],
            ['', `const assets = JSON.parse(document.getElementById('folio-inline-assets').textContent); console.log(assets.present);`]
        ],
        payloadSources: [{ kind: 'json_script_id', container: 'folio-inline-assets', keys: ['present'] }]
    });
    const report = verify(fixture.compile());
    assert.equal(report.passed, false);
    assert.ok(report.brokenIframes.some(x => x.includes('missing-model.html')));
    assert.ok(report.missingPayloadKeys.some(x => x.includes('folio-inline-assets.absent')));
    assert.ok(!report.missingPayloadKeys.some(x => x.includes('folio-inline-assets.present')));
});

test('deleted, malformed, and restored sidecars behave cleanly across autoDiscover and explicit checks', t => {
    const fixture = workspace(t);
    const m = fixture.spatial();
    fixture.selections();
    const sidecarRel = viewer + suffix;
    const saved = fs.readFileSync(fixture.absolute(sidecarRel), 'utf8');

    // Malformed sidecar: autoDiscover survives with discoveryErrors, explicit request rejects.
    fixture.write(sidecarRel, '{bad');
    const auto = compileHtmlSurfaceGraph({ workspaceRoot: fixture.root, autoDiscover: true });
    assert.deepEqual(auto.discoveryErrors, [sidecarRel]);
    assert.deepEqual(auto.surfaces.map(s => s.htmlPath), [companion]);
    assert.throws(() => compileHtmlSurfaceGraph({ workspaceRoot: fixture.root, manifestPaths: [sidecarRel] }));

    // Deleted sidecar: explicit request rejects, autoDiscover marks iframe broken.
    fs.unlinkSync(fixture.absolute(sidecarRel));
    assert.throws(() => compileHtmlSurfaceGraph({ workspaceRoot: fixture.root, htmlPaths: [viewer] }));
    const withoutViewer = compileHtmlSurfaceGraph({ workspaceRoot: fixture.root, autoDiscover: true });
    assert.equal(withoutViewer.surfaces.length, 1);

    // Restored sidecar: parity passes cleanly again.
    fixture.write(sidecarRel, saved);
    assert.equal(m.htmlPath, viewer);
    assert.equal(verify(fixture.compile(), true).passed, true);
});

test('repeated large parses and thrown unclosed-tag parses release digest workers without hash drift', () => {
    const body = 'window.__EXAMPLE_DATA__ = {"blob":"' + 'Z'.repeat(17 * 1024 * 1024) + '"};';
    const valid = '<script>' + body + '</script>';
    const expectedHtml = sha(valid);
    const expectedScript = sha(body);
    for (let i = 0; i < 2; i++) {
        const parsed = parseExportedViewerHtml(Buffer.from(valid), viewer);
        assert.equal(parsed.htmlSha256, expectedHtml);
        assert.equal(parsed.scriptBundleSha256, expectedScript);
    }
    const unclosed = '<div id="x" ' + 'a'.repeat(17 * 1024 * 1024);
    assert.throws(() => parseExportedViewerHtml(Buffer.from(unclosed), viewer), /Unclosed HTML tag/);
});

test('workspace watcher tracks explicit HTML data dependencies including nested hidden directories', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-watch-html-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, '.hidden', 'sub'), { recursive: true });
    const trackedRel = '.hidden/sub/scene.dat';
    const untrackedRel = '.hidden/sub/ignore.dat';
    const events = [];
    const watcher = createWorkspaceWatcher({
        targetDir: root,
        debounceMs: 30,
        trackedHtmlInput: (rel, directory = false) =>
            directory ? trackedRel.startsWith(rel + '/') : rel === trackedRel,
        onDelta: payload => events.push(payload)
    });
    watcher.start();
    t.after(() => watcher.stop());
    fs.writeFileSync(path.join(root, untrackedRel), 'ignore');
    fs.writeFileSync(path.join(root, trackedRel), 'v1');
    await new Promise(r => setTimeout(r, 150));
    await watcher.flushNow();
    assert.ok(events.some(e => e.changedPaths.includes(trackedRel)), JSON.stringify(events));
    assert.ok(!events.some(e => e.changedPaths.includes(untrackedRel)), JSON.stringify(events));
});

test('P1-1: discoveryErrors fail parity as INVALID_SIDECAR and runtime.verifyHtmlSurface returns structured diagnostics', async t => {
    const fixture = workspace(t);
    fixture.spatial();
    fixture.selections();
    const badSidecar = 'out/corrupt.html' + suffix;
    fixture.write(badSidecar, '{not-json');
    const graph = compileHtmlSurfaceGraph({ workspaceRoot: fixture.root, autoDiscover: true });
    assert.deepEqual(graph.discoveryErrors, [badSidecar]);
    const parity = verifyHtmlSurfaceParity(graph);
    assert.equal(parity.ok, false);
    assert.equal(parity.data.passed, false);
    assert.ok(parity.data.errors.some(e => e.severity === 'ERROR' && e.code === 'INVALID_SIDECAR' && e.detail === badSidecar));

    const runtime = await createHydraScopeRuntime({
        preferOllama: false, projectRoot: fixture.root, hydraClient: { isConfigured: () => false }
    });
    await runtime.ingestDirectory('.');
    const runtimeVerify = await runtime.verifyHtmlSurface();
    assert.equal(runtimeVerify.ok, false);
    assert.equal(runtimeVerify.error?.code, 'HTML_PARITY_FAILED');
    assert.equal(runtimeVerify.data.stats.surfaces, 2);
    assert.ok(runtimeVerify.data.errors.some(e => e.code === 'INVALID_SIDECAR' && e.detail === badSidecar));
});

test('P1-3: empty data-* and >256-char data-* values match CSS selectors accurately', t => {
    const fixture = workspace(t);
    const longVal = 'abc-' + 'm'.repeat(300) + '-xyz';
    fixture.spatial({
        body: `<div data-empty="" data-nonempty="filled" data-long="${longVal}"></div>` +
            '<style>' +
            '[data-empty=""] { color: green; }' +
            '[data-nonempty=""] { color: red; }' +
            '[data-long^="abc-"] { color: blue; }' +
            '[data-long$="-xyz"] { color: teal; }' +
            '[data-long*="mmm"] { color: gray; }' +
            '[data-long^=""] { color: black; }' +
            '</style>'
    });
    const report = verify(fixture.compile());
    assert.deepEqual(
        report.unmatchedCssSelectors.map(x => x.split(' → ')[1]).sort(),
        ['data-long^=', 'data-nonempty=']
    );
});

test('P1-4 & P2-9: inline window.__* scanner handles regex literals, ASI newlines, comments, rejects /garbage and skips empty src', () => {
    const ok = parseExportedViewerHtml(
        '<script src="">window.__EMPTY_SRC__ = {"x":1};</script>' +
        '<script>' +
        'const r = /"/; window.__REGEX_A__ = {"a":1};\n' +
        'const r2 = /["/]/; window.__REGEX_B__ = {"b":2}\n' +
        'console.log(1);\n' +
        'window.__COMMENT_LINE__ = {"c":3} // trailing line comment\n' +
        'window.__COMMENT_BLOCK__ = {"d":4} /* trailing block comment */' +
        '</script>',
        viewer
    );
    assert.deepEqual(
        ok.payloadSources.map(p => p.container).sort(),
        ['__COMMENT_BLOCK__', '__COMMENT_LINE__', '__REGEX_A__', '__REGEX_B__']
    );
    assert.throws(
        () => parseExportedViewerHtml('<script>window.__BAD__ = {"e":5} /garbage</script>', viewer),
        /Invalid payload assignment/
    );
});

test('P1-5: HTML data-vcmd/data-viewer-cmd are not falsely suppressed as guardedSends without an iframe', t => {
    const fixture = workspace(t);
    fixture.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const editorial = 1;',
        body: '<button data-vcmd="orphanCmd"></button><button data-viewer-cmd="orphanViewerCmd"></button>',
        scripts: [[
            '',
            `const f = document.getElementById('missing');
            function postToViewer(p) { if (!f) return; f.contentWindow.postMessage(p, '*'); }
            postToViewer({ cmd: 'realGuarded' });
            // sendViewerCommand mentioned in unrelated script`
        ]]
    });
    const report = verify(fixture.compile());
    assert.equal(report.passed, false);
    assert.ok(report.unmatchedPostMessages.some(m => m.includes('orphanCmd')));
    assert.ok(report.unmatchedPostMessages.some(m => m.includes('orphanViewerCmd')));
    assert.ok(!report.unmatchedPostMessages.some(m => m.includes('realGuarded')));
});

test('P1-6: switchable data-viewer-url targets apply to all viewer iframes, fallback frames, and zero-iframe pages', t => {
    // 1. Multiple data-viewer-iframe iframes
    const multi = workspace(t);
    multi.spatial();
    multi.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const m = 1;',
        body: '<iframe id="left" data-viewer-iframe="true" src="../' + viewer + '"></iframe>' +
            '<iframe id="right" data-viewer-iframe="true" src="../' + viewer + '"></iframe>' +
            '<button data-viewer-model-btn="true" data-viewer-url="./missing-multi.html"></button>',
        embeddedIframes: [
            { iframeId: 'left', relSrc: '../' + viewer },
            { iframeId: 'right', relSrc: '../' + viewer }
        ]
    });
    const multiGraph = multi.compile();
    const multiSurface = multiGraph.surfaces.find(s => s.htmlPath === companion);
    assert.equal(multiSurface.targets.filter(x => x.target === 'folio/missing-multi.html').length, 2);
    assert.ok(verify(multiGraph).brokenIframes.some(x => x.includes('missing-multi.html')));

    // 2. Fallback to #viewerFrame when no data-viewer-iframe exists
    const byId = workspace(t);
    byId.spatial();
    byId.emit({
        htmlPath: 'folio/alt.html', kind: 'folio-deck', source: 'export const alt = 1;'
    });
    byId.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const b = 1;',
        body: '<iframe id="viewerFrame" src="../' + viewer + '"></iframe>' +
            '<iframe id="other" src="./alt.html"></iframe>' +
            '<button data-viewer-model-btn="true" data-viewer-url="./missing-id.html"></button>',
        embeddedIframes: [
            { iframeId: 'viewerFrame', relSrc: '../' + viewer },
            { iframeId: 'other', relSrc: './alt.html' }
        ]
    });
    assert.ok(verify(byId.compile()).brokenIframes.some(x => x.includes('missing-id.html')));

    // 3. Fallback to single iframe when neither data-viewer-iframe nor #viewerFrame exists
    const single = workspace(t);
    single.spatial();
    single.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const s = 1;',
        body: '<iframe id="solo" src="../' + viewer + '"></iframe>' +
            '<button data-viewer-model-btn="true" data-viewer-url="./missing-solo.html"></button>',
        embeddedIframes: [{ iframeId: 'solo', relSrc: '../' + viewer }]
    });
    assert.ok(verify(single.compile()).brokenIframes.some(x => x.includes('missing-solo.html')));

    // 4. Zero iframes still resolves data-viewer-url and reports brokenIframes
    const zero = workspace(t);
    zero.emit({
        htmlPath: companion, kind: 'folio-editorial', source: 'export const z = 1;',
        body: '<button data-viewer-model-btn="true" data-viewer-url="./missing-zero.html"></button>'
    });
    assert.ok(verify(zero.compile()).brokenIframes.some(x => x.includes('missing-zero.html')));
});

test('P1-7: post-scanTags throw inside contract extraction aborts large-file digest workers cleanly', () => {
    const deep = '('.repeat(520) + ')'.repeat(520);
    const huge = '<script>window.__EXAMPLE_DATA__ = {"blob":"' + 'Q'.repeat(17 * 1024 * 1024) + '"};' +
        'document.getElementById("x");' + deep + '</script>';
    assert.throws(() => parseExportedViewerHtml(Buffer.from(huge), viewer), /Script nesting limit exceeded/);
});

test('optional consumedSha256 is validated when present and ignored when omitted', t => {
    const fixture = workspace(t);
    const manifest = fixture.spatial();
    const save = () => fixture.write(viewer + suffix, JSON.stringify(manifest));

    // Omitted passes
    assert.equal(verify(fixture.compile(), true).passed, true);

    // Valid 64-char hex passes
    manifest.dataInputs[0].consumedSha256 = sha('consumed-view');
    save();
    assert.equal(verify(fixture.compile(), true).passed, true);

    // Invalid values reject
    for (const bad of ['not-a-sha', '', null, 'a'.repeat(63)]) {
        manifest.dataInputs[0].consumedSha256 = bad;
        save();
        assert.throws(() => fixture.compile());
    }
});

test('runtime applyWorkspaceDelta handles backslash paths, omitted arrays, and bare manifest filenames', async t => {
    const fixture = workspace(t);
    const m = fixture.spatial();
    const runtime = await createHydraScopeRuntime({
        preferOllama: false, projectRoot: fixture.root, hydraClient: { isConfigured: () => false }
    });
    assert.equal((await runtime.ingestDirectory('.')).ok, true);

    // Omitted changedPaths / deletedPaths should succeed as a clean no-op delta without dropping graph nodes
    const beforeCount = runtime.getGraph().nodes.length;
    assert.ok(beforeCount > 0);
    const emptyDelta = await runtime.applyWorkspaceDelta({});
    assert.equal(emptyDelta.ok, true);
    assert.equal(emptyDelta.data.mode, 'noop');
    assert.equal(emptyDelta.data.nodeCount, beforeCount);
    assert.equal(runtime.getGraph().nodes.length, beforeCount);

    // Bare and nested bare ".hydrascope-manifest.json" filenames must not crash or create an empty html path
    const bareDelta = await runtime.applyWorkspaceDelta({
        changedPaths: ['.hydrascope-manifest.json', 'dir/.hydrascope-manifest.json'],
        deletedPaths: ['.hydrascope-manifest.json', 'dir/.hydrascope-manifest.json'],
    });
    assert.equal(bareDelta.ok, true);
    assert.equal(runtime.getGraph().nodes.length, beforeCount);

    // Mutate a non-code tracked JSON data input and pass its Windows backslash path:
    // delta-compiler treats non-code files as noop unless trackedHtmlInput normalizes backslashes.
    const dataInputRel = m.dataInputs[0].relPath;
    const backslashDataInput = dataInputRel.replace(/\//g, '\\');
    fixture.write(dataInputRel, JSON.stringify({ backslashUpdate: true }));
    const bsDelta = await runtime.applyWorkspaceDelta({ changedPaths: [backslashDataInput] });
    assert.equal(bsDelta.ok, true);
    assert.equal(bsDelta.data.mode, 'delta');
    const parity = await runtime.verifyHtmlSurface();
    assert.equal(parity.data.stale, true);

    // html-surface-graph relative() intentionally rejects backslashes in manifest/HTML paths
    const rejectedBackslash = await runtime.ingestHtmlSurface({
        htmlPaths: [viewer.replace(/\//g, '\\')],
        manifestPaths: [(viewer + suffix).replace(/\//g, '\\')],
    });
    assert.equal(rejectedBackslash.ok, false);

    // Valid POSIX htmlPaths + manifestPaths deduplicate into a single manualHtmlPaths entry
    const ingestRes = await runtime.ingestHtmlSurface({
        htmlPaths: [viewer],
        manifestPaths: [viewer + suffix],
    });
    assert.equal(ingestRes.ok, true);
    assert.deepEqual(runtime.getGraph().manualHtmlPaths, [viewer]);
});

test('R01 HTML surface regressions: 150k classes, payload collision, script scanner, continued expr, entities, HTML cmd, builder trace, multi-hop BFS, perf', (t) => {
    // 1. 150,000 space-separated class tokens do not overflow the stack.
    const bigClasses = Array.from({ length: 150000 }, (_, i) => `c${i}`).join(' ');
    const bigParsed = parseExportedViewerHtml(`<div class="${bigClasses}"></div>`, 'out/big.html');
    assert.equal(bigParsed.dom[0].names.length, 150000);

    // 2. HTML entities decoded in static attributes.
    const entParsed = parseExportedViewerHtml('<div id="a&amp;b" data-val="x&quot;y&#39;z&#x21;"></div>', 'out/ent.html');
    assert.ok(entParsed.dom[0].names.includes('#a&b'));
    assert.ok(entParsed.dom[0].names.includes('data-val=x"y\'z!'));

    // 3. Inline script scanner handles nested templates and postfix ++/-- before /.
    const tplParsed = parseExportedViewerHtml(
        '<script>const s = `a ${`window.__FAKE__={"bad":1}`} b`; let n = 1; const r = n++ / 2; window.__REAL__ = {"ok":1};</script>',
        'out/tpl.html'
    );
    assert.deepEqual(tplParsed.payloadSources.map((p) => p.container), ['__REAL__']);

    // 4. Continued expressions rejected as standalone payload assignments.
    assert.throws(
        () => parseExportedViewerHtml('<script>window.__A__ = {"x":1} /* comment */.x;</script>', 'out/cont.html'),
        /Invalid payload assignment/
    );

    // 5. Payload container and key identities do not collide (container 'a.b' vs container 'a' key 'b').
    const fCol = workspace(t);
    fCol.emit({
        htmlPath: 'out/col.html',
        kind: 'spatial-viewer',
        body: '<div id="scene"></div>',
        source: `
            const p = JSON.parse(document.getElementById('a').textContent);
            console.log(p.b);
        `,
        scripts: [
            [' id="a" type="application/json"', '{"b":1}'],
            [' id="a.b" type="application/json"', '{}'],
        ],
        payloadSources: [
            { kind: 'json_script_id', container: 'a', keys: ['b'] },
            { kind: 'json_script_id', container: 'a.b', keys: [] },
        ],
    });
    const colGraph = fCol.compile();
    const colVerify = verifyHtmlSurfaceParity(colGraph).data;
    assert.equal(colVerify.unusedPayloadKeys.length, 0);
    assert.ok(colGraph.nodes.filter((n) => n.id.startsWith('payload:out/col.html:a')).length >= 3);

    // 6. Guarded JS send must not suppress independent HTML data-vcmd command.
    const fCmd = workspace(t);
    fCmd.emit({
        htmlPath: 'out/target.html',
        kind: 'spatial-viewer',
        body: '<div id="scene"></div>',
        source: 'window.addEventListener("message", e => { if (e.data.cmd === "noop") return; });',
    });
    fCmd.emit({
        htmlPath: 'folio/sender.html',
        kind: 'folio-editorial',
        body: '<iframe id="v" src="../out/target.html"></iframe><button data-vcmd="missingCmd"></button>',
        embeddedIframes: [{ iframeId: 'v', relSrc: '../out/target.html' }],
        scripts: [['', 'function postToViewer(p){ const f=document.getElementById("v"); if(!f) return; f.contentWindow.postMessage(p,"*"); } postToViewer({cmd:"missingCmd"});']],
    });
    const cmdReport = verifyHtmlSurfaceParity(fCmd.compile()).data;
    assert.ok(cmdReport.unmatchedPostMessages.some((m) => m.includes('missingCmd')));

    // 7. Builder-only change and multi-hop reverse iframe/FEEDS_EXPORT BFS.
    const syntheticGraph = {
        nodes: [],
        edges: [
            { from: 'html:mid.html', to: 'html:outer.html', type: 'EMBEDS_IFRAME' },
            { from: 'html:leaf.html', to: 'html:mid.html', type: 'EMBEDS_IFRAME' },
            { from: 'file:src/build.ts', to: 'html:outer.html', type: 'FEEDS_EXPORT' },
            { from: 'html:outer.html', to: 'html:copy.html', type: 'FEEDS_EXPORT' },
        ],
        surfaces: [{ htmlPath: 'leaf.html' }],
        findings: Object.fromEntries([
            'missingRequiredDom', 'missingPayloadKeys', 'brokenIframes', 'unmatchedPostMessages',
            'unmatchedGlobals', 'driftFiles', 'missingOptionalDom', 'orphanHtmlControls',
            'unmatchedCssSelectors', 'unusedPayloadKeys',
        ].map((k) => [k, []])),
    };
    const traceRes = traceTsChangeToHtml(syntheticGraph, ['src/build.ts']);
    assert.deepEqual(traceRes.data.affectedHtml, ['copy.html', 'leaf.html', 'mid.html', 'outer.html']);

    // 8. BuilderFile edge emitted during compileHtmlSurfaceGraph.
    const fB = workspace(t);
    const mB = fB.spatial();
    const gB = fB.compile();
    assert.ok(gB.edges.some((e) => e.from === 'file:' + mB.builderFile && e.to === 'html:' + mB.htmlPath && e.type === 'FEEDS_EXPORT'));

    // 9. Linear CSS selector extraction & 800x800 unmatched attribute selector matching.
    const manyCss = '<style>' + Array.from({ length: 800 }, (_, i) => `[data-k*="miss${i}"]`).join(',') + '{color:red;}</style>' +
        Array.from({ length: 800 }, (_, i) => `<div data-k="value-${i}-ok"></div>`).join('');
    const tPerf = performance.now();
    const fPerf = workspace(t);
    fPerf.emit({ htmlPath: 'out/perf.html', kind: 'spatial-viewer', body: manyCss, source: 'export const ok = 1;' });
    fPerf.compile();
    assert.ok(performance.now() - tPerf < 1500, 'CSS + contract reconciliation should stay near-linear');
});

test('R02 html-surface-graph regressions: ASI token classification (++ vs !==) and uppercase hex entities (&#X26;)', () => {
    // #17: Standalone ++/-- on newline passes ASI; !== / != on newline fails ASI.
    const incParsed = parseExportedViewerHtml(
        '<script>let counter = 0;\nwindow.__A__={"x":1}\n++counter;\nwindow.__B__={"y":2}\n--counter;</script>',
        'out/inc.html'
    );
    assert.deepEqual(
        incParsed.payloadSources.map((p) => p.container),
        ['__A__', '__B__']
    );

    assert.throws(
        () => parseExportedViewerHtml('<script>window.__A__={"x":1}\n!== null;</script>', 'out/neq.html'),
        /Invalid payload assignment/
    );
    assert.throws(
        () => parseExportedViewerHtml('<script>window.__A__={"x":1}\n!= null;</script>', 'out/ne.html'),
        /Invalid payload assignment/
    );

    // #18: Uppercase hex entity &#X26; decodes to &.
    const entParsed = parseExportedViewerHtml('<div id="a&#X26;b"></div>', 'out/ent.html');
    assert.ok(entParsed.dom[0].names.includes('#a&b'));
});
