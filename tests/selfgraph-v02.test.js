import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHydraScopeSelfGraphAdapter } from '../src/connectors/selfgraph-store.js';
import { buildServer } from '../src/server.js';
import { HYDRASCOPE_MCP_TOOLS, createHydraScopeMcp } from '../src/mcp/hydrascope-mcp.js';
import { cli } from '../bin/hydrascope.js';

describe('HydraScope SelfGraph PPR & Bi-Temporal Adapter', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrascope-v02-test-'));
    const cleanups = [];

    after(async () => {
        for (const fn of cleanups.reverse()) {
            await fn();
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('syncs compiled HydraScope workspace into SelfGraph KuzuStore, runs PPR retrieval, and supersedes active rules', async () => {
        const adapter = await createHydraScopeSelfGraphAdapter({
            backend: 'kuzu',
            kuzuPath: path.join(tmpDir, 'adapter.kuzu'),
            namespace: 'hs_v02'
        });
        cleanups.push(() => adapter.close());

        const syncRes = await adapter.syncHydraScopeGraph({
            nodes: [
                { id: 'fn:calculatePartnerFee', kind: 'symbol', title: 'calculatePartnerFee', path: 'src/fees.js', tokens: 120 },
                { id: 'tool:ledger_verify_cent_conservation', kind: 'mcp_tool', title: 'ledger_verify_cent_conservation', tokens: 85 },
                { id: 'adr:ADR-014', kind: 'adr', title: 'ADR-014 HMAC-SHA256 Webhooks', tokens: 95 }
            ],
            edges: [
                { from: 'fn:calculatePartnerFee', to: 'tool:ledger_verify_cent_conservation', type: 'IMPACTS' },
                { from: 'adr:ADR-014', to: 'fn:calculatePartnerFee', type: 'GOVERNS' }
            ]
        });
        assert.equal(syncRes.ok, true);
        assert.equal(syncRes.data.entityCount, 3);
        assert.equal(syncRes.data.relationCount, 2);

        const ppr = await adapter.retrievePpr({ query: 'calculatePartnerFee', strategy: 'ppr' });
        assert.equal(ppr.ok, true);
        assert.ok(ppr.data.subgraph.entities.length >= 2);
        assert.ok(ppr.data.context.includes('calculatePartnerFee'));

        // Verify max_count: 1 supersession on ACTIVE_RULE_FOR
        await adapter.recordActiveRule({
            targetLogicalId: 'fn:calculatePartnerFee',
            decisionLogicalId: 'adr:ADR-014',
            title: 'ADR-014 HMAC-SHA256',
            effectiveAt: '2025-01-01T00:00:00Z'
        });
        const superseded = await adapter.recordActiveRule({
            targetLogicalId: 'fn:calculatePartnerFee',
            decisionLogicalId: 'adr:ADR-025',
            title: 'ADR-025 Ed25519 Signatures',
            effectiveAt: '2026-06-01T00:00:00Z'
        });
        assert.equal(superseded.ok, true);
        assert.ok(superseded.data.warnings.some((w) => w.code === 'relation_superseded'));

        const diff = await adapter.diffWindow({ since: new Date(Date.now() - 60_000).toISOString() });
        assert.equal(diff.ok, true);
        assert.ok(diff.data.relations_added.length >= 1);
    });

    it('preserves 6 MCP tools and serves /api/selfgraph/retrieve and /api/selfgraph/diff', async () => {
        assert.equal(HYDRASCOPE_MCP_TOOLS.length, 6);

        const { server, runtime, close } = await buildServer({
            dbPath: path.join(tmpDir, 'server.db'),
            runtimeOptions: {
                preferOllama: false,
                selfGraphKuzuPath: path.join(tmpDir, 'runtime.kuzu')
            }
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        cleanups.push(async () => {
            await new Promise((resolve) => server.close(resolve));
            await close();
        });

        const retrieveResp = await fetch(`http://127.0.0.1:${port}/api/selfgraph/retrieve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: 'calculatePartnerFee', strategy: 'ppr' })
        });
        assert.equal(retrieveResp.status, 200);
        const retrieveJson = await retrieveResp.json();
        assert.equal(retrieveJson.ok, true);
        assert.ok(retrieveJson.data.subgraph.entities.length >= 1);

        const statusResp = await fetch(`http://127.0.0.1:${port}/api/selfgraph/status`);
        assert.equal(statusResp.status, 200);
        const statusJson = await statusResp.json();
        assert.equal(statusJson.ok, true);
        assert.equal(statusJson.data.readiness.ready, true);

        const diffResp = await fetch(`http://127.0.0.1:${port}/api/selfgraph/diff`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ since: new Date(Date.now() - 60_000).toISOString() })
        });
        assert.equal(diffResp.status, 200);
        const diffJson = await diffResp.json();
        assert.equal(diffJson.ok, true);

        const mcp = createHydraScopeMcp({ runtime, connect: false });
        assert.ok(mcp);

        const cliLines = [];
        const cliRun = await cli.run(['selfgraph', 'calculatePartnerFee'], {
            stdout: (msg) => cliLines.push(msg),
            stderr: () => {}
        });
        assert.equal(cliRun.exitCode, 0);
        assert.ok(cliLines.some((l) => l.includes('Partner Fee Calculation Engine')));
    });

    it('R01 regressions: preserves distinct logical IDs, typed recordActiveRule nodes, and errorEnvelope arg order', async () => {
        const { toSelfGraphEntityId } = await import('../src/connectors/selfgraph-store.js');

        // #5: Distinct logical IDs that previously collapsed to codesymbol:src-a-b-js must remain distinct
        const idDash = toSelfGraphEntityId('file:src/a-b.js', 'CodeSymbol');
        const idUnder = toSelfGraphEntityId('file:src/a_b.js', 'CodeSymbol');
        assert.notEqual(idDash, idUnder);
        assert.ok(idDash.startsWith('codesymbol:'));
        assert.ok(idUnder.startsWith('codesymbol:'));
        // Deterministic across repeated calls
        assert.equal(idDash, toSelfGraphEntityId('file:src/a-b.js', 'CodeSymbol'));

        const adapter = await createHydraScopeSelfGraphAdapter({
            backend: 'kuzu',
            kuzuPath: path.join(tmpDir, 'r01-regressions.kuzu'),
            namespace: 'hs_r01'
        });
        cleanups.push(() => adapter.close());

        // #7: Swapped errorEnvelope arguments must emit (code, message, details, tool)
        const badRetrieve = await adapter.retrievePpr({ query: '' });
        assert.equal(badRetrieve.ok, false);
        assert.equal(badRetrieve.error.code, 'VALIDATION_ERROR');
        assert.equal(badRetrieve.tool, 'hydrascope.selfgraph.retrieve');

        const badAnswerable = await adapter.checkAnswerable({ query: '   ' });
        assert.equal(badAnswerable.ok, false);
        assert.equal(badAnswerable.error.code, 'VALIDATION_ERROR');
        assert.equal(badAnswerable.tool, 'hydrascope.selfgraph.check_answerable');

        const badDiff = await adapter.diffWindow({});
        assert.equal(badDiff.ok, false);
        assert.equal(badDiff.error.code, 'VALIDATION_ERROR');
        assert.equal(badDiff.tool, 'hydrascope.selfgraph.diff');

        // #5 & #6: Sync colliding logical IDs plus Skill and McpTool nodes, then recordActiveRule
        const syncRes = await adapter.syncHydraScopeGraph({
            nodes: [
                { id: 'file:src/a-b.js', kind: 'symbol', title: 'Dash Module', tokens: 20 },
                { id: 'file:src/a_b.js', kind: 'symbol', title: 'Underscore Module', tokens: 20 },
                { id: 'skill:deploy', kind: 'skill', title: 'Deploy Skill', tokens: 30 },
                { id: 'tool:audit_log', kind: 'mcp_tool', title: 'Audit Log Tool', tokens: 25 },
                { id: 'adr:ADR-500', kind: 'adr', title: 'ADR-500', tokens: 15 }
            ],
            edges: [
                { from: 'skill:deploy', to: 'tool:audit_log', type: 'IMPACTS' }
            ]
        });
        assert.equal(syncRes.ok, true);
        assert.equal(syncRes.data.entityCount, 5);

        const skillRule = await adapter.recordActiveRule({
            targetLogicalId: 'skill:deploy',
            decisionLogicalId: 'adr:ADR-500',
            title: 'ADR-500 Deploy Guard',
            effectiveAt: '2026-10-01T00:00:00Z'
        });
        assert.equal(skillRule.ok, true);

        const toolRule = await adapter.recordActiveRule({
            targetLogicalId: 'tool:audit_log',
            decisionLogicalId: 'adr:ADR-501',
            title: 'ADR-501 Audit Rule',
            effectiveAt: '2026-10-02T00:00:00Z'
        });
        assert.equal(toolRule.ok, true);
    });

    it('R02 regression: maps kind rule and rule: prefix to AdrRule', async () => {
        const { mapNodeKindToSelfGraphType, toSelfGraphEntityId } =
            await import('../src/connectors/selfgraph-store.js');

        assert.equal(mapNodeKindToSelfGraphType('rule'), 'AdrRule');
        assert.equal(mapNodeKindToSelfGraphType('RULE'), 'AdrRule');

        const adapter = await createHydraScopeSelfGraphAdapter({
            backend: 'kuzu',
            kuzuPath: path.join(tmpDir, 'r02-rule-mapping.kuzu'),
            namespace: 'hs_r02'
        });
        cleanups.push(() => adapter.close());

        const syncRes = await adapter.syncHydraScopeGraph({
            nodes: [
                { id: 'rule:no-raw-sql', kind: 'rule', title: 'No Raw SQL Rule', tokens: 20 },
                { id: 'file:src/db.js', kind: 'symbol', title: 'DB Module', tokens: 15 }
            ],
            edges: [
                { from: 'rule:no-raw-sql', to: 'file:src/db.js', type: 'GOVERNS' }
            ]
        });
        assert.equal(syncRes.ok, true);
        assert.equal(syncRes.data.warningCount, 0);

        // Also verify un-synced rule: prefix infers AdrRule in recordActiveRule
        const activeRuleRes = await adapter.recordActiveRule({
            targetLogicalId: 'file:src/db.js',
            decisionLogicalId: 'rule:modern-guard',
            title: 'Modern Guard Rule',
            effectiveAt: '2026-12-01T00:00:00Z'
        });
        assert.equal(activeRuleRes.ok, true);
        assert.equal(activeRuleRes.data.warnings.length, 0);
        const modernEntity = activeRuleRes.data.entities.find((e) => e.id.startsWith('adrrule:modern-guard-'));
        assert.ok(modernEntity);
        assert.equal(modernEntity.type, 'AdrRule');
        assert.ok(toSelfGraphEntityId('rule:modern-guard', mapNodeKindToSelfGraphType('rule')).startsWith('adrrule:'));
    });
});
