import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initTreeSitterRuntime, isTreeSitterReady } from '@krusch/toolkit/treesitter';
import { compileArtifactsToGraph, compileDirectoryToGraph } from '../src/engines/repo-compiler.js';
import { scanPython } from '../src/engines/python.js';

function pythonFixture() {
    const caller = 'services/api/app/views/main.py';
    const source = [
        'from . import (a, # comment',
        '               b as c,)',
        'from ..pkg import submod, Cls',
        'from app.services import (',
        '  alpha,',
        '  beta as bee,  # inline comment',
        ')',
        'import app.first as first, \\',
        '  app.second',
        'from . import __proto__, constructor, length',
        'from shared.models import Thing',
        'from ... import fallback',
        'import os, typing, sys, logging, json, re, pathlib',
        'import ambiguous.client',
        'from ........outside import trap',
        'fr"""',
        'from . import decoy',
        'class Ghost: pass',
        'os.getenv("OLD_KEY")',
        '"""',
        "b'''import decoy\nclass Phantom: pass\n'''",
        'r"""def fake(): pass"""',
        'f"""import decoy"""',
        "message = 'escaped \\' import decoy; os.getenv(\"OLD_KEY\")'",
        '# from . import decoy',
        '# os.environ["OLD_KEY"]',
        'class Public: pass',
        'async def load(): pass',
        'def _helper(): pass',
        'router = APIRouter()',
        'app = FastAPI()',
        'MyId = NewType("MyId", int)',
        'Alias: TypeAlias = str',
        'LIMIT = 4',
        'type Modern = str',
        '__all__ = ["forwarded", "ReExport"]',
        'os.environ.setdefault("DEFAULT_KEY", "no")',
        'os.environ.get("GET_KEY")',
        'os.environ["INDEX_KEY"]',
        'os.getenv("ALIVE_KEY")',
        'os.environ["WRITE_KEY"] = "ignore"',
    ].join('\n');
    const expected = [
        'services/api/app/views/__init__.py',
        'services/api/app/views/a.py',
        'services/api/app/views/b.pyi',
        'services/api/app/pkg/__init__.pyi',
        'services/api/app/pkg/submod.py',
        'services/api/app/services/__init__.py',
        'services/api/app/services/alpha.py',
        'services/api/app/services/beta/__init__.py',
        'services/api/app/first.py',
        'services/api/app/second.py',
        'services/api/app/views/__proto__.py',
        'services/api/app/views/constructor.py',
        'services/api/app/views/length.py',
        'services/api/fallback.py',
        'platform/deep/packages/tools/src/shared/models.py',
    ];
    const ignored = [
        'services/api/app/views/decoy.py',
        'services/api/app/views/a.pyi',
        'services/api/app/views/b.js',
        'services/other/app/services/alpha.py',
        'services/other/app/first.py',
        'services/other/ambiguous/client.py',
        'services/third/ambiguous/client.py',
        'outside/trap.py',
        ...['os', 'typing', 'sys', 'logging', 'json', 're', 'pathlib'].map(k => 'services/other/' + k + '.py'),
    ];
    const keys = ['DEFAULT_KEY', 'GET_KEY', 'INDEX_KEY', 'ALIVE_KEY'];
    const graph = compileArtifactsToGraph([
        { id: caller, path: caller, content: source },
        ...[...expected, ...ignored].map(id => ({ id, path: id, content: 'class Stub: ...' })),
        ...[...keys, 'OLD_KEY', 'WRITE_KEY'].map(key => ({
            id: 'env:' + key, kind: 'env', content: key + '=',
        })),
    ]);
    const deps = graph.edges.filter(e => e.type === 'IMPACTS' && e.to === caller).map(e => e.from);
    assert.deepEqual(deps.sort(), expected.sort());
    const reads = graph.edges.filter(e => e.type === 'READS_ENV' && e.from === caller).map(e => e.to);
    assert.deepEqual(reads.sort(), keys.map(k => 'env:' + k).sort());
    const symbols = id => graph.nodes.find(n => n.id === id).symbols;
    assert.deepEqual(symbols(caller).sort(), [
        'message', 'Public', 'load', 'router', 'app', 'MyId', 'Alias',
        'LIMIT', 'Modern', 'forwarded', 'ReExport',
    ].sort());
    assert.deepEqual(symbols('services/api/app/views/b.pyi'), ['Stub']);
    return { deps, reads, symbols: symbols(caller) };
}

test('Python packages, stubs, docstrings and environment reads agree with and without WASM', async () => {
    assert.equal(isTreeSitterReady(), false);
    const fallback = pythonFixture();
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const result = await initTreeSitterRuntime({ searchRoots: [repoRoot] });
    assert.equal(result.ok, true, result.summary);
    assert.equal(isTreeSitterReady(), true);
    assert.deepEqual(pythonFixture(), fallback);
});

test('Python package chains, project metadata and nested source boundaries', () => {
    for (const marker of ['pyproject.toml', 'setup.py', 'mypkg/__init__.py']) {
        const base = 'repo/deep/area/nested/';
        const graph = compileArtifactsToGraph([
            { id: 'marker', path: base + marker, content: '# project' },
            { id: 'model', path: base + 'mypkg/sub/models.pyi', content: 'class Entry: ...' },
            { id: 'consumer', path: 'tests/test_main.py', content: 'from mypkg.sub import models' },
        ]);
        assert.ok(graph.edges.some(e => e.type === 'IMPACTS' && e.from === 'model' && e.to === 'consumer'), marker);
    }
});

test('Python src modules are local to their project and do not fall through to siblings', () => {
    const graph = compileArtifactsToGraph([
        { id: 'caller', path: 'deep/client/tests/check.py', content: 'import utils, json' },
        { id: 'utils', path: 'deep/client/src/utils.pyi', content: 'def read(): ...' },
        { id: 'other', path: 'deep/server/src/utils.py', content: 'def read(): pass' },
        { id: 'json', path: 'deep/server/src/json.py', content: 'def read(): pass' },
    ]);
    assert.deepEqual(graph.edges.filter(e => e.type === 'IMPACTS').map(e => e.from), ['utils']);
});

test('Python lexical scan stays bounded with blank lines and malformed literals', () => {
    const source = '  \n'.repeat(60000) + 'from . import a,b as c\n' +
        'def okay(): pass\n' + 'r"""' + '\\'.repeat(100000) + '\nimport decoy\nos.getenv("FAKE")';
    const start = performance.now();
    const result = scanPython(source);
    assert.deepEqual(result.symbols, ['okay']);
    assert.deepEqual(result.env, []);
    assert.deepEqual(result.imports.map(spec => spec.name), [undefined, 'a', 'b']);
    assert.ok(performance.now() - start < 2000);
});

test('Python suite headers and computed argument prefixes are not symbols or environment reads', () => {
    const result = scanPython([
        'VALUE: str',
        'try:',
        '    os.getenv("PREFIX_" + key)',
        'except:',
        '    os.environ.get("GET_" + suffix, "")',
        'else:',
        '    os.environ.setdefault("SET_" + suffix, "default")',
        'finally:',
        '    os.getenv("INCOMPLETE" "_KEY")',
        'os.getenv("VALID_KEY", None)',
        'os.environ.get("OTHER_KEY")',
        'os.environ.setdefault("SET_KEY", "default")',
    ].join('\n'));
    assert.deepEqual(result.symbols, ['VALUE']);
    assert.deepEqual(result.env, ['VALID_KEY', 'OTHER_KEY', 'SET_KEY']);
});

test('Python absolute imports prefer source roots and respect module shadowing and service boundaries', () => {
    const graph = compileArtifactsToGraph([
        {
            id: 'caller', path: 'services/api/src/pkg/mod.py',
            content: [
                'import other, remote, urllib.parse, shadow.nested',
                'from urllib import parse',
                'from shadow import nested',
                'from remote import helper',
            ].join('\n'),
        },
        { id: 'script', path: 'services/api/scripts/run.py', content: 'import sibling' },
        ...[
            'services/api/scripts/sibling.py',
            'services/api/src/pkg/__init__.py',
            'services/api/src/pkg/other.py',
            'services/api/src/other.py',
            'services/api/src/shadow.py',
            'services/api/src/shadow/nested.py',
            'services/other/src/urllib/parse.py',
            'services/other/src/remote/__init__.py',
            'services/other/src/remote/helper.py',
        ].map(path => ({ id: path, path, content: '# fixture' })),
    ]);
    const sources = id => graph.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();
    assert.deepEqual(sources('caller'), ['services/api/src/other.py', 'services/api/src/shadow.py']);
    assert.deepEqual(sources('script'), ['services/api/scripts/sibling.py']);
});

test('Directory scan retains empty Python package markers for relative imports', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-empty-init-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'pkg'));
    fs.writeFileSync(path.join(dir, 'pkg', '__init__.py'), '');
    fs.writeFileSync(path.join(dir, 'pkg', 'main.py'), 'from . import service');
    fs.writeFileSync(path.join(dir, 'pkg', 'service.pyi'), 'class Service: ...');
    const result = compileDirectoryToGraph(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data.edges.filter(e => e.to === 'file:pkg/main.py').map(e => e.from).sort(),
        ['file:pkg/__init__.py', 'file:pkg/service.pyi']);
});

test('Carbon Python regressions: service isolation, f-strings, env writes vs nested reads, PEP 420, inline suites, and stubs', () => {
    const depsOf = (graph, id) => graph.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

    // PY-1 & PY-2: Dotted cross-service / stdlib isolation and bounded relative imports.
    const isolated = compileArtifactsToGraph([
        {
            id: 'caller', path: 'services/api/src/pkg/mod.py',
            content: 'import remote.helper\nfrom utils.crypto import hash_pw\nfrom xml.etree import ElementTree\nfrom importlib.metadata import version\nimport json, logging',
        },
        { id: 'api_toml', path: 'services/api/pyproject.toml', content: '' },
        { id: 'rel', path: 'services/api/app/views/main.py', content: 'from ....other import secret\nfrom .....outside import trap' },
        ...[
            'services/other/src/remote/__init__.py', 'services/other/src/remote/helper.py',
            'services/other/src/utils/crypto.py', 'services/other/src/xml/etree.py',
            'services/other/src/importlib/metadata.py', 'src/json.py', 'logging.py',
            'services/other/secret.py', 'outside/trap.py',
        ].map(p => ({ id: p, path: p, content: 'X = 1' })),
    ]);
    assert.deepEqual(depsOf(isolated, 'caller'), []);
    assert.deepEqual(depsOf(isolated, 'rel'), []);

    // PY-3: f-string env reads and PEP 701 nested quotes / multiline 1-quote f-strings.
    assert.deepEqual(scanPython("dsn = f\"postgres://{os.getenv('DB_HOST')}/{os.environ['DB_NAME']}\"").env.sort(), ['DB_HOST', 'DB_NAME']);
    const pep701 = scanPython('msg = f"tag: {row["\'\'\'"]}"\nimport real_module\nclass RealService:\n    pass');
    assert.deepEqual(pep701.symbols.sort(), ['RealService', 'msg']);
    assert.equal(pep701.imports.length, 1);
    assert.deepEqual(scanPython('out = f"result={fn(\narg=1\n)}"').symbols, ['out']);

    // PY-4: Shared lib-py and single-file module under packages/*/src.
    const shared = compileArtifactsToGraph([
        { id: 'caller', path: 'services/api/app/main.py', content: 'import krusch_toolkit\nfrom krusch_toolkit import pg\nimport single_tool' },
        { id: 'init', path: 'lib-py/krusch_toolkit/__init__.py', content: '' },
        { id: 'pg', path: 'lib-py/krusch_toolkit/pg.py', content: '' },
        { id: 'single', path: 'packages/single/src/single_tool.py', content: 'def run(): pass' },
    ]);
    assert.deepEqual(depsOf(shared, 'caller'), ['init', 'pg', 'single']);

    // PY-5 & PY-9: PEP 420 namespace packages inside src/ and nested app subpackage.
    const ns = compileArtifactsToGraph([
        { id: 'caller', path: 'services/api/src/myns/sub/caller.py', content: 'import logging, helper' },
        { id: 'local_log', path: 'services/api/src/myns/sub/logging.py', content: '' },
        { id: 'local_help', path: 'services/api/src/myns/sub/helper.py', content: '' },
        { id: 'root_help', path: 'services/api/src/helper.py', content: '' },
        { id: 'subpkg_init', path: 'services/api/src/myns/billing/__init__.py', content: '' },
        { id: 'subpkg_mod', path: 'services/api/src/myns/billing/invoices.py', content: 'import sibling_in_ns' },
        { id: 'ns_sib', path: 'services/api/src/myns/sibling_in_ns.py', content: '' },
        { id: 'top_init', path: 'src/app/__init__.py', content: '' },
        { id: 'top_models', path: 'src/app/models.py', content: 'class User: pass' },
        { id: 'plug_init', path: 'src/app/plugins/__init__.py', content: '' },
        { id: 'sub_app_init', path: 'src/app/plugins/app/__init__.py', content: '' },
        { id: 'app_caller', path: 'src/app/plugins/app/handler.py', content: 'from app import models' },
    ]);
    assert.deepEqual(depsOf(ns, 'caller'), ['root_help']);
    assert.deepEqual(depsOf(ns, 'subpkg_mod'), []);
    assert.deepEqual(depsOf(ns, 'app_caller'), ['top_init', 'top_models']);

    // PY-6 (including statement-level call/subscript reads): writes excluded, nested reads preserved.
    const envScan = scanPython([
        'del os.environ["DELETED_KEY"]',
        'os.environ["ANNOTATED_WRITE"]: str = "1"',
        'os.environ["UNPACK_WRITE_A"], os.environ["UNPACK_WRITE_B"] = "1", "2"',
        '(os.environ["PAREN_WRITE"]) = "1"',
        'x = fn(os.environ["CALL_READ_KEY"], default=1)',
        'd[os.environ["SUBSCRIPT_READ_KEY"]] = 1',
        'os.getenv(r"RAW_ENV_KEY")',
        'os.getenv(u"UNICODE_ENV_KEY")',
        'os.environ[r"RAW_BRACKET_KEY"]',
    ].join('\n'));
    assert.deepEqual(envScan.env.sort(), [
        'CALL_READ_KEY',
        'RAW_BRACKET_KEY',
        'RAW_ENV_KEY',
        'SUBSCRIPT_READ_KEY',
        'UNICODE_ENV_KEY',
    ]);

    // PY-7 & PY-8: Inline suites, __all__ variants, PEP 695 generic type, tuple unpacking, keyword blocklist.
    const inline = scanPython('if TYPE_CHECKING: from . import inline_types\ntry: import fast_impl\nexcept ImportError: from . import slow_impl\ndef _private_fn(): a = 1; leaked_local = 2');
    assert.deepEqual(inline.symbols, []);
    assert.ok(inline.imports.length >= 3);
    const syms = scanPython('__all__: list[str] = ["TypedExport"]\n__all__ += ["AugmentedExport"]\n__all__ = ["FirstExport"] + ["ConcatExport"]\ntype GenericAlias[T] = list[T]\nHOST, PORT = "127.0.0.1", 8080\nlambda: None');
    assert.deepEqual(syms.symbols.sort(), ['AugmentedExport', 'ConcatExport', 'FirstExport', 'GenericAlias', 'HOST', 'PORT', 'TypedExport']);

    // PY-10: Concrete .py module wins over __init__.pyi stub package.
    const stub = compileArtifactsToGraph([
        { id: 'caller', path: 'src/main.py', content: 'import foo' },
        { id: 'py_mod', path: 'src/foo.py', content: 'X = 1' },
        { id: 'pyi_pkg', path: 'src/foo/__init__.pyi', content: 'X: int' },
    ]);
    assert.deepEqual(depsOf(stub, 'caller'), ['py_mod']);
});

test('Python sibling import inside a lib-py workspacePrefix stays resolvable', async () => {
    const { createPythonResolver } = await import('../src/engines/python.js');
    const resolve = createPythonResolver(new Map([
        ['tests/test_ai.py', { id: 't' }],
        ['tests/_mocks.py', { id: 'm' }],
        ['krusch_toolkit/__init__.py', { id: 'i' }],
    ]), new Map(), 'lib-py');
    assert.equal(resolve('tests/test_ai.py', { base: { level: 0, parts: ['_mocks'] }, name: 'MockAsyncClient' }), null);
    assert.equal(resolve('tests/test_ai.py', { base: { level: 0, parts: ['_mocks'] } })?.id, 'm');
});

test('Carbon Python Delta regressions: f-string #/nested/rf, app/services subpkg, !=/del/lambda/debug, stdlib', () => {
    // HIGH-1: # alternate-form flag in f-string format spec.
    const hex = scanPython('h = f"{255:#x}"\nimport real_dep\ndef exported_fn(): pass\nos.getenv("AFTER_HEX_KEY")');
    assert.deepEqual(hex.symbols.sort(), ['exported_fn', 'h']);
    assert.equal(hex.imports.length, 1);
    assert.deepEqual(hex.env, ['AFTER_HEX_KEY']);

    // HIGH-2: Nested {width:d} format specs and adjacent prefix check.
    const nestedFmt = scanPython('s = f"{val:{width:d}} and {other}"\nimport real_dep\ndef real_fn(): pass\nos.getenv("REAL_KEY")');
    assert.deepEqual(nestedFmt.symbols.sort(), ['real_fn', 's']);
    assert.equal(nestedFmt.imports.length, 1);
    assert.deepEqual(nestedFmt.env, ['REAL_KEY']);
    assert.deepEqual(scanPython('res = fn(\n    f"{val:{width}}",\nleaked_kwarg=1)').symbols, ['res']);
    assert.deepEqual(scanPython('d[f"{val:{width}}", os.environ["SUBSCRIPT_AFTER_FMT_KEY"]] = 1').env, ['SUBSCRIPT_AFTER_FMT_KEY']);
    assert.equal(scanPython("s = f\"{f:{'{' if False else '>5'}}\"\nimport real_dep2").imports.length, 1);

    // HIGH-3: Backslash before { in rf-strings.
    const rf = scanPython('u = rf"C:\\Users\\{os.getenv(\'WIN_USER_KEY\')}"\nx = rf"""C:\\Users\\{fn(\'\'\'"""\'\'\')}"""\nimport real_mod\ndef real_fn(): pass');
    assert.deepEqual(rf.symbols.sort(), ['real_fn', 'u', 'x']);
    assert.equal(rf.imports.length, 1);
    assert.deepEqual(rf.env, ['WIN_USER_KEY']);

    // HIGH-4: Nested app/services/billing subpackage is NOT isolated as a separate service root.
    const nestedSvc = compileArtifactsToGraph([
        { id: 'caller', path: 'services/api/app/services/billing/invoice.py', content: 'from app import models\nfrom .. import auth\nfrom ... import models as rel_models' },
        { id: 'app_init', path: 'services/api/app/__init__.py', content: '' },
        { id: 'models', path: 'services/api/app/models.py', content: 'class User: pass' },
        { id: 'svc_init', path: 'services/api/app/services/__init__.py', content: '' },
        { id: 'auth', path: 'services/api/app/services/auth.py', content: 'def check(): pass' },
        { id: 'bill_init', path: 'services/api/app/services/billing/__init__.py', content: '' },
    ]);
    assert.deepEqual(
        nestedSvc.edges.filter(e => e.type === 'IMPACTS' && e.to === 'caller').map(e => e.from).sort(),
        ['app_init', 'auth', 'models', 'svc_init']
    );

    // MEDIUM-5: != comparison, lambda defaults, f-string debug =, and parenthesized del.
    const envEdge = scanPython([
        'if os.environ["NEQ_READ_KEY"] != "prod": pass',
        'flag = os.environ["NEQ_RHS_KEY"] != "0"',
        'fn = lambda a=os.environ["LAMBDA_DEFAULT_KEY"], b=1: a',
        'dbg = f"{os.environ[\'FSTRING_DEBUG_KEY\']=}"',
        'del (os.environ["PAREN_DEL_WRITE_KEY"])',
    ].join('\n'));
    assert.deepEqual(envEdge.env.sort(), ['FSTRING_DEBUG_KEY', 'LAMBDA_DEFAULT_KEY', 'NEQ_READ_KEY', 'NEQ_RHS_KEY']);

    // LOW-6: Python 3.12 stdlib modules including turtledemo, grp, msvcrt.
    const std = compileArtifactsToGraph([
        { id: 'caller', path: 'services/api/src/mod.py', content: 'import grp, msvcrt, turtledemo' },
        { id: 'grp', path: 'grp.py', content: 'X = 1' },
        { id: 'msvcrt', path: 'src/msvcrt.py', content: 'X = 1' },
        { id: 'turtledemo', path: 'turtledemo.py', content: 'X = 1' },
    ]);
    assert.deepEqual(std.edges.filter(e => e.type === 'IMPACTS'), []);
});

test('Carbon Python Delta2 regressions: direct packages/* & libs/* isolation, env target receivers, PEP 420 from-import, inline suites', () => {
    const depsOf = (graph, id) => graph.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

    // HIGH-1A: Direct package under packages/* does not leak internal submodules or poison real shared utils.
    const gPkg = compileArtifactsToGraph([
        { id: 'caller', path: 'services/api/app/main.py', content: 'import internal_mod\nimport utils' },
        { id: 'sdk_init', path: 'packages/my_sdk/__init__.py', content: '' },
        { id: 'sdk_internal', path: 'packages/my_sdk/internal_mod.py', content: 'X = 1' },
        { id: 'sdk_utils', path: 'packages/my_sdk/utils/__init__.py', content: 'Y = 1' },
        { id: 'real_utils', path: 'packages/utils-pkg/src/utils/__init__.py', content: 'Z = 1' },
    ]);
    assert.deepEqual(depsOf(gPkg, 'caller'), ['real_utils']);

    // HIGH-1B: libs/* shared resolution and cross-library relative escape isolation.
    const gLibs = compileArtifactsToGraph([
        { id: 'api', path: 'services/api/app/main.py', content: 'import shared_tool\nfrom shared_pkg import helper' },
        { id: 'tool', path: 'libs/tools/shared_tool.py', content: 'def run(): pass' },
        { id: 'helper', path: 'libs/common/shared_pkg/helper.py', content: 'def help_fn(): pass' },
        { id: 'lib_a', path: 'libs/pkg_a/mod.py', content: 'from ..pkg_b import secret' },
        { id: 'lib_b', path: 'libs/pkg_b/secret.py', content: 'X = 1' },
    ]);
    assert.deepEqual(depsOf(gLibs, 'api'), ['helper', 'tool']);
    assert.deepEqual(depsOf(gLibs, 'lib_a'), []);

    // MEDIUM-2: Dict-literal subscript, conditional receiver (assign & del), and parenthesized lambda defaults.
    const envReads = scanPython([
        '{"prod": prod_cfg, "dev": dev_cfg}[os.environ["DICT_DISPATCH_KEY"]].debug = False',
        '(prod_cfg if os.environ["COND_TARGET_KEY"] == "prod" else dev_cfg).debug = False',
        'del (prod_cfg if os.environ["DEL_COND_KEY"] == "prod" else dev_cfg).debug',
        '(lambda env=os.environ["PAREN_LAMBDA_KEY"]: env).label = "handler"',
        'del (os.environ["PLAIN_DEL_WRITE_KEY"])',
        '(os.environ["PLAIN_PAREN_WRITE_KEY"]) = "1"',
    ].join('\n'));
    assert.deepEqual(envReads.env.sort(), [
        'COND_TARGET_KEY',
        'DEL_COND_KEY',
        'DICT_DISPATCH_KEY',
        'PAREN_LAMBDA_KEY',
    ]);

    // MEDIUM-3: PEP 420 namespace package `from mypkg import models`.
    const pep420 = compileArtifactsToGraph([
        { id: 'marker', path: 'repo/deep/area/nested/pyproject.toml', content: '' },
        { id: 'model', path: 'repo/deep/area/nested/mypkg/models.py', content: 'class Entry: pass' },
        { id: 'consumer', path: 'tests/test_main.py', content: 'from mypkg import models' },
    ]);
    assert.deepEqual(depsOf(pep420, 'consumer'), ['model']);

    // LOW-4: Multi-statement top-level control-flow inline suite keeps symbols after `;`.
    assert.deepEqual(scanPython('if TYPE_CHECKING: AliasA = str; AliasB = int').symbols, ['AliasA', 'AliasB']);
    assert.deepEqual(scanPython('def _private_fn(): a = 1; leaked_local = 2').symbols, []);
});

test('Carbon Python Delta3 regressions: wrapper/sharedPkg/src-layout/libs isolation, O(N) env targets, \\N{, and typed annotations', () => {
    const deps = (g, id) => g.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

    // HIGH-1A: Outer wrapper packages/utils/src/utils resolved from direct package, src-layout package, and flat packages/*.py.
    const g1 = compileArtifactsToGraph([
        { id: 'sdk_init', path: 'packages/my_sdk/__init__.py', content: '' },
        { id: 'sdk_client', path: 'packages/my_sdk/client.py', content: 'import utils\nfrom utils import helper' },
        { id: 'auth_caller', path: 'packages/auth/src/auth/login.py', content: 'import utils\nfrom utils import helper' },
        { id: 'auth_init', path: 'packages/auth/src/auth/__init__.py', content: '' },
        { id: 'cli_tool', path: 'packages/cli_tool.py', content: 'import utils\nfrom utils import helper' },
        { id: 'utils_init', path: 'packages/utils/src/utils/__init__.py', content: 'X = 1' },
        { id: 'utils_helper', path: 'packages/utils/src/utils/helper.py', content: 'def h(): pass' },
    ]);
    assert.deepEqual(deps(g1, 'sdk_client'), ['utils_helper', 'utils_init']);
    assert.deepEqual(deps(g1, 'auth_caller'), ['utils_helper', 'utils_init']);
    assert.deepEqual(deps(g1, 'cli_tool'), ['utils_helper', 'utils_init']);

    // HIGH-1B: Root subproject wrapper billing/pyproject.toml + billing/src/billing.
    const g2 = compileArtifactsToGraph([
        { id: 'toml', path: 'billing/pyproject.toml', content: '' },
        { id: 'b_init', path: 'billing/src/billing/__init__.py', content: '' },
        { id: 'b_models', path: 'billing/src/billing/models.py', content: 'class Invoice: pass' },
        { id: 'e2e', path: 'tests/test_e2e.py', content: 'import billing\nfrom billing import models' },
    ]);
    assert.deepEqual(deps(g2, 'e2e'), ['b_init', 'b_models']);

    // HIGH-1C: sharedPkg upward boundary, src-layout sibling isolation, and libs/*.py relative escape.
    const g3 = compileArtifactsToGraph([
        { id: 'svc', path: 'services/api/src/api/handler.py', content: 'from tests import conftest\nimport tools' },
        { id: 'real_tools', path: 'packages/tools-pkg/src/tools/__init__.py', content: 'REAL = 1' },
        { id: 'pkg_a_init', path: 'packages/pkg_a/src/pkg_a/__init__.py', content: '' },
        { id: 'pkg_a_test', path: 'packages/pkg_a/tests/conftest.py', content: 'X = 1' },
        { id: 'pkg_a_tools', path: 'packages/pkg_a/tools/release.py', content: 'DEV = 1' },
        { id: 'sdk_init', path: 'packages/my_sdk/__init__.py', content: '' },
        { id: 'sdk_client', path: 'packages/my_sdk/client.py', content: 'from pkg_a.tests import conftest\nimport root_script' },
        { id: 'root_script', path: 'root_script.py', content: 'Y = 1' },
        { id: 'lib_single', path: 'libs/tool_a.py', content: 'from ..outside import trap' },
        { id: 'trap', path: 'outside/trap.py', content: 'Z = 1' },
    ]);
    assert.deepEqual(deps(g3, 'svc'), ['real_tools']);
    assert.deepEqual(deps(g3, 'sdk_client'), []);
    assert.deepEqual(deps(g3, 'lib_single'), []);

    // HIGH-2: Linear O(N) env target detection on 97KB dict and 91KB lambda statement.
    const entries = Array.from({ length: 3200 }, (_, n) => `"K${n}": os.environ["K_${n}"]`).join(',\n');
    const t0 = performance.now();
    const dRes = scanPython(`CONFIG = {\n${entries}\n}\n`);
    const dictMs = performance.now() - t0;
    assert.equal(dRes.env.length, 3200);
    assert.ok(dictMs < 500, `Expected linear 97KB dict scan (<500ms), got ${dictMs.toFixed(1)}ms`);

    const t1 = performance.now();
    const cRes = scanPython('os.environ["KEY_1"], '.repeat(3000) + 'lambda: '.repeat(5000) + '1');
    const cubicMs = performance.now() - t1;
    assert.ok(cRes.env.includes('KEY_1'));
    assert.ok(cubicMs < 500, `Expected linear 91KB lambda scan (<500ms), got ${cubicMs.toFixed(1)}ms`);

    // MEDIUM-3: Malformed \N{ in triple-quoted f-string must not swallow subsequent code.
    const badN = scanPython([
        'bad = f"""header \\N{unclosed"""',
        'import swallowed_dep',
        'class SwallowedService: pass',
        'good = f"{os.getenv(\'REAL_KEY\')}"',
    ].join('\n'));
    assert.deepEqual(badN.symbols.sort(), ['SwallowedService', 'bad', 'good']);
    assert.equal(badN.imports.length, 1);
    assert.deepEqual(badN.env, ['REAL_KEY']);

    // MEDIUM-4: Depth-0 type annotations before `=` are runtime reads, not writes.
    assert.deepEqual(
        scanPython('X: str if os.environ["TYPING_ENV_KEY"] else int = "hello"\nY: os.environ["DIRECT_ANNO_KEY"] = "val"').env.sort(),
        ['DIRECT_ANNO_KEY', 'TYPING_ENV_KEY']
    );

    // Explicit `from src.backend.* import ...` namespace imports (krusch-law layout) stay resolvable locally.
    const srcNs = compileArtifactsToGraph([
        { id: 'toml', path: 'pyproject.toml', content: '' },
        { id: 'be_init', path: 'src/backend/__init__.py', content: '' },
        { id: 'be_db', path: 'src/backend/db.py', content: 'class DB: pass' },
        { id: 'caller', path: 'tests/test_db.py', content: 'from src.backend.db import DB' },
    ]);
    assert.deepEqual(deps(srcNs, 'caller'), ['be_db']);
});

test('Carbon Python Delta4 regressions: workspacePrefix root/isolation, flat-layout tests/tools, and nested root clearing', async () => {
    const { createPythonResolver } = await import('../src/engines/python.js');
    const deps = (g, id) => g.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

    // HIGH-1A: Monorepo with root pyproject.toml compiled with non-empty workspacePrefix keeps services isolated.
    const resolveA = createPythonResolver(new Map([
        ['services/api/src/pkg/mod.py', { id: 'api_mod' }],
        ['services/other/src/remote/__init__.py', { id: 'other_remote_init' }],
        ['services/other/src/remote/helper.py', { id: 'other_remote_helper' }],
    ]), new Map([['pyproject.toml', '']]), 'projects/my_monorepo');
    assert.equal(resolveA('services/api/src/pkg/mod.py', { base: { level: 0, parts: ['remote', 'helper'] } }), null);

    // HIGH-1B: Project without root pyproject.toml compiled with non-empty workspacePrefix resolves workspace root & src.backend.*
    const resolveB = createPythonResolver(new Map([
        ['src/backend/db.py', { id: 'db' }],
        ['tests/test_placeholder.py', { id: 'test' }],
        ['compare_agents.py', { id: 'cmp' }],
        ['scratch/debug_agent.py', { id: 'dbg' }],
    ]), new Map(), 'projects/pocket-lawyer');
    assert.equal(resolveB('tests/test_placeholder.py', { base: { level: 0, parts: ['src', 'backend', 'db'] } })?.id, 'db');
    assert.equal(resolveB('scratch/debug_agent.py', { base: { level: 0, parts: ['compare_agents'] } })?.id, 'cmp');

    // HIGH-2: Flat-layout subproject tests/__init__.py & tools/ do not leak or poison global packages.
    const flat = compileArtifactsToGraph([
        { id: 'svc', path: 'services/api/src/api/handler.py', content: 'from tests import conftest\nimport tools' },
        { id: 'real_tools', path: 'packages/tools-pkg/src/tools/__init__.py', content: 'REAL = 1' },
        { id: 'pkg_a_toml', path: 'packages/pkg_a/pyproject.toml', content: '' },
        { id: 'pkg_a_init', path: 'packages/pkg_a/pkg_a/__init__.py', content: '' },
        { id: 'pkg_a_test_init', path: 'packages/pkg_a/tests/__init__.py', content: '' },
        { id: 'pkg_a_test', path: 'packages/pkg_a/tests/conftest.py', content: 'X = 1' },
        { id: 'pkg_a_tools', path: 'packages/pkg_a/tools/release.py', content: 'DEV = 1' },
    ]);
    assert.deepEqual(deps(flat, 'svc'), ['real_tools']);

    // MEDIUM-3: Directory named backend/ inside explicit __init__.py package does not become a root.
    const nestedBackend = compileArtifactsToGraph([
        { id: 'svc', path: 'services/api/src/api/handler.py', content: 'import utils' },
        { id: 'real_utils', path: 'packages/utils-pkg/src/utils/__init__.py', content: 'REAL = 1' },
        { id: 'sdk_init', path: 'packages/my_sdk/__init__.py', content: '' },
        { id: 'sdk_backend_utils', path: 'packages/my_sdk/backend/utils.py', content: 'INTERNAL = 1' },
    ]);
    assert.deepEqual(deps(nestedBackend, 'svc'), ['real_utils']);
});

test('Carbon Python Delta5 regressions: subdir ancestor pyproject, nested src/setup.py/root-init, root tests isolation, lambda suite, bare AnnAssign, bytes/fstring/BOM/case', async () => {
    const { createPythonResolver, scanPython } = await import('../src/engines/python.js');
    const deps = (g, id) => g.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

    // HIGH-1: Subdirectory scans inside a .git repo normalize ../pyproject.toml and climb when workspaceRoot is package/src.
    const resolvePkg = createPythonResolver(new Map([
        ['__init__.py', { id: 'init' }],
        ['db_async.py', { id: 'db_async' }],
    ]), new Map([['../pyproject.toml', '']]), 'lib-py/krusch_toolkit');
    assert.equal(resolvePkg('__init__.py', { base: { level: 0, parts: ['krusch_toolkit', 'db_async'] } })?.id, 'db_async');

    const resolveSrc = createPythonResolver(new Map([
        ['backend/db.py', { id: 'db' }],
        ['mcp/interfaces.py', { id: 'mcp' }],
    ]), new Map([['../pyproject.toml', '']]), 'src');
    assert.equal(resolveSrc('mcp/interfaces.py', { base: { level: 0, parts: ['src', 'backend', 'db'] } })?.id, 'db');

    // MEDIUM-1A: Subpackage named src/ inside explicit __init__.py package does not hijack lookup().
    const nestedSrc = compileArtifactsToGraph([
        { id: 'sdk_init', path: 'packages/my_sdk/__init__.py', content: '' },
        { id: 'sdk_src_init', path: 'packages/my_sdk/src/__init__.py', content: '' },
        { id: 'sdk_src_helper', path: 'packages/my_sdk/src/helper.py', content: 'INTERNAL = 1' },
        { id: 'sdk_client', path: 'packages/my_sdk/client.py', content: 'import helper' },
        { id: 'real_helper', path: 'packages/helper-pkg/src/helper/__init__.py', content: 'REAL = 1' },
    ]);
    assert.deepEqual(deps(nestedSrc, 'sdk_client'), ['real_helper']);

    // MEDIUM-1B: Submodule named setup.py inside a package does not erect a bogus projectRoot wall.
    const nestedSetup = compileArtifactsToGraph([
        { id: 'top_init', path: 'services/api/src/my_cli/__init__.py', content: '' },
        { id: 'root_help', path: 'services/api/src/my_cli/root_helper.py', content: 'X = 1' },
        { id: 'sib_pkg', path: 'services/api/src/other_pkg/__init__.py', content: 'Y = 1' },
        { id: 'sub_init', path: 'services/api/src/my_cli/sub/__init__.py', content: '' },
        { id: 'sub_setup', path: 'services/api/src/my_cli/sub/setup.py', content: 'import other_pkg\nfrom my_cli import root_helper' },
        { id: 'child_init', path: 'services/api/src/my_cli/sub/child/__init__.py', content: '' },
        { id: 'child_mod', path: 'services/api/src/my_cli/sub/child/mod.py', content: 'from ... import root_helper' },
    ]);
    assert.deepEqual(deps(nestedSetup, 'sub_setup'), ['root_help', 'sib_pkg', 'top_init']);
    assert.deepEqual(deps(nestedSetup, 'child_mod'), ['root_help', 'top_init']);

    // MEDIUM-1C: workspaceRoot with __init__.py clears nested backend/ sourceRoot.
    const rootInit = compileArtifactsToGraph([
        { id: 'root_init', path: '__init__.py', content: '' },
        { id: 'be_utils_init', path: 'backend/utils/__init__.py', content: 'INTERNAL = 1' },
        { id: 'caller', path: 'sub/caller.py', content: 'import utils' },
    ]);
    assert.deepEqual(deps(rootInit, 'caller'), []);

    // MEDIUM-2: Repo-root tests/ does not leak into isolated services/* via global packages map.
    const rootTests = compileArtifactsToGraph([
        { id: 'api_caller', path: 'services/api/src/api/handler.py', content: 'from tests import conftest' },
        { id: 'root_test', path: 'tests/conftest.py', content: 'X = 1' },
    ]);
    assert.deepEqual(deps(rootTests, 'api_caller'), []);

    // MEDIUM-3: Unparenthesized lambda in compound suite headers.
    const lamIf = scanPython('if lambda x: x: import real_dep; PUBLIC_SYM = 1\n');
    assert.deepEqual(lamIf.symbols, ['PUBLIC_SYM']);
    assert.equal(lamIf.imports.length, 1);
    const lamDef = scanPython('def _private_fn() -> lambda: int: import real_dep\n');
    assert.deepEqual(lamDef.symbols, []);
    assert.equal(lamDef.imports.length, 1);

    // LOW-1: Bare annotated subscript target does not read env.
    assert.deepEqual(scanPython('os.environ["BARE_ANNO_KEY"]: str\n(os.environ["PAREN_BARE_ANNO"]): str\n').env, []);

    // LOW-2: Bytes literals, interpolated f-string in __all__, bracketed = in __all__ annotation.
    assert.deepEqual(scanPython('__all__ = [b"BytesDecoy"]\nos.getenv(b"BYTES_KEY")\nos.environ[rb"RAW_BYTES_KEY"]\n'), { symbols: [], imports: [], env: [] });
    assert.deepEqual(scanPython("__all__ = [f\"{'Decoy'}_{x}\"]\n").symbols, []);
    assert.deepEqual(scanPython('__all__: Annotated[list[str], Doc(public=True)] = ["RealExport"]\n').symbols, ['RealExport']);

    // LOW-3: UTF-8 BOM, unclosed 1-quote f-string format spec, uppercase .PY extensions.
    assert.deepEqual(scanPython('\uFEFF__all__ = ["Exported"]\nSECOND_LINE = 1\n').symbols, ['Exported', 'SECOND_LINE']);
    const badFmt = scanPython('bad = f"{val:10"\nimport real_dep\ndef real_fn(): pass\n');
    assert.deepEqual(badFmt.symbols, ['bad', 'real_fn']);
    assert.equal(badFmt.imports.length, 1);
    const upperPy = compileArtifactsToGraph([
        { id: 'caller', path: 'src/MAIN.PY', content: 'from . import helper' },
        { id: 'helper', path: 'src/helper.PY', content: 'X = 1' },
    ]);
    assert.deepEqual(deps(upperPy, 'caller'), ['helper']);
});

test('Carbon Python Delta6 regressions: direct service/subdir self-package imports, match/case annotations, stmtLambdaColons reset', async () => {
    const { createPythonResolver, scanPython } = await import('../src/engines/python.js');
    const deps = (g, id) => g.edges.filter(e => e.type === 'IMPACTS' && e.to === id).map(e => e.from).sort();

    // MEDIUM-1: Direct service package & co-located __init__.py + pyproject.toml subdir self-imports.
    const svcPkg = compileArtifactsToGraph([
        { id: 'b_init', path: 'services/billing/__init__.py', content: '' },
        { id: 'b_models', path: 'services/billing/models.py', content: 'class Invoice: pass' },
        { id: 'b_api', path: 'services/billing/api.py', content: 'from billing import models\nimport other_svc' },
        { id: 'o_init', path: 'services/other_svc/__init__.py', content: '' },
    ]);
    assert.deepEqual(deps(svcPkg, 'b_api'), ['b_init', 'b_models']);

    const resolveColocated = createPythonResolver(new Map([
        ['__init__.py', { id: 'init' }],
        ['db.py', { id: 'db' }],
        ['cli.py', { id: 'cli' }],
    ]), new Map([['pyproject.toml', '']]), 'packages/my_pkg');
    assert.equal(resolveColocated('cli.py', { base: { level: 0, parts: ['my_pkg', 'db'] } })?.id, 'db');

    // MEDIUM-2: Soft keywords match/case with top-level annotations emit variable name, not annotation type.
    assert.deepEqual(
        scanPython(['match: Match = re.search(pat, text)', 'case: TestCase = build_case()', 'match: Optional[Match]'].join('\n')).symbols,
        ['match', 'case']
    );

    // LOW-1: stmtLambdaColons reset on unclosed 1-quote f-string newline recovery and top-level semicolon flush.
    assert.deepEqual(scanPython('x = lambda a=f"unclosed\ndef _private(): a = 1; LEAKED_LOCAL = 2\n').symbols, ['x']);
    assert.deepEqual(scanPython('x = lambda; def _private(): a = 1; LEAKED_SEMI = 2\n').symbols, ['x']);
});

test('Carbon Python Delta7 regression: match/case attribute/subscript annotations and chained os.environ writes', async () => {
    const { scanPython } = await import('../src/engines/python.js');
    assert.deepEqual(
        scanPython([
            'match.attr: MyType = 1',
            'match[0]: SubType = 1',
            'case.attr: HandlerType = 1',
            'case[0]: CaseSubType = 1',
            'match = os.environ["CHAINED_WRITE_KEY"] = "val"',
            'case, os.environ["UNPACK_WRITE_KEY"] = "a", "b"',
        ].join('\n')),
        { symbols: ['match'], imports: [], env: [] }
    );
});

test('R01 Python regressions: src-layout private tools isolation, Unicode identifiers, split namespace packages', async () => {
    const { scanPython } = await import('../src/engines/python.js');
    const deps = (g, id) => g.edges.filter((e) => e.type === 'IMPACTS' && e.to === id).map((e) => e.from).sort();

    // 1. Unicode identifiers preserved without truncation.
    const uni = scanPython('café = 1\nclass Café:\n    pass\nfrom pkg.café import über\n');
    assert.deepEqual(uni.symbols, ['café', 'Café']);
    assert.ok(uni.imports.some((imp) => imp.base.parts.join('.') === 'pkg.café' && imp.name === 'über'));

    // 2. Private tools/ under a package with explicit src/ layout must NOT leak into unrelated services.
    const leaked = compileArtifactsToGraph([
        { id: 'pkg_init', path: 'packages/lib/src/lib/__init__.py', content: '' },
        { id: 'pkg_tool', path: 'packages/lib/tools/__init__.py', content: 'SECRET = 1' },
        { id: 'svc_main', path: 'services/app/main.py', content: 'import tools\nimport lib\n' },
    ]);
    assert.deepEqual(deps(leaked, 'svc_main'), ['pkg_init']);

    // 3. Split PEP 420 namespace packages resolve unique submodules across roots while rejecting ambiguity.
    const ns = compileArtifactsToGraph([
        { id: 'ns_one', path: 'packages/a/ns/one.py', content: 'X = 1' },
        { id: 'ns_two', path: 'packages/b/ns/two.py', content: 'Y = 2' },
        { id: 'ns_dup_a', path: 'packages/a/ns/dup.py', content: 'A = 1' },
        { id: 'ns_dup_b', path: 'packages/b/ns/dup.py', content: 'B = 2' },
        { id: 'caller', path: 'services/app/main.py', content: 'import ns.one\nfrom ns import two\nfrom ns import dup\n' },
    ]);
    assert.deepEqual(deps(ns, 'caller'), ['ns_one', 'ns_two']);
});

test('R02 Python regressions: local regular package shadows shared fallback; split PEP 420 namespace from inside namespace root', () => {
    const deps = (g, id) => g.edges.filter((e) => e.type === 'IMPACTS' && e.to === id).map((e) => e.from).sort();

    // #15: Local regular package shadow/__init__.py must NOT fall back to shared packages/lib/src/shadow/nested.py.
    const shadowed = compileArtifactsToGraph([
        { id: 'local_shadow', path: 'services/app/shadow/__init__.py', content: '' },
        { id: 'shared_nested', path: 'packages/lib/src/shadow/nested.py', content: 'V = 1' },
        { id: 'app_main', path: 'services/app/main.py', content: 'import shadow.nested\n' },
        { id: 'app_from', path: 'services/app/other.py', content: 'from shadow import nested\n' },
    ]);
    assert.deepEqual(deps(shadowed, 'app_main'), []);
    assert.deepEqual(deps(shadowed, 'app_from'), ['local_shadow']);

    // #16: Split PEP 420 namespace import from inside a namespace root resolves sibling namespace module.
    const splitNs = compileArtifactsToGraph([
        { id: 'ns_one', path: 'packages/a/src/ns/one.py', content: 'from ns import two\n' },
        { id: 'ns_two', path: 'packages/b/src/ns/two.py', content: 'Y = 2\n' },
    ]);
    assert.deepEqual(deps(splitNs, 'ns_one'), ['ns_two']);
});

test('R03 Python regressions: dotted split-namespace PEP 420 imports and regular package shadowing', () => {
    const deps = (g, id) => g.edges.filter((e) => e.type === 'IMPACTS' && e.to === id).map((e) => e.from).sort();

    // #13: Dotted split-namespace imports must not treat terminal leaf module as a blocking regular package.
    const dottedNs = compileArtifactsToGraph([
        { id: 'ns_one', path: 'packages/a/src/ns/one.py', content: 'import ns.two\nfrom ns.two import X\nimport ns.sub.y\n' },
        { id: 'ns_two', path: 'packages/b/src/ns/two.py', content: 'X = 2\n' },
        { id: 'ns_sub_y', path: 'packages/c/src/ns/sub/y.py', content: 'Y = 3\n' },
    ]);
    assert.deepEqual(deps(dottedNs, 'ns_one'), ['ns_sub_y', 'ns_two']);

    // Local regular package ns/__init__.py still shadows split-namespace fallback.
    const shadowedDotted = compileArtifactsToGraph([
        { id: 'local_ns', path: 'packages/a/src/ns/__init__.py', content: '' },
        { id: 'local_one', path: 'packages/a/src/ns/one.py', content: 'import ns.two\nfrom ns.two import X\n' },
        { id: 'remote_two', path: 'packages/b/src/ns/two.py', content: 'X = 2\n' },
    ]);
    assert.deepEqual(deps(shadowedDotted, 'local_one'), []);
});
