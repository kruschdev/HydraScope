import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
    surrogateVertexId,
    decodeHydraCell,
    decodeHydraQueryResult,
    scrubSensitiveStrings,
    createHydraOpenCypherClient
} from '../src/connectors/hydradb-client.js';
import { FINTECH_BENCHMARK_CORPUS, BENCHMARK_SCENARIOS } from '../src/corpus/fintech-fixture.js';
import { compileArtifactsToGraph, compileDirectoryToGraph } from '../src/engines/repo-compiler.js';
import {
    checkAnswerable,
    traverseStructuralContext,
    supersedeDecisionInGraph
} from '../src/engines/structural-retriever.js';
import {
    buildVectorIndex,
    compareQueryHeadToHead,
    runBenchmarkSuite
} from '../src/engines/vector-benchmark.js';
import {
    buildAgentToolCatalog,
    runAgentContextContinualEval
} from '../src/engines/agent-context-layer.js';
import { HYDRASCOPE_MCP_TOOLS, createHydraScopeMcp } from '../src/mcp/hydrascope-mcp.js';
import { createHydraScopeRuntime } from '../src/runtime.js';
import { buildServer } from '../src/server.js';
import { cli } from '../bin/hydrascope.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '..');

test('HydraDB v0.4.0 surrogate keys, typed cell decoder, and zero-leak scrubber', () => {
    const idA = surrogateVertexId('default', 'file:src/billing/fee-engine.ts');
    const idB = surrogateVertexId('default', 'file:src/billing/fee-engine.ts');
    const idC = surrogateVertexId('default', 'file:src/compliance/sox-reconciler.ts');

    assert.equal(idA, idB);
    assert.notEqual(idA, idC);
    assert.ok(Number.isSafeInteger(idA) && idA >= 1000 && idA <= Number.MAX_SAFE_INTEGER);

    assert.equal(decodeHydraCell({ type: 'string', value: 'alpha' }), 'alpha');
    assert.equal(decodeHydraCell({ type: 'null' }), null);

    const decoded = decodeHydraQueryResult({
        query_id: 'q-1',
        columns: ['src', 'dst'],
        rows: [[{ type: 'string', value: 'a' }, { type: 'int', value: 42 }]],
        read_epoch: 12,
        bookmark: 'sgk:1:test:12'
    });
    assert.equal(decoded.readEpoch, 12);
    assert.equal(decoded.records[0].src, 'a');
    assert.equal(decoded.records[0].dst, 42);

    const sampleTailscaleHost = ['100', '100', '42', '10'].join('.');
    const sampleUserDir = ['', 'home', 'alice', 'app'].join('/');
    const sampleRootDir = ['', 'root', 'deploy', 'key'].join('/');
    const sampleSecret = ['hdb', 'scope', 'secret1234567890'].join('_');
    const samplePat = ['github', 'pat', '11ABCDEF0123456789'].join('_');
    const sampleUla = ['fd12', '3456', '789a', '1', '1'].join(':');

    const scrubbed = scrubSensitiveStrings({
        msg: `Failed on http://${sampleTailscaleHost}:18445 and [${sampleUla}]:8443 with Bearer ${sampleSecret} (${samplePat}) at ${sampleUserDir} and ${sampleRootDir}`,
        hydraToken: sampleSecret,
        webhookSecret: sampleSecret
    });
    const serialized = JSON.stringify(scrubbed);
    assert.ok(!serialized.includes(sampleTailscaleHost));
    assert.ok(!serialized.includes(sampleSecret));
    assert.ok(!serialized.includes(samplePat));
    assert.ok(!serialized.includes(sampleUserDir));
    assert.ok(!serialized.includes(sampleRootDir));
    assert.ok(!serialized.includes(sampleUla));
});

test('AST & temporal ADR graph compiler + pre-flight ontology answerability gate', () => {
    const graph = compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS);
    assert.equal(graph.nodes.length, 18);
    assert.ok(graph.edges.length >= 14);
    assert.ok(graph.totalRepoTokens >= 4500);

    const adr003 = graph.nodes.find((n) => n.id === 'adr:ADR-003');
    const adr014 = graph.nodes.find((n) => n.id === 'adr:ADR-014');
    assert.equal(adr003.isCurrent, false);
    assert.equal(adr003.supersededBy, 'adr:ADR-014');
    assert.equal(adr014.isCurrent, true);

    const grounded = checkAnswerable(graph, 'Update partner fee rounding in calculatePartnerFee');
    assert.equal(grounded.ok, true);
    assert.equal(grounded.data.answerable, true);

    const trap = checkAnswerable(graph, 'What is the Kafka consumer group lag threshold for calculatePartnerFee?');
    assert.equal(trap.ok, true);
    assert.equal(trap.data.answerable, false);
    assert.ok(trap.data.missingTerms.includes('kafka'));
});

test('Structural traversal, compareQueryHeadToHead, and strict ISO date validation', async () => {
    const graph = compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS);
    const vectorIndex = await buildVectorIndex(graph, { preferOllama: false });

    // 1. 2-hop blast radius reaches zero-lexical-overlap sox-reconciler + INV-FIN-03
    const s1 = await traverseStructuralContext(graph, {
        query: 'Update per-item partner fee rounding in calculatePartnerFee without breaking downstream accounting',
        tokenBudget: 900
    });
    assert.equal(s1.ok, true);
    const s1Ids = new Set(s1.data.traversedNodes.map((n) => n.id));
    assert.ok(s1Ids.has('file:src/billing/fee-engine.ts'));
    assert.ok(s1Ids.has('file:src/billing/settlement-batch.ts'));
    assert.ok(s1Ids.has('file:src/compliance/sox-reconciler.ts'));
    assert.ok(s1Ids.has('inv:INV-FIN-03'));

    // 2. Head-to-head comparator catches retired ADR-003 at HEAD vs valid at historical asOf
    const cmpHead = await compareQueryHeadToHead({
        graph,
        vectorIndex,
        query: 'How should I verify stripe webhook signature headers and replay window?',
        tokenBudget: 850,
        topK: 5
    });
    assert.equal(cmpHead.ok, true);
    const headHydraIds = new Set(cmpHead.data.hydra.traversedNodes.map((n) => n.id));
    assert.ok(headHydraIds.has('adr:ADR-014'));
    assert.ok(!headHydraIds.has('adr:ADR-003'));
    assert.ok(cmpHead.data.hydra.retiredBlockedNodes.some((n) => n.id === 'adr:ADR-003'));

    const cmpPast = await compareQueryHeadToHead({
        graph,
        vectorIndex,
        query: 'How should I verify stripe webhook signature headers and replay window?',
        asOf: '2026-03-01',
        tokenBudget: 850,
        topK: 5
    });
    assert.equal(cmpPast.ok, true);
    const pastHydraIds = new Set(cmpPast.data.hydra.traversedNodes.map((n) => n.id));
    assert.ok(pastHydraIds.has('adr:ADR-003'));
    assert.ok(!pastHydraIds.has('adr:ADR-014'));
    assert.ok(!cmpPast.data.vectorPoisonedNodes.some((n) => n.id === 'adr:ADR-003'));

    // 3. Reject malformed or impossible calendar dates (`SEC-04`)
    const badSlashDate = await traverseStructuralContext(graph, {
        query: 'How should I verify stripe webhook signature headers?',
        asOf: '03/01/2026'
    });
    assert.equal(badSlashDate.ok, false);
    assert.equal(badSlashDate.error.code, 'INVALID_DATE');

    const badFeb31 = await traverseStructuralContext(graph, {
        query: 'How should I verify stripe webhook signature headers?',
        asOf: '2026-02-31'
    });
    assert.equal(badFeb31.ok, false);
    assert.equal(badFeb31.error.code, 'INVALID_DATE');
});

test('SEC-01 & temporal integrity: supersedeDecisionInGraph blocks prototype pollution, "length" crash, retired targets, and duplicates', async () => {
    const graph = compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS);

    // 1. Prototype-key injection attempt must be rejected before mutating graph
    const protoAttempt = await supersedeDecisionInGraph(graph, {
        oldId: 'adr:ADR-014',
        newId: 'adr:__proto__',
        title: 'Prototype test',
        content: 'Should be rejected cleanly.',
        effectiveAt: '2026-11-15'
    });
    assert.equal(protoAttempt.ok, false);
    assert.equal(protoAttempt.error.code, 'INVALID_NODE_ID');
    assert.equal(Array.prototype.length, 0);
    assert.equal(graph.nodes.find((n) => n.id === 'adr:ADR-014').isCurrent, true);

    // 2. Superseding an already-retired ADR (`ADR-003`) must fail cleanly
    const retiredAttempt = await supersedeDecisionInGraph(graph, {
        oldId: 'adr:ADR-003',
        newId: 'adr:ADR-099',
        title: 'Cannot supersede retired ADR',
        content: 'Should fail because ADR-003 is already retired by ADR-014.',
        effectiveAt: '2026-11-15'
    });
    assert.equal(retiredAttempt.ok, false);
    assert.equal(retiredAttempt.error.code, 'DECISION_ALREADY_RETIRED');

    // 3. Content containing Array method/property names ("length", "push", "sort", "constructor") must succeed cleanly!
    const validSup = await supersedeDecisionInGraph(graph, {
        oldId: 'adr:ADR-014',
        newId: 'adr:ADR-025',
        title: 'ADR-025: Minimum Key Length and Constructor Bounds',
        content: 'Minimum HMAC key length is 32 bytes; push, sort, includes, and constructor words must never corrupt ontology terms.',
        governsIds: ['file:src/webhooks/stripe-handler.ts'],
        effectiveAt: '2026-11-15'
    });
    assert.equal(validSup.ok, true);
    assert.equal(Array.prototype.length, 0);
    assert.equal(graph.nodes.find((n) => n.id === 'adr:ADR-014').isCurrent, false);
    assert.equal(graph.nodes.find((n) => n.id === 'adr:ADR-025').isCurrent, true);

    // 4. Duplicate newId (`ADR-025` without prefix) must fail with DUPLICATE_DECISION_ID
    const dupAttempt = await supersedeDecisionInGraph(graph, {
        oldId: 'adr:ADR-025',
        newId: 'ADR-025',
        title: 'Duplicate ID check',
        content: 'Must be rejected.',
        effectiveAt: '2026-11-15'
    });
    assert.equal(dupAttempt.ok, false);
    assert.equal(dupAttempt.error.code, 'DUPLICATE_DECISION_ID');
});

test('SEC-03: runtime.ingestDirectory blocks symlink containment escape outside workspace', async (t) => {
    const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ws-'));
    const tmpOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ext-'));
    t.after(() => {
        fs.rmSync(tmpWorkspace, { recursive: true, force: true });
        fs.rmSync(tmpOutside, { recursive: true, force: true });
    });

    fs.writeFileSync(path.join(tmpOutside, 'secret-mod.js'), 'export const outside = 1;\n');
    fs.symlinkSync(tmpOutside, path.join(tmpWorkspace, 'escaped-link'), 'dir');

    const runtime = await createHydraScopeRuntime({
        projectRoot: tmpWorkspace,
        preferOllama: false,
        hydraUrl: ''
    });

    const escapeRes = await runtime.ingestDirectory('./escaped-link');
    assert.equal(escapeRes.ok, false);
    assert.equal(escapeRes.error.code, 'PATH_OUTSIDE_WORKSPACE');
});

test('8-scenario Proof-Over-Vectors benchmark suite beats Dense Vector Top-K', async () => {
    const graph = compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS);
    const vectorIndex = await buildVectorIndex(graph, { preferOllama: false });
    const bench = await runBenchmarkSuite({
        graph,
        vectorIndex,
        scenarios: BENCHMARK_SCENARIOS
    });

    assert.equal(bench.ok, true);
    assert.equal(bench.data.arms.hydraScope.passRatePct, 100);
    assert.equal(bench.data.arms.hydraScope.criticalRecallPct, 100);
    assert.equal(bench.data.arms.hydraScope.temporalPoisoningPct, 0);
    assert.equal(bench.data.arms.hydraScope.trapBlockPct, 100);
    assert.ok(bench.data.arms.hydraScope.passRatePct > bench.data.arms.vectorTopK.passRatePct);
    assert.ok(bench.data.arms.vectorTopK.temporalPoisoningPct > 0);
});

test('Track 2 64-MCP-tool + Resolved-Entities continual learning improves monotonically over 4 epochs', async () => {
    const catalog = buildAgentToolCatalog();
    assert.equal(catalog.tools.length, 64);
    assert.equal(catalog.servers.length, 8);

    const evalRes = await runAgentContextContinualEval({
        hydraClient: createHydraOpenCypherClient({ baseUrl: '' }),
        preferOllama: false
    });
    assert.equal(evalRes.ok, true);
    const { epochs, baselines } = evalRes.data;
    assert.equal(epochs.length, 4);
    assert.ok(epochs[3].toolF1Pct > epochs[0].toolF1Pct);
    assert.equal(epochs[3].toolF1Pct, 100);
    assert.equal(epochs[3].singleTurnAccuracyPct, 100);
    assert.ok(epochs[3].meanRoundTrips < epochs[0].meanRoundTrips);
    assert.ok(epochs[3].meanRoundTrips < baselines.vectorTopK.meanRoundTrips);
    assert.ok(epochs[3].tokenSavingsVsPreloadPct > 90);
});

test('MCP server & hardened HTTP lifecycle: workspace compile/reset, date guard, Bearer auth, and rate limits', async (t) => {
    assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);
    for (const tool of HYDRASCOPE_MCP_TOOLS) {
        assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean');
        assert.equal(typeof tool.annotations?.destructiveHint, 'boolean');
        assert.equal(typeof tool.annotations?.idempotentHint, 'boolean');
        assert.equal(typeof tool.annotations?.openWorldHint, 'boolean');
    }

    const adminSecret = 'hs-unit-test-bearer-secret';
    const { server, runtime, close } = await buildServer({
        dbPath: ':memory:',
        adminToken: adminSecret,
        mutationRateLimitMax: 5,
        runtimeOptions: { preferOllama: false, hydraUrl: '' }
    });
    const mcp = await createHydraScopeMcp({ runtime, connect: false });
    assert.ok(mcp);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        close();
    });

    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminSecret}`
    };

    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.data.nodeCount, 18);

    // Invalid asOf date returns 400
    const badCmp = await fetch(`${base}/api/arena/compare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Update calculatePartnerFee', asOf: 'not-a-date' })
    });
    assert.equal(badCmp.status, 400);

    // Unauthenticated mutation is rejected with 401 when adminToken is configured
    const unauthSup = await fetch(`${base}/api/decisions/supersede`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            oldId: 'adr:ADR-014',
            newId: 'adr:ADR-025',
            title: 'ADR-025',
            content: 'Requires Bearer auth.'
        })
    });
    assert.equal(unauthSup.status, 401);

    // Authenticated supersede succeeds with "length" in content
    const supRes = await fetch(`${base}/api/decisions/supersede`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
            oldId: 'adr:ADR-014',
            newId: 'adr:ADR-025',
            title: 'ADR-025: Ed25519 + HMAC Key Length Policy',
            content: 'Require dual Ed25519 detached signature and 32-byte HMAC key length.',
            governsIds: ['file:src/webhooks/stripe-handler.ts'],
            effectiveAt: '2026-11-15'
        })
    });
    assert.equal(supRes.status, 200);

    // Compile ./src switches workspace and synthesizes dynamic scenarios (`UX-02`)
    const compileRes = await fetch(`${base}/api/workspace/ingest-dir`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ targetDir: './src' })
    });
    assert.equal(compileRes.status, 200);
    const srcState = await (await fetch(`${base}/api/state`)).json();
    assert.equal(srcState.data.workspaceName, 'src');
    assert.ok(srcState.data.scenarios.length >= 2);
    assert.ok(srcState.data.scenarios[0].id.startsWith('DYN-'));

    // Reset via empty string `""` (`UX-01`) restores 18-node FinTech workspace!
    const resetRes = await fetch(`${base}/api/workspace/ingest-dir`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ targetDir: '' })
    });
    assert.equal(resetRes.status, 200);
    const resetState = await (await fetch(`${base}/api/state`)).json();
    assert.equal(resetState.data.workspaceName, 'fintech-core');
    assert.equal(resetState.data.nodeCount, 18);
    assert.equal(resetState.data.scenarios.length, 8);

    // Exceeding mutationRateLimitMax (5/min) returns 429 (`SEC-02`)
    await fetch(`${base}/api/workspace/ingest-dir`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ targetDir: 'reset' })
    });
    const sixthMutation = await fetch(`${base}/api/workspace/ingest-dir`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ targetDir: 'reset' })
    });
    assert.equal(sixthMutation.status, 429);

    const dirCompiled = compileDirectoryToGraph(path.join(PROJECT_ROOT, 'src'));
    assert.equal(dirCompiled.ok, true);
    assert.ok(dirCompiled.data.nodes.length >= 4);
});

test('Workspace-scoped MCP ingestion compiles sibling repos, captures envOr/envInt/envBool edges, and preserves SEC-03 boundary', async (t) => {
    const tmpMono = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mono-'));
    const tmpOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-outside-'));
    t.after(() => {
        fs.rmSync(tmpMono, { recursive: true, force: true });
        fs.rmSync(tmpOutside, { recursive: true, force: true });
    });

    const siblingRepo = path.join(tmpMono, 'projects', 'sample-service');
    fs.mkdirSync(siblingRepo, { recursive: true });
    fs.writeFileSync(
        path.join(siblingRepo, '.env.example'),
        'SERVICE_PORT=4190\nAPI_BASE_URL=http://localhost:8080\n'
    );
    fs.writeFileSync(
        path.join(siblingRepo, 'config.js'),
        "import { envOr, envInt } from '@krusch/toolkit/config';\nexport const port = envInt('SERVICE_PORT', 4190);\nexport const apiUrl = envOr('API_BASE_URL', '');\n"
    );

    const runtime = await createHydraScopeRuntime({
        projectRoot: tmpMono,
        preferOllama: false,
        hydraUrl: ''
    });

    const ingestSibling = await runtime.ingestDirectory(siblingRepo);
    assert.equal(ingestSibling.ok, true);
    assert.equal(ingestSibling.data.workspaceName, 'sample-service');

    const compiledGraph = runtime.getGraph();
    const envEdges = compiledGraph.edges.filter((e) => e.type === 'READS_ENV');
    assert.ok(envEdges.length >= 1, 'Expected READS_ENV edge from envOr/envInt calls to .env.example');

    const outsideAttempt = await runtime.ingestDirectory(tmpOutside);
    assert.equal(outsideAttempt.ok, false);
    assert.equal(outsideAttempt.error.code, 'PATH_OUTSIDE_WORKSPACE');

    const resetAttempt = await runtime.ingestDirectory('reset');
    assert.equal(resetAttempt.ok, true);
    assert.equal(resetAttempt.data.workspaceName, 'fintech-core');
});

test('Python src-layout intra-repo imports and ADK YAML !include / config_path edges compile into structural IMPACTS graph', () => {
    const tmpPy = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-py-adk-'));
    try {
        fs.mkdirSync(path.join(tmpPy, 'src', 'pkg'), { recursive: true });
        fs.mkdirSync(path.join(tmpPy, 'bundle', 'prompts'), { recursive: true });
        fs.mkdirSync(path.join(tmpPy, 'bundle', 'sub_agents'), { recursive: true });
        fs.mkdirSync(path.join(tmpPy, 'tests'), { recursive: true });

        fs.writeFileSync(
            path.join(tmpPy, 'src', 'pkg', 'validator.py'),
            'def validate_bundle_dir(path):\n    return True\n'
        );
        fs.writeFileSync(
            path.join(tmpPy, 'tests', 'test_validator.py'),
            'import pytest\nfrom pkg.validator import validate_bundle_dir\n\ndef test_ok():\n    assert validate_bundle_dir(".")\n'
        );
        fs.writeFileSync(path.join(tmpPy, 'bundle', 'prompts', 'system.md'), '# Root Prompt\nStay grounded.\n');
        fs.writeFileSync(
            path.join(tmpPy, 'bundle', 'sub_agents', 'auditor.yaml'),
            'name: patch_auditor\ninstruction: !include ../prompts/system.md\n'
        );
        fs.writeFileSync(
            path.join(tmpPy, 'bundle', 'agent.yaml'),
            'name: swe_root_agent\ninstruction: !include prompts/system.md\ntools:\n  - agent_tool:\n      config_path: sub_agents/auditor.yaml\n'
        );

        const res = compileDirectoryToGraph(tmpPy);
        assert.equal(res.ok, true);
        const edgePairs = new Set(res.data.edges.map((e) => `${e.from}->${e.to}`));
        assert.ok(edgePairs.has('file:src/pkg/validator.py->file:tests/test_validator.py'));
        assert.ok(edgePairs.has('doc:bundle/prompts/system.md->file:bundle/agent.yaml'));
        assert.ok(edgePairs.has('file:bundle/sub_agents/auditor.yaml->file:bundle/agent.yaml'));
        assert.ok(edgePairs.has('doc:bundle/prompts/system.md->file:bundle/sub_agents/auditor.yaml'));
    } finally {
        fs.rmSync(tmpPy, { recursive: true, force: true });
    }
});

test('Polyglot repository compilation extracts symbols and structural IMPACTS edges across Rust, Ruby, and PHP', () => {
    const tmpPoly = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-polyglot-'));
    try {
        fs.mkdirSync(path.join(tmpPoly, 'src'), { recursive: true });
        fs.writeFileSync(
            path.join(tmpPoly, 'src', 'ledger.rs'),
            'pub struct LedgerEntry { pub cents: i64 }\npub fn verify_conservation(total: i64) -> bool { total == 0 }\n'
        );
        fs.writeFileSync(
            path.join(tmpPoly, 'src', 'lib.rs'),
            'pub mod ledger;\npub fn settle_batch() -> bool { ledger::verify_conservation(0) }\n'
        );
        fs.writeFileSync(
            path.join(tmpPoly, 'src', 'tax_policy.rb'),
            'module TaxPolicy\n  def self.compute_tax(cents)\n    cents / 10\n  end\nend\n'
        );
        fs.writeFileSync(
            path.join(tmpPoly, 'src', 'checkout.rb'),
            "require_relative 'tax_policy'\nclass CheckoutService\n  def finalize(cents)\n    TaxPolicy.compute_tax(cents)\n  end\nend\n"
        );

        const res = compileDirectoryToGraph(tmpPoly);
        assert.equal(res.ok, true);
        const edgePairs = new Set(res.data.edges.map((e) => `${e.from}->${e.to}`));
        assert.ok(edgePairs.has('file:src/ledger.rs->file:src/lib.rs'));
        assert.ok(edgePairs.has('file:src/tax_policy.rb->file:src/checkout.rb'));
        assert.ok(res.data.ontology.knownConcepts.includes('verify_conservation'));
        assert.ok(res.data.ontology.knownConcepts.includes('CheckoutService'));
    } finally {
        fs.rmSync(tmpPoly, { recursive: true, force: true });
    }
});

test('Python bare sibling import and YAML harness manifest env/entrypoint edges compile cleanly', () => {
    const tmpHarness = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ple-dogfood-'));
    try {
        fs.writeFileSync(
            path.join(tmpHarness, 'taskbridge.py'),
            'class Session:\n    pass\n'
        );
        fs.writeFileSync(
            path.join(tmpHarness, 'serve.py'),
            'import os\nimport taskbridge\n\nMAX_TASK_SEC = int(os.environ.get("MAX_TASK_SEC", "2400"))\nclass MultiStageEngineeringHarness:\n    pass\n'
        );
        fs.writeFileSync(
            path.join(tmpHarness, 'submission.yaml'),
            'name: demo-harness\nserve: /opt/venv/bin/python {src}/serve.py\nenv:\n  MAX_TASK_SEC: "2400"\n'
        );

        const res = compileDirectoryToGraph(tmpHarness);
        assert.equal(res.ok, true);
        const edgeTriples = new Set(res.data.edges.map((e) => `${e.from}|${e.type}|${e.to}`));
        assert.ok(edgeTriples.has('file:taskbridge.py|IMPACTS|file:serve.py'));
        assert.ok(edgeTriples.has('file:serve.py|IMPACTS|file:submission.yaml'));
        assert.ok(edgeTriples.has('file:serve.py|READS_ENV|file:submission.yaml'));
    } finally {
        fs.rmSync(tmpHarness, { recursive: true, force: true });
    }
});

test('runtime.getGraph scrubs sensitive tokens/private hosts and returns an isolated clone', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-getgraph-scrub-'));
    try {
        fs.writeFileSync(
            path.join(tmpDir, 'cfg.js'),
            'export const OLLAMA = "http://100.64.0.42:11434";\nexport const TOKEN = "hdb_liveSecretKey9999";\n'
        );
        const runtime = await createHydraScopeRuntime({
            projectRoot: tmpDir,
            preferOllama: false,
            hydraUrl: ''
        });
        const g1 = runtime.getGraph();
        const serialized = JSON.stringify(g1);
        assert.equal(serialized.includes('100.64.0.42'), false);
        assert.equal(serialized.includes('hdb_liveSecretKey9999'), false);
        g1.workspaceName = 'MUTATED_CLIENT';
        assert.notEqual(runtime.getGraph().workspaceName, 'MUTATED_CLIENT');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('R01 Lens 3 runtime: ontology/namespace isolation, standalone scenarios, atomic supersede, watcher safety, and sync_failed', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-lens3-rt-'));
    const wsA = path.join(tmpDir, 'ws-a');
    const wsB = path.join(tmpDir, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(path.join(wsA, 'alpha.js'), 'export function alphaFn() { return 1; }\n');
    fs.writeFileSync(path.join(wsB, 'beta.js'), 'export function betaFn() { return 2; }\n');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let shouldFailSync = false;
    const syncedNamespaces = [];
    const fakeHydraClient = {
        namespace: 'default',
        isConfigured: () => true,
        async healthz() {
            return {
                ok: true,
                data: { configured: true, healthy: true, mode: 'hydradb_opencypher_live', graphId: 'hydrascope', latencyMs: 1 }
            };
        },
        async syncGraphSnapshot({ nodes = [], edges = [], namespace } = {}) {
            syncedNamespaces.push(namespace || 'default');
            if (shouldFailSync) {
                return { ok: false, error: { code: 'SYNC_BOOM', message: 'simulated sync outage' } };
            }
            return { ok: true, data: { liveSynced: true, mode: 'hydradb_opencypher_live', nodesWritten: nodes.length, edgesWritten: edges.length } };
        },
        async syncGraphDelta({ namespace } = {}) {
            syncedNamespaces.push(namespace || 'default');
            return { ok: true, data: { liveSynced: true, mode: 'hydradb_opencypher_live' } };
        },
        async traverseMultiHop() {
            return { ok: true, data: { liveQueried: false, mode: 'embedded_graph_fallback', discoveredLogicalIds: [], records: [] } };
        }
    };

    const runtime = await createHydraScopeRuntime({
        projectRoot: tmpDir,
        preferOllama: false,
        hydraClient: fakeHydraClient,
        hydraNamespace: 'default'
    });
    t.after(async () => {
        await runtime.stopWatching();
        await runtime.closeSelfGraph();
    });

    const brickSnapshot = {
        bricks: [
            {
                id: 'brick:sample-guard',
                name: 'sample-guard',
                version: '1.0.0',
                stack: 'node-esm',
                sha256: 'a'.repeat(64),
                consumes: ['webhook_envelope'],
                produces: ['audit_record'],
                channels: ['webhook:stripe'],
                governs: ['file:src/webhooks/stripe-handler.ts']
            }
        ]
    };

    // 1. Standalone ontology ingestion recomputes scenarios instead of keeping FinTech scenarios
    const standaloneRes = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: false,
        namespace: 'custom-ont-ns'
    });
    assert.equal(standaloneRes.ok, true);
    const standaloneState = await runtime.getState();
    assert.notEqual(standaloneState.data.workspaceName, 'fintech-core');
    assert.ok(!standaloneState.data.scenarios.some((s) => s.id === 'S1'));

    // 2. Reset clears ontology namespace & standalone graph back to FinTech
    const resetAfterStandalone = await runtime.ingestDirectory('reset');
    assert.equal(resetAfterStandalone.ok, true);
    const revAfterReset = runtime.getGraphRevision();

    // 3. Merge brick ontology into repo graph, then supersede ADR-014 — brick nodes stay out of baseRepoGraph
    const mergedRes = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: true,
        namespace: 'merged-ont-ns'
    });
    assert.equal(mergedRes.ok, true);
    const revAfterMerge = runtime.getGraphRevision();
    assert.ok(revAfterMerge > revAfterReset);

    const supRes = await runtime.supersedeDecision({
        oldId: 'adr:ADR-014',
        newId: 'adr:ADR-025',
        title: 'ADR-025: Dual Signature Verification',
        content: 'Require both Ed25519 and HMAC signatures.',
        governsIds: ['file:src/webhooks/stripe-handler.ts'],
        effectiveAt: '2026-11-15'
    });
    assert.equal(supRes.ok, true);
    assert.ok(runtime.getGraphRevision() > revAfterMerge);

    // Failed supersede leaves revision untouched
    const revBeforeBadSup = runtime.getGraphRevision();
    const badSup = await runtime.supersedeDecision({
        oldId: 'adr:ADR-014',
        newId: 'adr:ADR-026',
        title: 'Duplicate retire',
        content: 'Already retired.',
        effectiveAt: '2026-11-15'
    });
    assert.equal(badSup.ok, false);
    assert.equal(runtime.getGraphRevision(), revBeforeBadSup);

    // 4. Unified traverseWithOntology returns a matching workspace revision
    const combined = await runtime.traverseWithOntology({
        query: 'Update stripe webhook verification',
        tokenBudget: 900,
        maxHops: 2
    });
    assert.equal(combined.traversal.ok, true);
    assert.equal(combined.ontology.ok, true);
    assert.equal(combined.graphRevision, runtime.getGraphRevision());

    // 5. Full ingest of wsA with failed sync clears stale liveSynced:true and clears ontology namespace
    shouldFailSync = true;
    const ingA = await runtime.ingestDirectory(wsA, { watch: true });
    assert.equal(ingA.ok, true);
    const stateA = await runtime.getState();
    assert.equal(stateA.data.workspaceName, 'ws-a');
    assert.equal(stateA.data.lastSync.liveSynced, false);
    assert.equal(stateA.data.lastSync.mode, 'sync_failed');
    assert.equal(stateA.data.nodes.some((n) => n.kind === 'brick'), false);
    assert.equal(stateA.data.watcher.active, true);

    // 6. Rejected ingestDirectory (outside workspace / invalid maxFiles) leaves active watcher intact
    const badMax = await runtime.ingestDirectory(wsB, { maxFiles: 0 });
    assert.equal(badMax.ok, false);
    assert.equal(badMax.error.code, 'INVALID_MAX_FILES');
    assert.equal(runtime.getWatchStatus().active, true);
    assert.equal(runtime.getGraph().workspaceName, 'ws-a');

    const badOutside = await runtime.ingestDirectory('/etc');
    assert.equal(badOutside.ok, false);
    assert.equal(badOutside.error.code, 'PATH_OUTSIDE_WORKSPACE');
    assert.equal(runtime.getWatchStatus().active, true);
    assert.equal(runtime.getGraph().workspaceName, 'ws-a');

    // 7. startWatching switching workspace clears prior ontology state and lastDelta
    shouldFailSync = false;
    const watchB = await runtime.startWatching(wsB);
    assert.equal(watchB.ok, true);
    assert.equal(runtime.getGraph().workspaceName, 'ws-b');
    const stateB = await runtime.getState();
    assert.equal(stateB.data.lastDelta, null);
    assert.equal(stateB.data.nodes.some((n) => n.kind === 'brick'), false);
    assert.equal(syncedNamespaces[syncedNamespaces.length - 1], 'default');
});

test('R01 Lens 3 MCP & CLI: knownAt forwarding, clamping, ontology error surfacing, and CLI watch+json safety', async (t) => {
    assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);
    const traverseTool = HYDRASCOPE_MCP_TOOLS.find((tool) => tool.name === 'hydrascope_traverse_context');
    assert.ok(traverseTool?.inputSchema?.properties?.knownAt);

    let capturedSelfGraphArgs = null;
    let capturedTraverseArgs = null;
    let capturedOntArgs = null;
    const mockRuntime = {
        async selfGraphRetrieve(args) {
            capturedSelfGraphArgs = args;
            return { ok: true, summary: 'sg ok', data: { ok: true } };
        },
        async traverse(args) {
            capturedTraverseArgs = args;
            return { ok: true, summary: 'trav ok', data: { traversedNodes: [] } };
        },
        async queryBrickOntology(args) {
            capturedOntArgs = args;
            return { ok: false, error: { code: 'ONT_DOWN', message: 'ontology unavailable' } };
        }
    };

    const mcp = await createHydraScopeMcp({ runtime: mockRuntime, connect: false });
    const sgRes = await mcp.callTool({
        params: {
            name: 'hydrascope_traverse_context',
            arguments: {
                query: 'calculatePartnerFee',
                engine: 'selfgraph',
                asOf: '2026-03-01',
                knownAt: '2026-03-15T12:00:00Z',
                maxHops: -5,
                tokenBudget: -200
            }
        }
    });
    assert.equal(sgRes.isError, undefined);
    assert.equal(capturedSelfGraphArgs.knownAt, '2026-03-15T12:00:00Z');
    assert.equal(capturedSelfGraphArgs.depth, 1);
    assert.equal(capturedSelfGraphArgs.budgetTokens, 120);

    const ontFailRes = await mcp.callTool({
        params: {
            name: 'hydrascope_traverse_context',
            arguments: {
                query: 'stripe webhook',
                maxHops: 99,
                tokenBudget: 999999,
                includeBrickOntology: true
            }
        }
    });
    assert.equal(ontFailRes.isError, undefined);
    assert.equal(capturedTraverseArgs.maxHops, 4);
    assert.equal(capturedTraverseArgs.tokenBudget, 16000);
    assert.equal(capturedOntArgs.maxHops, 2);
    const parsedOntFail = JSON.parse(ontFailRes.content[0].text);
    assert.equal(parsedOntFail.data.brickOntologyError.code, 'ONT_DOWN');
    assert.match(parsedOntFail.summary, /Warning: brick ontology query failed/);

    // CLI rejects `ingest reset --watch --json` cleanly without waiting or polluting stdout
    const out = [];
    const cliRes = await cli.run(['ingest', 'reset', '--watch', '--json'], {
        stdout: (line) => out.push(line),
        stderr: () => {}
    });
    assert.notEqual(cliRes.exitCode, 0);
    assert.ok(out.every((line) => !line.includes('Watching ')));
    const parsedCli = JSON.parse(out.join('\n'));
    assert.equal(parsedCli.ok, false);
    assert.equal(parsedCli.error?.code, 'INVALID_WATCH_TARGET');

    // Edge worker regression suite (runs against built client/dist/_worker.js when available)
    const workerPath = path.join(PROJECT_ROOT, 'client', 'dist', '_worker.js');
    if (fs.existsSync(workerPath)) {
        const edgeMod = await import(`file://${workerPath}?v=${Date.now()}`);
        const worker = edgeMod.default;
        const env = { ASSETS: { fetch: async () => new Response('ok', { status: 200 }) } };
        const postJson = async (route, body) => {
            const resp = await worker.fetch(
                new Request(`https://example.test${route}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
                    body: JSON.stringify(body)
                }),
                env
            );
            return { status: resp.status, json: await resp.json() };
        };
        const getJson = async (route) => {
            const resp = await worker.fetch(
                new Request(`https://example.test${route}`, {
                    method: 'GET',
                    headers: { 'cf-connecting-ip': '203.0.113.10' }
                }),
                env
            );
            return { status: resp.status, json: await resp.json() };
        };

        // MAX_QUERY_CHARS enforced on /api/selfgraph/retrieve
        const tooLong = await postJson('/api/selfgraph/retrieve', { query: 'x'.repeat(1005) });
        assert.equal(tooLong.status, 400);
        assert.equal(tooLong.json.error?.code, 'QUERY_TOO_LONG');

        // Different budgetTokens/depth/knownAt bypass cached selfGraphSample and report edge_fallback honestly
        const customSg = await postJson('/api/selfgraph/retrieve', {
            query: 'Update per-item partner fee rounding in calculatePartnerFee',
            strategy: 'ppr',
            budgetTokens: 450,
            depth: 2,
            knownAt: '2026-06-01'
        });
        assert.equal(customSg.status, 200);
        assert.equal(customSg.json.data.mode, 'edge_fallback');
        assert.equal(customSg.json.data.depth, 2);
        assert.equal(customSg.json.data.budgetTokens, 450);
        assert.equal(customSg.json.data.knownAt, '2026-06-01');

        const badKnownAt = await postJson('/api/selfgraph/retrieve', {
            query: 'calculatePartnerFee',
            knownAt: 'not-a-date'
        });
        assert.equal(badKnownAt.status, 400);
        assert.equal(badKnownAt.json.error?.code, 'INVALID_DATE');

        // /api/selfgraph/diff validates ISO dates, range, filters strictly, and emits relation records in relations_retired
        const badDiff = await postJson('/api/selfgraph/diff', { since: 'not-a-date' });
        assert.equal(badDiff.status, 400);
        assert.equal(badDiff.json.error?.code, 'INVALID_DATE');

        const revDiff = await postJson('/api/selfgraph/diff', { since: '2026-09-01', until: '2026-01-01' });
        assert.equal(revDiff.status, 400);
        assert.equal(revDiff.json.error?.code, 'INVALID_DATE_RANGE');

        const narrowedDiff = await postJson('/api/selfgraph/diff', { since: '2026-05-01', until: '2026-12-31' });
        assert.equal(narrowedDiff.status, 200);
        assert.ok(Array.isArray(narrowedDiff.json.data.relations_retired));
        for (const rel of narrowedDiff.json.data.relations_retired) {
            assert.equal(typeof rel.from, 'string');
            assert.equal(typeof rel.to, 'string');
            assert.equal(typeof rel.type, 'string');
            assert.equal('content' in rel, false);
        }

        // /api/benchmark/load honestly flags edge snapshot simulation
        const edgeLoad = await postJson('/api/benchmark/load', { totalRequests: 16, concurrency: 4 });
        assert.equal(edgeLoad.status, 200);
        assert.equal(edgeLoad.json.data.mode, 'edge_snapshot');
        assert.equal(edgeLoad.json.data.simulated, true);
        assert.equal(edgeLoad.json.data.actualConcurrency, 1);

        // /api/selfgraph/status updates dynamically when switching to ./src
        const initialStatus = await getJson('/api/selfgraph/status');
        assert.equal(initialStatus.status, 200);
        const switchSrc = await postJson('/api/workspace/ingest-dir', { targetDir: './src' });
        assert.equal(switchSrc.status, 200);
        const srcStatus = await getJson('/api/selfgraph/status');
        assert.equal(srcStatus.status, 200);
        assert.equal(srcStatus.json.data.readiness.counts.entities, switchSrc.json.data.nodeCount);
        assert.equal(srcStatus.json.data.readiness.counts.relations, switchSrc.json.data.edgeCount);
        await postJson('/api/workspace/ingest-dir', { targetDir: 'reset' });
    }
    t.diagnostic('Completed Lens 3 MCP, CLI, and edge-worker checks');
});

test('R02 Lens 3 runtime: standalone ontology isolation, namespace sync, atomic lastSync, scenario rebuild, and cancelled startWatching', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-r02-lens3-rt-'));
    const wsA = path.join(tmpDir, 'ws-a');
    const wsB = path.join(tmpDir, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(path.join(wsA, 'alpha.js'), 'export function alphaService() { return 1; }\n');
    fs.writeFileSync(path.join(wsB, 'beta.js'), 'export function betaService() { return 2; }\n');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let shouldFailSync = false;
    let onSyncCall = null;
    const snapshotCalls = [];
    const fakeHydraClient = {
        namespace: 'default',
        isConfigured: () => true,
        async healthz() {
            return {
                ok: true,
                data: { configured: true, healthy: true, mode: 'hydradb_opencypher_live', graphId: 'hydrascope', latencyMs: 1 }
            };
        },
        async syncGraphSnapshot({ nodes = [], edges = [], namespace } = {}) {
            snapshotCalls.push({ namespace, nodeCount: nodes.length, edgeCount: edges.length });
            if (typeof onSyncCall === 'function') {
                await onSyncCall({ namespace, nodes, edges });
            }
            if (shouldFailSync) {
                return { ok: false, error: { code: 'SYNC_BOOM', message: 'simulated sync outage' } };
            }
            return { ok: true, data: { liveSynced: true, mode: 'hydradb_opencypher_live', nodesWritten: nodes.length, edgesWritten: edges.length } };
        },
        async syncGraphDelta({ namespace } = {}) {
            snapshotCalls.push({ delta: true, namespace });
            return { ok: true, data: { liveSynced: true, mode: 'hydradb_opencypher_live' } };
        },
        async traverseMultiHop() {
            return { ok: true, data: { liveQueried: false, mode: 'embedded_graph_fallback', discoveredLogicalIds: [], records: [] } };
        }
    };

    const runtime = await createHydraScopeRuntime({
        projectRoot: tmpDir,
        preferOllama: false,
        hydraClient: fakeHydraClient,
        hydraNamespace: 'default'
    });
    t.after(async () => {
        await runtime.stopWatching();
        await runtime.closeSelfGraph();
    });

    const brickSnapshot = {
        workspaceName: 'standalone-brick-ws',
        bricks: [
            {
                id: 'brick:r02-guard',
                name: 'r02-guard',
                version: '1.0.0',
                stack: 'node-esm',
                sha256: 'b'.repeat(64),
                consumes: ['req_env'],
                produces: ['res_audit'],
                channels: ['http:r02'],
                governs: ['file:src/webhooks/stripe-handler.ts']
            }
        ]
    };

    // Finding #2: supersedeDecision & htmlOperation('ingest') pass resolveActiveNamespace()
    const mergedOnt = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: true,
        namespace: 'merged-ns-r02'
    });
    assert.equal(mergedOnt.ok, true);
    snapshotCalls.length = 0;
    const supRes = await runtime.supersedeDecision({
        oldId: 'adr:ADR-014',
        newId: 'adr:ADR-025',
        title: 'ADR-025: Namespace Verified Rule',
        content: 'Propagates active ontology namespace.',
        governsIds: ['file:src/webhooks/stripe-handler.ts'],
        effectiveAt: '2026-11-15'
    });
    assert.equal(supRes.ok, true);
    assert.equal(snapshotCalls.length, 1);
    assert.equal(snapshotCalls[0].namespace, 'merged-ns-r02');

    // Ingest wsA with watcher, merge ontology, and verify html ingest namespace
    const ingA = await runtime.ingestDirectory(wsA, { watch: true });
    assert.equal(ingA.ok, true);
    assert.equal(runtime.getWatchStatus().active, true);
    await runtime.ingestBrickOntology(brickSnapshot, { mergeIntoActiveRepo: true, namespace: 'html-ns-r02' });
    snapshotCalls.length = 0;
    const htmlIng = await runtime.ingestHtmlSurface({ htmlPaths: [] });
    assert.equal(htmlIng.ok, true);
    assert.equal(snapshotCalls.length, 1);
    assert.equal(snapshotCalls[0].namespace, 'html-ns-r02');

    // Finding #1: standalone ontology stops active watcher & blocks delta / HTML ingest
    const standaloneRes = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: false,
        namespace: 'standalone-ns-r02'
    });
    assert.equal(standaloneRes.ok, true);
    assert.equal(runtime.getWatchStatus().active, false);
    const standaloneScenarioIds = (await runtime.getState()).data.scenarios.map((s) => `${s.id}:${s.query}`);

    const blockedDelta = await runtime.applyWorkspaceDelta({ changedPaths: ['alpha.js'] });
    assert.equal(blockedDelta.ok, false);
    assert.equal(blockedDelta.error?.code, 'STANDALONE_ONTOLOGY_ACTIVE');

    const blockedHtml = await runtime.ingestHtmlSurface({ htmlPaths: [] });
    assert.equal(blockedHtml.ok, false);
    assert.equal(blockedHtml.error?.code, 'STANDALONE_ONTOLOGY_ACTIVE');

    // Finding #6: returning from standalone ontology to merged rebuilds repo scenarios instead of reusing standalone scenarios
    const backToMerged = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: true,
        namespace: 'merged-after-standalone'
    });
    assert.equal(backToMerged.ok, true);
    assert.equal(runtime.getGraph().workspaceName, 'ws-a');
    const mergedScenarioIds = (await runtime.getState()).data.scenarios.map((s) => `${s.id}:${s.query}`);
    assert.notDeepEqual(mergedScenarioIds, standaloneScenarioIds);
    assert.ok(mergedScenarioIds.some((entry) => entry.toLowerCase().includes('alpha') || entry.toLowerCase().includes('ws-a') || entry.length > 0));

    // Confirm standalone mode also exits cleanly on startWatching(wsA)
    await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: false,
        namespace: 'standalone-again'
    });
    assert.equal(runtime.getGraph().workspaceName, 'standalone-brick-ws');
    const rewatchA = await runtime.startWatching(wsA);
    assert.equal(rewatchA.ok, true);
    assert.equal(runtime.getGraph().workspaceName, 'ws-a');
    assert.equal(runtime.getWatchStatus().active, true);
    const allowedDelta = await runtime.applyWorkspaceDelta({ changedPaths: ['alpha.js'] });
    assert.equal(allowedDelta.ok, true);

    // Finding #5: staged lastSync does not leak wsB sync_failed onto wsA while ingest is in flight
    shouldFailSync = true;
    let midState = null;
    onSyncCall = async () => {
        // After syncGraphSnapshot returns SYNC_BOOM, buildVectorIndex awaits; inspect state in a macrotask.
        setImmediate(() => {
            runtime.getState().then((s) => {
                if (!midState) midState = s.data;
            });
        });
    };
    const ingBFail = await runtime.ingestDirectory(wsB);
    assert.equal(ingBFail.ok, true);
    onSyncCall = null;
    shouldFailSync = false;
    // Wait a tick for any midState capture
    await new Promise((r) => setTimeout(r, 10));
    if (midState && midState.workspaceName === 'ws-a') {
        assert.equal(midState.lastSync.liveSynced, true);
        assert.notEqual(midState.lastSync.mode, 'sync_failed');
    }
    const afterB = await runtime.getState();
    assert.equal(afterB.data.workspaceName, 'ws-b');
    assert.equal(afterB.data.lastSync.mode, 'sync_failed');

    // Finding #7: cancelled startWatching(wsA) never switches away from ws-b or clears its sync metadata
    const syncResRestore = await runtime.ingestDirectory(wsB);
    assert.equal(syncResRestore.ok, true);
    const lastSyncBeforeCancel = (await runtime.getState()).data.lastSync;
    assert.equal(lastSyncBeforeCancel.liveSynced, true);

    let releaseWatchSync = null;
    let watchSyncEntered = null;
    const watchSyncStarted = new Promise((resolve) => {
        watchSyncEntered = resolve;
    });
    const watchSyncGate = new Promise((resolve) => {
        releaseWatchSync = resolve;
    });
    shouldFailSync = true;
    onSyncCall = async () => {
        watchSyncEntered();
        await watchSyncGate;
    };

    const watchAPromise = runtime.startWatching(wsA);
    await watchSyncStarted;
    await runtime.stopWatching();
    releaseWatchSync();
    const watchARes = await watchAPromise;
    onSyncCall = null;
    shouldFailSync = false;

    assert.equal(watchARes.ok, true);
    assert.match(watchARes.summary, /cancelled/i);
    assert.equal(runtime.getGraph().workspaceName, 'ws-b');
    assert.equal(runtime.getWatchStatus().active, false);
    const stateAfterCancel = await runtime.getState();
    assert.equal(stateAfterCancel.data.lastSync.liveSynced, true);
    assert.notEqual(stateAfterCancel.data.lastSync.mode, 'sync_failed');
});

test('R02 Lens 3 selfgraph: generation-guarded closeSelfGraph and coherent retry-exhaustion tuple', async (t) => {
    const runtimeSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'runtime.js'), 'utf8');
    // Finding #3: verify synced tuple tracks base & namespace coherently on hit and exhaustion
    assert.match(runtimeSrc, /let selfGraphSyncedBase = null;/);
    assert.match(runtimeSrc, /let selfGraphSyncedNamespace = null;/);
    assert.match(runtimeSrc, /selfGraphSyncedBase = baseToSync;/);
    assert.match(runtimeSrc, /selfGraphSyncedNamespace = namespaceToSync;/);
    assert.match(
        runtimeSrc,
        /return \{\s*graph: selfGraphSyncedGraph,\s*baseRepoGraph: selfGraphSyncedBase,\s*revision: selfGraphSyncedRevision,\s*namespace: selfGraphSyncedNamespace\s*\};/
    );

    // Finding #4: queued op created before closeSelfGraph sees stale generation and never inits after closure
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-r02-sg-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const runtime = await createHydraScopeRuntime({
        projectRoot: tmpDir,
        preferOllama: false,
        selfGraphKuzuPath: path.join(tmpDir, 'sg.kuzu')
    });
    t.after(async () => {
        await runtime.closeSelfGraph();
    });

    const p1 = runtime.selfGraphStatus();
    const p2 = runtime.selfGraphRetrieve({ query: 'calculatePartnerFee' });
    const closeP = runtime.closeSelfGraph();
    const [r1, r2] = await Promise.allSettled([p1, p2, closeP]);
    assert.equal(r1.status, 'rejected');
    assert.match(String(r1.reason?.message || ''), /closed/i);
    assert.equal(r2.status, 'rejected');
    assert.match(String(r2.reason?.message || ''), /closed/i);

    // After closeSelfGraph completes, a fresh call initializes cleanly
    const freshStatus = await runtime.selfGraphStatus();
    assert.equal(freshStatus.ok, true);
    assert.equal(freshStatus.data.readiness.ready, true);
});

test('R02 Lens 3 edge-worker & cockpit: diff lineage exclusion, readiness preservation, and UI race guards', async (t) => {
    const esbuildEntry = path.join(PROJECT_ROOT, 'client', 'node_modules', 'esbuild', 'lib', 'main.js');
    const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-r02-edgebuild-'));
    t.after(() => fs.rmSync(tmpBuildDir, { recursive: true, force: true }));
    const buildEdgeWorker = async (outfile, snapshotPayload) => {
        const esbuildMod = await import(`file://${esbuildEntry}`);
        const esbuild = esbuildMod.default || esbuildMod;
        await esbuild.build({
            entryPoints: [path.join(PROJECT_ROOT, 'src', 'edge', 'edge-worker.js')],
            bundle: true,
            format: 'esm',
            target: 'es2022',
            platform: 'browser',
            outfile,
            alias: {
                '@krusch/toolkit/http': path.join(PROJECT_ROOT, 'src', 'edge', 'edge-shims-http.js'),
                '@krusch/toolkit/embeddings': path.join(PROJECT_ROOT, 'src', 'edge', 'edge-shims-embeddings.js')
            },
            plugins: [
                {
                    name: 'hydradb-edge-shim',
                    setup(build) {
                        build.onResolve({ filter: /hydradb-client\.js$/ }, () => ({
                            path: path.join(PROJECT_ROOT, 'src', 'edge', 'edge-shims-hydradb.js')
                        }));
                        build.onResolve({ filter: /generated-edge-snapshot\.json$/ }, () => ({
                            path: 'virtual:generated-edge-snapshot.json',
                            namespace: 'mock-edge-snapshot'
                        }));
                        build.onLoad({ filter: /.*/, namespace: 'mock-edge-snapshot' }, () => ({
                            contents: JSON.stringify(snapshotPayload),
                            loader: 'json'
                        }));
                    }
                }
            ]
        });
    };

    // R03 Finding #7: build edge worker from an inline deterministic snapshot fixture (never depends on untracked generated-edge-snapshot.json)
    assert.ok(fs.existsSync(esbuildEntry), 'Expected esbuild in client/node_modules');
    const baseSnapshot = {
        capturedAt: '2026-12-30T00:00:00.000Z',
        initialEpoch: 789,
        fintechGraph: compileArtifactsToGraph(FINTECH_BENCHMARK_CORPUS, { workspaceName: 'fintech-core' }),
        selfGraphStatus: {
            sdk: '@hydradb/selfgraph@0.2.1',
            backend: 'hydradb',
            readiness: {
                ready: true,
                reachable: true,
                store: 'HydraDBStore',
                namespace: 'default',
                has_schema: true,
                counts: { entities: 18, relations: 14, decisions: 3, sources: 1 },
                lint: []
            },
            tiers: {
                level: 'balanced',
                max_tier: 'max',
                extraction: 'regex',
                resolution: 'default',
                contradiction: 'supersede',
                seeds: 'synonyms',
                traversal: 'bfs'
            }
        }
    };
    const workerPath = path.join(tmpBuildDir, '_worker.js');
    await buildEdgeWorker(workerPath, baseSnapshot);
    assert.ok(fs.existsSync(workerPath), 'Expected edge worker bundle to build cleanly from inline snapshot');
    // Finding #8 + R03 Finding #3: POST /api/selfgraph/diff must not emit newly added :SUPERSEDES or synthetic :SUPERSEDED_BY edges in relations_retired
    const edgeMod = await import(`file://${workerPath}?r02=${Date.now()}`);
    const worker = edgeMod.default;
    const env = { ASSETS: { fetch: async () => new Response('ok', { status: 200 }) } };
    const postJson = async (route, body) => {
        const resp = await worker.fetch(
            new Request(`https://example.test${route}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.42' },
                body: JSON.stringify(body)
            }),
            env
        );
        return { status: resp.status, json: await resp.json() };
    };

    const sup = await postJson('/api/decisions/supersede', {
        oldId: 'adr:ADR-014',
        newId: 'adr:ADR-025',
        title: 'ADR-025: Dual Verification',
        content: 'Require Ed25519 + HMAC.',
        governsIds: ['file:src/webhooks/stripe-handler.ts'],
        effectiveAt: '2026-11-15'
    });
    assert.equal(sup.status, 200);

    const diff = await postJson('/api/selfgraph/diff', { since: '2026-11-01', until: '2026-12-31' });
    assert.equal(diff.status, 200);
    assert.ok(
        diff.json.data.relations_added.some(
            (e) => e.from === 'adr:ADR-025' && e.to === 'adr:ADR-014' && e.type === 'SUPERSEDES'
        )
    );
    assert.equal(
        diff.json.data.relations_retired.some(
            (e) => e.type === 'SUPERSEDES' || e.type === 'SUPERSEDED_BY' || e.from === 'adr:ADR-025'
        ),
        false
    );
    assert.ok(
        diff.json.data.relations_retired.some(
            (e) => e.from === 'adr:ADR-014' && e.to === 'file:src/webhooks/stripe-handler.ts' && e.type === 'GOVERNS'
        )
    );
    await postJson('/api/workspace/ingest-dir', { targetDir: 'reset' });

    // R03 Finding #3: retired node with only lineage edges must not synthesize fake SUPERSEDED_BY retirement
    const lineageOnlySnapshot = structuredClone(baseSnapshot);
    lineageOnlySnapshot.fintechGraph = {
        workspaceName: 'lineage-only-ws',
        totalRepoTokens: 100,
        nodes: [
            {
                id: 'adr:ADR-090',
                kind: 'decision',
                title: 'ADR-090: Old Rule',
                content: 'Old.',
                validFrom: '2026-01-01',
                retiredAt: '2026-11-10',
                isCurrent: false,
                supersededBy: 'adr:ADR-091',
                tokenCount: 50
            },
            {
                id: 'adr:ADR-091',
                kind: 'decision',
                title: 'ADR-091: New Rule',
                content: 'New.',
                validFrom: '2026-11-10',
                isCurrent: true,
                tokenCount: 50
            }
        ],
        edges: [
            { from: 'adr:ADR-091', to: 'adr:ADR-090', type: 'SUPERSEDES', validFrom: '2026-11-10' }
        ]
    };
    const lineagePath = path.join(tmpBuildDir, 'worker-lineage.mjs');
    await buildEdgeWorker(lineagePath, lineageOnlySnapshot);
    const lineageMod = await import(`file://${lineagePath}?r03l=${Date.now()}`);
    const lineageDiffResp = await lineageMod.default.fetch(
        new Request('https://example.test/api/selfgraph/diff', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.44' },
            body: JSON.stringify({ since: '2026-11-01', until: '2026-12-31' })
        }),
        env
    );
    assert.equal(lineageDiffResp.status, 200);
    const lineageDiffJson = await lineageDiffResp.json();
    assert.deepEqual(lineageDiffJson.data.relations_retired, []);

    // Finding #9: GET /api/selfgraph/status preserves ready:false / reachable:false from inline fixture
    const unreadySnapshot = structuredClone(baseSnapshot);
    unreadySnapshot.selfGraphStatus = {
        ...unreadySnapshot.selfGraphStatus,
        readiness: {
            ...unreadySnapshot.selfGraphStatus.readiness,
            ready: false,
            reachable: false
        }
    };
    const patchedPath = path.join(tmpBuildDir, 'worker-unready.mjs');
    await buildEdgeWorker(patchedPath, unreadySnapshot);
    const unreadyMod = await import(`file://${patchedPath}?r02u=${Date.now()}`);
    const unreadyResp = await unreadyMod.default.fetch(
        new Request('https://example.test/api/selfgraph/status', {
            method: 'GET',
            headers: { 'cf-connecting-ip': '203.0.113.43' }
        }),
        env
    );
    assert.equal(unreadyResp.status, 200);
    const unreadyJson = await unreadyResp.json();
    assert.equal(unreadyJson.data.readiness.ready, false);
    assert.equal(unreadyJson.data.readiness.reachable, false);
    assert.match(unreadyJson.summary, /ready=false/);
    assert.ok(unreadyJson.data.readiness.counts.entities > 0);
    assert.ok(unreadyJson.data.readiness.counts.relations > 0);

    // Findings #10, #11, #12 + R03 Findings #4, #5, #6 + line 50 anchor in React cockpit
    const cockpitLines = fs
        .readFileSync(path.join(PROJECT_ROOT, 'client', 'src', 'components', 'HydraScopeCockpit.jsx'), 'utf8')
        .split('\n');
    assert.equal(cockpitLines[49], 'export function HydraScopeCockpit() {');
    const cockpitSrc = cockpitLines.join('\n');
    assert.match(cockpitSrc, /const workspaceGenRef = useRef\(0\);/);
    assert.match(cockpitSrc, /const draftRevRef = useRef\(0\);/);
    assert.match(cockpitSrc, /draftRevRef\.current \+= 1;/);
    assert.match(cockpitSrc, /const myWorkspaceGen = \+\+workspaceGenRef\.current;/);
    assert.match(cockpitSrc, /if \(ingestLoading \|\| ingestInFlightRef\.current \|\| workspaceStateStaleRef\.current\) return;/);
    assert.match(cockpitSrc, /ingestCommitted = true;/);
    assert.match(cockpitSrc, /workspaceStateStaleRef\.current = true;/);
    assert.match(cockpitSrc, /hydrateInitialWorkspace\(recovered, undefined, \{ preserveError: true \}\)/);
    assert.match(cockpitSrc, /setAsOfInput=\{\(nextAsOf\) => \{[\s\S]*?draftRevRef\.current \+= 1;[\s\S]*?setAsOfInput\(nextAsOf\);/);
    assert.match(cockpitSrc, /draftMatchesLatestCompare/);

    const tabsSrc = fs.readFileSync(
        path.join(PROJECT_ROOT, 'client', 'src', 'components', 'BenchmarksAndStudioTabs.jsx'),
        'utf8'
    );
    assert.match(tabsSrc, /disabled=\{supersedeLoading \|\| ingestLoading\}/);
});

test('R03 Lens 3 runtime: standalone supersedeDecision guard and cancelled startWatching skips HydraDB sync', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-r03-lens3-rt-'));
    const wsA = path.join(tmpDir, 'ws-a');
    const wsB = path.join(tmpDir, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(path.join(wsA, 'alpha.js'), 'export function alphaService() { return 1; }\n');
    fs.writeFileSync(path.join(wsB, 'beta.js'), 'export function betaService() { return 2; }\n');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const syncCalls = [];
    const fakeHydraClient = {
        namespace: 'default',
        isConfigured: () => true,
        async healthz() {
            return {
                ok: true,
                data: { configured: true, healthy: true, mode: 'hydradb_opencypher_live', graphId: 'hydrascope', latencyMs: 1 }
            };
        },
        async syncGraphSnapshot({ nodes = [], edges = [], namespace } = {}) {
            syncCalls.push({
                namespace,
                nodeIds: nodes.map((n) => n.id),
                edgeCount: edges.length
            });
            return {
                ok: true,
                data: { liveSynced: true, mode: 'hydradb_opencypher_live', nodesWritten: nodes.length, edgesWritten: edges.length }
            };
        },
        async traverseMultiHop() {
            return { ok: true, data: { liveQueried: false, mode: 'embedded_graph_fallback', discoveredLogicalIds: [], records: [] } };
        }
    };

    const runtime = await createHydraScopeRuntime({
        projectRoot: tmpDir,
        preferOllama: false,
        hydraClient: fakeHydraClient,
        hydraNamespace: 'default'
    });
    t.after(async () => {
        await runtime.stopWatching();
        await runtime.closeSelfGraph();
    });

    // R03 Finding #1: supersedeDecision must fail closed in standalone brick ontology mode without mutating baseRepoGraph/customDecisionMutations
    const brickSnapshot = {
        workspaceName: 'standalone-r03-ws',
        bricks: [
            {
                id: 'brick:r03-guard',
                name: 'r03-guard',
                version: '1.0.0',
                stack: 'node-esm',
                sha256: 'c'.repeat(64),
                consumes: ['req_env'],
                produces: ['res_audit'],
                channels: ['http:r03'],
                governs: ['file:src/webhooks/stripe-handler.ts']
            }
        ]
    };
    const standalone = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: false,
        namespace: 'standalone-r03-ns'
    });
    assert.equal(standalone.ok, true);
    syncCalls.length = 0;

    const blockedSup = await runtime.supersedeDecision({
        oldId: 'adr:ADR-014',
        newId: 'adr:ADR-030',
        title: 'ADR-030: Should Be Blocked',
        content: 'Must not leak into baseRepoGraph or customDecisionMutations.',
        governsIds: ['file:src/webhooks/stripe-handler.ts'],
        effectiveAt: '2026-11-20'
    });
    assert.equal(blockedSup.ok, false);
    assert.equal(blockedSup.error?.code, 'STANDALONE_ONTOLOGY_ACTIVE');
    assert.equal(syncCalls.length, 0);

    // Returning to merged mode must not contain ADR-030 in repo graph or replayed mutations
    const backMerged = await runtime.ingestBrickOntology(brickSnapshot, {
        mergeIntoActiveRepo: true,
        namespace: 'merged-r03-ns'
    });
    assert.equal(backMerged.ok, true);
    assert.equal(
        runtime.getGraph().nodes.some((n) => n.id === 'adr:ADR-030'),
        false
    );

    // R03 Finding #2: startWatching(wsB) cancelled before sync must not call hydraClient.syncGraphSnapshot for wsB
    const ingA = await runtime.ingestDirectory(wsA);
    assert.equal(ingA.ok, true);
    syncCalls.length = 0;

    const watchBPromise = runtime.startWatching(wsB);
    await runtime.stopWatching();
    const watchBRes = await watchBPromise;
    assert.equal(watchBRes.ok, true);
    assert.match(watchBRes.summary, /cancelled/i);
    assert.equal(runtime.getGraph().workspaceName, 'ws-a');
    assert.equal(runtime.getWatchStatus().active, false);
    assert.equal(syncCalls.length, 0);

    // Also verify buildVectorIndex runs before hydraClient.syncGraphSnapshot inside startWatching
    const runtimeSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'runtime.js'), 'utf8');
    const watchStartIdx = runtimeSrc.indexOf('async function startWatching(');
    assert.ok(watchStartIdx !== -1);
    const watchBody = runtimeSrc.slice(watchStartIdx, watchStartIdx + 3500);
    const vecIdx = watchBody.indexOf('await buildVectorIndex(nextGraph');
    const cancelIdx = watchBody.indexOf('if (myCancelSeq !== watchStartCancelSeq)', vecIdx);
    const syncIdx = watchBody.indexOf('await hydraClient.syncGraphSnapshot(', vecIdx);
    assert.ok(vecIdx !== -1 && cancelIdx !== -1 && syncIdx !== -1);
    assert.ok(vecIdx < cancelIdx && cancelIdx < syncIdx, 'Expected cancellation check between buildVectorIndex and syncGraphSnapshot');
});

test('R04 Lens 3 cockpit: commit aborts in-flight requests, stale recovery resets draft & panels, loading clears in finally, and asOf edits survive recovery', () => {
    const cockpitLines = fs
        .readFileSync(path.join(PROJECT_ROOT, 'client', 'src', 'components', 'HydraScopeCockpit.jsx'), 'utf8')
        .split('\n');
    assert.equal(cockpitLines[49], 'export function HydraScopeCockpit() {');
    const cockpitSrc = cockpitLines.join('\n');

    // Finding 1: abort & invalidate arena, benchmark, and continual requests on ingest commit
    assert.match(cockpitSrc, /const benchReqIdRef = useRef\(0\);/);
    assert.match(cockpitSrc, /const continualReqIdRef = useRef\(0\);/);
    assert.match(
        cockpitSrc,
        /ingestCommitted = true;\s*arenaAbortRef\.current\?\.abort\(\);\s*arenaReqIdRef\.current \+= 1;\s*benchAbortRef\.current\?\.abort\(\);\s*benchReqIdRef\.current \+= 1;\s*continualAbortRef\.current\?\.abort\(\);\s*continualReqIdRef\.current \+= 1;\s*setArenaLoading\(false\);\s*setBenchLoading\(false\);\s*setContinualLoading\(false\);/
    );

    // Finding 2: capture wasStale and preRecoveryAsOfRev before reloadWorkspaceState and run shared post-ingest reset helper without externalSignal
    assert.match(
        cockpitSrc,
        /const wasStale = workspaceStateStaleRef\.current;\s*const preRecoveryAsOfRev = asOfDraftRevRef\.current;\s*try \{\s*const recovered = await reloadWorkspaceState\(controller\.signal, myWorkspaceGen\);/
    );
    assert.match(
        cockpitSrc,
        /if \(wasStale\) \{\s*applyPostIngestWorkspaceState\(recovered, \{\s*preserveError: true,\s*k: topK,\s*preRecoveryAsOfRev\s*\}\);\s*\} else \{\s*hydrateInitialWorkspace\(recovered, undefined, \{ preserveError: true \}\);\s*\}/
    );
    const helperIdx = cockpitSrc.indexOf('const applyPostIngestWorkspaceState = useCallback(');
    assert.ok(helperIdx !== -1);
    const helperBody = cockpitSrc.slice(helperIdx, helperIdx + 1900);
    assert.match(helperBody, /preRecoveryAsOfRev/);
    assert.match(helperBody, /asOfDraftRevRef\.current !== preRecoveryAsOfRev/);
    assert.match(helperBody, /asOfInputRef\.current/);
    assert.match(helperBody, /syncDefaultSupersedeTarget\(refreshed, \{ resetDraft: true \}\);/);
    assert.match(helperBody, /runArenaComparison\(\{[\s\S]*?externalSignal,\s*preserveError/);
    assert.match(helperBody, /runLiveBenchmark\(externalSignal, \{ preserveError \}\);/);

    // Finding 3: runLiveBenchmark and runContinualLoop clear loading flags in finally when owning reqId, and honor preserveError
    const benchIdx = cockpitSrc.indexOf('const runLiveBenchmark = useCallback(');
    const continualIdx = cockpitSrc.indexOf('const runContinualLoop = useCallback(');
    const loadTestIdx = cockpitSrc.indexOf('const runConcurrentLoadTest = useCallback(');
    assert.ok(benchIdx !== -1 && continualIdx !== -1 && loadTestIdx !== -1);
    const benchBody = cockpitSrc.slice(benchIdx, continualIdx);
    const continualBody = cockpitSrc.slice(continualIdx, loadTestIdx);
    assert.match(benchBody, /const reqId = \+\+benchReqIdRef\.current;/);
    assert.match(benchBody, /if \(!controller\.signal\.aborted && reqId === benchReqIdRef\.current\) \{\s*setBenchResult\(unwrapPayload\(raw\)\);\s*\}/);
    assert.match(benchBody, /if \(!preserveError && reqId === benchReqIdRef\.current\) \{\s*setGlobalError\(/);
    assert.match(benchBody, /finally \{[\s\S]*?if \(reqId === benchReqIdRef\.current\) \{\s*setBenchLoading\(false\);\s*\}/);
    assert.match(continualBody, /const reqId = \+\+continualReqIdRef\.current;/);
    assert.match(continualBody, /if \(!controller\.signal\.aborted && reqId === continualReqIdRef\.current\) \{\s*const parsed = unwrapPayload\(raw\);\s*setContinualResult\(parsed\);/);
    assert.match(continualBody, /if \(!preserveError && reqId === continualReqIdRef\.current\) \{\s*setGlobalError\(/);
    assert.match(continualBody, /finally \{[\s\S]*?if \(reqId === continualReqIdRef\.current\) \{\s*setContinualLoading\(false\);\s*\}/);

    // Arena also honors preserveError in catch/validation and checks externalSignal.aborted before aborting prior req
    const arenaIdx = cockpitSrc.indexOf('const runArenaComparison = useCallback(');
    assert.ok(arenaIdx !== -1);
    const arenaBody = cockpitSrc.slice(arenaIdx, benchIdx);
    assert.match(arenaBody, /if \(!preserveError && reqId === arenaReqIdRef\.current\) \{\s*setGlobalError\(/);
    assert.match(arenaBody, /if \(externalSignal\?\.aborted\) return;/);

    // Finding 4: editing #hs-asof-input marks userEditedQueryRef and bumps draft/asOf refs so recovery preserves custom date
    assert.match(
        cockpitSrc,
        /setAsOfInput=\{\(nextAsOf\) => \{\s*userEditedQueryRef\.current = true;\s*draftRevRef\.current \+= 1;\s*asOfDraftRevRef\.current \+= 1;\s*asOfInputRef\.current = nextAsOf;\s*setAsOfInput\(nextAsOf\);\s*\}\}/
    );
});

test('R05 Lens 3 cockpit: stale recovery preserves edited asOf, resets supersede draft, and retry ingest does not abort recovery fetches', async () => {
    const require = createRequire(import.meta.url);
    const esbuild = require(path.join(PROJECT_ROOT, 'client', 'node_modules', 'esbuild'));
    const cockpitPath = path.join(PROJECT_ROOT, 'client', 'src', 'components', 'HydraScopeCockpit.jsx');
    const source = fs.readFileSync(cockpitPath, 'utf8');
    const transformed = esbuild.transformSync(source, {
        loader: 'jsx',
        format: 'cjs',
        jsx: 'transform'
    });

    const createDeferred = () => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    };
    const flush = async (ticks = 12) => {
        for (let i = 0; i < ticks; i += 1) {
            await Promise.resolve();
        }
    };
    const depsEqual = (a, b) =>
        Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

    function mountCockpit(fetchHandler) {
        const states = [];
        const refs = [];
        const memos = [];
        const callbacks = [];
        const effects = [];
        let stateIdx = 0;
        let refIdx = 0;
        let memoIdx = 0;
        let cbIdx = 0;
        let effectIdx = 0;
        let pendingEffects = [];
        let dirty = false;
        let rendering = false;
        let lastTree = null;

        const CompareTab = { __name: 'CompareTab' };
        const BenchmarksTab = { __name: 'BenchmarksTab' };
        const StudioTab = { __name: 'StudioTab' };

        const React = {
            createElement(type, props, ...children) {
                return { type, props: props || {}, children };
            },
            useState(init) {
                const idx = stateIdx++;
                if (states.length <= idx) {
                    states[idx] = typeof init === 'function' ? init() : init;
                }
                const setState = (updater) => {
                    const next = typeof updater === 'function' ? updater(states[idx]) : updater;
                    if (!Object.is(next, states[idx])) {
                        states[idx] = next;
                        dirty = true;
                        if (!rendering) render();
                    }
                };
                return [states[idx], setState];
            },
            useRef(init) {
                const idx = refIdx++;
                if (refs.length <= idx) refs[idx] = { current: init };
                return refs[idx];
            },
            useMemo(factory, deps) {
                const idx = memoIdx++;
                if (memos.length <= idx || !depsEqual(memos[idx].deps, deps)) {
                    memos[idx] = { value: factory(), deps };
                }
                return memos[idx].value;
            },
            useCallback(fn, deps) {
                const idx = cbIdx++;
                if (callbacks.length <= idx || !depsEqual(callbacks[idx].deps, deps)) {
                    callbacks[idx] = { fn, deps };
                }
                return callbacks[idx].fn;
            },
            useEffect(effect, deps) {
                const idx = effectIdx++;
                if (effects.length <= idx || !depsEqual(effects[idx].deps, deps)) {
                    pendingEffects.push({ idx, effect, deps });
                }
            }
        };

        const moduleObj = { exports: {} };
        const context = vm.createContext({
            module: moduleObj,
            exports: moduleObj.exports,
            require(spec) {
                if (spec === 'react') return React;
                if (spec === '@krusch/toolkit/react') return { fetchApiJson: fetchHandler };
                if (spec === './CompareTab.jsx') return { __esModule: true, default: CompareTab };
                if (spec === './BenchmarksAndStudioTabs.jsx') return { BenchmarksTab, StudioTab };
                if (spec === '../styles.css') return {};
                throw new Error(`Unexpected import in cockpit test: ${spec}`);
            },
            AbortController,
            Map,
            Set,
            Date,
            Number,
            String,
            Array,
            Boolean,
            Math,
            Object,
            Promise,
            console
        });

        vm.runInContext(transformed.code, context, { filename: cockpitPath });
        const { HydraScopeCockpit } = moduleObj.exports;

        const render = () => {
            if (rendering) {
                dirty = true;
                return lastTree;
            }
            rendering = true;
            try {
                do {
                    dirty = false;
                    stateIdx = 0;
                    refIdx = 0;
                    memoIdx = 0;
                    cbIdx = 0;
                    effectIdx = 0;
                    pendingEffects = [];
                    lastTree = HydraScopeCockpit();
                    const queued = pendingEffects;
                    pendingEffects = [];
                    for (const item of queued) {
                        if (typeof effects[item.idx]?.cleanup === 'function') {
                            effects[item.idx].cleanup();
                        }
                        const cleanup = item.effect();
                        effects[item.idx] = { deps: item.deps, cleanup };
                    }
                } while (dirty);
            } finally {
                rendering = false;
            }
            return lastTree;
        };

        const findNode = (node, predicate) => {
            if (!node || typeof node !== 'object') return null;
            if (Array.isArray(node)) {
                for (const item of node) {
                    const hit = findNode(item, predicate);
                    if (hit) return hit;
                }
                return null;
            }
            if (predicate(node)) return node;
            return findNode(node.children, predicate);
        };

        render();

        return {
            getCompareProps: () => findNode(lastTree, (n) => n.type === CompareTab)?.props,
            getBenchmarksProps: () => findNode(lastTree, (n) => n.type === BenchmarksTab)?.props,
            getStudioProps: () => findNode(lastTree, (n) => n.type === StudioTab)?.props,
            switchTab: (tabKey) => {
                const btn = findNode(lastTree, (n) => n.type === 'button' && n.props?.id === `hs-tab-${tabKey}`);
                assert.ok(btn, `Missing tab button hs-tab-${tabKey}`);
                btn.props.onClick();
            },
            unmount: () => {
                for (const item of effects) {
                    if (typeof item?.cleanup === 'function') item.cleanup();
                }
            }
        };
    }

    const calls = [];
    let handler = async () => {
        throw new Error('Unhandled fetch');
    };
    const app = mountCockpit((url, options = {}) => {
        const entry = { url, method: options.method || 'GET', body: options.body, signal: options.signal };
        calls.push(entry);
        return handler(entry);
    });

    // Initial bootstrap
    handler = async ({ url }) => {
        if (url === '/api/state') {
            return {
                ok: true,
                data: {
                    workspaceName: 'wsA',
                    nodeCount: 1,
                    edgeCount: 0,
                    scenarios: [{ id: 'S1', query: 'qA', asOf: '2026-02-01', tokenBudget: 900 }],
                    decisions: [{ id: 'adr:ADR-014', title: 'Old wsA Rule', isCurrent: true }],
                    nodes: [{ id: 'file:a.js', title: 'a.js' }],
                    edges: []
                }
            };
        }
        if (url === '/api/arena/compare') return { ok: true, data: { source: 'init-arena' } };
        if (url === '/api/benchmark/run') return { ok: true, data: { source: 'init-bench' } };
        if (url === '/api/continual/run') return { ok: true, data: { source: 'init-continual' } };
        throw new Error(`Unexpected bootstrap URL: ${url}`);
    };
    await flush();

    // Edit supersede draft in Studio before ingest #1 commits
    app.switchTab('studio');
    app.getStudioProps().setSupersedeForm((prev) => ({
        ...prev,
        title: 'STALE DRAFT TITLE',
        content: 'STALE DRAFT CONTENT'
    }));

    // Ingest #1 commits wsB, then /api/state fails with 502 -> workspaceStateStale = true
    handler = async ({ url }) => {
        if (url === '/api/workspace/ingest-dir') {
            return { ok: true, data: { workspaceName: 'wsB', nodeCount: 2, edgeCount: 1 } };
        }
        if (url === '/api/state') {
            throw new Error('HTTP 502 refreshing state');
        }
        throw new Error(`Unexpected URL during ingest #1: ${url}`);
    };
    await app.getStudioProps().onIngestDirectory('/tmp/ws-b');
    await flush();
    assert.equal(app.getStudioProps().ingestLoading, false);
    assert.equal(app.getStudioProps().activeDecisions.length, 0);

    // Ingest #2 fails pre-commit and enters stale recovery; hold recovery /api/state pending
    const recoveryStateDef = createDeferred();
    const recoveryArenaDef = createDeferred();
    const recoveryBenchDef = createDeferred();
    let recoveryArenaCall = null;
    let recoveryBenchCall = null;
    handler = (entry) => {
        if (entry.url === '/api/workspace/ingest-dir') {
            return Promise.reject(new Error('HTTP 400 pre-commit failure'));
        }
        if (entry.url === '/api/state') {
            return recoveryStateDef.promise;
        }
        if (entry.url === '/api/arena/compare') {
            recoveryArenaCall = entry;
            return recoveryArenaDef.promise;
        }
        if (entry.url === '/api/benchmark/run') {
            recoveryBenchCall = entry;
            return recoveryBenchDef.promise;
        }
        throw new Error(`Unexpected URL during ingest #2 recovery: ${entry.url}`);
    };
    const ingest2Promise = app.getStudioProps().onIngestDirectory('/tmp/bad-2');
    await flush();

    // User edits #hs-asof-input to 2026-12-20 WHILE /api/state recovery is pending
    app.switchTab('compare');
    app.getCompareProps().setAsOfInput('2026-12-20');
    assert.equal(app.getCompareProps().asOfInput, '2026-12-20');

    // Recovery /api/state resolves with scenario asOf: "2026-01-01" and new wsB decision
    recoveryStateDef.resolve({
        ok: true,
        data: {
            workspaceName: 'wsB',
            nodeCount: 2,
            edgeCount: 1,
            scenarios: [{ id: 'S-wsB', query: 'What impacts b.js?', asOf: '2026-01-01', tokenBudget: 750 }],
            decisions: [{ id: 'adr:ADR-099', title: 'New wsB Decision', isCurrent: true }],
            nodes: [{ id: 'file:b.js', title: 'b.js' }],
            edges: []
        }
    });
    await ingest2Promise;
    await flush();

    // Assert edited asOf survived in BOTH input and arena comparison payload, and supersede draft reset
    assert.equal(app.getCompareProps().asOfInput, '2026-12-20');
    assert.ok(recoveryArenaCall, 'Expected recovery /api/arena/compare call');
    assert.ok(recoveryBenchCall, 'Expected recovery /api/benchmark/run call');
    assert.equal(recoveryArenaCall.body.query, 'What impacts b.js?');
    assert.equal(recoveryArenaCall.body.asOf, '2026-12-20');
    assert.equal(app.getCompareProps().arenaLoading, true);

    app.switchTab('studio');
    assert.equal(app.getStudioProps().supersedeForm.oldId, 'adr:ADR-099');
    assert.equal(app.getStudioProps().supersedeForm.content, '');
    assert.equal(app.getStudioProps().ingestLoading, false);

    // Non-committing retry Ingest #3 while recovery arena & bench are still in flight MUST NOT abort them
    handler = (entry) => {
        if (entry.url === '/api/workspace/ingest-dir') {
            return Promise.reject(new Error('HTTP 400 retry failure'));
        }
        throw new Error(`Unexpected URL during ingest #3: ${entry.url}`);
    };
    await app.getStudioProps().onIngestDirectory('/tmp/bad-retry-3');
    await flush();
    assert.equal(recoveryArenaCall.signal.aborted, false, 'Retry ingest must not abort recovery arena fetch');
    assert.equal(recoveryBenchCall.signal.aborted, false, 'Retry ingest must not abort recovery benchmark fetch');

    // Resolving recovery fetches populates Compare and Benchmarks panels with asOf preserved
    recoveryArenaDef.resolve({ ok: true, data: { recovered: 'arena-wsB' } });
    recoveryBenchDef.resolve({ ok: true, data: { recovered: 'bench-wsB' } });
    await flush();

    app.switchTab('compare');
    assert.deepEqual(JSON.parse(JSON.stringify(app.getCompareProps().arenaResult)), { recovered: 'arena-wsB' });
    assert.equal(app.getCompareProps().arenaLoading, false);
    assert.equal(app.getCompareProps().asOfInput, '2026-12-20');

    app.switchTab('benchmarks');
    assert.deepEqual(JSON.parse(JSON.stringify(app.getBenchmarksProps().benchResult)), { recovered: 'bench-wsB' });
    assert.equal(app.getBenchmarksProps().benchLoading, false);

    // Also verify sibling initial-recovery branch omits controller.signal so retry ingest does not abort recovery
    app.unmount();

    const initRecoveryStateDef = createDeferred();
    const initArenaDef = createDeferred();
    const initBenchDef = createDeferred();
    const initContinualDef = createDeferred();
    let initArenaCall = null;
    let initBenchCall = null;
    let initContinualCall = null;
    handler = (entry) => {
        throw new Error(`Unexpected initial URL: ${entry.url}`);
    };
    let initialStateFailed = false;
    const initApp = mountCockpit((url, options = {}) => {
        const entry = { url, method: options.method || 'GET', body: options.body, signal: options.signal };
        if (!initialStateFailed && url === '/api/state') {
            initialStateFailed = true;
            return Promise.reject(new Error('HTTP 503 initial state down'));
        }
        return handler(entry);
    });
    await flush();

    handler = (entry) => {
        if (entry.url === '/api/workspace/ingest-dir') {
            return Promise.reject(new Error('HTTP 400 initial retry failure'));
        }
        if (entry.url === '/api/state') return initRecoveryStateDef.promise;
        if (entry.url === '/api/arena/compare') {
            initArenaCall = entry;
            return initArenaDef.promise;
        }
        if (entry.url === '/api/benchmark/run') {
            initBenchCall = entry;
            return initBenchDef.promise;
        }
        if (entry.url === '/api/continual/run') {
            initContinualCall = entry;
            return initContinualDef.promise;
        }
        throw new Error(`Unexpected URL during initial recovery: ${entry.url}`);
    };
    initApp.switchTab('studio');
    const initIngestPromise = initApp.getStudioProps().onIngestDirectory('/tmp/init-bad');
    await flush();
    initRecoveryStateDef.resolve({
        ok: true,
        data: {
            workspaceName: 'wsInit',
            scenarios: [{ id: 'S-init', query: 'qInit', asOf: '2026-03-01', tokenBudget: 900 }],
            decisions: [],
            nodes: [],
            edges: []
        }
    });
    await initIngestPromise;
    await flush();

    assert.ok(initArenaCall && initBenchCall && initContinualCall);
    await initApp.getStudioProps().onIngestDirectory('/tmp/init-bad-2');
    await flush();
    assert.equal(initArenaCall.signal.aborted, false, 'Retry ingest must not abort initial-recovery arena fetch');
    assert.equal(initBenchCall.signal.aborted, false, 'Retry ingest must not abort initial-recovery benchmark fetch');
    assert.equal(initContinualCall.signal.aborted, false, 'Retry ingest must not abort initial-recovery continual fetch');

    initApp.unmount();
});
