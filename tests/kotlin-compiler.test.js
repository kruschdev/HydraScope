import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileArtifactsToGraph, compileDirectoryToGraph } from '../src/engines/repo-compiler.js';
import { checkAnswerable, supersedeDecisionInGraph, traverseStructuralContext } from '../src/engines/structural-retriever.js';
import { initTreeSitterRuntime, isTreeSitterReady } from '@krusch/toolkit/treesitter';
import { createHydraScopeRuntime } from '../src/runtime.js';
import { cli } from '../bin/hydrascope.js';

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-kotlin-'));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => {
            fs.rmSync(dir, { recursive: true, force: true });
        });
}

function writeFile(root, relPath, content) {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
}

test('Kotlin symbol extraction handles modifiers, enum/data/sealed types, typealias, generics, extensions, spaced parens, and Koin val', async () => {
    await withTempDir((dir) => {
        writeFile(
            dir,
            'src/main/kotlin/com/example/catalog/CatalogModels.kt',
            `package com.example.catalog

import kotlin.math.abs

// enum class CommentDecoy should be ignored
/* nested /* block */ comment class BlockDecoy */
val sampleLiteral = "class StringDecoy"
val rawLiteral = """
    object RawDecoy
"""

enum class PriceType {
    LIST,
    QUOTE
}

data class CatalogOfferRecord (
    val id: String,
    val priceType: PriceType
)

sealed interface CatalogEvent

object CatalogDefaults {
    fun buildDefault (): CatalogOfferRecord = CatalogOfferRecord ("0", PriceType.LIST)
}

typealias OfferIdMap = Map<String, CatalogOfferRecord>

fun <T> CatalogOfferRecord.findById (id: T): CatalogOfferRecord? = this

val catalogModule = "koin-module"
`
        );

        const res = compileDirectoryToGraph(dir);
        assert.equal(res.ok, true);
        const node = res.data.nodes.find(
            (n) => n.id === 'file:src/main/kotlin/com/example/catalog/CatalogModels.kt'
        );
        assert.ok(node, 'Expected Kotlin file node');
        const syms = new Set(node.symbols);

        // Required real symbols
        for (const expected of [
            'PriceType',
            'CatalogOfferRecord',
            'CatalogEvent',
            'CatalogDefaults',
            'buildDefault',
            'OfferIdMap',
            'findById',
            'catalogModule',
        ]) {
            assert.ok(syms.has(expected), `Expected symbol ${expected} in ${[...syms].join(', ')}`);
        }

        // Keywords and comment/string decoys must never leak
        for (const forbidden of [
            'class',
            'interface',
            'object',
            'enum',
            'data',
            'sealed',
            'CommentDecoy',
            'BlockDecoy',
            'StringDecoy',
            'RawDecoy',
        ]) {
            assert.ok(!syms.has(forbidden), `Did not expect symbol ${forbidden} in ${[...syms].join(', ')}`);
        }
    });
});

test('Kotlin explicit, aliased, nested enum, wildcard, and same-package imports resolve cleanly without stdlib noise', async () => {
    await withTempDir((dir) => {
        writeFile(
            dir,
            'src/main/kotlin/com/example/value/PriceType.kt',
            `package com.example.value

enum class PriceType {
    LIST,
    QUOTE
}
`
        );
        writeFile(
            dir,
            'src/main/kotlin/com/example/value/UnusedToken.kt',
            `package com.example.value

data class UnusedToken (val code: String)
`
        );
        writeFile(
            dir,
            'src/main/kotlin/com/example/value/LifecycleState.kt',
            `package com.example.value

enum class LifecycleState {
    ACTIVE,
    RETIRED
}
`
        );
        writeFile(
            dir,
            'src/main/kotlin/com/example/util/JsonHelper.kt',
            `package com.example.util

object JsonHelper {
    fun encodeOffer (id: String): String = id
}
`
        );
        writeFile(
            dir,
            'src/main/kotlin/com/example/svc/CatalogHelper.kt',
            `package com.example.svc

class CatalogHelper {
    fun normalizeOfferKey (raw: String): String = raw.trim ()
}
`
        );
        writeFile(
            dir,
            'src/main/kotlin/com/example/svc/CatalogService.kt',
            `package com.example.svc

import kotlin.collections.List
import org.bson.types.ObjectId
import com.example.value.*
import com.example.value.PriceType.QUOTE
import com.example.util.JsonHelper as OfferJson

class CatalogService (
    private val helper: CatalogHelper
) {
    fun inspectOffer (id: String): String {
        val state = LifecycleState.ACTIVE
        val key = helper.normalizeOfferKey (id)
        return OfferJson.encodeOffer ("$key:$state:$QUOTE")
    }
}
`
        );

        const res = compileDirectoryToGraph(dir);
        assert.equal(res.ok, true);
        const edgeSet = new Set(res.data.edges.map((e) => `${e.from}|${e.type}|${e.to}`));
        const svc = 'file:src/main/kotlin/com/example/svc/CatalogService.kt';

        assert.ok(
            edgeSet.has(`file:src/main/kotlin/com/example/value/PriceType.kt|IMPACTS|${svc}`),
            'Expected nested enum import PriceType.QUOTE to link PriceType.kt -> CatalogService.kt'
        );
        assert.ok(
            edgeSet.has(`file:src/main/kotlin/com/example/value/LifecycleState.kt|IMPACTS|${svc}`),
            'Expected wildcard import referencing LifecycleState to link LifecycleState.kt -> CatalogService.kt'
        );
        assert.ok(
            edgeSet.has(`file:src/main/kotlin/com/example/util/JsonHelper.kt|IMPACTS|${svc}`),
            'Expected aliased import JsonHelper as OfferJson to link JsonHelper.kt -> CatalogService.kt'
        );
        assert.ok(
            edgeSet.has(`file:src/main/kotlin/com/example/svc/CatalogHelper.kt|IMPACTS|${svc}`),
            'Expected same-package reference CatalogHelper to link CatalogHelper.kt -> CatalogService.kt'
        );
        assert.ok(
            !edgeSet.has(`file:src/main/kotlin/com/example/value/UnusedToken.kt|IMPACTS|${svc}`),
            'Did not expect unreferenced wildcard sibling UnusedToken.kt to link to CatalogService.kt'
        );
    });
});

test('data/ source package directories compile while runtime non-code data/ directories are skipped', async () => {
    await withTempDir((dir) => {
        writeFile(
            dir,
            'src/main/kotlin/com/example/data/OfferEntity.kt',
            `package com.example.data

data class OfferEntity (val id: String)
`
        );
        writeFile(dir, 'data/runtime.db', 'sqlite-placeholder');
        writeFile(dir, 'data/notes.md', '# Runtime Notes\nDo not index runtime data folder.\n');

        const res = compileDirectoryToGraph(dir);
        assert.equal(res.ok, true);
        const ids = new Set(res.data.nodes.map((n) => n.id));
        assert.ok(ids.has('file:src/main/kotlin/com/example/data/OfferEntity.kt'));
        assert.ok(!ids.has('doc:data/notes.md'));
        assert.ok(!ids.has('file:data/runtime.db'));
    });
});

test('Kotlin System.getenv and System.getProperty emit READS_ENV and IMPACTS edges to .env.example', async () => {
    await withTempDir((dir) => {
        writeFile(
            dir,
            '.env.example',
            'CATALOG_API_KEY=placeholder\nCATALOG_MODE=dev\n'
        );
        writeFile(
            dir,
            'src/main/kotlin/com/example/SettingsKeyring.kt',
            `package com.example

object SettingsKeyring {
    fun loadApiKey (): String? = System.getenv ("CATALOG_API_KEY")
    fun loadMode (): String? = System.getProperty ("CATALOG_MODE")
}
`
        );

        const res = compileDirectoryToGraph(dir);
        assert.equal(res.ok, true);
        const envReads = res.data.edges.filter((e) => e.type === 'READS_ENV');
        const impacts = res.data.edges.filter((e) => e.type === 'IMPACTS');
        assert.ok(envReads.length >= 1, 'Expected READS_ENV edge for System.getenv/getProperty');
        assert.ok(res.data.ontology.knownConcepts.includes('CATALOG_API_KEY'), 'Expected CATALOG_API_KEY in knownConcepts');
        assert.ok(res.data.ontology.knownConcepts.includes('CATALOG_MODE'), 'Expected CATALOG_MODE in knownConcepts');
        assert.ok(
            impacts.some(
                (e) =>
                    e.from === 'file:src/main/kotlin/com/example/SettingsKeyring.kt' &&
                    e.to === 'env:CATALOG_API_KEY'
            ),
            'Expected IMPACTS edge from SettingsKeyring.kt to env:CATALOG_API_KEY'
        );
    });
});

test('Multi-hop structural traversal and pre-flight answerability work across a 3-hop Kotlin chain', async () => {
    const graph = compileArtifactsToGraph([
        {
            id: 'file:src/main/kotlin/com/example/data/Offer.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/data/Offer.kt',
            content: `package com.example.data
data class OfferObservation (val offerId: String, val validUntilEpoch: Long)
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/svc/CatalogService.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/svc/CatalogService.kt',
            content: `package com.example.svc
import com.example.data.OfferObservation
class CatalogService {
    fun compareQuotes (obs: OfferObservation): Long = obs.validUntilEpoch
}
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/agent/CatalogTools.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/agent/CatalogTools.kt',
            content: `package com.example.agent
import com.example.svc.CatalogService
class CatalogTools (private val service: CatalogService) {
    fun handleQuoteCheck (input: Any): String = service.toString ()
}
`,
        },
    ]);

    const grounded = checkAnswerable(graph, 'What is impacted if I change OfferObservation?');
    assert.equal(grounded.ok, true);
    assert.equal(grounded.data.answerable, true);

    const trap = checkAnswerable(graph, 'What is the Kafka consumer lag threshold for OfferObservation?');
    assert.equal(trap.ok, true);
    assert.equal(trap.data.answerable, false);
    assert.ok(trap.data.missingTerms.includes('kafka'));

    const traversal = await traverseStructuralContext(graph, {
        query: 'What downstream Kotlin files are impacted if I modify OfferObservation?',
        maxHops: 3,
        tokenBudget: 1200,
    });
    assert.equal(traversal.ok, true);
    const ids = new Set(traversal.data.traversedNodes.map((n) => n.id));
    assert.ok(ids.has('file:src/main/kotlin/com/example/data/Offer.kt'));
    assert.ok(ids.has('file:src/main/kotlin/com/example/svc/CatalogService.kt'));
    assert.ok(ids.has('file:src/main/kotlin/com/example/agent/CatalogTools.kt'));
});

test('runtime.ingestDirectory forwards maxFiles beyond the legacy 120-file default', async () => {
    await withTempDir(async (dir) => {
        const subDir = path.join(dir, 'kt-many');
        for (let i = 0; i < 135; i += 1) {
            writeFile(
                subDir,
                `src/main/kotlin/com/example/gen/Item${i}.kt`,
                `package com.example.gen\ndata class Item${i} (val idx: Int = ${i})\n`
            );
        }

        const runtime = await createHydraScopeRuntime({
            projectRoot: dir,
            preferOllama: false,
            hydraUrl: '',
        });

        const defaultRes = await runtime.ingestDirectory(subDir);
        assert.equal(defaultRes.ok, true);
        assert.equal(defaultRes.data.nodeCount, 120);

        const expandedRes = await runtime.ingestDirectory(subDir, { maxFiles: 1500 });
        assert.equal(expandedRes.ok, true);
        assert.equal(expandedRes.data.nodeCount, 135);
    });
});

test('Carbon regressions: raw 4-quote strings, ${...} templates, backticked names, ::class, private/nested cliques, TLD hijack, and comment-only env reads', () => {
    const graph = compileArtifactsToGraph([
        {
            id: 'file:build.gradle.kts',
            kind: 'code',
            path: 'build.gradle.kts',
            content: 'fun kotlin (module: String) = module\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/AppConfig.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/AppConfig.kt',
            content: `package com.example
class AppConfig {
    fun client () = "x"
}
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/LexerEdge.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/LexerEdge.kt',
            content: `package com.example

import kotlin.math.abs
import com.example.client.ExternalHttpDto

val sql = """SELECT "id""""
val files = "Found: \${glob("src/*")}"
fun \`parses /* glob\` () {}

class ServiceAfterTemplate {
    val cls = ServiceAfterTemplate::class to "svc"
    fun readEnv () = System.getenv()["MAP_API_KEY"]
    // Legacy: System.getenv("COMMENT_SECRET")
    /* System.getProperty("BLOCK_SECRET") */
}
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/TemplateUser.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/TemplateUser.kt',
            content: `package com.example

class TemplateUser {
    fun describe () = "uses \${ServiceAfterTemplate()}"
}
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/ui/HomeVm.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/ui/HomeVm.kt',
            content: `package com.example.ui

private val logger = "home"
private fun localHelper () = 1

class HomeVm {
    data class UiState (val title: String)
}
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/ui/ProfileVm.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/ui/ProfileVm.kt',
            content: `package com.example.ui

private val logger = "profile"
private fun localHelper () = 2

class ProfileVm {
    data class UiState (val name: String)
}
`,
        },
        {
            id: 'file:src/main/kotlin/com/example/ShadowCheck.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/ShadowCheck.kt',
            content: `package com.example

import com.other.AppConfig

class ShadowCheck (private val cfg: AppConfig)
`,
        },
        {
            id: 'env:MAP_API_KEY',
            kind: 'env',
            path: '.env.example',
            content: 'MAP_API_KEY=placeholder\n',
        },
        {
            id: 'env:COMMENT_SECRET',
            kind: 'env',
            path: '.env.sample',
            content: 'COMMENT_SECRET=placeholder\n',
        },
        {
            id: 'env:BLOCK_SECRET',
            kind: 'env',
            path: '.env.template',
            content: 'BLOCK_SECRET=placeholder\n',
        },
    ]);

    const lexerNode = graph.nodes.find((n) => n.id === 'file:src/main/kotlin/com/example/LexerEdge.kt');
    assert.ok(lexerNode.symbols.includes('ServiceAfterTemplate'), 'ServiceAfterTemplate must survive raw 4-quote, template quotes, and backticked /*');
    assert.ok(!lexerNode.symbols.includes('to'), '::class to "svc" must not pollute symbols with "to"');

    const edgeSet = new Set(graph.edges.map((e) => `${e.from}|${e.type}|${e.to}`));
    assert.ok(!edgeSet.has('file:build.gradle.kts|IMPACTS|file:src/main/kotlin/com/example/LexerEdge.kt'), '1-segment TLD kotlin must not link build.gradle.kts');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/AppConfig.kt|IMPACTS|file:src/main/kotlin/com/example/LexerEdge.kt'), 'Class member client() must not hijack com.example.client.* import');
    assert.ok(edgeSet.has('file:src/main/kotlin/com/example/LexerEdge.kt|IMPACTS|file:src/main/kotlin/com/example/TemplateUser.kt'), 'String template ${ServiceAfterTemplate()} must emit same-package IMPACTS edge');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/ui/HomeVm.kt|IMPACTS|file:src/main/kotlin/com/example/ui/ProfileVm.kt'), 'Private declarations and nested UiState must not form sibling cliques');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/AppConfig.kt|IMPACTS|file:src/main/kotlin/com/example/ShadowCheck.kt'), 'Explicit import com.other.AppConfig must shadow same-package AppConfig');
    assert.ok(edgeSet.has('file:src/main/kotlin/com/example/LexerEdge.kt|READS_ENV|env:MAP_API_KEY'), 'System.getenv()["MAP_API_KEY"] must emit READS_ENV edge');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/LexerEdge.kt|READS_ENV|env:COMMENT_SECRET'), 'Commented System.getenv must not emit READS_ENV edge');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/LexerEdge.kt|READS_ENV|env:BLOCK_SECRET'), 'Block-commented System.getProperty must not emit READS_ENV edge');
});

test('Carbon regressions: ReDoS resistance, :data submodule discovery, non-code packages/data skip, and strict maxFiles validation', async () => {
    const start = performance.now();
    compileArtifactsToGraph([
        {
            id: 'file:src/Fixtures.kt',
            kind: 'code',
            path: 'src/Fixtures.kt',
            content:
                `package com.example\nval x = """\n` +
                '{"id":"1"},\n'.repeat(4000) +
                '"""\n' +
                'fun a.'.repeat(4000) +
                '\n' +
                'public '.repeat(4000) +
                '\n' +
                'private\n'.repeat(4000),
        },
    ]);
    const elapsedMs = performance.now() - start;
    // Note: JS regexes complete in <50ms; allow headroom for WASM Tree-sitter error recovery when initialized.
    assert.ok(elapsedMs < 3000, `Expected non-catastrophic Kotlin lexing/regex (<3000ms incl. WASM), got ${elapsedMs.toFixed(1)}ms`);

    await withTempDir((dir) => {
        writeFile(dir, 'data/src/main/kotlin/com/example/OfferEntity.kt', 'package com.example\ndata class OfferEntity (val id: String)\n');
        writeFile(dir, 'packages/svc/data/dump.md', '# Runtime dump\n');
        const res = compileDirectoryToGraph(dir);
        assert.equal(res.ok, true);
        const ids = new Set(res.data.nodes.map((n) => n.id));
        assert.ok(ids.has('file:data/src/main/kotlin/com/example/OfferEntity.kt'), 'Expected :data Gradle submodule to be compiled');
        assert.ok(!ids.has('doc:packages/svc/data/dump.md'), 'Expected non-code packages/svc/data dir to be skipped');

        for (const badMax of [0, -5, 2.5, 'banana', null, 4001]) {
            const bad = compileDirectoryToGraph(dir, { maxFiles: badMax });
            assert.equal(bad.ok, false, `Expected maxFiles=${String(badMax)} to be rejected`);
            assert.equal(bad.error.code, 'INVALID_MAX_FILES');
        }
    });
});

test('Phase 4 R2 regressions: extension val receiver, backslash-newline, deep import clamp, alias shadowing, backticked test names, and type-only prefix fallback', () => {
    const deepStart = performance.now();
    const graph = compileArtifactsToGraph([
        {
            id: 'file:src/main/kotlin/com/example/svc/OfferRecord.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/svc/OfferRecord.kt',
            content: 'package com.example.svc\ndata class OfferRecord (val title: String)\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/svc/OfferFormatting.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/svc/OfferFormatting.kt',
            content: 'package com.example.svc\nval OfferRecord.displayTitle: String get() = title\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/svc/TopFun.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/svc/TopFun.kt',
            content: 'package com.example.svc\nfun client () = "x"\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/svc/in/Nested.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/svc/in/Nested.kt',
            content: 'package com.example.svc.`in`\nclass Nested\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/api/OfferApi.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/api/OfferApi.kt',
            content:
                'package com.example.api\n' +
                'import com.example.svc.OfferRecord\n' +
                'import com.example.svc.`in`.Nested\n' +
                'import com.example.svc.client.ExternalDto\n' +
                'import ' + 'a.'.repeat(5000) + 'b\n' +
                'class OfferApi (val o: OfferRecord, val n: Nested)\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/alias/Filters.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/alias/Filters.kt',
            content: 'package com.example.alias\nclass Filters\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/alias/Repo.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/alias/Repo.kt',
            content:
                'package com.example.alias\n' +
                'import com.mongodb.client.model.Filters as MongoFilters\n' +
                'class Repo (val f: Filters)\n',
        },
        {
            id: 'file:src/main/kotlin/com/example/edge/BackslashAndBacktick.kt',
            kind: 'code',
            path: 'src/main/kotlin/com/example/edge/BackslashAndBacktick.kt',
            content:
                'package com.example.edge\n' +
                "val c = '\\\n" +
                '// System.getenv("FAKE_CHAR_ENV")\n' +
                'class AfterBadChar\n' +
                'val s = "\\\n' +
                'class AfterBadLineString\n' +
                'fun `object Mapper ignores unknown fields` () {}\n' +
                'fun `class FakeTopType should not exist` () {}\n',
        },
        {
            id: 'env:FAKE_CHAR_ENV',
            kind: 'env',
            path: '.env.example',
            content: 'FAKE_CHAR_ENV=placeholder\n',
        },
    ]);
    const deepMs = performance.now() - deepStart;
    assert.ok(deepMs < 1500, `Expected linear-time deep import clamping (<1500ms), got ${deepMs.toFixed(1)}ms`);

    const fmtNode = graph.nodes.find((n) => n.id === 'file:src/main/kotlin/com/example/svc/OfferFormatting.kt');
    assert.ok(fmtNode.symbols.includes('displayTitle'), `Expected displayTitle in ${fmtNode.symbols}`);
    assert.ok(!fmtNode.symbols.includes('OfferRecord'), 'Extension property receiver OfferRecord must not be emitted as symbol');

    const edgeSet = new Set(graph.edges.map((e) => `${e.from}|${e.type}|${e.to}`));
    assert.ok(edgeSet.has('file:src/main/kotlin/com/example/svc/OfferRecord.kt|IMPACTS|file:src/main/kotlin/com/example/svc/OfferFormatting.kt'), 'OfferRecord.kt -> OfferFormatting.kt must be linked');
    assert.ok(edgeSet.has('file:src/main/kotlin/com/example/svc/in/Nested.kt|IMPACTS|file:src/main/kotlin/com/example/api/OfferApi.kt'), 'Backticked keyword package import com.example.svc.`in`.Nested must resolve');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/svc/OfferFormatting.kt|IMPACTS|file:src/main/kotlin/com/example/api/OfferApi.kt'), 'OfferFormatting.kt must not hijack import com.example.svc.OfferRecord');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/svc/TopFun.kt|IMPACTS|file:src/main/kotlin/com/example/api/OfferApi.kt'), 'Top-level fun client() must not match com.example.svc.client.ExternalDto prefix');
    assert.ok(edgeSet.has('file:src/main/kotlin/com/example/alias/Filters.kt|IMPACTS|file:src/main/kotlin/com/example/alias/Repo.kt'), 'Aliased import Filters as MongoFilters must not shadow same-package Filters');
    assert.ok(!edgeSet.has('file:src/main/kotlin/com/example/edge/BackslashAndBacktick.kt|READS_ENV|env:FAKE_CHAR_ENV'), 'Backslash-newline in char literal must not hide next-line comment from env scrubber');

    const edgeNode = graph.nodes.find((n) => n.id === 'file:src/main/kotlin/com/example/edge/BackslashAndBacktick.kt');
    assert.ok(edgeNode.symbols.includes('AfterBadChar'), 'AfterBadChar must survive backslash-newline in char literal');
    assert.ok(edgeNode.symbols.includes('AfterBadLineString'), 'AfterBadLineString must survive backslash-newline in line string');
    assert.ok(!edgeNode.symbols.includes('Mapper'), 'Multi-word backticked test name must not leak object Mapper');
    assert.ok(!edgeNode.symbols.includes('FakeTopType'), 'Multi-word backticked test name must not leak class FakeTopType');
});

test('Dotted escaped Kotlin segments survive package, explicit import and alias matching', () => {
    const { edges } = compileArtifactsToGraph([
        { id: 'provider', path: 'Entity.kt', content: 'package com.`foo-bar`.`this`\nclass Entity' },
        { id: 'consumer', path: 'Use.kt', content: 'package client\nimport com.`foo-bar`.`this`.Entity as E\nval use = E()' },
    ]);
    assert.ok(edges.some(e => e.type === 'IMPACTS' && e.from === 'provider' && e.to === 'consumer'));
});

test('Kotlin property modifiers, generic extension receivers and keyword filtering', () => {
    const { nodes } = compileArtifactsToGraph([{
        id: 'decl', path: 'Extensions.kt', content: [
            'inline val String.foo get() = length',
            'expect val platform: String',
            'actual val actualName: String = "JVM"',
            'external var bridge: String',
            'fun <K, V> Map<K, V>.flattenEntries() = entries',
            'fun <T : Comparable<T>, V> Pair<T, V>.ordered() = first',
            ...['break', 'continue', 'do', 'super', 'this', 'typeof'].map(k => 'val `' + k + '` = 1'),
        ].join('\n'),
    }]);
    const names = nodes[0].symbols;
    for (const name of ['foo', 'platform', 'actualName', 'bridge', 'flattenEntries', 'ordered']) {
        assert.ok(names.includes(name), name);
    }
    for (const keyword of ['break', 'continue', 'do', 'super', 'this', 'typeof']) {
        assert.ok(!names.includes(keyword), keyword);
    }
});

test('Kotlin filenames do not republish private types or shadow a real package declaration', () => {
    const graph = compileArtifactsToGraph([
        { id: 'collision', path: 'Foo.kt', content: 'package lib\nclass SomethingElse' },
        { id: 'real', path: 'Types.kt', content: 'package lib\nclass Foo' },
        { id: 'hidden', path: 'PrivateType.kt', content: 'package lib\nprivate class PrivateType' },
        { id: 'caller', path: 'Caller.kt', content: 'package consumer\nimport lib.Foo\nimport lib.PrivateType' },
    ]);
    assert.deepEqual(graph.edges.filter(e => e.to === 'caller').map(e => e.from), ['real']);
});

test('Carbon INT regressions: PATH_NOISE, Kotlin filename/camelCase/backtick/env/scope, :data depth, metadata, perf, and dual-mode parity', async (t) => {
    const depsOf = (g, to) => g.edges.filter(e => e.type === 'IMPACTS' && e.to === to).map(e => e.from).sort();
    const runAssertions = async () => {
        // INT-1: PATH_NOISE never grounds ungrounded queries; .d.ts strips cleanly.
        const noise = compileArtifactsToGraph([
            { id: 'src/Offer.kt', kind: 'code', path: 'src/Offer.kt', content: 'package com.example\nclass Offer\n' },
            { id: 'src/schema.d.ts', kind: 'code', path: 'src/schema.d.ts', content: 'export interface Order {}\n' },
        ]);
        assert.equal(checkAnswerable(noise, 'How does hyperdrive warp propulsion work in kt?').data.answerable, false);
        assert.equal(checkAnswerable(noise, 'How does hyperdrive warp propulsion work in src?').data.answerable, false);
        assert.ok(noise.ontology.knownConcepts.includes('schema'));

        // INT-2: Kotlin filenames never emit false IMPACTS edges for stdlib or unrelated declarations.
        const stem = compileArtifactsToGraph([
            { id: 'str', path: 'src/main/kotlin/com/example/app/String.kt', content: 'package com.example.app\nfun String.slugify(): String = lowercase()\n' },
            { id: 'user', path: 'src/main/kotlin/com/example/app/User.kt', content: 'package com.example.app\ndata class User(val id: String)\n' },
            { id: 'util', path: 'src/main/kotlin/com/example/util/PhoneUtil.kt', content: 'package com.example.util\nfun normalizeAreaCode(code: Int) = code\n' },
            { id: 'canon', path: 'src/main/kotlin/com/example/canon/Canonicalize.kt', content: 'package com.example.canon\nobject PhoneUtil { fun clean(s: String) = s }\n' },
            { id: 'caller', path: 'src/main/kotlin/com/example/app/Caller.kt', content: 'package com.example.app\nimport com.example.util.*\nimport com.example.canon.*\nfun run() = PhoneUtil.clean("123")\n' },
        ]);
        assert.deepEqual(depsOf(stem, 'user'), []);
        assert.deepEqual(depsOf(stem, 'caller'), ['canon']);

        // INT-3: Unambiguous camelCase Kotlin top-level functions/extensions resolve same-package.
        const cc = compileArtifactsToGraph([
            { id: 'rec', path: 'src/main/kotlin/com/example/svc/OfferRecord.kt', content: 'package com.example.svc\ndata class OfferRecord(val title: String)\n' },
            { id: 'fmt', path: 'src/main/kotlin/com/example/svc/OfferFormatting.kt', content: 'package com.example.svc\nval OfferRecord.displayTitle: String get() = title\nfun calculateOfferFee(x: Int): Int = x\n' },
            { id: 'pres', path: 'src/main/kotlin/com/example/svc/OfferPresenter.kt', content: 'package com.example.svc\nclass OfferPresenter { fun render(r: OfferRecord) = r.displayTitle + calculateOfferFee(1) }\n' },
        ]);
        assert.deepEqual(depsOf(cc, 'pres'), ['fmt', 'rec']);

        // INT-4 & INT-8: Single-segment, space-quoted, and dotted backticked Kotlin packages + aliases + function-type receivers + Ruby require.
        const bt = compileArtifactsToGraph([
            { id: 'ext', path: 'Ext.kt', content: 'package `foo-bar`\nclass Outer\nfun <T : Comparable<List<T>>> List<T>.sortedDeep() = this\nfun ((String) -> Int).composeFn() = 0\nval ((String) -> Int).fnProp: Int get() = 1\n' },
            { id: 'use', path: 'Use.kt', content: 'package other\nimport `foo-bar`.Outer\nimport `foo-bar`.composeFn\nclass Use(val o: Outer)\n' },
            { id: 'escSpace', path: 'EscSpace.kt', content: 'package com.`my pkg`\nclass Collision\n' },
            { id: 'plainNoSpace', path: 'PlainNoSpace.kt', content: 'package com.mypkg\nclass Collision\n' },
            { id: 'callerSpace', path: 'CallerSpace.kt', content: 'package app\nimport com.`my pkg`.Collision\nval x = Collision()\n' },
            { id: 'ktsCaller', path: 'build.gradle.kts', content: 'import com.`my pkg`.Collision\nval y = Collision()\n' },
            { id: 'esc', path: 'Escaped.kt', content: 'package com.`foo.bar`\nclass Collision' },
            { id: 'pln', path: 'Plain.kt', content: 'package com.foo.bar\nclass Collision' },
            { id: 'colCaller', path: 'Caller.kt', content: 'package app\nimport com.`foo.bar`.Collision\nval x = Collision()' },
            { id: 'flt', path: 'Filters.kt', content: 'package app\nclass Filters' },
            { id: 'fltCaller', path: 'Caller3.kt', content: 'package app\nimport ext.Filters as `ext-filters`\nval x = Filters()' },
            { id: 'rbApp', path: 'app.rb', content: "require 'config'\n" },
            { id: 'rbCfg', path: 'config.rb', content: 'module Config\nend\n' },
        ]);
        const extSyms = bt.nodes.find(n => n.id === 'ext').symbols;
        assert.ok(extSyms.includes('composeFn'), 'expected composeFn in ' + JSON.stringify(extSyms));
        assert.ok(extSyms.includes('fnProp'), 'expected fnProp in ' + JSON.stringify(extSyms));
        assert.deepEqual(depsOf(bt, 'use'), ['ext']);
        assert.deepEqual(depsOf(bt, 'callerSpace'), ['escSpace']);
        assert.deepEqual(depsOf(bt, 'ktsCaller'), ['escSpace']);
        assert.deepEqual(depsOf(bt, 'colCaller'), ['esc']);
        assert.deepEqual(depsOf(bt, 'fltCaller'), ['flt']);
        assert.deepEqual(depsOf(bt, 'rbApp'), []);

        // INT-6 (incl. Delta HIGH-1): Decoy env reads ignored AND real env reads after ${...} & backticked apostrophe preserved.
        const envDecoy = compileArtifactsToGraph([
            {
                id: 'cfg', path: 'src/Config.kt',
                content: [
                    'package com.example',
                    'val docs = """Example: System.getenv("DECOY_RAW_KEY") and process.env.DECOY_DOT_KEY"""',
                    'val msg = "Also System.getenv(\'DECOY_SINGLE_KEY\')"',
                    'fun dynamicKey(suffix: String) = System.getenv("DYNAMIC_PREFIX_" + suffix)',
                    'val banner = """Hello ${1 + 1} world"""',
                    'val afterRaw = System.getenv("REAL_AFTER_RAW_INTERP")',
                    'fun load(x: String) = Pair("hi ${x}!", System.getenv("REAL_SAME_LINE_KEY"))',
                    'fun `parses user\'s key`() { val b = System.getenv("SAME_LINE_BACKTICK_QUOTE") }',
                ].join('\n'),
            },
            ...['DECOY_RAW_KEY', 'DECOY_DOT_KEY', 'DECOY_SINGLE_KEY', 'DYNAMIC_PREFIX_', 'REAL_AFTER_RAW_INTERP', 'REAL_SAME_LINE_KEY', 'SAME_LINE_BACKTICK_QUOTE']
                .map(k => ({ id: 'env:' + k, kind: 'env', content: k + '=1' })),
        ]);
        assert.deepEqual(
            envDecoy.edges.filter(e => e.type === 'READS_ENV').map(e => e.to).sort(),
            ['env:REAL_AFTER_RAW_INTERP', 'env:REAL_SAME_LINE_KEY', 'env:SAME_LINE_BACKTICK_QUOTE']
        );

        // Delta MEDIUM-3 & LOW-1: PATH_NOISE blocked in selectSeedNodes title & supersedeDecisionInGraph; no self/dangling :GOVERNS.
        const seedGraph = compileArtifactsToGraph([
            { id: 'file:packages/compliance/reconciler.java', kind: 'code', path: 'packages/compliance/reconciler.java', content: 'class Reconciler {}' },
            { id: 'file:src/unrelated/hub.ts', kind: 'code', path: 'src/unrelated/hub.ts', content: 'import "./a";\nimport "./b";\nimport "./c";\nimport "./d";' },
            ...['a', 'b', 'c', 'd'].map(x => ({ id: `file:src/unrelated/${x}.ts`, kind: 'code', path: `src/unrelated/${x}.ts`, content: `export const ${x} = 1;` })),
        ]);
        const trav = await traverseStructuralContext(seedGraph, { query: 'How does compliance work in src ts?' });
        assert.equal(trav.data.seedNodes[0]?.id, 'file:packages/compliance/reconciler.java');

        const supGraph = compileArtifactsToGraph([
            { id: 'adr:ADR-001', kind: 'adr', path: 'docs/adr/ADR-001.md', title: 'ADR-001', content: '# ADR-001\nUse HMAC.' },
        ]);
        await supersedeDecisionInGraph(supGraph, {
            oldId: 'adr:ADR-001',
            newId: 'adr:ADR-002',
            title: 'ADR-002',
            content: 'Applies to handlers under src/webhooks and docs/security.',
            governsIds: ['adr:ADR-002', 'file:ghost.ts'],
        });
        assert.equal(checkAnswerable(supGraph, 'How does hyperdrive warp propulsion work in src?').data.answerable, false);
        assert.equal(supGraph.edges.some(e => e.type === 'GOVERNS' && (e.from === e.to || e.to === 'file:ghost.ts')), false);

        // INT-7: Delegated val, @JvmField, and multiline private modifier.
        const scope = compileArtifactsToGraph([
            { id: 'a', path: 'A.kt', content: 'package com.example\nval host by Config.defaultHost\n@JvmField val EXPOSED_CONST = "x"\nprivate\nclass MultilinePrivateSecret\n' },
            { id: 'b', path: 'B.kt', content: 'package com.example\nclass Consumer { fun use() = MultilinePrivateSecret() }\n' },
        ]);
        const aSyms = scope.nodes.find(n => n.id === 'a').symbols;
        assert.ok(aSyms.includes('host'));
        assert.ok(aSyms.includes('EXPOSED_CONST'));
        assert.ok(!aSyms.includes('defaultHost'));
        assert.deepEqual(depsOf(scope, 'b'), []);

        // INT-10: Leading file: prefix stripped on metadata artifacts.
        const meta = compileArtifactsToGraph([
            { id: 'file:tsconfig.json', content: '{"compilerOptions":{"paths":{"@ui/*":["./components/*"]}}}' },
            { id: 'file:packages/a/package.json', content: '{"name":"@scope/a"}' },
            { id: 'file:components/btn.ts', path: 'components/btn.ts', content: 'export const Btn = 1;' },
            { id: 'file:src/app.ts', path: 'src/app.ts', content: 'import "@ui/btn";' },
        ]);
        assert.equal(meta.nodes.some(n => n.id.includes('tsconfig')), false);
        assert.deepEqual(depsOf(meta, 'file:src/app.ts'), ['file:components/btn.ts']);

        return bt.edges.map(e => `${e.from}|${e.type}|${e.to}`).sort();
    };

    // INT-11: Verify Kotlin parity explicitly between a fresh fallback process (ready===false)
    // and WASM mode (ready===true) resolving from this repo's node_modules.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const fbOut = execFileSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { isTreeSitterReady } from '@krusch/toolkit/treesitter';
        import { compileArtifactsToGraph } from './src/engines/repo-compiler.js';
        assert.equal(isTreeSitterReady(), false);
        const bt = compileArtifactsToGraph([
            { id: 'escSpace', path: 'EscSpace.kt', content: 'package com.\`my pkg\`\\nclass Collision\\n' },
            { id: 'plainNoSpace', path: 'PlainNoSpace.kt', content: 'package com.mypkg\\nclass Collision\\n' },
            { id: 'callerSpace', path: 'CallerSpace.kt', content: 'package app\\nimport com.\`my pkg\`.Collision\\nval x = Collision()\\n' },
            { id: 'ktsCaller', path: 'build.gradle.kts', content: 'import com.\`my pkg\`.Collision\\nval y = Collision()\\n' },
        ]);
        console.log(JSON.stringify(bt.edges.map(e => e.from + '|' + e.type + '|' + e.to).sort()));
    `], { cwd: repoRoot, encoding: 'utf8' });
    const fbSpaceEdges = JSON.parse(fbOut);
    await runAssertions();
    const init = await initTreeSitterRuntime({ searchRoots: [repoRoot] });
    assert.equal(init.ok, true, init.summary);
    assert.equal(isTreeSitterReady(), true);
    const wasmBt = compileArtifactsToGraph([
        { id: 'escSpace', path: 'EscSpace.kt', content: 'package com.`my pkg`\nclass Collision\n' },
        { id: 'plainNoSpace', path: 'PlainNoSpace.kt', content: 'package com.mypkg\nclass Collision\n' },
        { id: 'callerSpace', path: 'CallerSpace.kt', content: 'package app\nimport com.`my pkg`.Collision\nval x = Collision()\n' },
        { id: 'ktsCaller', path: 'build.gradle.kts', content: 'import com.`my pkg`.Collision\nval y = Collision()\n' },
    ]);
    assert.deepEqual(wasmBt.edges.map(e => e.from + '|' + e.type + '|' + e.to).sort(), fbSpaceEdges);
    await runAssertions();

    // INT-5: Traversal stays sub-500ms on 2,001-node fan-out graph.
    const big = compileArtifactsToGraph([
        { id: 'file:src/core/BaseModel.kt', kind: 'code', path: 'src/core/BaseModel.kt', content: 'package com.acme.core\nclass BaseModel\n' },
        ...Array.from({ length: 2000 }, (_, i) => ({
            id: `file:src/svc/Service${i}.kt`, kind: 'code', path: `src/svc/Service${i}.kt`,
            content: `package com.acme.svc${i}\nimport com.acme.core.BaseModel\nclass Service${i}(val m: BaseModel)\n` + '  val pad = 12345\n'.repeat(120),
        })),
    ]);
    const t0 = performance.now();
    const res = await traverseStructuralContext(big, { query: 'What downstream services are impacted if I change BaseModel?', maxHops: 3, tokenBudget: 16000 });
    assert.equal(res.ok, true);
    assert.ok(performance.now() - t0 < 500, 'Expected O(|V|+|E|) traversal under 500ms');

    // INT-9: :data Gradle submodule with build.gradle + depth > 6 + 200 SQL migrations.
    const d9 = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-int9-reg-'));
    t.after(() => fs.rmSync(d9, { recursive: true, force: true }));
    const p1 = path.join(d9, 'sub1/data/src/main/kotlin/com/acme/billing/repo');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(d9, 'sub1/data/build.gradle'), '// groovy');
    fs.writeFileSync(path.join(p1, 'LedgerRepo.kt'), 'package com.acme.billing.repo\nclass LedgerRepo\n');
    const mig = path.join(d9, 'sub2/data/migrations');
    const p2 = path.join(d9, 'sub2/data/src/main/kotlin');
    fs.mkdirSync(mig, { recursive: true });
    fs.mkdirSync(p2, { recursive: true });
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(mig, `V${String(i).padStart(3, '0')}.sql`), '-- sql');
    fs.writeFileSync(path.join(p2, 'Offer.kt'), 'package x\nclass Offer\n');
    const r9 = compileDirectoryToGraph(d9);
    assert.equal(r9.ok, true);
    assert.ok(r9.data.nodes.some(n => n.id.includes('LedgerRepo.kt')));
    assert.ok(r9.data.nodes.some(n => n.id.includes('Offer.kt')));

    // INT-11: CLI errorEnvelope with error.details and runtime reset maxFiles validation.
    const cliRes = await cli.run(['ingest', '.', '--max-files', '0', '--json'], { stdout: () => {}, stderr: () => {} });
    const envObj = cliRes.result ?? cliRes;
    assert.equal(envObj.ok, false);
    assert.equal(envObj.tool, 'hydrascope.ingest_dir');
    assert.equal(envObj.summary, envObj.error?.message);
    assert.equal(envObj.error?.code, 'INVALID_MAX_FILES');
    const rt = await createHydraScopeRuntime({ preferOllama: false });
    const resetRes = await rt.ingestDirectory('reset', { maxFiles: -5 });
    assert.equal(resetRes.ok, false);
    assert.equal(resetRes.error?.code, 'INVALID_MAX_FILES');
    await rt.closeSelfGraph?.();
});

test('Carbon Integration Delta2 regressions: ktRecv/YAML ReDoS immunity and canonical rule metadata', () => {
    const t0 = performance.now();
    compileArtifactsToGraph([
        {
            id: 'file:src/ReDoSKt.kt',
            kind: 'code',
            path: 'src/ReDoSKt.kt',
            content: 'package com.example\nfun ' + 'a.'.repeat(200) + 'b\n(x: Int) = x\n',
        },
    ]);
    const ktElapsed = performance.now() - t0;
    assert.ok(ktElapsed < 250, `Expected linear Kotlin receiver regex (<250ms), got ${ktElapsed.toFixed(1)}ms`);

    const t1 = performance.now();
    const yamlGraph = compileArtifactsToGraph([
        {
            id: 'file:submission.yaml',
            kind: 'code',
            path: 'submission.yaml',
            content: 'script:' + ' '.repeat(120000) + 'x\nserve: /opt/venv/bin/python {src}/serve.py\n',
        },
        {
            id: 'file:serve.py',
            kind: 'code',
            path: 'serve.py',
            content: 'class Server: pass\n',
        },
    ]);
    const yamlElapsed = performance.now() - t1;
    assert.ok(yamlElapsed < 250, `Expected linear YAML entrypoint extraction (<250ms), got ${yamlElapsed.toFixed(1)}ms`);
    assert.ok(yamlGraph.edges.some(e => e.from === 'file:serve.py' && e.type === 'IMPACTS' && e.to === 'file:submission.yaml'));
});

test('Carbon Integration Delta3 regressions: PATH_NOISE compound leak, seed hijacking, and Kotlin nested-class WASM parity', async () => {
    // MEDIUM-2: PATH_NOISE tokens (kt/src/ts) must not ground unrelated queries or hijack seed selection.
    const selfSrcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
    const selfGraph = compileDirectoryToGraph(selfSrcDir).data;
    assert.equal(checkAnswerable(selfGraph, 'How does hyperdrive warp propulsion work in kt?').data.answerable, false);
    assert.equal(checkAnswerable(selfGraph, 'How does hyperdrive warp propulsion work in src?').data.answerable, false);
    const seedGraph = compileArtifactsToGraph([
        { id: 'file:packages/compliance/reconciler.java', kind: 'code', path: 'packages/compliance/reconciler.java', content: 'class Reconciler {}' },
        { id: 'file:src/unrelated/hub.ts', kind: 'code', path: 'src/unrelated/hub.ts', content: 'import "./a";\nimport "./b";\nimport "./c";\nimport "./d";\nconst srcRoot = 1;\nconst tsMode = 2;' },
        ...['a', 'b', 'c', 'd'].map(x => ({ id: `file:src/unrelated/${x}.ts`, kind: 'code', path: `src/unrelated/${x}.ts`, content: `export const ${x} = 1;` })),
    ]);
    const trav = await traverseStructuralContext(seedGraph, { query: 'How does compliance work in src ts?' });
    assert.equal(trav.data.seedNodes[0]?.id, 'file:packages/compliance/reconciler.java');

    // MEDIUM-3: Nested class sharing a top-level fun name must NOT promote to top-level type under WASM.
    const nestedArt = [
        { id: 'a', path: 'src/A.kt', content: 'package com.example.sub\nfun Config() = 1\nclass Outer {\n  class Config\n}\n' },
        { id: 'b', path: 'src/B.kt', content: 'package other\nimport com.example.sub.Config.KEY\nval x = KEY\n' },
    ];
    const fb = compileArtifactsToGraph(nestedArt);
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const init = await initTreeSitterRuntime({ searchRoots: [repoRoot] });
    assert.equal(init.ok, true, init.summary);
    const wasm = compileArtifactsToGraph(nestedArt);
    assert.deepEqual(fb.edges, []);
    assert.deepEqual(wasm.edges, []);
});

test('Carbon Integration Delta4 regressions: PATH_NOISE symbols/synonyms, short-id guard, and memoized supersedes chain perf', async () => {
    const g = compileArtifactsToGraph([
        { id: 'file:packages/compliance/reconciler.java', kind: 'code', path: 'packages/compliance/reconciler.java', content: 'class Reconciler {}' },
        { id: 'file:src/Config.kt', kind: 'code', path: 'src/Config.kt', content: 'package com.example\nval docs = "hello"\nval src = "world"\n' },
    ]);
    assert.deepEqual(g.ontology.terms.filter(t => t === 'src' || t === 'docs'), []);
    assert.deepEqual(g.ontology.knownConcepts.filter(t => t === 'src' || t === 'docs'), []);
    assert.equal(checkAnswerable(g, 'How does zyxwvutquasar work in docs?').data.answerable, false);
    const trav = await traverseStructuralContext(g, { query: 'How does compliance work in src docs?' });
    assert.equal(trav.data.seedNodes[0]?.id, 'file:packages/compliance/reconciler.java');

    const gShort = compileArtifactsToGraph([
        { id: 'a', kind: 'code', path: 'src/unrelated/Foo.kt', content: 'package com.foo\nclass UnrelatedFoo\n' },
        { id: 'reconciler', kind: 'code', path: 'packages/compliance/reconciler.java', content: 'class Reconciler {}' },
    ]);
    const travShort = await traverseStructuralContext(gShort, { query: 'How does compliance work?' });
    assert.equal(travShort.data.seedNodes[0]?.id, 'reconciler');

    const chain = Array.from({ length: 100 }, (_, i) => ({
        id: `adr:ADR-${String(i).padStart(3, '0')}`,
        kind: 'adr',
        path: `docs/adr/ADR-${String(i).padStart(3, '0')}.md`,
        title: `ADR-${i}`,
        validFrom: '2024-01-01',
        retiredAt: i < 99 ? '2025-01-01' : null,
        supersedesId: i > 0 ? `adr:ADR-${String(i - 1).padStart(3, '0')}` : null,
        content: `# ADR-${i}\nPolicy rule ${i}`,
    }));
    const bigChain = compileArtifactsToGraph([
        ...chain,
        { id: 'file:src/core/BaseModel.kt', kind: 'code', path: 'src/core/BaseModel.kt', content: 'package com.acme.core\nclass BaseModel\n' },
        ...Array.from({ length: 1900 }, (_, i) => ({
            id: `file:src/svc/Service${i}.kt`,
            kind: 'code',
            path: `src/svc/Service${i}.kt`,
            touchesIds: ['adr:ADR-000'],
            content: `package com.acme.svc${i}\nimport com.acme.core.BaseModel\nclass Service${i}(val m: BaseModel)\n`,
        })),
    ]);
    await traverseStructuralContext(bigChain, { query: 'What downstream services are impacted if I change BaseModel?', maxHops: 3, tokenBudget: 16000 });
    const t0 = performance.now();
    await traverseStructuralContext(bigChain, { query: 'What downstream services are impacted if I change BaseModel?', maxHops: 3, tokenBudget: 16000 });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `Expected memoized supersedes BFS under 500ms, got ${elapsedMs.toFixed(1)}ms`);
});

test('Carbon Integration Delta5 regressions: linear regexes, Kotlin receivers/annotations/backticks/wildcards, and checkAnswerable query cap', () => {
    // HIGH-1: Markdown/Ruby/Rust/Go/acronym-splitter stay linear under 64-128 KiB adversarial inputs.
    // Note: Go is measured in fallback mode because node_modules/@krusch/toolkit/treesitter's WASM Go grammar
    // performs ~1.18s error recovery on 10,000 unclosed `func (` parens.
    const t0 = performance.now();
    const mdGraph = compileArtifactsToGraph([
        { id: 'adr:ADR-1', kind: 'adr', path: 'docs/adr/ADR-1.md', content: '# ADR-1\n' + ' \n'.repeat(32000) + '- Status:\nRetired systems overview\n' },
        { id: 'file:lib.rs', kind: 'code', path: 'lib.rs', content: ' \n'.repeat(32000) },
        { id: 'file:app.rb', kind: 'code', path: 'app.rb', content: ' \n'.repeat(32000) },
        { id: 'doc:big', kind: 'doc', path: 'docs/big.md', title: 'A'.repeat(32000), content: '' },
    ]);
    assert.equal(mdGraph.nodes.find(n => n.id === 'adr:ADR-1')?.retiredAt, null);
    assert.equal(checkAnswerable(mdGraph, 'test').ok, true);
    assert.ok(performance.now() - t0 < 500, `Expected linear regexes (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);
    const goFbMs = Number(execFileSync(process.execPath, [
        '--input-type=module',
        '-e',
        "import { compileArtifactsToGraph } from './src/engines/repo-compiler.js'; const t = performance.now(); compileArtifactsToGraph([{ id: 'file:main.go', kind: 'code', path: 'main.go', content: 'func ('.repeat(10000) }]); console.log((performance.now() - t).toFixed(1));",
    ], { cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8' }).trim());
    assert.ok(goFbMs < 500, `Expected linear Go fallback regex (<500ms), got ${goFbMs}ms`);

    // MEDIUM-1: Spaced generic/nullable/lambda Kotlin extension receivers, use-site annotations, and interleaved private annotation.
    const extGraph = compileArtifactsToGraph([
        {
            id: 'ext',
            path: 'src/Ext.kt',
            content: [
                'package com.example',
                'fun <K, V> Map <K, V>.spacedGenFun() = entries',
                'fun <K, V> Map<K, V> .spacedDotFun() = entries',
                'fun <K, V> Map<K, V> ?.spacedNullableFun() = entries',
                'fun <K, V> Map<K, V>?. spacedAfterDotFun() = entries',
                'val <K, V> Map <K, V>.spacedGenProp: Int get() = size',
                'fun ((String) -> Int) .spacedParenFun() = 0',
                'fun <T> Flow<(T) -> Boolean>.lambdaTypeArgFun() = this',
                '@get:JvmName("custom") val useSiteProp = "x"',
                'internal @PublishedApi val interleavedAnnoProp = "y"',
                'private @Deprecated("old")',
                'class LeakCheckA',
            ].join('\n'),
        },
        {
            id: 'b',
            path: 'src/B.kt',
            content: 'package com.example\nfun run() = LeakCheckA()\n',
        },
    ]);
    const extSyms = extGraph.nodes.find(n => n.id === 'ext').symbols;
    for (const expected of ['spacedGenFun', 'spacedDotFun', 'spacedNullableFun', 'spacedAfterDotFun', 'spacedGenProp', 'spacedParenFun', 'lambdaTypeArgFun', 'useSiteProp', 'interleavedAnnoProp']) {
        assert.ok(extSyms.includes(expected), `Expected Kotlin symbol ${expected}`);
    }
    assert.equal(extGraph.edges.some(e => e.from === 'ext' && e.to === 'b'), false);

    // MEDIUM-2: Backticked body expressions adjacent to `.` do not leak; comments/spaces before backticked headers work.
    const btGraph = compileArtifactsToGraph([
        { id: 'sib', path: 'src/Sib.kt', content: 'package com.example\nclass RealSiblingType\n' },
        {
            id: 'testFile',
            path: 'src/ServiceTest.kt',
            content: [
                'package com.example',
                '`returns class SecondWordDecoy`.let { }',
                '`typealias DecoyAlias = Int`.let { }',
                '`fun decoyFun()`.let { }',
                'class ServiceTest {',
                '  fun check() {',
                '    this.`returns class NestedDecoy`()',
                '    this.`RealSiblingType is mocked`()',
                '  }',
                '}',
            ].join('\n'),
        },
        { id: 'p1', path: 'src/P1.kt', content: 'package /* header */ `foo-bar`\nclass Alpha\n' },
        { id: 'p2', path: 'src/P2.kt', content: 'package app\nimport          `foo-bar`.Alpha\nval a = Alpha()\n' },
    ]);
    const testSyms = btGraph.nodes.find(n => n.id === 'testFile').symbols;
    assert.equal(testSyms.includes('SecondWordDecoy'), false);
    assert.equal(testSyms.includes('NestedDecoy'), false);
    assert.equal(testSyms.includes('DecoyAlias'), false);
    assert.equal(testSyms.includes('decoyFun'), false);
    assert.equal(btGraph.edges.some(e => e.from === 'sib' && e.to === 'testFile'), false);
    assert.equal(btGraph.edges.some(e => e.from === 'p1' && e.to === 'p2'), true);

    // LOW-1: Enum/object/nested-type wildcard imports emit IMPACTS edges.
    const wcGraph = compileArtifactsToGraph([
        { id: 'price', path: 'PriceType.kt', content: 'package com.example.value\nenum class PriceType { LIST, QUOTE }\n' },
        { id: 'svc', path: 'Pricing.kt', content: 'package com.example.svc\nimport com.example.value.PriceType.*\nfun label() = LIST\n' },
    ]);
    assert.equal(wcGraph.edges.some(e => e.from === 'price' && e.to === 'svc' && e.type === 'IMPACTS'), true);

    // LOW-2: checkAnswerable caps query length to MAX_QUERY_CHARS.
    const t1 = performance.now();
    const capped = checkAnswerable(wcGraph, 'PriceType ' + 'noise '.repeat(200000));
    assert.equal(capped.ok, true);
    assert.equal(capped.data.answerable, true);
    assert.ok(performance.now() - t1 < 250, 'checkAnswerable must cap huge queries');
});

test('Carbon Integration Delta6 regressions: Ruby/PHP/YAML linear imports, Kotlin nested anno/gen/fun<T>, multiline comment header reset', () => {
    // HIGH-1: Ruby require_relative, PHP require/include, and YAML !include/*_path stay linear and single-line.
    const t0 = performance.now();
    const poly = compileArtifactsToGraph([
        { id: 'file:app.rb', kind: 'code', path: 'app.rb', content: 'require_relative' + ' '.repeat(131000) },
        { id: 'file:app.php', kind: 'code', path: 'app.php', content: 'include' + '\n'.repeat(131000) },
        { id: 'file:cfg.yaml', kind: 'code', path: 'cfg.yaml', content: 'config_path:\nserve.py: true\n' },
        { id: 'file:serve.py', kind: 'code', path: 'serve.py', content: 'x = 1\n' },
    ]);
    assert.ok(performance.now() - t0 < 500, `Expected linear Ruby/PHP/YAML import regex (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);
    assert.equal(poly.edges.some(e => e.from === 'file:serve.py' && e.to === 'file:cfg.yaml'), false);

    // MEDIUM-1: Nested annotation parens (@Deprecated(..., ReplaceWith(...))), depth-2 lambda generic receiver, fun<T>.
    const ktAnno = compileArtifactsToGraph([
        {
            id: 'a',
            path: 'src/A.kt',
            content: [
                'package com.example',
                'private @Deprecated("old", ReplaceWith("new()"))',
                'class SecretWithReplaceWith',
                '@Deprecated("old", ReplaceWith("new()")) val propWithReplaceWith = 1',
                'fun <T> Map<String, List<(T) -> Boolean>>.nestedLambdaRecv() = this',
                'fun<T> tightGenericFun() = 1',
            ].join('\n'),
        },
        {
            id: 'b',
            path: 'src/B.kt',
            content: 'package com.example\nfun caller() = SecretWithReplaceWith()\n',
        },
    ]);
    const aSyms = ktAnno.nodes.find(n => n.id === 'a').symbols;
    for (const s of ['propWithReplaceWith', 'nestedLambdaRecv', 'tightGenericFun']) {
        assert.ok(aSyms.includes(s), `Expected Kotlin symbol ${s}`);
    }
    assert.equal(ktAnno.edges.some(e => e.from === 'a' && e.to === 'b'), false);

    // MEDIUM-2: Multiline block comments reset lineHasToken/inHeaderLine properly.
    const ktHdr = compileArtifactsToGraph([
        { id: 'p1', path: 'src/P1.kt', content: '@file:Suppress("ALL") /* license\nheader */ package `foo-bar`\nclass Alpha\n' },
        { id: 'p2', path: 'src/P2.kt', content: 'package app\nimport `foo-bar`.Alpha\nval a = Alpha()\n' },
        { id: 't1', path: 'src/T1.kt', content: 'package app\nimport kotlin.test.Test /*\n*/ `returns class InjectedFakeType`.let {}\n' },
    ]);
    assert.equal(ktHdr.edges.some(e => e.from === 'p1' && e.to === 'p2'), true);
    assert.deepEqual(ktHdr.nodes.find(n => n.id === 't1').symbols, []);
});

test('Carbon Integration Delta7 regressions: @apublic ReDoS, backticked import symbols, and bare CR header reset', () => {
    const t0 = performance.now();
    const boom = compileArtifactsToGraph([
        { id: 'file:Boom.kt', kind: 'code', path: 'Boom.kt', content: 'package com.example\n' + '@apublic'.repeat(28) + '!\nclass Boom\n' },
    ]);
    assert.ok(performance.now() - t0 < 250, `Expected linear Kotlin modifier line check (<250ms), got ${(performance.now() - t0).toFixed(1)}ms`);
    assert.deepEqual(boom.nodes[0].symbols, ['Boom']);

    const btImport = compileArtifactsToGraph([
        { id: 'consumer', path: 'src/Consumer.kt', content: 'package com.example.app\nimport com.example.dsl.`when object Ready`\nimport com.example.dsl.`fun fakeHelper()`\nclass Consumer\n' },
        { id: 'sibling', path: 'src/Sibling.kt', content: 'package com.example.app\nclass Sibling { val x = Ready }\n' },
    ]);
    assert.deepEqual(btImport.nodes.find(n => n.id === 'consumer').symbols, ['Consumer']);
    assert.equal(btImport.edges.some(e => e.from === 'consumer' && e.to === 'sibling'), false);

    const bareCr = compileArtifactsToGraph([
        { id: 'sib', path: 'src/Sib.kt', content: 'package com.example\nclass RealSiblingType\n' },
        { id: 'test', path: 'src/Test.kt', content: 'package com.example\r`RealSiblingType is mocked class FakeInjected`()\n' },
    ]);
    assert.deepEqual(bareCr.nodes.find(n => n.id === 'test').symbols, []);
    assert.equal(bareCr.edges.some(e => e.from === 'sib' && e.to === 'test'), false);
});

test('Carbon Integration Delta8 regressions: blank-line lookback DoS, semi private bleed, @private props, bare CR comments, semi headers', () => {
    // HIGH-1: Unbounded blank-line lookback & same-line `;` private bleed.
    const t0 = performance.now();
    compileArtifactsToGraph([
        { id: 'q', path: 'src/Quad.kt', content: '\n'.repeat(50000) + 'class A;'.repeat(10000) },
    ]);
    assert.ok(performance.now() - t0 < 500, `Expected linear blank-line lookback (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);

    const semiPriv = compileArtifactsToGraph([
        { id: 'a', path: 'src/A.kt', content: 'package com.example\nprivate class Secret; class PublicAfterSemi\n' },
        { id: 'b', path: 'src/B.kt', content: 'package other\nimport com.example.PublicAfterSemi\nval x = PublicAfterSemi()\n' },
    ]);
    assert.equal(semiPriv.edges.some(e => e.from === 'a' && e.to === 'b'), true);

    // MEDIUM-1: @private / .private. / :private on class, fun, and top-level val remain public.
    const atPriv = compileArtifactsToGraph([
        {
            id: 'a',
            path: 'src/A.kt',
            content: [
                'package com.example',
                '@private class ExposedClass',
                '@private fun exposedFun() = 1',
                '@private val exposedProp = 1',
                '@com.acme.private.Api val apiProp = 2',
                '@get:private val getProp = 3',
                'val com.acme.private.Dto.extProp: Int get() = 4',
                'private val secretProp = 5',
            ].join('\n'),
        },
        { id: 'b', path: 'src/B.kt', content: 'package other\nimport com.example.exposedProp\nval u = exposedProp\n' },
        { id: 'c', path: 'src/C.kt', content: 'package com.example\nclass Sibling { fun f() = ExposedClass(); fun g() = exposedFun() + exposedProp + apiProp + getProp + extProp }\n' },
    ]);
    assert.equal(atPriv.edges.some(e => e.from === 'a' && e.to === 'b'), true);
    assert.equal(atPriv.edges.some(e => e.from === 'a' && e.to === 'c'), true);
    assert.equal(atPriv.nodes.find(n => n.id === 'a').symbols.includes('exposedProp'), true);
    assert.equal(atPriv.nodes.find(n => n.id === 'a').symbols.includes('ExposedClass'), true);
    assert.equal(atPriv.nodes.find(n => n.id === 'a').symbols.includes('exposedFun'), true);

    // MEDIUM-2: Bare CR in // and /* */ comments does not blank file or drop backticked package.
    const crComments = compileArtifactsToGraph([
        { id: 's1', path: 'src/S1.kt', content: '// Header comment\rpackage com.example\rclass ServiceAfterCrComment {\r  fun load() = System.getenv("CR_API_KEY")\r}\r' },
        { id: 's2', path: 'src/S2.kt', content: '@file:Suppress("ALL") /* license\rheader */ package `foo-bar`\rclass Alpha\r' },
        { id: 's3', path: 'src/S3.kt', content: 'package app\rimport `foo-bar`.Alpha\rval a = Alpha()\r' },
        { id: 'env:CR_API_KEY', kind: 'env', content: 'CR_API_KEY=1' },
    ]);
    assert.equal(crComments.nodes.find(n => n.id === 's1').symbols.includes('ServiceAfterCrComment'), true);
    assert.equal(crComments.edges.some(e => e.from === 's1' && e.to === 'env:CR_API_KEY' && e.type === 'READS_ENV'), true);
    assert.equal(crComments.edges.some(e => e.from === 's2' && e.to === 's3' && e.type === 'IMPACTS'), true);

    // LOW-1: Semicolon-separated package/import headers stay synchronized.
    const semiHdr1 = compileArtifactsToGraph([
        { id: 'sib', path: 'src/Sib.kt', content: 'package com.example\nclass RealSiblingType\n' },
        { id: 'con', path: 'src/Con.kt', content: '@file:Suppress("ALL"); import com.example.dsl.`when RealSiblingType`\npackage com.example\nclass Con\n' },
    ]);
    assert.equal(semiHdr1.edges.some(e => e.from === 'sib' && e.to === 'con'), false);
    const semiHdr2 = compileArtifactsToGraph([
        { id: 'sib', path: 'src/Sib.kt', content: 'package com.example\nclass RealSiblingType\n' },
        { id: 'con', path: 'src/Con.kt', content: 'package com.example; class Con(val s: RealSiblingType)\n' },
    ]);
    assert.equal(semiHdr2.edges.some(e => e.from === 'sib' && e.to === 'con'), true);
});

test('Carbon Integration Delta9 regressions: same-line lookback DoS, even semi imports, anno var/val & post-semi props, backtick semi headers, brace depth', () => {
    // HIGH-1: Same-line matches without `;` after long modifier line stay O(N).
    const t0 = performance.now();
    compileArtifactsToGraph([
        { id: 'file:src/AnnoSameLine.kt', kind: 'code', path: 'src/AnnoSameLine.kt', content: '@A '.repeat(20000) + '\n' + 'class A '.repeat(8500) },
    ]);
    assert.ok(performance.now() - t0 < 500, `Expected linear same-line scope inspection (<500ms), got ${(performance.now() - t0).toFixed(1)}ms`);

    // MEDIUM-1: Even-numbered semicolon-separated imports match in both ktImportRe and aliasRe.
    const semiImp = compileArtifactsToGraph([
        { id: 'a', path: 'src/A.kt', content: 'package com.example\nclass A\n' },
        { id: 'b', path: 'src/B.kt', content: 'package com.example\nclass B\n' },
        { id: 'samePkgCfg', path: 'src/AppConfig.kt', content: 'package app\nclass AppConfig\n' },
        { id: 'first', path: 'src/First.kt', content: 'package com.other\nclass First\n' },
        { id: 'caller', path: 'src/Caller.kt', content: 'package app\nimport com.example.A; import com.example.B\nimport com.other.First; import com.other.AppConfig\nclass Caller(val a: A, val b: B, val f: First, val c: AppConfig)\n' },
    ]);
    assert.deepEqual(
        semiImp.edges.filter(e => e.type === 'IMPACTS' && e.to === 'caller').map(e => e.from).sort(),
        ['a', 'b', 'first']
    );

    // MEDIUM-2: Annotations containing val/var do not truncate modPrefix; post-`;` top-level props extracted.
    const propSec = compileArtifactsToGraph([
        { id: 'a', path: 'src/A.kt', content: 'package com.example; val propAfterPkgSemi = 1\n@OptIn(com.acme.var.InternalApi::class) private val secretProp1 = 1\n@val private val secretProp2 = 2\nprivate val hidden = 1; val publicAfterPrivSemi = 2\n' },
        { id: 'b', path: 'src/B.kt', content: 'package other\nimport com.example.secretProp1\nimport com.example.secretProp2\n' },
        { id: 'c', path: 'src/C.kt', content: 'package other\nimport com.example.propAfterPkgSemi\nimport com.example.publicAfterPrivSemi\n' },
    ]);
    assert.equal(propSec.edges.some(e => e.from === 'a' && e.to === 'b'), false);
    assert.equal(propSec.edges.some(e => e.from === 'a' && e.to === 'c'), true);
    const aSyms = propSec.nodes.find(n => n.id === 'a').symbols;
    assert.ok(aSyms.includes('propAfterPkgSemi') && aSyms.includes('publicAfterPrivSemi'));

    // LOW-1: Semicolons inside backticked header identifiers do not split headers.
    const btSemi1 = compileArtifactsToGraph([
        { id: 'sib', path: 'src/Sib.kt', content: 'package com.example\nclass RealSiblingType\n' },
        { id: 'con', path: 'src/Con.kt', content: 'package com.example\nimport com.example.dsl.`when a; RealSiblingType`\nclass Con\n' },
    ]);
    assert.deepEqual(btSemi1.edges, []);
    const btSemi2 = compileArtifactsToGraph([
        { id: 'real', path: 'src/Real.kt', content: 'package com.example\nclass Target\n' },
        { id: 'rootFile', path: 'src/Root.kt', content: 'import com.dsl.`; package com.example`\nclass Root { fun f() = Target() }\n' },
    ]);
    assert.deepEqual(btSemi2.edges, []);

    // LOW-2: Balanced braces before `;` keep subsequent declarations top-level.
    const braceSemi = compileArtifactsToGraph([
        { id: 'a', path: 'src/A.kt', content: 'package com.example\nprivate class Secret {}; class PublicAfterBraceSemi\n' },
        { id: 'b', path: 'src/B.kt', content: 'package other\nimport com.example.PublicAfterBraceSemi\nval x = PublicAfterBraceSemi()\n' },
    ]);
    assert.equal(braceSemi.edges.some(e => e.from === 'a' && e.to === 'b'), true);
});

test('Carbon Integration Delta10 regressions: linear scrubber, top-level val scope/annos, multiline comments/braces, @file:/tight backticks, polyglot decoys/parity, metadata prefix', async () => {
    // HIGH-1: compileDirectoryToGraph handles 130 KB `a.` and `[fe80:` files in linear time.
    await withTempDir((dir) => {
        writeFile(dir, 'A.kt', 'package p\n// ' + 'a.'.repeat(65000) + '\nclass A\n');
        writeFile(dir, 'B.kt', 'package p\n// ' + '[fe80:'.repeat(21800) + '\nclass B\n');
        const t0 = performance.now();
        const res = compileDirectoryToGraph(dir);
        assert.equal(res.ok, true);
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 500, `Expected linear metadata scrubbing (<500ms), got ${elapsed.toFixed(1)}ms`);
    });

    // MEDIUM-1: Non-top-level local val/var must not leak into symbols/ontology; @Suppress("ALL")val, @[...], @Anno<T>.
    const g1 = compileArtifactsToGraph([{
        id: 'file:src/OfferService.kt',
        kind: 'code',
        path: 'src/OfferService.kt',
        content: 'package com.example\nclass OfferService {\n  fun process() { val inner = 1; val inner2 = 2 }\n  fun check() {\n    val kafka = false\n  }\n}\n',
    }]);
    assert.deepEqual(g1.nodes[0].symbols, ['OfferService', 'process', 'check']);
    assert.equal(checkAnswerable(g1, 'What is the Kafka lag for OfferService?').data.answerable, false);

    const g2 = compileArtifactsToGraph([
        {
            id: 'a', path: 'src/A.kt',
            content: 'package com.example\n@Suppress("ALL")val exposed1 = 1\n@[JvmField] val exposed2 = 2\n@Typed<String> val exposed3 = 3\nprivate\n@[Suppress("ALL")]\nclass SecretBracketAnno\nprivate\n@Typed<String>\nclass SecretGenericAnno\n',
        },
        {
            id: 'b', path: 'src/B.kt',
            content: 'package other\nimport com.example.SecretBracketAnno\nimport com.example.SecretGenericAnno\n',
        },
    ]);
    const g2Syms = g2.nodes[0].symbols;
    for (const expected of ['exposed1', 'exposed2', 'exposed3']) {
        assert.ok(g2Syms.includes(expected), `Expected ${expected} in ${JSON.stringify(g2Syms)}`);
    }
    assert.equal(g2.edges.length, 0);

    // MEDIUM-2: Multiline block comment ending on decl line stays top-level; unindented nested class stays non-top-level.
    const g3 = compileArtifactsToGraph([
        { id: 'svc', path: 'src/Svc.kt', content: 'package com.example\n/* header\ncomment */ class PublicService\n' },
        { id: 'caller', path: 'src/Caller.kt', content: 'package app\nimport com.example.PublicService\nval s = PublicService()\n' },
        { id: 'outer1', path: 'src/HomeVm.kt', content: 'package com.ui\nclass HomeVm {\ndata class UiState(val a: Int)\n}\n' },
        { id: 'extCaller', path: 'src/Ext.kt', content: 'package other\nimport com.ui.UiState\nval u = UiState(1)\n' },
    ]);
    assert.equal(g3.edges.some(e => e.from === 'svc' && e.to === 'caller'), true);
    assert.equal(g3.edges.some(e => e.from === 'outer1' && e.to === 'extCaller'), false);

    // MEDIUM-3: Same-line @file: before package & tight backtick package`/` / import`/` headers.
    const g4 = compileArtifactsToGraph([
        { id: 'f1', path: 'src/F1.kt', content: '@file:Suppress("ALL") package com.example\nclass AnnotatedApi\n' },
        { id: 'f2', path: 'src/F2.kt', content: 'package app\nimport com.example.AnnotatedApi\nval a = AnnotatedApi()\n' },
        { id: 'sib', path: 'src/Sib.kt', content: 'package com.example\nclass RealSiblingType\n' },
        { id: 'con', path: 'src/Con.kt', content: 'package com.example\nimport`com.dsl`.`when RealSiblingType`\nclass Con\n' },
        { id: 'bp1', path: 'src/Bp1.kt', content: 'package`foo-bar`\nclass TightPkgType\n' },
        { id: 'bp2', path: 'src/Bp2.kt', content: 'package app\nimport`foo-bar`.TightPkgType\nval t = TightPkgType()\n' },
    ]);
    assert.equal(g4.edges.some(e => e.from === 'f1' && e.to === 'f2'), true);
    assert.equal(g4.edges.some(e => e.to === 'con'), false);
    assert.equal(g4.edges.some(e => e.from === 'bp1' && e.to === 'bp2'), true);

    // MEDIUM-4: Polyglot comment decoys ignored, rbrel/phpinc isolated, Rust pub(crate) mod & Go generics match fallback/WASM.
    const polyArts = [
        { id: 'rbApp', path: 'sub/app.rb', content: '# require_relative "decoy"\nrequire_relative "helper"\n' },
        { id: 'rbDecoy', path: 'sub/decoy.rb', content: 'class Decoy; end\n' },
        { id: 'phpWrong', path: 'sub/helper.php', content: '<?php class WrongLang {}\n' },
        { id: 'rsLib', path: 'src/lib.rs', content: '/* mod decoy; */\npub(crate) mod sub;\n' },
        { id: 'rsSub', path: 'src/sub.rs', content: 'pub fn ok() {}\n' },
        { id: 'yamlCfg', path: 'cfg.yaml', content: '# config_path: serve.py\n' },
        { id: 'pyServe', path: 'serve.py', content: 'x = 1\n' },
        { id: 'goGen', path: 'main.go', content: 'package main\nfunc GenericFn[T any](x T) T { return x }\ntype Box[T any] struct{}\n' },
    ];
    const poly = compileArtifactsToGraph(polyArts);
    assert.deepEqual(poly.edges.map(e => `${e.from}->${e.to}`), ['rsSub->rsLib']);
    const goSyms = poly.nodes.find(n => n.id === 'goGen').symbols;
    assert.ok(goSyms.includes('GenericFn') && goSyms.includes('Box'));

    // LOW-1: Non-file: scheme prefix and trailing whitespace do not bypass METADATA_NAME.
    const meta = compileArtifactsToGraph([
        { id: 'doc:tsconfig.json', content: '{"compilerOptions":{"paths":{"@x/*":["./src/*"]}}}' },
        { id: 'file:package.json ', path: 'package.json ', content: '{"name":"secret-pkg"}' },
    ]);
    assert.deepEqual(meta.nodes, []);
});

test('R01 Lens 1 repo-compiler regressions: env/ADR collisions, whitespace paths, scrubber, data cache, Rust, Kotlin, Ruby', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-r01-rc-'));
    try {
        // 1. Env template ID collision: two services starting with PORT=80 must both remain and resolve ONE/TWO.
        fs.mkdirSync(path.join(tmp, 'svc-a'), { recursive: true });
        fs.mkdirSync(path.join(tmp, 'svc-b'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'svc-a', '.env.example'), 'PORT=80\nONE=true\n');
        fs.writeFileSync(path.join(tmp, 'svc-b', '.env.example'), 'PORT=80\nTWO=true\n');
        fs.writeFileSync(path.join(tmp, 'svc-a', 'index.js'), 'export const a = process.env.ONE;\n');
        fs.writeFileSync(path.join(tmp, 'svc-b', 'index.js'), 'export const b = process.env.TWO;\n');

        // 2. Cross-project ADR collision & scoped retirement.
        fs.mkdirSync(path.join(tmp, 'one'), { recursive: true });
        fs.mkdirSync(path.join(tmp, 'two'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'one', 'ADR-001.md'), '# ADR-001 One\nValid-From: 2026-01-01\n');
        fs.writeFileSync(path.join(tmp, 'two', 'ADR-001.md'), '# ADR-001 Two\nValid-From: 2026-01-01\n');
        fs.writeFileSync(path.join(tmp, 'two', 'ADR-002.md'), '# ADR-002 Two\nSupersedes: ADR-001\nValid-From: 2026-02-01\n');

        // 3. Distinct leading/trailing whitespace filenames.
        fs.writeFileSync(path.join(tmp, ' x.js'), 'export const spaced = 1;\n');
        fs.writeFileSync(path.join(tmp, 'x.js'), 'export const plain = 2;\n');

        // 4. Bearer/Basic straddling byte 512 must be redacted.
        const pad = 'a'.repeat(506);
        const secretBearer = 'superSecretToken123456';
        const secretBasic = 'dXNlcjpwYXNzd29yZDEyMzQ=';
        fs.writeFileSync(
            path.join(tmp, 'auth.js'),
            `// ${pad} Bearer ${secretBearer}\n// ${pad} Basic ${secretBasic}\nexport const authOk = true;\n`
        );

        // 5. Rust lifetimes vs char literals & nested module resolution.
        fs.mkdirSync(path.join(tmp, 'rust', 'src', 'net'), { recursive: true });
        fs.writeFileSync(
            path.join(tmp, 'rust', 'src', 'lib.rs'),
            "pub fn borrow<'a>(x: &'a str, c: char) -> &'a str { let _ = 'z'; let _ = '\\n'; x }\npub mod net;\n"
        );
        fs.writeFileSync(path.join(tmp, 'rust', 'src', 'net.rs'), 'pub mod io;\npub fn connect() {}\n');
        fs.writeFileSync(path.join(tmp, 'rust', 'src', 'net', 'io.rs'), 'pub fn read() {}\n');
        fs.writeFileSync(path.join(tmp, 'rust', 'src', 'io.rs'), 'pub fn wrong() {}\n');

        // 6. Ruby string literal decoy must not emit require_relative edge.
        fs.mkdirSync(path.join(tmp, 'ruby'), { recursive: true });
        fs.writeFileSync(
            path.join(tmp, 'ruby', 'app.rb'),
            'puts "require_relative \'./ghost\'"\nrequire_relative "./real"\n'
        );
        fs.writeFileSync(path.join(tmp, 'ruby', 'ghost.rb'), 'class Ghost; end\n');
        fs.writeFileSync(path.join(tmp, 'ruby', 'real.rb'), 'class Real; end\n');

        const compiled = compileDirectoryToGraph(tmp, { maxFiles: 100 });
        assert.equal(compiled.ok, true);
        const g = compiled.data;

        // Verify env templates both survive and connect.
        const envNodes = g.nodes.filter((n) => n.kind === 'env');
        assert.equal(envNodes.length, 2, 'Both env templates must survive collision');
        const envA = envNodes.find((n) => n.path === 'svc-a/.env.example');
        const envB = envNodes.find((n) => n.path === 'svc-b/.env.example');
        assert.ok(envA && envB && envA.id !== envB.id);
        assert.ok(g.edges.some((e) => e.from === 'file:svc-a/index.js' && e.to === envA.id && e.type === 'READS_ENV'));
        assert.ok(g.edges.some((e) => e.from === 'file:svc-b/index.js' && e.to === envB.id && e.type === 'READS_ENV'));

        // Verify cross-project ADR retirement hits only two/ADR-001.md.
        const adrOne = g.nodes.find((n) => n.path === 'one/ADR-001.md');
        const adrTwo = g.nodes.find((n) => n.path === 'two/ADR-001.md');
        const adrTwoNew = g.nodes.find((n) => n.path === 'two/ADR-002.md');
        assert.ok(adrOne && adrTwo && adrTwoNew);
        assert.notEqual(adrOne.id, adrTwo.id);
        assert.equal(adrOne.isCurrent, true, 'one/ADR-001.md must NOT be retired by two/ADR-002.md');
        assert.equal(adrTwo.isCurrent, false, 'two/ADR-001.md MUST be retired by two/ADR-002.md');
        assert.equal(adrTwo.supersededBy, adrTwoNew.id);

        // Verify whitespace filenames remain distinct.
        assert.ok(g.nodes.some((n) => n.path === ' x.js'));
        assert.ok(g.nodes.some((n) => n.path === 'x.js'));

        // Verify Bearer/Basic straddling byte 512 are scrubbed.
        const authNode = g.nodes.find((n) => n.path === 'auth.js');
        assert.ok(authNode);
        assert.equal(authNode.content.includes(secretBearer), false);
        assert.equal(authNode.content.includes(secretBasic), false);

        // Verify Rust lifetime + nested mod io resolution.
        const rsLib = g.nodes.find((n) => n.path === 'rust/src/lib.rs');
        assert.ok(rsLib.symbols.includes('borrow'));
        assert.ok(g.edges.some((e) => e.from === 'file:rust/src/net/io.rs' && e.to === 'file:rust/src/net.rs'));
        assert.equal(g.edges.some((e) => e.from === 'file:rust/src/io.rs' && e.to === 'file:rust/src/net.rs'), false);

        // Verify Ruby string decoy ignored while real require_relative resolves.
        assert.ok(g.edges.some((e) => e.from === 'file:ruby/real.rb' && e.to === 'file:ruby/app.rb'));
        assert.equal(g.edges.some((e) => e.from === 'file:ruby/ghost.rb' && e.to === 'file:ruby/app.rb'), false);

        // 7. Kotlin same-package declarations shadow wildcard imports.
        const kt = compileArtifactsToGraph([
            { id: 'samePkg', path: 'src/foo/Target.kt', content: 'package foo\nclass Helper\n' },
            { id: 'otherPkg', path: 'src/bar/Target.kt', content: 'package bar\nclass Helper\n' },
            { id: 'caller', path: 'src/foo/Caller.kt', content: 'package foo\nimport bar.*\nval h = Helper()\n' },
        ]);
        assert.ok(kt.edges.some((e) => e.from === 'samePkg' && e.to === 'caller'));
        assert.equal(kt.edges.some((e) => e.from === 'otherPkg' && e.to === 'caller'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('R02 repo-compiler regressions: explicit path-qualified Supersedes, colliding env Governs/READS_ENV, doc: supersession, Rust bin/tests crate roots', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r02-repo-'));
    try {
        // #1: Explicit path-qualified Supersedes targets exact ADR ID (not nearest shorthand).
        writeFile(tmp, 'packages/b/ADR-001.md', '# ADR-001 Package B\n\nLegacy B decision.');
        writeFile(tmp, 'services/a/ADR-001.md', '# ADR-001 Service A\n\nActive A decision.');
        writeFile(tmp, 'services/c/ADR-002.md', '# ADR-002 Service C\nSupersedes: adr:packages/b/ADR-001.md\n\nReplaces package B decision.');

        // #2: Colliding .env templates resolve Governs: env:PORT and process.env.PORT to owning service.
        writeFile(tmp, 'services/a/.env.example', 'PORT=3001\n');
        writeFile(tmp, 'services/b/.env.example', 'PORT=3002\n');
        writeFile(tmp, 'services/a/ADR-010.md', '# ADR-010 Port A\nGoverns: env:PORT\n\nService A port rule.');
        writeFile(tmp, 'services/a/app.js', 'export const p = process.env.PORT;\n');
        writeFile(tmp, 'services/b/app.js', 'export const p = process.env.PORT;\n');
        writeFile(tmp, 'shared/util.js', 'export const p = process.env.PORT;\n');

        // #3: Generic Supersedes: doc:<path> retires target doc and emits SUPERSEDES edge.
        writeFile(tmp, 'a/old.md', '# Old Policy\n\nLegacy prose doc.');
        writeFile(tmp, 'b/new.md', '# New Policy\nSupersedes: doc:a/old.md\n\nReplacement prose doc.');

        // #4: Rust Cargo binary crate roots (src/bin/*.rs) and integration-test roots (tests/*.rs) act as dir roots.
        writeFile(tmp, 'rust/src/bin/check.rs', 'mod arg;\nmod helper;\nfn main() {}\n');
        writeFile(tmp, 'rust/src/bin/arg/mod.rs', 'pub fn parse() {}\n');
        writeFile(tmp, 'rust/src/bin/helper.rs', 'pub fn help() {}\n');
        writeFile(tmp, 'rust/tests/smoke.rs', 'mod common;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'rust/tests/common/mod.rs', 'pub fn setup() {}\n');
        writeFile(tmp, 'rust/src/bin/check/arg/mod.rs', 'pub fn wrong() {}\n');
        writeFile(tmp, 'rust/tests/smoke/common/mod.rs', 'pub fn wrong() {}\n');

        const res = compileDirectoryToGraph(tmp, { workspaceName: 'r02-repo' });
        assert.equal(res.ok, true);
        const g = res.data;

        // #1 assertions
        const pkgBAdr = g.nodes.find((n) => n.path === 'packages/b/ADR-001.md');
        const svcAAdr = g.nodes.find((n) => n.path === 'services/a/ADR-001.md');
        const svcCAdr = g.nodes.find((n) => n.path === 'services/c/ADR-002.md');
        assert.ok(pkgBAdr && svcAAdr && svcCAdr);
        assert.equal(pkgBAdr.isCurrent, false, 'packages/b/ADR-001.md must be retired by explicit Supersedes');
        assert.equal(pkgBAdr.supersededBy, svcCAdr.id);
        assert.equal(svcAAdr.isCurrent, true, 'services/a/ADR-001.md must remain current');
        assert.ok(g.edges.some((e) => e.from === svcCAdr.id && e.to === pkgBAdr.id && e.type === 'SUPERSEDES'));
        assert.equal(g.edges.some((e) => e.from === svcCAdr.id && e.to === svcAAdr.id && e.type === 'SUPERSEDES'), false);

        // #2 assertions
        const envA = g.nodes.find((n) => n.kind === 'env' && n.path === 'services/a/.env.example');
        const envB = g.nodes.find((n) => n.kind === 'env' && n.path === 'services/b/.env.example');
        const govA = g.nodes.find((n) => n.path === 'services/a/ADR-010.md');
        assert.ok(envA && envB && govA);
        assert.ok(g.edges.some((e) => e.from === govA.id && e.to === envA.id && e.type === 'GOVERNS'));
        assert.equal(g.edges.some((e) => e.from === govA.id && e.to === envB.id && e.type === 'GOVERNS'), false);
        assert.ok(g.edges.some((e) => e.from === 'file:services/a/app.js' && e.to === envA.id && e.type === 'READS_ENV'));
        assert.equal(g.edges.some((e) => e.from === 'file:services/a/app.js' && e.to === envB.id && e.type === 'READS_ENV'), false);
        assert.ok(g.edges.some((e) => e.from === 'file:services/b/app.js' && e.to === envB.id && e.type === 'READS_ENV'));
        assert.equal(g.edges.some((e) => e.from === 'file:services/b/app.js' && e.to === envA.id && e.type === 'READS_ENV'), false);
        assert.equal(g.edges.some((e) => e.from === 'file:shared/util.js' && e.type === 'READS_ENV'), false);

        // #3 assertions
        const oldDoc = g.nodes.find((n) => n.path === 'a/old.md');
        const newDoc = g.nodes.find((n) => n.path === 'b/new.md');
        assert.ok(oldDoc && newDoc);
        assert.equal(oldDoc.isCurrent, false, 'doc:a/old.md must be retired by Supersedes: doc:a/old.md');
        assert.equal(oldDoc.supersededBy, newDoc.id);
        assert.ok(g.edges.some((e) => e.from === newDoc.id && e.to === oldDoc.id && e.type === 'SUPERSEDES'));

        // #4 assertions
        assert.ok(g.edges.some((e) => e.from === 'file:rust/src/bin/arg/mod.rs' && e.to === 'file:rust/src/bin/check.rs' && e.type === 'IMPACTS'));
        assert.ok(g.edges.some((e) => e.from === 'file:rust/src/bin/helper.rs' && e.to === 'file:rust/src/bin/check.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:rust/src/bin/check/arg/mod.rs' && e.to === 'file:rust/src/bin/check.rs'), false);
        assert.ok(g.edges.some((e) => e.from === 'file:rust/tests/common/mod.rs' && e.to === 'file:rust/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:rust/tests/smoke/common/mod.rs' && e.to === 'file:rust/tests/smoke.rs'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('R03 repo-compiler regressions: colliding env Governs ambiguity, unique path-qualified ADR, spaced backtick Supersedes, nested src/tests/*.rs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r03-repo-'));
    try {
        // #1: Colliding env key PORT where only one file got shorthand id `env:PORT`.
        // Root doc `Governs: env:PORT` is ambiguous and must NOT silently pick services/a/.env.example.
        // Path-qualified `Governs: env:services/a/.env.example` still resolves explicitly.
        writeFile(tmp, 'services/a/.env.example', 'PORT=3001\nAPP_A=1\n');
        writeFile(tmp, 'services/b/.env.example', 'OTHER=2\nPORT=3002\n');
        writeFile(tmp, 'docs/ambiguous.md', '# Ambiguous Port Doc\nGoverns: env:PORT\n\nShould not pick arbitrarily.');
        writeFile(tmp, 'docs/explicit.md', '# Explicit Port Doc\nGoverns: env:services/a/.env.example\n\nTargets A explicitly.');

        // #2: Unique ADR keeps shorthand id `adr:ADR-001`, yet path-qualified `Supersedes: adr:pkg/ADR-001.md` resolves cleanly.
        writeFile(tmp, 'pkg/ADR-001.md', '# ADR-001 Unique\n\nOld unique decision.');
        writeFile(tmp, 'pkg/ADR-002.md', '# ADR-002 Replacement\nSupersedes: adr:pkg/ADR-001.md\n\nReplaces unique ADR via path.');

        // #3: Backtick-quoted doc path with spaces in Supersedes must not truncate at whitespace.
        writeFile(tmp, 'policies/old policy.md', '# Old Policy\n\nLegacy policy text.');
        writeFile(tmp, 'policies/new policy.md', '# New Policy\nSupersedes: `doc:policies/old policy.md`\n\nUpdated policy text.');

        // #4: Nested src/tests/*.rs is a normal submodule file, NOT a Cargo integration-test crate root.
        writeFile(tmp, 'crate/src/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'crate/src/tests/smoke/helper.rs', 'pub fn assist() {}\n');
        writeFile(tmp, 'crate/src/tests/helper.rs', 'pub fn wrong() {}\n');
        writeFile(tmp, 'crate/tests/smoke.rs', 'mod common;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'crate/tests/common/mod.rs', 'pub fn setup() {}\n');
        writeFile(tmp, 'crate/tests/smoke/common/mod.rs', 'pub fn wrong() {}\n');

        const res = compileDirectoryToGraph(tmp, { workspaceName: 'r03-repo' });
        assert.equal(res.ok, true);
        const g = res.data;

        // #1 assertions
        const envA = g.nodes.find((n) => n.kind === 'env' && n.path === 'services/a/.env.example');
        const envB = g.nodes.find((n) => n.kind === 'env' && n.path === 'services/b/.env.example');
        const ambDoc = g.nodes.find((n) => n.path === 'docs/ambiguous.md');
        const expDoc = g.nodes.find((n) => n.path === 'docs/explicit.md');
        assert.ok(envA && envB && ambDoc && expDoc);
        assert.equal(envA.id, 'env:PORT', 'precondition: services/a/.env.example kept shorthand id env:PORT');
        assert.equal(g.edges.some((e) => e.from === ambDoc.id && e.type === 'GOVERNS'), false, 'ambiguous root Governs: env:PORT must not emit a GOVERNS edge');
        assert.ok(g.edges.some((e) => e.from === expDoc.id && e.to === envA.id && e.type === 'GOVERNS'), 'explicit path-qualified env: ref must resolve');

        // #2 assertions
        const uniqueAdr = g.nodes.find((n) => n.path === 'pkg/ADR-001.md');
        const replAdr = g.nodes.find((n) => n.path === 'pkg/ADR-002.md');
        assert.ok(uniqueAdr && replAdr);
        assert.equal(uniqueAdr.id, 'adr:ADR-001', 'precondition: unique ADR kept shorthand id');
        assert.equal(uniqueAdr.isCurrent, false, 'unique ADR must be retired by path-qualified Supersedes');
        assert.equal(uniqueAdr.supersededBy, replAdr.id);
        assert.ok(g.edges.some((e) => e.from === replAdr.id && e.to === uniqueAdr.id && e.type === 'SUPERSEDES'));

        // #3 assertions
        const oldPol = g.nodes.find((n) => n.path === 'policies/old policy.md');
        const newPol = g.nodes.find((n) => n.path === 'policies/new policy.md');
        assert.ok(oldPol && newPol);
        assert.equal(oldPol.isCurrent, false, 'spaced backtick-quoted Supersedes doc must be retired');
        assert.equal(oldPol.supersededBy, newPol.id);
        assert.ok(g.edges.some((e) => e.from === newPol.id && e.to === oldPol.id && e.type === 'SUPERSEDES'));

        // #4 assertions
        assert.ok(g.edges.some((e) => e.from === 'file:crate/src/tests/smoke/helper.rs' && e.to === 'file:crate/src/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:crate/src/tests/helper.rs' && e.to === 'file:crate/src/tests/smoke.rs'), false);
        assert.ok(g.edges.some((e) => e.from === 'file:crate/tests/common/mod.rs' && e.to === 'file:crate/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:crate/tests/smoke/common/mod.rs' && e.to === 'file:crate/tests/smoke.rs'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('R04 repo-compiler regressions: Rust crates beneath an ancestor named src resolve integration-test deps', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r04-rust-'));
    try {
        // Case A: Crate under ancestor `src/` without Cargo.toml.
        writeFile(tmp, 'src/rust/crate/tests/smoke.rs', 'mod common;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'src/rust/crate/tests/common/mod.rs', 'pub fn setup() {}\n');
        writeFile(tmp, 'src/rust/crate/tests/smoke/common/mod.rs', 'pub fn wrong() {}\n');

        // Case B: Crate at `src/foo/` WITH `src/foo/Cargo.toml` treats `tests/*.rs` as integration test root.
        writeFile(tmp, 'src/foo/Cargo.toml', '[package]\nname = "foo"\nversion = "0.1.0"\n');
        writeFile(tmp, 'src/foo/tests/smoke.rs', 'mod shared;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'src/foo/tests/shared/mod.rs', 'pub fn setup() {}\n');
        writeFile(tmp, 'src/foo/tests/smoke/shared/mod.rs', 'pub fn wrong() {}\n');

        // Case C: Crate at `app/` with `app/Cargo.toml` keeps `app/src/sub/tests/smoke.rs` as unit submodule.
        writeFile(tmp, 'app/Cargo.toml', '[package]\nname = "app"\nversion = "0.1.0"\n');
        writeFile(tmp, 'app/src/sub/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'app/src/sub/tests/smoke/helper.rs', 'pub fn ok() {}\n');
        writeFile(tmp, 'app/src/sub/tests/helper.rs', 'pub fn wrong() {}\n');

        const res = compileDirectoryToGraph(tmp, { workspaceName: 'r04-rust' });
        assert.equal(res.ok, true);
        const g = res.data;

        assert.ok(g.edges.some((e) => e.from === 'file:src/rust/crate/tests/common/mod.rs' && e.to === 'file:src/rust/crate/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:src/rust/crate/tests/smoke/common/mod.rs' && e.to === 'file:src/rust/crate/tests/smoke.rs'), false);

        assert.ok(g.edges.some((e) => e.from === 'file:src/foo/tests/shared/mod.rs' && e.to === 'file:src/foo/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:src/foo/tests/smoke/shared/mod.rs' && e.to === 'file:src/foo/tests/smoke.rs'), false);

        assert.ok(g.edges.some((e) => e.from === 'file:app/src/sub/tests/smoke/helper.rs' && e.to === 'file:app/src/sub/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:app/src/sub/tests/helper.rs' && e.to === 'file:app/src/sub/tests/smoke.rs'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('R05 repo-compiler regressions: Rust nested unit modules without Cargo.toml disambiguate via ancestry', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r05-rust-'));
    try {
        // Nested unit module under `app/src/sub/tests/` with NO Cargo.toml and NO lib.rs.
        writeFile(tmp, 'app/src/sub/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'app/src/sub/tests/smoke/helper.rs', 'pub fn ok() {}\n');
        writeFile(tmp, 'app/src/sub/tests/helper.rs', 'pub fn wrong() {}\n');

        // Nested unit module under `crate/src/sub/tests/` with NO Cargo.toml.
        writeFile(tmp, 'crate/src/sub/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'crate/src/sub/tests/smoke/helper.rs', 'pub fn ok() {}\n');
        writeFile(tmp, 'crate/src/sub/tests/helper.rs', 'pub fn wrong() {}\n');

        // Multi-segment unit module under root `src/` WITH Rust module ancestry (`src/rust/lib.rs`) and NO Cargo.toml.
        writeFile(tmp, 'src/rust/lib.rs', 'pub mod sub;\n');
        writeFile(tmp, 'src/rust/sub/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'src/rust/sub/tests/smoke/helper.rs', 'pub fn ok() {}\n');
        writeFile(tmp, 'src/rust/sub/tests/helper.rs', 'pub fn wrong() {}\n');

        const res = compileDirectoryToGraph(tmp, { workspaceName: 'r05-rust' });
        assert.equal(res.ok, true);
        const g = res.data;

        assert.ok(g.edges.some((e) => e.from === 'file:app/src/sub/tests/smoke/helper.rs' && e.to === 'file:app/src/sub/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:app/src/sub/tests/helper.rs' && e.to === 'file:app/src/sub/tests/smoke.rs'), false);

        assert.ok(g.edges.some((e) => e.from === 'file:crate/src/sub/tests/smoke/helper.rs' && e.to === 'file:crate/src/sub/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:crate/src/sub/tests/helper.rs' && e.to === 'file:crate/src/sub/tests/smoke.rs'), false);

        assert.ok(g.edges.some((e) => e.from === 'file:src/rust/sub/tests/smoke/helper.rs' && e.to === 'file:src/rust/sub/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:src/rust/sub/tests/helper.rs' && e.to === 'file:src/rust/sub/tests/smoke.rs'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('R06 repo-compiler regression: immediate tests/mod.rs and tests.rs ancestry resolves unit submodules without Cargo.toml', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-r06-rust-'));
    try {
        // Immediate `tests/mod.rs` ancestry under root `src/` without Cargo.toml.
        writeFile(tmp, 'src/rust/sub/tests/mod.rs', 'mod smoke;\nmod helper;\n');
        writeFile(tmp, 'src/rust/sub/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'src/rust/sub/tests/helper.rs', 'pub fn wrong() {}\n');
        writeFile(tmp, 'src/rust/sub/tests/smoke/helper.rs', 'pub fn ok() {}\n');

        // Immediate sibling `tests.rs` ancestry under root `src/` without Cargo.toml.
        writeFile(tmp, 'src/other/pkg/tests.rs', 'mod smoke;\nmod helper;\n');
        writeFile(tmp, 'src/other/pkg/tests/smoke.rs', 'mod helper;\n#[test] fn ok() {}\n');
        writeFile(tmp, 'src/other/pkg/tests/helper.rs', 'pub fn wrong() {}\n');
        writeFile(tmp, 'src/other/pkg/tests/smoke/helper.rs', 'pub fn ok() {}\n');

        const res = compileDirectoryToGraph(tmp, { workspaceName: 'r06-rust' });
        assert.equal(res.ok, true);
        const g = res.data;

        assert.ok(g.edges.some((e) => e.from === 'file:src/rust/sub/tests/smoke/helper.rs' && e.to === 'file:src/rust/sub/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:src/rust/sub/tests/helper.rs' && e.to === 'file:src/rust/sub/tests/smoke.rs'), false);

        assert.ok(g.edges.some((e) => e.from === 'file:src/other/pkg/tests/smoke/helper.rs' && e.to === 'file:src/other/pkg/tests/smoke.rs' && e.type === 'IMPACTS'));
        assert.equal(g.edges.some((e) => e.from === 'file:src/other/pkg/tests/helper.rs' && e.to === 'file:src/other/pkg/tests/smoke.rs'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
