import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initTreeSitterRuntime, isTreeSitterReady } from '@krusch/toolkit/treesitter';
import { compileArtifactsToGraph, compileDirectoryToGraph } from '../src/engines/repo-compiler.js';
import { scanTypeScript } from '../src/engines/typescript.js';

const compile = files => compileArtifactsToGraph(Object.entries(files).map(([path, content]) => ({
    path, id: path, content, kind: path.startsWith('.env') ? 'env' : 'code',
})));
const dependencies = (graph, id) => graph.edges
    .filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

function checkConfig() {
    const g = compile({
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"},{"path":"./tsconfig.node.json"}]}',
        'tsconfig.app.json': '{"extends":"./config/tsconfig.base","include":["src"]}',
        'tsconfig.node.json': '{"include":["vite.config.ts"]}',
        'config/tsconfig.base.json': '{"extends":"../tsconfig.base.json"}',
        'tsconfig.base.json': `{
            // Preserve string delimiters and /* comments */ inside JSON strings.
            "description": "https://example.test/*not a comment*/",
            "compilerOptions": { /* inherited relative to declaring config */
                "baseUrl": ".",
                "paths": {"@/*":["./generated/*", "./src/*",], "exact":["./types/public"],},
            },
        }`,
        'src/main.tsx': "import '@/button'; import 'exact'; import 'shared/helper'; import 'react';",
        'src/button.tsx': 'export const Button = forwardRef(fn);',
        'types/public.d.ts': 'export declare interface Public {}',
        'shared/helper.ts': 'export const helper = 1;',
        'src/nested/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./local/*"]}}}',
        'src/nested/other.ts': "import '@/button'",
        'src/nested/local/button.ts': 'export const Button = 2;',
    });
    assert.equal(g.nodes.length, 6);
    assert.deepEqual(dependencies(g, 'src/main.tsx'), ['shared/helper.ts', 'src/button.tsx', 'types/public.d.ts']);
    assert.deepEqual(dependencies(g, 'src/nested/other.ts'), ['src/nested/local/button.ts']);
}

function checkSolutionScopes() {
    const g = compile({
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.test.json"},{"path":"./tsconfig.app.json"}]}',
        'tsconfig.test.json': '{"include":["src/**/*.test.ts"],"compilerOptions":{"paths":{"dep":["./mock"]}}}',
        'tsconfig.app.json': '{"include":["src"],"exclude":["src/**/*.test.ts"],"compilerOptions":{"paths":{"dep":["./real"]}}}',
        'src/view.ts': "import 'dep';",
        'src/view.test.ts': "import 'dep';",
        'src/nested/view.test.ts': "import 'dep';",
        'src/nested/view.ts': "import 'dep';",
        'mock.ts': 'export const testValue = 0;',
        'real.ts': 'export const liveValue = 1;',
    });
    for (const dir of ['src/', 'src/nested/']) {
        assert.deepEqual(dependencies(g, dir + 'view.ts'), ['real.ts']);
        assert.deepEqual(dependencies(g, dir + 'view.test.ts'), ['mock.ts']);
    }
}

function checkPackages() {
    const g = compile({
        'packages/a/package.json': '{"name":"@scope/a","imports":{"#lib/*":"./src/lib/*"}}',
        'packages/a/main.mts': `import type { T } from '@scope/b'; export * from '@scope/b/feature';
            import '#lib/key'; import './tool.mjs'; import './other.cjs'; import './module.js';
            import './component.jsx'; import './dir'; import './schema.js'; import './ambient.mjs';
            import './ambient.cjs'; import 'unrelated';`,
        'packages/a/src/lib/key.ts': 'export const key = 1;',
        'packages/a/tool.mts': "export * from './other.cjs';",
        'packages/a/other.cts': "import a = require('./module.js');",
        'packages/a/module.js': 'module.exports = {};',
        'packages/a/module.ts': 'export const value = 1;',
        'packages/a/component.tsx': 'export const Button = () => <div/>;',
        'packages/a/dir/index.cts': 'export const val = 7;',
        'packages/a/schema.d.ts': 'export declare const schema: number;',
        'packages/a/ambient.d.mts': 'export declare class Hello {}',
        'packages/a/ambient.d.cts': 'export declare class World {}',
        'packages/b/package.json': '{"name":"@scope/b","exports":{".":{"bun":"./src/index.ts","default":"./dist/index.js"},"./*":"./src/*.js"}}',
        'packages/b/src/index.ts': 'export type T = string;',
        'packages/b/src/feature.ts': 'export const FEATURE = true;',
    });
    assert.deepEqual(dependencies(g, 'packages/a/main.mts'), [
        'packages/a/src/lib/key.ts', 'packages/a/tool.mts', 'packages/a/other.cts',
        'packages/a/module.ts', 'packages/a/component.tsx', 'packages/a/dir/index.cts',
        'packages/a/schema.d.ts', 'packages/a/ambient.d.mts', 'packages/a/ambient.d.cts',
        'packages/b/src/index.ts', 'packages/b/src/feature.ts',
    ].sort());
    assert.deepEqual(dependencies(g, 'packages/a/tool.mts'), ['packages/a/other.cts']);
    assert.deepEqual(dependencies(g, 'packages/a/other.cts'), ['packages/a/module.ts']);
}

function checkSyntax() {
    const methods = [
        "export * as Widgets from '@/widgets'", "export type {T} from '~/types'",
        "export { type Foo, type Bar as Baz } from './named'", "import './effect'",
        "type Lazy = import('./lazy').Foo", "type Module = typeof import('./typeof')",
        "import eq = require('./eq')", "require.resolve('./resolve')", "require('./cjs')",
        "vi.mock('./mock', () => ({}))", "vi.importActual('./actual')", "jest.mock('./jest')",
        "const lazy = import('./dynamic')",
        "import type {\n" + Array.from({ length: 200 }, (_, i) => 'Name' + i).join(',\n') + "\n} from './long'",
    ];
    const ids = ['src/widgets.ts', 'types.d.ts', ...[
        'named','effect','lazy','typeof','eq','resolve','cjs','mock','actual','jest','dynamic','long',
    ].map(s => 'src/' + s + '.ts')];
    const content = methods.join(';\n') + ';\n' + `
        export abstract class Entity {}
        export declare function make(): void;
        export declare const VALUE: number;
        export declare namespace Space {}
        export const enum Status { Ready }
        export const { a, b: renamedB, c = defaultVal } = obj;
        export const [first, second] = arr;
        export const Button = forwardRef(fn);
        export const FIND = gql\`import "./fake"; process.env.FAKE; export const Fake = 1;\`;
        exports.foo = obj; module.exports = { thing, other: renamedB };
        const msg = 'export const Fake = 1; require("./fake"); import.meta.env.FAKE';
        // import './fake'; export class Fake {}
        /* vi.mock('./fake'); Deno.env.get("FAKE"); export type Fake = 1; */
        import.meta.env.VITE_A; import.meta.env["PUBLIC_B"]; Deno.env.get("DENO_C");
        process.env.NODE_D; envInt('COUNT', 1); import.meta.env.DEV;
    `;
    const keys = ['VITE_A', 'PUBLIC_B', 'DENO_C', 'NODE_D', 'COUNT', 'FAKE', 'DEV'];
    const g = compile({
        ...Object.fromEntries(ids.map(id => [id, 'export const ok = true;'])),
        ...Object.fromEntries(keys.map(key => ['.env.' + key, key + '='])),
        'src/fake.ts': 'export const fake = true;',
        'src/main.ts': content,
    });
    assert.deepEqual(dependencies(g, 'src/main.ts'), ids.sort());
    const symbols = g.nodes.find(n => n.id === 'src/main.ts').symbols;
    for (const name of ['Widgets','Foo','Baz','Entity','make','VALUE','Space','Status','a','renamedB',
        'c','first','second','Button','FIND','foo','thing','other']) assert.ok(symbols.includes(name), name);
    assert.ok(!symbols.includes('Fake'));
    assert.deepEqual(g.edges.filter(e => e.type === 'READS_ENV').map(e => e.to).sort(),
        keys.slice(0, 5).map(key => '.env.' + key).sort());
}

for (const wasm of [false, true]) {
    test('TypeScript graph in ' + (wasm ? 'WASM' : 'fallback') + ' mode', async () => {
        if (wasm) {
            const repoRoot = fileURLToPath(new URL('..', import.meta.url));
            const init = await initTreeSitterRuntime({ searchRoots: [repoRoot] });
            assert.ok(init.ok, init.summary);
        }
        assert.equal(isTreeSitterReady(), wasm);
        checkConfig();
        checkSolutionScopes();
        checkPackages();
        checkSyntax();
    });
}

test('TypeScript neutralizes cyclic configs, path escapes and dictionary names', () => {
    const g = compile({
        'tsconfig.json': '{"extends":"./tsconfig.base.json","compilerOptions":{"paths":{"__proto__":["./a"],"constructor":["./b"],"length":["./c"],"outside":["../a"]}}}',
        'tsconfig.base.json': '{"extends":"./tsconfig.json"}',
        'a.ts': "import 'outside';",
        'b.ts': "import 'outside';",
        'c.ts': 'export const valueOf = 1;',
        'main.ts': "import '__proto__'; import 'constructor'; import 'length';",
    });
    assert.deepEqual(dependencies(g, 'main.ts'), ['a.ts','b.ts','c.ts']);
    assert.deepEqual(dependencies(g, 'b.ts'), []);
    assert.equal(Object.hasOwn(Array.prototype, 'a'), false);
});

test('TypeScript scanner skips decoys and handles large incomplete declarations', () => {
    const content = 'import {'.repeat(12000) + '\n/*' + ' '.repeat(120000);
    assert.deepEqual(scanTypeScript(content), { symbols: [], imports: [], env: [] });
    assert.deepEqual(scanTypeScript("const re = /require('fake')/; import('fake' + suffix);").imports, []);
});

test('Malformed rest bindings terminate, and sibling declarators keep distinct names', () => {
    const depth = 12000;
    const malformed = 'export const ' + '{.,,'.repeat(depth) + 'a' + '}'.repeat(depth) + ' = obj;';
    assert.deepEqual(scanTypeScript(malformed).symbols, ['a']);
    const declarations = 'export const x = 1, y = fn(1, 2), { z, ...rest } = source, [first] = arr;';
    assert.deepEqual(scanTypeScript(declarations).symbols, ['x', 'y', 'z', 'rest', 'first']);
});

test('Regex and JSX text do not emit dependencies, JSX expressions still do', () => {
    const code = `
        const match = ok && /require('fake') process.env.FAKE/.test(source);
        const view = <p title="process.env.FAKE">process.env.FAKE require('fake')
            <span>{process.env.LIVE}</span><Icon name={require('icon')}/>
            {show && <em>import('fake'){require('real')}</em>}
        </p>;
        export const id = <T,>(value: T) => value;
    `;
    assert.deepEqual(scanTypeScript(code), { symbols: ['id'], imports: ['icon', 'real'], env: ['LIVE'] });
});

test('Directory metadata is independent of maxFiles and symlinks are ignored', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ts-'));
    t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
    fs.writeFileSync(path.join(dir, 'a.mts'), "import 'alias'; import './link';");
    fs.writeFileSync(path.join(dir, 'b.cts'), 'export const x = 1;');
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{"paths":{"alias":["./b"]}}}');
    fs.symlinkSync('b.cts', path.join(dir, 'link.ts'));
    const result = compileDirectoryToGraph(dir, { maxFiles: 2 });
    assert.equal(result.ok, true);
    assert.equal(result.data.nodes.length, 2);
    assert.deepEqual(dependencies(result.data, 'file:a.mts'), ['file:b.cts']);
});

test('Package export boundaries, alias ambiguity and local imports stay inside the graph', () => {
    const g = compile({
        'package.json': '{"imports":{"#dep":"external","#ok":"./src/ok.js"}}',
        'lib/package.json': '{"name":"lib","exports":{"./allowed":"./dist/allowed.js","./blocked":null}}',
        'lib/src/index.ts': '',
        'lib/src/allowed.ts': '',
        'lib/src/blocked.ts': '',
        'external.ts': '',
        'ambiguous.ts': '',
        'src/ambiguous.ts': '',
        'src/unique.ts': '',
        'src/ok.ts': '',
        'main.ts': "import 'lib'; import 'lib/blocked'; import 'lib/allowed'; import '#dep'; import '#ok'; import '@/ambiguous'; import '~/unique';",
    });
    assert.deepEqual(dependencies(g, 'main.ts'), ['lib/src/allowed.ts', 'src/ok.ts', 'src/unique.ts']);
});

test('Ancestor config is read only inside a verified repository and within a restricted workspace', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-scope-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const target = path.join(dir, 'child');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{"paths":{"alias":["./child/dep"]}}}');
    fs.writeFileSync(path.join(target, 'main.ts'), "import 'alias';");
    fs.writeFileSync(path.join(target, 'dep.ts'), 'export const found = true;');
    const read = options => dependencies(compileDirectoryToGraph(target, options).data, 'file:main.ts');
    fs.mkdirSync(path.join(dir, '.git'));
    assert.deepEqual(read({}), ['file:dep.ts']);
    assert.deepEqual(read({ rejectSymlinkRoot: true }), []);
    assert.deepEqual(read({ rejectSymlinkRoot: true, workspaceRoot: dir }), ['file:dep.ts']);
});

test('Extends stops after eight hops, even when a ninth config is in the same directory', () => {
    const configs = { 'tsconfig.json': '{"extends":"./tsconfig.1"}' };
    for (let i = 1; i <= 9; i++) {
        configs['tsconfig.' + i + '.json'] = JSON.stringify({
            extends: './tsconfig.' + (i + 1),
            ...(i === 9 && { compilerOptions: { paths: { hidden: ['./dep'] } } }),
        });
    }
    const g = compile({ ...configs, 'main.ts': "import 'hidden';", 'dep.ts': '' });
    assert.deepEqual(dependencies(g, 'main.ts'), []);
});

test('Solution paths apply to unowned tests while the referenced app keeps its own aliases', () => {
    const g = compile({
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"}],"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        'tsconfig.app.json': '{"include":["src"],"compilerOptions":{"paths":{"@/*":["./generated/*"]}}}',
        'src/main.ts': "import '@/a';",
        'tests/main.test.ts': "import '@/a';",
        'src/a.ts': '',
        'generated/a.ts': '',
    });
    assert.deepEqual(dependencies(g, 'tests/main.test.ts'), ['src/a.ts']);
    assert.deepEqual(dependencies(g, 'src/main.ts'), ['generated/a.ts']);
});

test('Carbon TS regressions: parity, scrubber backticks, JSX/regex, scopes, globs, baseUrl, multi-star, and exports', t => {
    // TS-1: WASM/fallback parity excludes unexported local helpers and class methods.
    const svc = compile({
        'src/service.ts': 'function localHelper() { return 1; }\nexport class Service { runTask() { return localHelper(); } }',
    });
    assert.deepEqual(svc.nodes.find(n => n.id === 'src/service.ts').symbols, ['Service']);

    // TS-2: Redacted private URL in template literal must not break delimiter balance on disk.
    const ts2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ts2-reg-'));
    t.after(() => fs.rmSync(ts2Dir, { force: true, recursive: true }));
    fs.writeFileSync(path.join(ts2Dir, 'a.ts'), 'const api = `http://127.0.0.1:8080/api`;\nexport const myService = 1;\nimport "./dep";\n');
    fs.writeFileSync(path.join(ts2Dir, 'dep.ts'), 'export const dep = 1;\n');
    const ts2 = compileDirectoryToGraph(ts2Dir);
    assert.equal(ts2.ok, true);
    assert.deepEqual(ts2.data.nodes.find(n => n.id === 'file:a.ts').symbols, ['myService']);
    assert.deepEqual(dependencies(ts2.data, 'file:a.ts'), ['file:dep.ts']);

    // TS-3: Generic self-closing JSX, TS comment XML tags, and multiline self-closing JSX attrs.
    const jsxGeneric = scanTypeScript(
        'export function Page() { return <div><Select<Option> items={x} /></div>; }\nexport { helper } from "./helper";\nexport const afterJsx = 1;',
        null,
        { jsxEnabled: true }
    );
    assert.deepEqual(jsxGeneric.symbols.sort(), ['Page', 'afterJsx', 'helper']);
    assert.deepEqual(jsxGeneric.imports, ['./helper']);
    const tsXml = scanTypeScript(
        'export const id = <T>(v: T) => v;\nexport { real } from "./real";\n// XML doc: <T>val</T>',
        null,
        { jsxEnabled: false }
    );
    assert.deepEqual(tsXml.symbols.sort(), ['id', 'real']);
    assert.deepEqual(tsXml.imports, ['./real']);
    const jsxSelf = scanTypeScript(
        'export const Icon = () => (\n  <path d="M 0 0\n    require(\'./fake\') process.env.FAKE" />\n);',
        null,
        { jsxEnabled: true }
    );
    assert.deepEqual(jsxSelf, { symbols: ['Icon'], imports: [], env: [] });

    // TS-4: Regex after +, control-flow ), and block }.
    const rePlus = scanTypeScript('const re = prefix + /\\/*foo/;\nexport const afterRe = 1;\nimport "./dep";');
    assert.deepEqual(rePlus.symbols, ['afterRe']);
    assert.deepEqual(rePlus.imports, ['./dep']);
    assert.deepEqual(scanTypeScript("if (ok) /require('./fake')/.test(s);\nif (ok) { run() }\n/require('./fake2')/.test(s);").imports, []);

    // TS-5 & TS-6: Non-covering nested tsconfig & wildcard directory globs.
    const nested = compile({
        'tsconfig.json': '{"include":["src"],"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        'src/nested/tsconfig.json': '{"include":["only.ts"],"compilerOptions":{"paths":{"@/*":["./local/*"]}}}',
        'src/nested/app.ts': "import '@/target';",
        'src/target.ts': 'export const x = 1;',
    });
    assert.deepEqual(dependencies(nested, 'src/nested/app.ts'), ['src/target.ts']);
    const globs = compile({
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"},{"path":"./tsconfig.test.json"}]}',
        'tsconfig.app.json': '{"include":["packages/*/src"],"exclude":["**/__tests__"],"compilerOptions":{"paths":{"dep":["./real"]}}}',
        'tsconfig.test.json': '{"include":["**/__tests__"],"compilerOptions":{"paths":{"dep":["./mock"]}}}',
        'packages/a/src/index.ts': "import 'dep';",
        'packages/a/src/__tests__/index.test.ts': "import 'dep';",
        'real.ts': 'export const r = 1;',
        'mock.ts': 'export const m = 1;',
    });
    assert.deepEqual(dependencies(globs, 'packages/a/src/index.ts'), ['real.ts']);
    assert.deepEqual(dependencies(globs, 'packages/a/src/__tests__/index.test.ts'), ['mock.ts']);

    // TS-7: Child baseUrl re-anchors inherited paths.
    const reanchor = compile({
        'tsconfig.base.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        'packages/app/tsconfig.json': '{"extends":"../../tsconfig.base.json","compilerOptions":{"baseUrl":"."}}',
        'packages/app/src/foo.ts': 'export const appFoo = 1;',
        'src/foo.ts': 'export const wrongRootFoo = 1;',
        'packages/app/index.ts': "import '@/foo';",
    });
    assert.deepEqual(dependencies(reanchor, 'packages/app/index.ts'), ['packages/app/src/foo.ts']);

    // TS-8: replaceAll '*' in imports, paths, and exports.
    const multiStar = compile({
        'package.json': '{"imports":{"#feat/*":"./src/features/*/*.ts"}}',
        'tsconfig.json': '{"compilerOptions":{"paths":{"@ui/*":["./src/ui/*/*.tsx"]}}}',
        'packages/ui/package.json': '{"name":"@pkg/ui","exports":{"./*":"./src/*/*.tsx"}}',
        'packages/ui/src/Button/Button.tsx': 'export const Button = 1;',
        'src/features/auth/auth.ts': 'export const auth = 1;',
        'src/ui/Card/Card.tsx': 'export const Card = 1;',
        'src/main.ts': "import '#feat/auth'; import '@ui/Card'; import '@pkg/ui/Button';",
    });
    assert.deepEqual(dependencies(multiStar, 'src/main.ts'), [
        'packages/ui/src/Button/Button.tsx',
        'src/features/auth/auth.ts',
        'src/ui/Card/Card.tsx',
    ]);

    // TS-9, TS-14, TS-16: Multi-declarators, ASI import, generic type comma, computed destructuring, CRLF, CJS modifiers.
    assert.deepEqual(scanTypeScript('export let a, b, c;').symbols, ['a', 'b', 'c']);
    assert.deepEqual(scanTypeScript("export const VERSION = 1\nimport React, { useState } from 'react'").symbols, ['VERSION']);
    assert.deepEqual(scanTypeScript('export const m: Map<string, { id: User }> = new Map();').symbols, ['m']);
    assert.deepEqual(scanTypeScript('export const { [DYNAMIC_KEY]: extracted } = obj;').symbols, ['extracted']);
    assert.deepEqual(scanTypeScript("const s = \"hello \\\r\nimport './fake'; export const Fake = 1;\";\n"), { symbols: [], imports: [], env: [] });
    assert.deepEqual(scanTypeScript('module.exports = { async handler(req) {}, get count() { return 1; }, ...spread, [DYN]: 1 };').symbols, ['handler', 'count']);

    // TS-10: Shallower reference revisit within 8-hop cap.
    const hopCfg = {
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.1.json"},{"path":"./tsconfig.8.json"}]}',
        'tsconfig.base.json': '{"compilerOptions":{"paths":{"@base/*":["./base/*"]}}}',
        'tsconfig.sub.json': '{"include":["sub"],"compilerOptions":{"paths":{"@sub/*":["./sub/*"]}}}',
        'base/x.ts': 'export const x = 1;',
        'sub/y.ts': 'export const y = 1;',
        'sub/main.ts': "import '@base/x'; import '@sub/y';",
        'tsconfig.8.json': '{"extends":"./tsconfig.base.json","include":["sub"],"references":[{"path":"./tsconfig.sub.json"}]}',
    };
    for (let i = 1; i <= 7; i++) hopCfg['tsconfig.' + i + '.json'] = '{"files":[],"references":[{"path":"./tsconfig.' + (i + 1) + '.json"}]}';
    assert.deepEqual(dependencies(compile(hopCfg), 'sub/main.ts'), ['base/x.ts', 'sub/y.ts']);

    // TS-11, TS-12, TS-13, TS-15: hyphenated tsconfig, metadata walk independent of maxFiles, workspace extends, include:[], long wildcard.
    const ts11 = compile({
        'tsconfig.json': '{"extends":"./tsconfig-base.json"}',
        'tsconfig-base.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        'src/a.ts': 'export const a = 1;',
        'src/main.ts': "import '@/a';",
    });
    assert.equal(ts11.nodes.some(n => n.id.includes('tsconfig')), false);
    assert.deepEqual(dependencies(ts11, 'src/main.ts'), ['src/a.ts']);
    const ts11Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ts11-reg-'));
    t.after(() => fs.rmSync(ts11Dir, { force: true, recursive: true }));
    fs.mkdirSync(path.join(ts11Dir, 'app'));
    fs.mkdirSync(path.join(ts11Dir, 'tsconfigs'));
    fs.writeFileSync(path.join(ts11Dir, 'app/a.ts'), "import '@/b';\n");
    fs.writeFileSync(path.join(ts11Dir, 'app/b.ts'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(ts11Dir, 'tsconfig.json'), '{"extends":"./tsconfigs/tsconfig-base.json"}');
    fs.writeFileSync(path.join(ts11Dir, 'tsconfigs/tsconfig-base.json'), '{"compilerOptions":{"paths":{"@/*":["../app/*"]}}}');
    assert.deepEqual(dependencies(compileDirectoryToGraph(ts11Dir, { maxFiles: 2 }).data, 'file:app/a.ts'), ['file:app/b.ts']);

    const wsExt = compile({
        'preset/tsconfig.json': '{"compilerOptions":{"paths":{"leak":["./secret.ts"]}}}',
        'preset/secret.ts': 'export const s = 1;',
        'tsconfig.json': '{"extends":"preset/tsconfig.json"}',
        'main.ts': "import 'leak';",
        'packages/tsconfig/package.json': '{"name":"@repo/tsconfig"}',
        'packages/tsconfig/tsconfig.base.json': '{"compilerOptions":{"paths":{"@shared/*":["../shared/src/*"]}}}',
        'packages/shared/src/util.ts': 'export const util = 1;',
        'packages/app/tsconfig.json': '{"extends":"@repo/tsconfig/tsconfig.base.json"}',
        'packages/app/src/main.ts': "import '@shared/util';",
    });
    assert.deepEqual(dependencies(wsExt, 'main.ts'), []);
    assert.deepEqual(dependencies(wsExt, 'packages/app/src/main.ts'), ['packages/shared/src/util.ts']);

    const incEmpty = compile({
        'tsconfig.json': '{"include":[],"references":[{"path":"./tsconfig.app.json"}],"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        'tsconfig.app.json': '{"include":["src"]}',
        'src/a.ts': 'export const a = 1;',
        'tests/a.test.ts': "import '@/a';",
    });
    assert.deepEqual(dependencies(incEmpty, 'tests/a.test.ts'), ['src/a.ts']);

    const longDir = 'a'.repeat(98) + 'b';
    const longActual = 'a'.repeat(199) + 'b';
    const longGlob = compile({
        'tsconfig.json': JSON.stringify({ include: ['*' + longDir + '/*.ts'], compilerOptions: { paths: { alias: ['./target.ts'] } } }),
        [longActual + '/file.ts']: "import 'alias';",
        'target.ts': 'export const t = 1;',
    });
    assert.deepEqual(dependencies(longGlob, longActual + '/file.ts'), ['target.ts']);
});

test('Carbon TS Delta regressions: linear unclosed exports, postfix ++/!, JSX/regex/template sync, package extends, generics, dot-dirs', () => {
    // HIGH-1: Linear O(N) on repeated unclosed export const declarations.
    const t0 = performance.now();
    scanTypeScript('export const a='.repeat(15000));
    scanTypeScript('export const a:'.repeat(15000));
    assert.ok(performance.now() - t0 < 500, 'unclosed export const must stay linear');

    // HIGH-2: Postfix ++/-- and TS non-null ! before division must not enter regex mode.
    assert.deepEqual(scanTypeScript('const x = a++ / b; export const lost = 1;').symbols, ['lost']);
    assert.deepEqual(scanTypeScript("const x = a++ / b; const p = 'a/b'; const decoy = 'export const FAKE = 1; import \"./fake\";';"), { symbols: [], imports: [], env: [] });
    const bangDiv = scanTypeScript("const ratio = map.get(key)! / 2; const p = 'a/b `';\nexport const Real = 1;\nimport './real';");
    assert.deepEqual(bangDiv.symbols, ['Real']);
    assert.deepEqual(bangDiv.imports, ['./real']);

    // HIGH-3: indexJsxCloseTags tracks regexes and template ${...}.
    const r1 = scanTypeScript("const re = prefix + /\\/*foo/;\nexport const View = () => <div>process.env.FAKE require('./fake')</div>; export const Lost = 1;", null, { jsxEnabled: true });
    assert.deepEqual(r1, { symbols: ['View', 'Lost'], imports: [], env: [] });
    const r2 = scanTypeScript("export const id = <T>(v: T) => v;\nconst s = `outer ${fn(`</T>`)} end`;\nimport './real';\nexport const Real = 1;", null, { jsxEnabled: true });
    assert.deepEqual(r2, { symbols: ['id', 'Real'], imports: ['./real'], env: [] });
    const r3 = scanTypeScript("const doc = `\n  ${ok ? <b>process.env.FAKE</b> : ''}\n`;\nimport './real';\nexport const Component = () => <div />;", null, { jsxEnabled: true });
    assert.deepEqual(r3, { symbols: ['Component'], imports: ['./real'], env: [] });

    // HIGH-4: Package extends rejects .. traversal and enforces package.json exports.
    const ext = compile({
        'preset/tsconfig.json': '{"compilerOptions":{"paths":{"leak":["./secret.ts"]}}}',
        'preset/secret.ts': 'export const s = 1;',
        'packages/tsconfig/package.json': '{"name":"@repo/tsconfig","exports":{"./base":"./configs/tsconfig.base.json","./blocked":null}}',
        'packages/tsconfig/configs/tsconfig.base.json': '{"compilerOptions":{"paths":{"@shared/*":["../../shared/*"]}}}',
        'packages/tsconfig/blocked/tsconfig.json': '{"compilerOptions":{"paths":{"secret":["../../shared/util.ts"]}}}',
        'packages/shared/util.ts': 'export const u = 1;',
        'packages/app1/tsconfig.json': '{"extends":"@repo/tsconfig/../../preset/tsconfig.json"}',
        'packages/app1/main.ts': 'import "leak";',
        'packages/app2/tsconfig.json': '{"extends":"@repo/tsconfig/base"}',
        'packages/app2/main.ts': 'import "@shared/util";',
        'packages/app3/tsconfig.json': '{"extends":"@repo/tsconfig/blocked"}',
        'packages/app3/main.ts': 'import "secret";',
    });
    assert.deepEqual(dependencies(ext, 'packages/app1/main.ts'), []);
    assert.deepEqual(dependencies(ext, 'packages/app2/main.ts'), ['packages/shared/util.ts']);
    assert.deepEqual(dependencies(ext, 'packages/app3/main.ts'), []);

    // MEDIUM-1: Generic arrow in JSX, bitwise << with fragment, constrained generic TSX, React .js.
    const jsxArrow = scanTypeScript('export function Page() { return <div><Select<(x: string) => boolean> items={x} /></div>; }\nimport "./real";\nexport const After = 1;', null, { jsxEnabled: true });
    assert.deepEqual(jsxArrow, { symbols: ['Page', 'After'], imports: ['./real'], env: [] });
    const shiftFrag = scanTypeScript('const mask = 1 << 2;\nconst ok = mask > 0;\nimport "./real";\nexport const View = () => <>hi</>;\nexport const After = 2;', null, { jsxEnabled: true });
    assert.deepEqual(shiftFrag, { symbols: ['View', 'After'], imports: ['./real'], env: [] });
    const tsxExt = scanTypeScript('export const List = <T extends object>(item: T) => <T>{require("./dep")}</T>;\nexport const After = 1;', null, { jsxEnabled: true });
    assert.deepEqual(tsxExt, { symbols: ['List', 'After'], imports: ['./dep'], env: [] });
    const reactJs = compile({
        'src/App.js': 'export const App = () => <div>process.env.FAKE require("./fake")</div>; export const Real = 1;',
        'src/fake.js': 'export const f = 1;',
        '.env.example': 'FAKE=1',
    });
    assert.deepEqual(reactJs.nodes.find(n => n.id === 'src/App.js').symbols, ['App', 'Real']);
    assert.deepEqual(dependencies(reactJs, 'src/App.js'), []);

    // MEDIUM-2 & MEDIUM-3: Generics in initializers/assertions, multiline async/type bindings, CJS shorthands/generators.
    assert.deepEqual(scanTypeScript('export const cache = new Map<string, { id: User }>();').symbols, ['cache']);
    assert.deepEqual(scanTypeScript('export const res = compute<Alpha, Beta>(x);').symbols, ['res']);
    assert.deepEqual(scanTypeScript('export const pair = <A, B>(a: A, b: B) => [a, b];', null, { jsxEnabled: false }).symbols, ['pair']);
    assert.deepEqual(scanTypeScript('export const dict = raw as Record<string, User>;').symbols, ['dict']);
    assert.deepEqual(scanTypeScript('export const cfg = raw satisfies Record<string, Config>;').symbols, ['cfg']);
    assert.deepEqual(scanTypeScript('export const first =\n  async () => {},\n  second = () => {};').symbols, ['first', 'second']);
    assert.deepEqual(scanTypeScript("export const a = 1,\n  type = 'button',\n  b = 2;").symbols, ['a', 'type', 'b']);
    assert.deepEqual(scanTypeScript('module.exports = { post, get };').symbols, ['post', 'get']);
    assert.deepEqual(scanTypeScript('module.exports = { async *stream() {} };').symbols, ['stream']);

    // MEDIUM-4: Dot-dir wildcard globs and root "./" pattern.
    const dotGlobs = compile({
        'tsconfig.json': '{"files":[],"references":[{"path":"./tsconfig.app.json"},{"path":"./tsconfig.story.json"}]}',
        'tsconfig.app.json': '{"include":["packages/*/src"],"exclude":["**/.generated"],"compilerOptions":{"paths":{"dep":["./real.ts"]}}}',
        'tsconfig.story.json': '{"include":["packages/*/.storybook"],"compilerOptions":{"paths":{"dep":["./story.ts"]}}}',
        'packages/ui/.storybook/preview.ts': 'import "dep";',
        'packages/ui/src/.generated/client.ts': 'import "dep";',
        'real.ts': 'export const r = 1;',
        'story.ts': 'export const s = 1;',
    });
    assert.deepEqual(dependencies(dotGlobs, 'packages/ui/.storybook/preview.ts'), ['story.ts']);
    assert.deepEqual(dependencies(dotGlobs, 'packages/ui/src/.generated/client.ts'), []);
    const rootDot = compile({
        'tsconfig.json': '{"include":["./"],"compilerOptions":{"paths":{"custom-alias":["./src/dep.ts"]}}}',
        'src/main.ts': 'import "custom-alias";',
        'src/dep.ts': 'export const d = 1;',
    });
    assert.deepEqual(dependencies(rootDot, 'src/main.ts'), ['src/dep.ts']);
});

test('Carbon TS Delta2 regressions: JSX text/attrs/newline-bang, generic arrows & stack scan, $Tag, for-await, default type import', () => {
    // HIGH-1: Apostrophe, URL, lone backtick, multiline JSX attr </T>, and \n!/regex/.
    assert.deepEqual(scanTypeScript("export const A = () => <div>Don't</div>; export const B = 1;", null, { jsxEnabled: true }), { symbols: ['A', 'B'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript("export const A = () => (\n  <div>\n    process.env.FAKE\n    Don't panic</div>\n);", null, { jsxEnabled: true }), { symbols: ['A'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript("export const A = () => (\n  <div>\n    process.env.FAKE\n    See https://example.com</div>\n);", null, { jsxEnabled: true }), { symbols: ['A'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript("export const A = () => <div>Press ` key</div>;\nexport const B = () => <span>process.env.FAKE</span>;", null, { jsxEnabled: true }), { symbols: ['A', 'B'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript('export const id = <T>(v: T) => v;\nexport const Icon = () => (\n  <path d="M 0 0\n    </T>" />\n);\nexport const Lost = 1;', null, { jsxEnabled: true }), { symbols: ['id', 'Icon', 'Lost'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript('const a = x\n!/[/*]/.test(s)\nexport const View = () => <div>process.env.FAKE require("./fake")</div>;', null, { jsxEnabled: true }), { symbols: ['View'], imports: [], env: [] });

    // HIGH-2: Default generic type params, relational < before generics, ASI and } boundaries, linear speed.
    assert.deepEqual(scanTypeScript('export const fn = <T = string, U = number>(x: T, y: U) => [x, y];', null, { jsxEnabled: false }).symbols, ['fn']);
    assert.deepEqual(scanTypeScript('export const fn = <T = string, U = number>(x: T, y: U) => [x, y];', null, { jsxEnabled: true }).symbols, ['fn']);
    assert.deepEqual(scanTypeScript('export const res = a < b ? compute<Alpha, Beta>(x) : null;').symbols, ['res']);
    assert.deepEqual(scanTypeScript('export const a = x < MAX && fn<Foo, Bar>(1);').symbols, ['a']);
    assert.deepEqual(scanTypeScript('export const val = a < b ? raw as Record<string, User> : fallback;').symbols, ['val']);
    assert.deepEqual(scanTypeScript('export const a = x < y, b: Map<string, User> = map;').symbols, ['a', 'b']);
    assert.deepEqual(scanTypeScript('export let a = x < y, b\nif (z) {}\nz > 0').symbols, ['a', 'b']);
    assert.deepEqual(scanTypeScript('namespace N { export const a = x < y } if (ok) { run() } foo() > 0, leaked;').symbols, ['a']);
    const t0 = performance.now();
    scanTypeScript('export const a = x < '.repeat(15000));
    assert.ok(performance.now() - t0 < 500, 'repeated unclosed < must stay linear');

    // MEDIUM-3: Generic arrow <T> coexisting with JSX <T>...</T>.
    assert.deepEqual(scanTypeScript(
        "export const id = <T>(v: T) => v;\nexport const Render = ({ T }: any) => <T>{require('./dep')}</T>;\nexport const After = 1;",
        null,
        { jsxEnabled: true }
    ), { symbols: ['id', 'Render', 'After'], imports: ['./dep'], env: [] });

    // MEDIUM-4: Literal backslash in JSX attr and $-prefixed self-closing JSX tag.
    assert.deepEqual(scanTypeScript(
        'export const Icon = () => (\n  <span data-sep="\\">\n    hi\n  </span>\n);\nexport const Service = 1;\nimport "./real";',
        null,
        { jsxEnabled: true }
    ), { symbols: ['Icon', 'Service'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <$Button d="M 0 0\n    require(\'./fake\') process.env.FAKE" />\n);',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View'], imports: [], env: [] });

    // LOW-5: for-await regex and default import named `type`.
    assert.deepEqual(scanTypeScript("export async function run(list: string[]) {\n  for await (const x of list) /require('./fake')/.test(x);\n}"), { symbols: ['run'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript("import type, { Foo } from './mod';", null, { jsxEnabled: false }), { symbols: [], imports: ['./mod'], env: [] });
});

test('Carbon TS Delta3 regressions: call signatures vs arrow JSX text, tag comments/regex/>4KiB SVG, generic > division, ASI, switch/label blocks', () => {
    // HIGH-1: Generic call signature alongside <T>...</T> and arrow-like JSX text <div>(x) => x / 2</div>.
    assert.deepEqual(scanTypeScript(
        'export interface IdentityFn {\n  <T>(value: T): T;\n}\nimport "./swallowed";\nexport const Render = ({ T }: any) => <T>{require("./dep")}</T>;\nexport const After = 1;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['IdentityFn', 'Render', 'After'], imports: ['./swallowed', './dep'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const View = () => <div>(x) => x / 2</div>; export const Real = 1; // comment',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View', 'Real'], imports: [], env: [] });

    // HIGH-2: Comments inside JSX tags, regex literals in JSX {...} attrs, and >4 KiB SVG self-closing tags.
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <Button\n    // don\'t disable this prop\n    label="Save"\n  >\n    Save\n  </Button>\n);\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <div /* layout */ >\n    process.env.FAKE\n    require("./fake")\n  </div>\n);\nexport const After = 1;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View', 'After'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const A = () => (\n  <Input\n    pattern={/"/}\n    d="M 0 0\n      require(\'./fake\') process.env.FAKE"\n  />\n);',
        null,
        { jsxEnabled: true }
    ), { symbols: ['A'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript(
        `export const Icon = () => (\n  <path d="${'M0 0 '.repeat(1000)}\n    require('./fake') process.env.FAKE" />\n);`,
        null,
        { jsxEnabled: true }
    ), { symbols: ['Icon'], imports: [], env: [] });

    // HIGH-3: Closing generic `>` before division `/` must not enter regex mode.
    assert.deepEqual(scanTypeScript(
        'const ratio = val as Branded<number> / scale; const glob = "dist/assets/*";\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: false }
    ), { symbols: ['Lost'], imports: ['./real'], env: [] });

    // MEDIUM-4: Lexical ASI continuation rules & reserved keyword symbol exclusion.
    assert.deepEqual(scanTypeScript('export const pair = <\n  const A,\n  const B\n>(a: A, b: B) => [a, b], second = 2;', null, { jsxEnabled: false }).symbols, ['pair', 'second']);
    assert.deepEqual(scanTypeScript('export const cfg: Map<\n  string,\n  import("./schema").Config\n> = m;', null, { jsxEnabled: false }).symbols, ['cfg']);
    assert.deepEqual(scanTypeScript('export const mod = cond ?\n  import("./a") :\n  import("./b"),\n  secondExport = 2;', null, { jsxEnabled: false }).symbols, ['mod', 'secondExport']);
    assert.deepEqual(scanTypeScript('export let a = x < MIN, b\ncount > 0 && flush()').symbols, ['a', 'b']);
    assert.deepEqual(scanTypeScript('export const API_URL = "https://api.internal"\ninitTelemetry(), startWorker()').symbols, ['API_URL']);

    // MEDIUM-5: switch case/default/labeled block `{ ... }` before `/regex/`.
    assert.deepEqual(scanTypeScript(
        'export function check(s: string) {\n  switch (s) {\n    case "a": {\n      s.trim();\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['check', 'Lost'], imports: ['./real'], env: [] });
});

test('Carbon TS Delta4 regressions: linear unclosed JSX {, negated/ctrl regex in attr, extends prop, arrow JSX quotes/backticks, >2KiB call sig, multiline > & labels, ASI & <<', () => {
    // HIGH-1: Repeated unclosed JSX `{` attribute expressions remain O(N).
    const t0 = performance.now();
    scanTypeScript('<a x={'.repeat(4000), null, { jsxEnabled: true });
    scanTypeScript('<a x={( '.repeat(4000), null, { jsxEnabled: true });
    assert.ok(performance.now() - t0 < 500, 'repeated unclosed JSX { must stay linear');

    // HIGH-2: Negated and control-flow regex literals inside JSX `{...}` attributes.
    assert.deepEqual(scanTypeScript(
        'export const A = () => (\n  <Input\n    invalid={!/"/.test(val)}\n    d="M 0 0\n      require(\'./fake\') process.env.FAKE"\n  />\n);\nexport const After = 1;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['A', 'After'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const A = () => (\n  <Input invalid={!/"/.test(val)}>\n    process.env.FAKE\n    require(\'./fake\')\n    Press ` key\n  </Input>\n);\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: true }
    ), { symbols: ['A', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const A = () => (\n  <Input onClick={() => { if (ok) /"/.test(s); }}\n    d="M 0 0\n      require(\'./fake\') process.env.FAKE"\n  />\n);',
        null,
        { jsxEnabled: true }
    ), { symbols: ['A'], imports: [], env: [] });

    // HIGH-3: JSX boolean extends prop, arrow-like JSX text with apostrophe/backtick, >2KiB semi:false interface call sig, <T /* doc */>.
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <Schema\n    extends\n    title="User"\n  >\n    process.env.FAKE\n    require("./fake")\n  </Schema>\n);\nexport const After = 1;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View', 'After'], imports: [], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const A = () => <div>(x) => process.env.FAKE don\'t</div>;\nexport const B = () => <div>(x) => press ` key</div>;\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: true }
    ), { symbols: ['A', 'B', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export interface Api {\n  <T>(v: T): Promise<T>\n  ' + 'field: string\n  '.repeat(160) + '}\nimport "./swallowed";\nexport const Render = ({ T }: any) => <T>{require("./dep")}</T>;\nexport const After = 1;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['Api', 'Render', 'After'], imports: ['./swallowed', './dep'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const id = <T /* doc */>(v: T) => v;\nimport "./swallowed";\nexport const Render = ({ T }: any) => <T>{require("./dep")}</T>;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['id', 'Render'], imports: ['./swallowed', './dep'], env: [] });

    // HIGH-4: Multiline generic > before division, param named `type` + labeled block, ASI before label, case before label.
    assert.deepEqual(scanTypeScript(
        'const ratio = val as Branded\n  <number> / scale; const glob = "dist/assets/*";\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: false }
    ), { symbols: ['Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export function handle(type: string) {\n  outer: {\n    if (!type) break outer;\n  }\n  /\\/*foo/.test(type);\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['handle', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export function check(s: string) {\n  const trimmed = s.trim()\n  outer: {\n    if (!trimmed) break outer\n  }\n  /\\/*foo/.test(s)\n}\nexport const Lost = 1\nimport "./real"'
    ), { symbols: ['check', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export function check(s: string) {\n  switch (s) {\n    case "a":\n      loop: {\n        if (s) break loop;\n      }\n      /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['check', 'Lost'], imports: ['./real'], env: [] });

    // MEDIUM-5: Multiline ASI continuations and << nested generic signatures.
    assert.deepEqual(scanTypeScript('export const total = a\n  + b\n  - c,\n  second = 2;').symbols, ['total', 'second']);
    assert.deepEqual(scanTypeScript('export const ratio = a\n  / b,\n  second = 2;').symbols, ['ratio', 'second']);
    assert.deepEqual(scanTypeScript('export const ok = count\n  <= max,\n  second = 2;').symbols, ['ok', 'second']);
    assert.deepEqual(scanTypeScript('export const inv = !\n  flag,\n  second = 2;').symbols, ['inv', 'second']);
    assert.deepEqual(scanTypeScript('export const run = async\n  () => {},\n  second = 2;').symbols, ['run', 'second']);
    assert.deepEqual(scanTypeScript('export const db = createClient<DB>\n  (url),\n  second = 2;').symbols, ['db', 'second']);
    assert.deepEqual(scanTypeScript('export const q = gql\n  `{ id }`,\n  second = 2;').symbols, ['q', 'second']);
    assert.deepEqual(scanTypeScript('export const cfg: Map<string,\n  Array\n  <number>\n> = m;', null, { jsxEnabled: false }).symbols, ['cfg']);
    assert.deepEqual(scanTypeScript('export const a: Box<<T, U>(x: T, y: U) => [T, U]> = fn;').symbols, ['a']);
});

test('Carbon TS Delta5 regressions: balanced/{/*/quote DoS, nested JSX attrs, multiline templates, <<>>, nested template </T>, scope/case, >, malformed regex', () => {
    // HIGH-1: Balanced braces, JSX literal "\"/* unclosed comment, and angleDepth > 0 multiline quotes stay O(N).
    for (const [label, payload] of [
        ['balanced {}', '<a x={'.repeat(10000) + '}'.repeat(10000)],
        ['jsx comment', '<a x="\\"/*";\n'.repeat(9000)],
        ['angle quote', ';<a<b x="\\"\n'.repeat(9000)],
    ]) {
        const t0 = performance.now();
        scanTypeScript(payload, null, { jsxEnabled: true });
        assert.ok(performance.now() - t0 < 500, `Expected linear ${label} (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);
    }

    // HIGH-2: Nested JSX inside JSX attribute expressions and malformed tag opening.
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <Layout header={<span>Don\'t</span>}>\n    Press ` key\n  </Layout>\n);\nexport const Second = () => (\n  <Card>\n    process.env.FAKE\n    require(\'./fake\')\n  </Card>\n);\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View', 'Second', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <Layout\n    header={<span>Don\'t panic</span>}\n    icon={<Icon sep="\\" />}\n    d="M 0 0\n      require(\'./fake\') process.env.FAKE"\n  />\n);',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View'], imports: [], env: [] });

    // HIGH-3: Multiline template literals do not truncate multi-declarator export const.
    assert.deepEqual(scanTypeScript('export const query = `\n  SELECT * FROM users\n`,\n  second = 2;').symbols, ['query', 'second']);
    assert.deepEqual(scanTypeScript('export const msg = `hello\n  ${name}`,\n  third = 3;').symbols, ['msg', 'third']);

    // MEDIUM-1: Bitwise << followed by >> in export const does not swallow sibling declarator.
    assert.deepEqual(scanTypeScript('export const A = 1 << 2, B = a >> 1, C = 3;').symbols, ['A', 'B', 'C']);

    // MEDIUM-2: Nested template literal inside ${...} does not expose </T> to looksLikeTsGenericTag.
    assert.deepEqual(scanTypeScript(
        "export const id = <T>(v: T) => v;\nconst s = `outer ${fn(`</T>`)} end`;\nexport const Render = ({ T }: any) => <T>{require('./dep')}</T>;\nexport const Lost = 1;",
        null,
        { jsxEnabled: true }
    ), { symbols: ['id', 'Render', 'Lost'], imports: ['./dep'], env: [] });

    // MEDIUM-3: Multiline if (...) containing module.hot and nested `:` inside case (...) keep regex intact.
    assert.deepEqual(scanTypeScript(
        'export function init(s: string) {\n  if (\n    module.hot &&\n    s.length > 0\n  ) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['init', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export function check(x: unknown, s: string) {\n  switch (x) {\n    case (x as { tag: string }).tag: {\n      s.trim();\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['check', 'Lost'], imports: ['./real'], env: [] });

    // LOW-1: Relational > before newline continues multi-declarator export const.
    assert.deepEqual(scanTypeScript('export const ok = count >\n  0,\n  second = 2;').symbols, ['ok', 'second']);

    // LOW-2: Malformed regex ending in \ before newline terminates at EOL.
    assert.deepEqual(scanTypeScript('const r = /foo\\\nexport const Real = 1;').symbols, ['Real']);
});

test('Carbon TS Delta6 regressions: template DoS/angleDepth, generic arrow in JSX attr, module.hot/JSX/interp, ?./?? in case, generic args/members, depth-32 cache, <<>>, dist d.ts->tsx', () => {
    // HIGH-1: Unmemoized findClosedTemplate & uncapped angleDepth stay O(N).
    const t0a = performance.now();
    scanTypeScript(('+<a '.repeat(250) + '`${'.repeat(350) + ';').repeat(10) + '</a>', null, { jsxEnabled: true });
    assert.ok(performance.now() - t0a < 500, `Expected linear template lookahead (<500ms), got ${(performance.now() - t0a).toFixed(1)}ms`);
    const t0b = performance.now();
    scanTypeScript('+<a '.repeat(25000) + '</a>', null, { jsxEnabled: true });
    assert.ok(performance.now() - t0b < 600, `Expected linear TS generic lookahead (<600ms), got ${(performance.now() - t0b).toFixed(1)}ms`);

    // HIGH-2: Generic arrow inside JSX attribute expression without </T> does not enter jsx-text.
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <Table\n    render={<T extends Row>(row: T) => row.name}\n  >\n    Press ` key\n  </Table>\n);\nexport const Lost = 1;\nimport "./real";',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View', 'Lost'], imports: ['./real'], env: [] });

    // HIGH-3: module.hot?.accept(() => ...) does not leak pendingTypeHeader into arrow body.
    assert.deepEqual(scanTypeScript(
        'module.hot?.accept(() => {\n  outer: {\n    if (!s) break outer;\n  }\n  /\\/*foo/.test(s);\n});\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['Lost'], imports: ['./real'], env: [] });

    // MEDIUM-1: Optional chaining ?. and nullish coalescing ?? inside switch case clauses.
    assert.deepEqual(scanTypeScript(
        'export function check(obj: { tag?: string } | undefined, s: string) {\n  switch (s) {\n    case obj?.tag: {\n      s.trim();\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['check', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'export function check2(fallback: string | undefined, s: string) {\n  switch (s) {\n    case fallback ?? "default": {\n      s.trim();\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['check2', 'Lost'], imports: ['./real'], env: [] });

    // MEDIUM-2: Non-identifier first type arg in generic calls and generic commas inside destructured bindings.
    assert.deepEqual(scanTypeScript('export const query = useQuery<{ ok: boolean }, Error>();').symbols, ['query']);
    assert.deepEqual(scanTypeScript('export const cache = new Map<[string, number], User>();').symbols, ['cache']);
    assert.deepEqual(scanTypeScript('export const { a = new Map<string, User>(), b } = obj;').symbols, ['a', 'b']);

    // MEDIUM-3: depth-32 cap must not poison braceEnd cache for shallow nested JSX.
    assert.deepEqual(scanTypeScript(
        '// trigger depth 32:\n' + '<a x={'.repeat(33) +
        'export const View = () => <Card header={<span>}</span>} d="M 0 0\n  require(\'./fake\') process.env.FAKE" />;\n;',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View'], imports: [], env: [] });

    // LOW-1: Bitwise << with identifier operand followed by > (...) comparison.
    assert.deepEqual(scanTypeScript('export const A = x << n, B = y > (0) | z > 0, C = 3;').symbols, ['A', 'B', 'C']);

    // LOW-2: dist/*.d.ts workspace export fallback resolves src/*.tsx.
    const uiGraph = compileArtifactsToGraph([
        { path: 'packages/ui/package.json', id: 'packages/ui/package.json', content: '{"name":"@pkg/ui","exports":{".":{"types":"./dist/index.d.ts"}}}', kind: 'code' },
        { path: 'packages/ui/src/index.tsx', id: 'packages/ui/src/index.tsx', content: 'export const Btn = () => <button/>;', kind: 'code' },
        { path: 'app.ts', id: 'app.ts', content: 'import "@pkg/ui";', kind: 'code' },
    ]);
    assert.deepEqual(dependencies(uiGraph, 'app.ts'), ['packages/ui/src/index.tsx']);
});

test('Carbon TS Delta7 regressions: iterative JSX scan DoS, namespace/object class/generic constraint, validTag/fragment, >4KiB template, scoped generics/numeric type arg, ?? isObj, << sawEq', () => {
    // HIGH-1: Balanced braces with > or unbalanced (, and deep JSX text after depth 32 stay O(N) without cache poisoning.
    const t0 = performance.now();
    scanTypeScript('<a x={'.repeat(6400) + '}'.repeat(6400) + '>', null, { jsxEnabled: true });
    scanTypeScript('<a x={('.repeat(4000) + '}'.repeat(4000) + ';', null, { jsxEnabled: true });
    assert.ok(performance.now() - t0 < 500, `Expected linear iterative JSX scan (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);
    assert.deepEqual(scanTypeScript(
        '<a x={'.repeat(32) +
        'export const View = () => (\n  <Card header={<span>Don\'t</span>}>\n    process.env.FAKE\n    require("./fake")\n  </Card>\n);\n',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View'], imports: [], env: [] });

    // HIGH-2: namespace blocks, object { class() {} } / { class: ... }, and generic constraint { ... }.
    assert.deepEqual(scanTypeScript(
        'export namespace App {\n  outer: {\n    if (!ready) break outer;\n  }\n  /\\/*foo/.test(input);\n}\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['App', 'Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'const visitor = {\n  class(node: any, s: string) {\n    outer: {\n      if (!node) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n};\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript(
        'const vnode = h("div", {\n  class: items.map(function (s) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  })\n});\nexport const Lost = 1;\nimport "./real";'
    ), { symbols: ['Lost'], imports: ['./real'], env: [] });

    // MEDIUM-1: <1> assertion paired with // </1> and < 2 && 3 > inside JSX text.
    assert.deepEqual(scanTypeScript('const x = <1>y;\nexport const Lost = 1;\nimport "./real";\n// note: </1>\n', null, { jsxEnabled: true }), { symbols: ['Lost'], imports: ['./real'], env: [] });
    assert.deepEqual(scanTypeScript('export const View = () => <div>1 < 2 && 3 > 1</div>;\nexport const Lost = 1;\nimport "./real";', null, { jsxEnabled: true }), { symbols: ['View', 'Lost'], imports: ['./real'], env: [] });

    // MEDIUM-2: Closed >4KiB template literal after generic arrow => does not expose </T>.
    assert.deepEqual(scanTypeScript(
        'export const makeDoc = <T>(v: T) => `\n  closing </T> example\n' + 'x'.repeat(4100) + '\n`;\n' +
        'import "./swallowed";\nexport const Swallowed = 1;\n' +
        'export const View = ({ T }: any) => <T>{require("./dep")}</T>;\n',
        null,
        { jsxEnabled: true }
    ), { symbols: ['makeDoc', 'Swallowed', 'View'], imports: ['./swallowed', './dep'], env: [] });

    // MEDIUM-3: Scoped genericScannedByScope watermark and numeric literal type arg.
    assert.deepEqual(scanTypeScript('export const first = make<Alpha, Beta>(), { a = new Map<string, User>(), b } = obj;').symbols, ['first', 'a', 'b']);
    assert.deepEqual(scanTypeScript('export const resp = fetchJson<200, ResponsePayload>();').symbols, ['resp']);

    // LOW-1: ?? in scanJsxOpeningTagEnd isObj list.
    assert.deepEqual(scanTypeScript(
        'export const View = () => (\n  <Comp\n    y={(a as any) ?? {} / 2}\n    z="1/2\n      require(\'./fake\') process.env.FAKE"\n  />\n);',
        null,
        { jsxEnabled: true }
    ), { symbols: ['View'], imports: [], env: [] });

    // LOW-2: << inner frame sawEq pops shielded relational < when rejected.
    assert.deepEqual(scanTypeScript('export const A = x < y | a << b, B = c >> 1, C = 2;').symbols, ['A', 'B', 'C']);
});

test('Carbon TS Delta8 regressions: iterative generic-boundary stack, inExpr quote EOL, parenthesized extends heritage, stacked << sawEq', () => {
    // HIGH-1: Mutual recursion scanJsxOpeningTagEnd <-> looksLikeTsGenericTag <-> hasUnmatchedClosingTagBeforeBoundary stays iterative.
    const t0 = performance.now();
    assert.deepEqual(
        scanTypeScript('<Outer x={' + '<T>() => <T a={'.repeat(900) + '</T>', null, { jsxEnabled: true }),
        { symbols: [], imports: [], env: [] }
    );
    assert.ok(performance.now() - t0 < 500, `Expected iterative TS generic boundary (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);

    // MEDIUM-1: inExpr quotes stop at unescaped newlines (no O(N^2) DoS or JSX/tokenize desync).
    const t1 = performance.now();
    scanTypeScript('+<a x={\\"\n'.repeat(8000), null, { jsxEnabled: true });
    assert.ok(performance.now() - t1 < 500, `Expected linear inExpr quote scan (<500ms), got ${(performance.now() - t1).toFixed(1)}ms`);
    assert.deepEqual(
        scanTypeScript('if (ok) { const x = +<b c={"unclosed\n}\nexport const Swallowed = 1;\n// "} />;', null, { jsxEnabled: true }),
        { symbols: ['Swallowed'], imports: [], env: [] }
    );

    // MEDIUM-2: pendingTypeHeader saved/restored across parenthesized class ... extends fn(...) heritage expressions.
    assert.deepEqual(
        scanTypeScript('class A extends getBase({} / 2) {}; const s = "a/b", g = "/*";\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Lost'], imports: ['./real'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript('export class Visitor extends Base({ strict: true }) {\n  class<T>(s) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] }
    );

    // LOW-1: sawEq pops shielded relational < and propagates across stacked tentative << frames.
    assert.deepEqual(scanTypeScript('export const A = x < y | mask << shift < limit, B = val >> 1, C = 2;').symbols, ['A', 'B', 'C']);
    assert.deepEqual(scanTypeScript('export const A = x < y | a << b | c << d, B = e >> 1 | f >> 1, C = 2;').symbols, ['A', 'B', 'C']);
});

test('Carbon TS Delta9 regressions: bracketed heritage, linear JSX quote/template DoS, JSX generic quotes/templates, multiline implements & class/function extends', () => {
    // HIGH-1: tokenize restores savedTypeHeader when popping `]`.
    assert.deepEqual(
        scanTypeScript('export class Visitor extends bases[0] {\n  class<T>(s) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] }
    );

    // HIGH-2: Residual O(N^2) vectors via quote-escape, template-toggle, boundary-unwind, and control-paren + quote.
    const tA = performance.now();
    assert.deepEqual(scanTypeScript('+<a c="\\" b={\n'.repeat(4000), null, { jsxEnabled: true }), { symbols: [], imports: [], env: [] });
    assert.ok(performance.now() - tA < 500, `Vector A too slow: ${(performance.now() - tA).toFixed(1)}ms`);

    const tB = performance.now();
    assert.deepEqual(scanTypeScript('+<a b=`+/{/x/` '.repeat(4000), null, { jsxEnabled: true }), { symbols: [], imports: [], env: [] });
    assert.ok(performance.now() - tB < 500, `Vector B too slow: ${(performance.now() - tB).toFixed(1)}ms`);

    const tC = performance.now();
    assert.deepEqual(scanTypeScript((';<T>() => ' + '<T a=`+/{/x/` '.repeat(280)).repeat(16) + '</T>', null, { jsxEnabled: true }), { symbols: [], imports: [], env: [] });
    assert.ok(performance.now() - tC < 500, `Vector C too slow: ${(performance.now() - tC).toFixed(1)}ms`);

    const tD = performance.now();
    assert.deepEqual(scanTypeScript('+<a d=if( c="\\" b={\n'.repeat(4000), null, { jsxEnabled: true }), { symbols: [], imports: [], env: [] });
    assert.ok(performance.now() - tD < 500, `Vector D too slow: ${(performance.now() - tD).toFixed(1)}ms`);

    // MEDIUM-1: Unclosed quote and TS template literal type inside JSX generic args.
    assert.deepEqual(
        scanTypeScript('const x = <Select<"unclosed\n> />;\nexport const Swallowed = 1;\nimport "./swallowed";', null, { jsxEnabled: true }),
        { symbols: ['Swallowed'], imports: ['./swallowed'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript('export const View = () => (\n  <Select<`prefix-{`> items={x} d="M 0 0\n    require(\'./fake\') process.env.FAKE" />\n);\nexport const Lost = 1;\nimport "./real";', null, { jsxEnabled: true }),
        { symbols: ['View', 'Lost'], imports: ['./real'], env: [] }
    );

    // MEDIUM-2: Multiline implements clause and unparenthesized extends class/function heritage expressions.
    assert.deepEqual(
        scanTypeScript('export class Visitor\n  implements Disposable {\n  class<T>(s: string) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript('export class Visitor extends class Base {} {\n  class<T>(s) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript('export class Visitor extends function(): { ok: boolean } { return { ok: true }; } {\n  class<T>(s) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript('export class Visitor extends class Middle extends class Root {} {} {\n  class<T>(s) {\n    outer: {\n      if (!s) break outer;\n    }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";'),
        { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] }
    );
});

test('Carbon TS Delta10 regressions: closed-frame DoS, template regex, class generics/extends, generic boundary, findLastCloseTag, bang/relational, ASI regex, export @dec', () => {
    // HIGH-1: Closed-frame EOF suffixes (`};`, `}`, `` }` ``) stay linear.
    for (const [label, payload] of [
        ['single };', '+<a c="\\" b={\n'.repeat(4000) + '};'],
        ['nested {{ + }', '+<a c="\\" b={{\n'.repeat(4000) + '}'],
        ['interp + }`', '+<a c="\\" b={`${\n'.repeat(4000) + '}`'],
    ]) {
        const t0 = performance.now();
        assert.deepEqual(scanTypeScript(payload, null, { jsxEnabled: true }), { symbols: [], imports: [], env: [] });
        assert.ok(performance.now() - t0 < 500, `${label} too slow: ${(performance.now() - t0).toFixed(1)}ms`);
    }

    // HIGH-2: findClosedTemplate respects regex literals inside `${...}`.
    assert.deepEqual(
        scanTypeScript([
            'export const g = <T>(x: string = `${/`/.test("a")})`, y?: T) => y;',
            'import "./swallowed";',
            'export const View = ({ T }: any) => <T>{require("./dep")}</T>;',
            'export const After = 1;',
        ].join('\n'), null, { jsxEnabled: true }),
        { symbols: ['g', 'View', 'After'], imports: ['./swallowed', './dep'], env: [] }
    );
    const tTpl = performance.now();
    scanTypeScript('+<a<`${/[`]/'.repeat(8000) + '}`', null, { jsxEnabled: true });
    assert.ok(performance.now() - tTpl < 500, `Template regex DoS too slow: ${(performance.now() - tTpl).toFixed(1)}ms`);

    // HIGH-3: Generic base classes, extends object literal, multiline class/call generic, <<...>>, as/satisfies object / scale.
    const body = '\n  class<T>(s: string) {\n    outer: { if (!s) break outer; }\n    /\\/*foo/.test(s);\n  }\n}\nexport const Lost = 1;\nimport "./real";';
    for (const src of [
        'export class Visitor extends Component<{ id: string }> {' + body,
        'export class Visitor implements Disposable<{ id: string }> {' + body,
        'export class Visitor extends { a: Base }.a {' + body,
        'export class Visitor\n  <U> {' + body,
        'export class Visitor extends makeBase\n  <Config>() {' + body,
        'export class Visitor<U = Wrap<<V>(x: V) => V>> {' + body,
    ]) {
        assert.deepEqual(scanTypeScript(src, null, { jsxEnabled: false }), { symbols: ['Visitor', 'Lost'], imports: ['./real'], env: [] });
    }
    assert.deepEqual(
        scanTypeScript('const r = (raw as any) as { a: number } / scale; const g = "dist/assets/*";\nexport const Lost = 1;\nimport "./real";', null, { jsxEnabled: false }),
        { symbols: ['Lost'], imports: ['./real'], env: [] }
    );

    // HIGH-4: Object constraint with semicolon and quote after prefix keyword in generic arrows.
    assert.deepEqual(
        scanTypeScript([
            'export const pick = <T extends { id: string; name: string }>(v: T) => v.id;',
            'import "./swallowed";',
            'export const Render = ({ T }: any) => <T>{require("./dep")}</T>;',
            'export const After = 1;',
        ].join('\n'), null, { jsxEnabled: true }),
        { symbols: ['pick', 'Render', 'After'], imports: ['./swallowed', './dep'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript([
            'export const g = <T>(x: any = void")", y?: T) => y;',
            'import "./swallowed";',
            'export const View = ({ T }: any) => <T>{require("./dep")}</T>;',
            'export const After = 1;',
        ].join('\n'), null, { jsxEnabled: true }),
        { symbols: ['g', 'View', 'After'], imports: ['./swallowed', './dep'], env: [] }
    );

    // MEDIUM-1: Distinct <t_i tags scale linearly via single forward `</` index.
    const tClose = performance.now();
    scanTypeScript(Array.from({ length: 16000 }, (_, i) => '+<t' + i).join(''), null, { jsxEnabled: true });
    assert.ok(performance.now() - tClose < 500, `findLastCloseTag too slow: ${(performance.now() - tClose).toFixed(1)}ms`);

    // MEDIUM-2: Prefix `!` newline ternary and non-JSX `0 </a >\/*/`.
    assert.deepEqual(
        scanTypeScript([
            'export function calc(cond, foo) {',
            '  cond ? !',
            '    foo : { valueOf() { return 4; } } / 2; const g = "dist/assets/*";',
            '}',
            'export const View = () => <div>process.env.FAKE require("./fake")</div>;',
            'export const Lost = 1;',
        ].join('\n'), null, { jsxEnabled: true }),
        { symbols: ['calc', 'View', 'Lost'], imports: [], env: [] }
    );
    assert.deepEqual(
        scanTypeScript([
            'const m = 0 </a >\\/*/.exec(str);',
            'export const View = () => <div>process.env.FAKE require("./fake")</div>;',
            'export const Lost = 1;',
        ].join('\n'), null, { jsxEnabled: true }),
        { symbols: ['View', 'Lost'], imports: [], env: [] }
    );

    // MEDIUM-3: ASI regex after continue/break/debugger/labeled continue and import specifier.
    assert.deepEqual(
        scanTypeScript([
            'export function clean(list: string[]) {',
            '  outer: for (const x of list) {',
            '    if (!x) continue',
            '    /\\/*bar/.test(x)',
            '    if (x === "q") continue outer',
            '    /\\/*baz/.test(x)',
            '  }',
            '  debugger',
            '  /\\/*dbg/.test("a")',
            '}',
            'export const Lost = 1',
            'import "./real"',
        ].join('\n')),
        { symbols: ['clean', 'Lost'], imports: ['./real'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript('import "./setup"\n/\\/*foo/.test(s)\nexport const Lost = 1\nimport "./real"'),
        { symbols: ['Lost'], imports: ['./setup', './real'], env: [] }
    );

    // LOW-1: ES2025/TS5 post-export class decorators.
    assert.deepEqual(
        scanTypeScript('export @dec() class UserService {}\nexport @dec class PlainService {}'),
        { symbols: ['UserService', 'PlainService'], imports: [], env: [] }
    );
});

test('R01 TS regressions: conditional exports, dot-dir ., #imports bare pkg, > regex, static template imports, env writes, nested JSX linear', () => {
    // 1. Conditional package exports honor require() vs import.
    const cond = compile({
        'packages/lib/package.json': JSON.stringify({
            name: '@acme/lib',
            exports: { '.': { import: './src/esm.ts', require: './src/cjs.ts' } },
        }),
        'packages/lib/src/esm.ts': 'export const esm = 1;',
        'packages/lib/src/cjs.ts': 'export const cjs = 1;',
        'app/a.ts': "import '@acme/lib';",
        'app/b.cjs': "require('@acme/lib');",
    });
    assert.deepEqual(dependencies(cond, 'app/a.ts'), ['packages/lib/src/esm.ts']);
    assert.deepEqual(dependencies(cond, 'app/b.cjs'), ['packages/lib/src/cjs.ts']);

    // 2. Dot-directory import '.' resolves to src/index.ts, not sibling src.ts.
    const dotDir = compile({
        'src.ts': 'export const wrong = true;',
        'src/index.ts': 'export const right = true;',
        'src/app.ts': "import '.';",
    });
    assert.deepEqual(dependencies(dotDir, 'src/app.ts'), ['src/index.ts']);

    // 3. Package #imports targets another indexed workspace package.
    const hashPkg = compile({
        'packages/log/package.json': JSON.stringify({ name: '@acme/log', exports: { '.': './src/index.ts' } }),
        'packages/log/src/index.ts': 'export const log = () => {};',
        'packages/app/package.json': JSON.stringify({ name: '@acme/app', imports: { '#log': '@acme/log' } }),
        'packages/app/src/main.ts': "import '#log';",
    });
    assert.deepEqual(dependencies(hashPkg, 'packages/app/src/main.ts'), ['packages/log/src/index.ts']);

    // 4. Relational '>' before regex literal must not start a comment or desync.
    assert.deepEqual(
        scanTypeScript("const i = limit > /[/*]/.exec(s).index; import './real.js'; export const READY=true;"),
        { symbols: ['READY'], imports: ['./real.js'], env: [] }
    );

    // 5. Static interpolation-free template literals in import()/require() recorded; interpolated rejected.
    assert.deepEqual(
        scanTypeScript("import(`./lazy.js`); require(`./util`); import(`./dyn-${x}.js`);"),
        { symbols: [], imports: ['./lazy.js', './util'], env: [] }
    );

    // 6. Direct env writes and delete targets excluded; compound ops and reads kept.
    assert.deepEqual(
        scanTypeScript(
            "process.env.MODE = 'live'; process.env['BRACKET_W'] = 'x'; delete process.env.TEST; delete process.env['DEL_B']; " +
            "process.env.COMP += 'y'; process.env.COAL ??= 'z'; const eq = process.env.EQ === '1'; const r = process.env.READ;"
        ).env,
        ['COMP', 'COAL', 'EQ', 'READ']
    );

    // 7. Deeply nested JSX stays linear at depth 1000/2000/4000.
    for (const depth of [1000, 2000, 4000]) {
        const src = '<X a={'.repeat(depth) + '1' + '}/>'.repeat(depth);
        const t0 = performance.now();
        scanTypeScript(src, null, { jsxEnabled: true });
        assert.ok(performance.now() - t0 < 1000, `Nested JSX depth ${depth} too slow`);
    }
});

test('R02 TypeScript regressions: explicit null export condition, relational < then > before regex, parenthesized env writes', () => {
    // #12: Explicit null condition blocks fallthrough to default.
    const nullCond = compile({
        'packages/lib/package.json': JSON.stringify({
            name: 'lib',
            exports: { '.': { require: null, default: './esm.js' } },
        }),
        'packages/lib/esm.js': 'export const ok = 1;',
        'packages/app/cjs.cjs': "const lib = require('lib');",
        'packages/app/esm.mjs': "import 'lib';",
    });
    assert.deepEqual(dependencies(nullCond, 'packages/app/cjs.cjs'), []);
    assert.deepEqual(dependencies(nullCond, 'packages/app/esm.mjs'), ['packages/lib/esm.js']);

    // #13: Relational '<' followed by '>' before regex literal must allow regex start.
    assert.deepEqual(
        scanTypeScript("const ok = a < b && limit > /[/*]/.exec(s).index; import './real'; export const READY=true;"),
        { symbols: ['READY'], imports: ['./real'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript("const ok = a <= b && limit >= /[/*]/.exec(s).index; import './real2'; export const OK2=true;"),
        { symbols: ['OK2'], imports: ['./real2'], env: [] }
    );

    // #14: Parenthesized env delete/write targets emit zero READS_ENV; reads remain.
    assert.deepEqual(
        scanTypeScript(
            "delete (process.env.KEY); (process.env.WRITE) = 'x'; " +
            "delete ((process.env['KEY2'])); ((process.env['WRITE2'])) = 'y'; " +
            "const r = (process.env.READ || 'fallback');"
        ).env,
        ['READ']
    );
});

test('R03 TypeScript regressions: conditional export nulls, >= angle pop, ternary relational <, optional-chain delete & TS assertion env targets', () => {
    // #10: Mutually exclusive browser/development nulls do NOT abort node/production/default;
    // arrays exhausting with only null / { node: null } DO abort default; [null, './cjs.js'] resolves.
    const expRes = compile({
        'packages/a/package.json': JSON.stringify({
            name: 'pkg-a',
            exports: { '.': { browser: null, node: './node.js', default: './def.js' } },
        }),
        'packages/a/node.js': 'export const a = 1;',
        'packages/a/def.js': 'export const d = 1;',
        'packages/b/package.json': JSON.stringify({
            name: 'pkg-b',
            exports: { '.': { development: null, production: './prod.js', default: './def.js' } },
        }),
        'packages/b/prod.js': 'export const b = 1;',
        'packages/b/def.js': 'export const d = 1;',
        'packages/c/package.json': JSON.stringify({
            name: 'pkg-c',
            exports: { '.': { require: [null], default: './esm.js' } },
        }),
        'packages/c/esm.js': 'export const c = 1;',
        'packages/d/package.json': JSON.stringify({
            name: 'pkg-d',
            exports: { '.': { require: [{ node: null }], default: './esm.js' } },
        }),
        'packages/d/esm.js': 'export const d = 1;',
        'packages/e/package.json': JSON.stringify({
            name: 'pkg-e',
            exports: { '.': { require: [null, './cjs.js'], default: './esm.js' } },
        }),
        'packages/e/cjs.js': 'export const e = 1;',
        'packages/e/esm.js': 'export const esm = 1;',
        'app/a.mjs': "import 'pkg-a';",
        'app/b.mjs': "import 'pkg-b';",
        'app/c.cjs': "require('pkg-c');",
        'app/c.mjs': "import 'pkg-c';",
        'app/d.cjs': "require('pkg-d');",
        'app/e.cjs': "require('pkg-e');",
    });
    assert.deepEqual(dependencies(expRes, 'app/a.mjs'), ['packages/a/node.js']);
    assert.deepEqual(dependencies(expRes, 'app/b.mjs'), ['packages/b/prod.js']);
    assert.deepEqual(dependencies(expRes, 'app/c.cjs'), []);
    assert.deepEqual(dependencies(expRes, 'app/c.mjs'), ['packages/c/esm.js']);
    assert.deepEqual(dependencies(expRes, 'app/d.cjs'), []);
    assert.deepEqual(dependencies(expRes, 'app/e.cjs'), ['packages/e/cjs.js']);

    // #11: >= fast path pops generic angle; ternary relational < pops cleanly before regex literals.
    assert.deepEqual(
        scanTypeScript("const xs: Array<number>=n > /[/*]/.exec(s).index ? [] : [0]; import './g1'; export const G1=1;"),
        { symbols: ['G1'], imports: ['./g1'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript("const m: Map<string, number>=new Map(); const ok = n > /[/*]/.exec(s).index; import './g2'; export const G2=1;"),
        { symbols: ['G2'], imports: ['./g2'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript("const v = a < b ? x : y > /[/*]/.exec(s).index; import './t1'; export const T1=1;"),
        { symbols: ['T1'], imports: ['./t1'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript("const v = cond ? a < b : c > /[/*]/.exec(s).index; import './t2'; export const T2=1;"),
        { symbols: ['T2'], imports: ['./t2'], env: [] }
    );

    // #12: Optional-chain delete emits READS_ENV; parenthesized TS assertion/non-null writes emit zero reads.
    assert.deepEqual(
        scanTypeScript(
            "delete (process.env.DEL_OPT)?.extra; " +
            "delete (process.env['DEL_OPT_BRACKET'])?.extra; " +
            "(process.env.AS_STR as string) = '3000'; " +
            "(process.env.AS_ANY as any) = '3000'; " +
            "(process.env.NON_NULL!) = '3000'; " +
            "(process.env.SAT satisfies string) = '3000'; " +
            "(process.env['BRACKET_AS'] as string) = '3000';"
        ).env,
        ['DEL_OPT', 'DEL_OPT_BRACKET']
    );
});

test('R04 typescript & resolution regressions: fallback array null barrier, member obj.extends, ASI env postfix', () => {
    // #6: `['./missing.js', null]` blocks fallthrough to `default`; `[null, './cjs.js']` still resolves `./cjs.js`.
    const expRes = compile({
        'packages/f/package.json': JSON.stringify({
            name: 'pkg-f',
            exports: { '.': { require: ['./missing.js', null], default: './esm.js' } },
        }),
        'packages/f/esm.js': 'export const f = 1;',
        'packages/g/package.json': JSON.stringify({
            name: 'pkg-g',
            exports: { '.': { require: [null, './cjs.js'], default: './esm.js' } },
        }),
        'packages/g/cjs.js': 'export const g = 1;',
        'packages/g/esm.js': 'export const gesm = 1;',
        'app/f.cjs': "require('pkg-f');",
        'app/g.cjs': "require('pkg-g');",
    });
    assert.deepEqual(dependencies(expRes, 'app/f.cjs'), []);
    assert.deepEqual(dependencies(expRes, 'app/g.cjs'), ['packages/g/cjs.js']);

    // #7: Member access `obj.extends` / `obj?.extends` must not set angleHasExtends.
    assert.deepEqual(
        scanTypeScript("const v = a < obj.extends ? x : y > /[/*]/.exec(s).index; import './e1'; export const E1 = 1;"),
        { symbols: ['E1'], imports: ['./e1'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript("const v = a < obj?.extends ? x : y > /[/*]/.exec(s).index; import './e2'; export const E2 = 1;"),
        { symbols: ['E2'], imports: ['./e2'], env: [] }
    );
    assert.deepEqual(
        scanTypeScript("const n = a < config.extends.length ? 1 : 2 > /[/*]/.exec(s).index; import './e3'; export const E3 = 1;"),
        { symbols: ['E3'], imports: ['./e3'], env: [] }
    );

    // #8: `advanceEnvPostfix` must not cross ASI newline statement boundaries to hit the next statement's `=`.
    assert.deepEqual(
        scanTypeScript("const port = process.env.PORT as string\nconst other = 1;\nprocess.env.HOST satisfies string\nconst next = 2;").env,
        ['PORT', 'HOST']
    );
    assert.deepEqual(
        scanTypeScript("const token = process.env['API_TOKEN'] as string\nconst flag = true;").env,
        ['API_TOKEN']
    );
});

test('R05 typescript regressions: ASI after keyword-named type members and >= after as/satisfies', () => {
    // #3: Keyword-shaped property names after `.` / `?.` are member names, not newline continuations.
    assert.deepEqual(
        scanTypeScript("const config = { extends: 'base' };\nconst base = process.env.CONFIG_BASE as typeof config.extends\nconst next = 1;").env,
        ['CONFIG_BASE']
    );
    assert.deepEqual(
        scanTypeScript("const config = { extends: 'base' };\nconst base = process.env.CONFIG_OPT as typeof config?.extends\nconst next = 1;").env,
        ['CONFIG_OPT']
    );
    assert.deepEqual(
        scanTypeScript("const base = process.env.CONFIG_SAT satisfies typeof config.extends\nconst next = 1;").env,
        ['CONFIG_SAT']
    );

    // #4: `>=` after `as`/`satisfies` must stop at `>` at angleDepth === 0 instead of consuming `>` and hitting `=`.
    for (const [src, expected] of [
        ['const ok = process.env.PORT as string >= "1";', ['PORT']],
        ['const ok = (process.env.PORT as unknown) as number >= 3000;', ['PORT']],
        ['const ok = process.env.HOST satisfies string >= "a";', ['HOST']],
        ['const ok = process.env.PORT as Foo<Bar> >= 1;', ['PORT']],
        ['const ok = process.env.PORT as Foo<Bar<Baz>> >= 1;', ['PORT']],
        ['const ok = process.env.PORT as string\n>= "1";', ['PORT']],
        ['process.env.PORT as string = "1";', []],
    ]) {
        assert.deepEqual(scanTypeScript(src).env, expected, `unexpected env reads for: ${src}`);
    }
});

test('R06 typescript regressions: dot-preceded .as and .satisfies members preserve ASI in advanceEnvPostfix', () => {
    for (const [src, expected] of [
        ["const config = { as: 'base' };\nconst value = process.env.MODE as typeof config.as\nconst next = 1;", ['MODE']],
        ["const config = { satisfies: 'base' };\nconst value = process.env.MODE_SAT as typeof config.satisfies\nconst next = 1;", ['MODE_SAT']],
        ["const config = { as: 'base' };\nconst value = process.env.MODE_OPT as typeof config?.as\nconst next = 1;", ['MODE_OPT']],
        ["const config = { satisfies: 'base' };\nconst value = process.env.MODE_OPT_SAT satisfies typeof config?.satisfies\nconst next = 1;", ['MODE_OPT_SAT']],
        ["const config = { as: 'base' };\nconst ok = process.env.MODE_CMP as typeof config.as >= 'a';", ['MODE_CMP']],
        ["const config = { as: 'base' };\nprocess.env.MODE_ASSIGN as typeof config.as as string = 'a';", []],
    ]) {
        assert.deepEqual(scanTypeScript(src).env, expected, `unexpected env reads for: ${src}`);
    }
});
