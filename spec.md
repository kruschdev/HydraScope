# HydraScope Specification (`spec.md`)

> **Track 2 Entry (HydraDB Hackathon)**: *"The context layer for agents, traversing structure instead of burning tokens. One rule: it has to earn its place over a vector store."*

## 1. Problem & Thesis
Coding agents burn `30,000+` tokens per turn stuffing whole files into prompts, or rely on dense vector stores (`top-k` cosine similarity) that fail catastrophically on three structural invariants of real software engineering:
1. **Multi-Hop Blast Radius Blindness (`0%` Lexical Overlap)**: Changing `calculatePartnerFee` breaks `reconcileSoxLedger` 2 hops away (`fee-engine -> settlement-batch -> sox-reconciler`), even though `sox-reconciler` shares zero vocabulary with `"partner fee"`.
2. **Temporal Supersession Poisoning (`Retired ADRs Rank #1`)**: Superseded Architecture Decision Records (`ADR-003: SHA-1 webhook check`) often have higher cosine similarity to a developer prompt than the active replacement (`ADR-014: constant-time HMAC-SHA256`, `SUPERSEDES ADR-003`), causing vector RAG to inject deprecated security rules at rank `#1`.
3. **Cross-Artifact Provenance & Ungrounded Hallucination**: Questions spanning `PR -> Symbol -> Env Key -> Incident` cannot be joined by isolated text chunks, and vector stores always return `top-k` neighbors (`cosine ~0.50`) even when a queried subsystem (e.g., Kafka) does not exist in the architecture.

**HydraScope** compiles codebases (AST symbols, `IMPORTS`, `CALLS`, `READS_ENV`), versioned ADRs (`:SUPERSEDES`, `validFrom`, `retiredAt`), and incidents/PRs (`:TOUCHED`, `:TUNED_IN`) into **HydraDB (`v0.4.0` OpenCypher `:8443`)**, then serves minimum-token structural context slices (`< 900` tokens) with temporal `asOf` time-travel and pre-flight ontology answerability checks over **MCP, CLI, REST API, and an interactive Vector-vs-HydraDB Cockpit**.

---

## 2. Frozen Envelope & Security Invariants
- **`INV-HS-01` (`@krusch/toolkit` Envelopes)**: Every exported engine/connector method and HTTP JSON endpoint returns `{ ok: true, tool, summary, data }` (`okEnvelope`) or `{ ok: false, tool, error: { code, message, details } }` (`errorEnvelope`).
- **`INV-HS-02` (Zero-Leak Public Safety)**: Outbound payloads scrub private RFC1918/Tailscale/loopback IPs, local user-home filesystem paths, emails, and Bearer/secret tokens before slugifying identifiers or returning errors/UI metadata. `.gitignore` excludes `.env`, `data/`, `logs/`, `node_modules/`, `client/dist/`, `GEMINI_INFLIGHT.md`, and `JEAN_SESSION_REVIEW.md`.
- **`INV-HS-03` (Dual-Mode HydraDB `v0.4.0` OpenCypher)**: Every graph write and multi-hop traversal executes real parameterized OpenCypher (`MERGE` + `SET` / `MATCH ... WHERE ... RETURN`) against `ghcr.io/hydra-db/hydradb:0.4.0` (`/v1/graphs/{graph_id}/query`) when configured, scoping `WorkspaceRoot` by `surrogateVertexId(namespace, 'workspace:root')` while mirroring the typed graph in deterministic in-memory/SQLite state so `npx hydrascope bench` and `npm test` (`22/22` tests) also work zero-config offline.
- **`INV-HS-04` (Honest Vector Store Baseline)**: The head-to-head benchmark evaluates a real `1024d` dense cosine vector index (`@krusch/toolkit/embeddings` `snowflake-arctic-embed2:latest` when available, with deterministic character/token n-gram dense L2-normalized embeddings as offline CI fallback, explicitly reporting `embeddingBackend: 'ollama-1024d' | 'deterministic-dense-256d'`).
- **`INV-HS-05` (Temporal Supersession & `asOf` Replay)**: Traversal filters out nodes retired via `:SUPERSEDES` (`retiredAt <= asOf` or `isCurrent === false` when `asOf` is omitted), while preserving historical replay when `asOf` precedes `retiredAt`.

---

## 3. Disjoint Module Architecture & Frozen Exports

### Module A: `src/connectors/hydradb-client.js`
Native OpenCypher HTTP client for `hydra-db/hydradb` (`v0.4.0`).
- `surrogateVertexId(namespace, logicalId)` -> deterministic positive safe integer (`1000..281474976711655` within `Number.MAX_SAFE_INTEGER`, collision-free SHA-256 48-bit integer across Node and Edge shims)
- `decodeHydraCell(cell)` / `decodeHydraQueryResult(payload)`
- `scrubSensitiveStrings(value)`
- `createHydraOpenCypherClient({ baseUrl, token, graphId, cellId, namespace, allowPrivateLan, allowTailscale, timeoutMs, fetchImpl })`:
  - `isConfigured()` -> `boolean`
  - `healthz()` -> Promise<Envelope> (`{ configured, healthy, mode, graphId, latencyMs }`)
  - `queryCypher(cypher, parameters)` -> Promise<Envelope> (`{ columns, rows, records, stats, latencyMs }`)
  - `syncGraphSnapshot({ nodes, edges })` -> Promise<Envelope> (batches `MERGE` statements for nodes and directed edges `:IMPACTS`, `:SUPERSEDES`, `:GOVERNS`, `:READS_ENV`, `:TOUCHED`, `:TUNED_IN` into HydraDB `v0.4.0`, returning `{ liveSynced, mode, nodesWritten, edgesWritten, cypherStatements, latencyMs }`)
  - `traverseMultiHop({ seedIds, maxHops, asOf })` -> Promise<Envelope> (runs parameterized `MATCH (s:GraphNode {id: $seedId})-[:IMPACTS*1..3]->(d:GraphNode) WHERE d.id <> $seedId RETURN ...` + `:GOVERNS` / `:SUPERSEDES` lookup on HydraDB `v0.4.0`, returning `{ liveQueried, mode, cypherUsed, records, latencyMs }`)

### Module B: `src/corpus/fintech-fixture.js` & `src/engines/repo-compiler.js`
1. `src/corpus/fintech-fixture.js`:
   - `FINTECH_BENCHMARK_CORPUS`: Realistic 18-artifact multi-hop engineering workspace (`src/billing/fee-engine.ts`, `src/billing/settlement-batch.ts`, `src/compliance/sox-reconciler.ts`, `src/webhooks/stripe-handler.ts`, `src/webhooks/signature-guard.ts`, `src/queue/retry-worker.ts`, `src/auth/session-middleware.ts`, `infra/worker.env.example`, `docs/adr/ADR-003-webhook-sha1.md` [retired], `docs/adr/ADR-014-webhook-hmac-sha256.md` [supersedes ADR-003], `docs/adr/ADR-004-jwt-localstorage.md` [retired], `docs/adr/ADR-019-httponly-session-rotation.md` [supersedes ADR-004], `docs/invariants/INV-FIN-03-cent-conservation.md`, `docs/incidents/INC-204-redis-stall-drop.md`, `docs/prs/PR-412-batch-payout-rounding.md`, plus realistic distractor docs/modules `docs/pricing-faq.md`, `src/billing/invoice-formatter.ts`, `src/billing/currency-display.ts` that share high lexical overlap with queries!).
   - `BENCHMARK_SCENARIOS`: 8 deterministic evaluation tasks across 4 categories (`blast_radius`, `temporal_supersession`, `cross_artifact_trace`, `ungrounded_trap`), each defining `{ id, category, title, query, asOf, tokenBudget, requiredNodeIds, forbiddenPoisonNodeIds, expectAnswerable, expectedMissingTerms, explanation }`.
2. `src/engines/repo-compiler.js`:
   - `estimateTokens(text)` -> `number` (`Math.ceil(bytes / 4)`)
   - `compileArtifactsToGraph(artifacts, { workspaceName })` -> `{ workspaceName, nodes, edges, ontology, totalRepoTokens }`
   - `compileDirectoryToGraph(targetDir, { maxFiles })` -> scans real `.js/.ts/.jsx/.tsx/.py/.md/.env.example` files on disk, extracting exported symbols, relative `import`/`require`/`from` edges, `process.env.X` / `os.environ` `:READS_ENV` edges, and Markdown `Supersedes:` / `Governs:` frontmatter into the exact same `{ workspaceName, nodes, edges, ontology, totalRepoTokens }` graph model!

### Module C: `src/engines/structural-retriever.js` & `src/engines/vector-benchmark.js`
1. `src/engines/structural-retriever.js`:
   - `checkAnswerable(graph, query)` -> Envelope `{ answerable, groundedTerms, synonymMatches, missingTerms, reason }` (grounds domain nouns/identifiers against `graph.ontology` symbols, node titles, env vars, and synonyms; rejects ungrounded subsystem traps like `"Kafka"`, `"GraphQL"`, `"Kubernetes"` at `0` LLM tokens!)
   - `traverseStructuralContext(graph, { query, asOf, tokenBudget, maxHops, hydraClient })` -> Promise<Envelope> returning `{ answerability, seedNodes, traversedNodes, traversedEdges, retiredBlockedNodes, contextText, tokenCount, fullRepoTokens, tokenSavingsRatio, cypherQuery, hydraExecution }`
   - `supersedeDecisionInGraph(graph, { oldId, newId, title, content, governsIds, effectiveAt, hydraClient })` -> Promise<Envelope> (live mutation adding a new `:Decision` with `:SUPERSEDES` edge to `oldId` and syncing to HydraDB!)
2. `src/engines/vector-benchmark.js`:
   - `buildVectorIndex(graph, { preferOllama, ollamaHost, model })` -> Promise<VectorIndex> (uses `@krusch/toolkit/embeddings` `embedBatch` on configured `OLLAMA_EMBED_HOST` `snowflake-arctic-embed2:latest` with 2.5s timeout and deterministic 256d L2-normalized character/word n-gram fallback)
   - `queryVectorTopK(vectorIndex, query, { topK, tokenBudget })` -> Promise<VectorResult> (`{ rankedChunks, contextText, tokenCount, embeddingBackend, latencyMs }`)
   - `compareQueryHeadToHead({ graph, vectorIndex, hydraClient, query, asOf, tokenBudget, topK })` -> Promise<Envelope> (side-by-side comparison for the UI Arena!)
   - `runBenchmarkSuite({ graph, vectorIndex, hydraClient, scenarios })` -> Promise<Envelope> (executes all 8 scenarios across `Full-Repo Stuffing`, `Dense Vector Top-K`, and `HydraDB Structural Graph`, computing aggregate `criticalRecallPct`, `temporalPoisoningPct`, `hallucinationTrapBlockPct`, `meanTokens`, `tokenReductionVsStuffing`, `tokenReductionVsVector`, and per-scenario breakdowns!)

### Module D: `src/engines/brick-ontology-bridge.js` (4-Axis Brick Ontology Bridge)
Connects HydraScope as Pillar 2 of the [Common Ground · HydraScope · DEADBOLT Ontology Triad](https://krusch.dev/articles/ontological-brick-exchange-deadbolt-common-ground-hydrascope) alongside [`0xANUSHKA/common-ground-8090`](https://github.com/0xANUSHKA/common-ground-8090), [`@krusch/toolkit/brick-exchange`](https://github.com/kruschdev/toolkit), and [`kruschdev/deadbolt`](https://github.com/kruschdev/deadbolt):
- `BRICK_ONTOLOGY_EDGE_TYPES`: Frozen 10-edge schema (`TARGETS_STACK`, `CONSUMES_PORT`, `PRODUCES_PORT`, `BRIDGES_CHANNEL`, `ROUTES_TO_MODEL`, `USES_STACK`, `LISTENS_CHANNEL`, `REQUIRES_PORT`, `SUPERSEDES`, `GOVERNS`) spanning the 4 ontology axes (`SoftwareStack`, `DataPort`, `Channel`, `MoEProfile`).
- `compileExchangeSnapshotToHydraGraph(snapshot, { workspaceName, namespace })` -> compiles sealed brick bundles and org profiles with deterministic 48-bit SHA-256 `surrogateId`s, pre-slugification Zero-Leak scrubbing, qualified `brickId@hash` / 64-hex `sourceHash` `:SUPERSEDES` resolution, same-`orgId` isolation, and cycle guards while preserving repository AST edges in Mode 1.
- `mergeOntologyIntoRepoGraph(repoGraph, ontologyGraph)` -> non-destructively wires `brick:<brickId>@<hash> -[:GOVERNS]-> file:bricks/<brickId>/index.(js|ts)` anchored to repo-root `^bricks/`.
- `syncAndQueryBrickOntology(...)` -> executes 1-hop brick ranking, bounded 2-hop `PRODUCES_PORT -> CONSUMES_PORT` pipeline discovery (`MAX_ONTOLOGY_BRICKS = 512`, `MAX_ONTOLOGY_NODES = 2048`, `MAX_ONTOLOGY_EDGES = 8192`, port-indexed consumers, top-256 cap) with port-namespace collision blocking, `:GOVERNS` -> downstream repository AST caller traversal (`downstreamRepoCallers`), UTC-normalized `asOf` historical lineage filtering, and optional `syncToHydra` (default `true` on explicit ingest/direct sync, `false` inside read-only `runtime.queryBrickOntology` / `POST /api/ontology/query` / `hydrascope_traverse_context`).

### Module E: Choke Points (Wired by Orchestrator)
- `src/server.js`: HTTP API (`GET /api/state`, `POST /api/arena/compare`, `POST /api/benchmark/run`, `POST /api/decisions/supersede`, `POST /api/workspace/ingest-dir`, `POST /api/ontology/ingest`, `POST /api/ontology/query`) + static serving of `client/dist`.
- `src/mcp/hydrascope-mcp.js`: 6-tool stdio MCP server (`@krusch/toolkit/mcp` `defineMcpTool` + `createMcpServer`, 4-boolean annotations, `HYDRASCOPE_MCP_TOOLS.length === 6`).
- `bin/hydrascope.js`: Zero-boilerplate CLI (`defineCli` from `@krusch/toolkit/cli`: `bench`, `query`, `check`, `ingest`, `mcp`, `serve`).
- `client/src/App.jsx`, `client/src/components/HydraScopeCockpit.jsx`, `client/src/components/CompareTab.jsx`, & `client/src/components/BenchmarksAndStudioTabs.jsx`: Minimal 3-tab (`Compare`, `Benchmarks`, `Studio`) prompt-first dark UI with 4 plain-English example presets, 3-stat verdict bar, side-by-side Vector Search vs. HydraDB Graph results, 3-step SVG dependency diagram, unified 8-task + 64-tool continual benchmarks, ADR supersession studio, and collapsible technical inspectors.

## Polyglot repository graph (STATUS: FROZEN 2026-12-22 UTC)

- Preserve compileArtifactsToGraph(artifacts, options) -> graph and compileDirectoryToGraph(targetDir, options) -> { ok, tool, summary, data } or the existing error envelope. Preserve maxFiles 1–4000, runtime root restrictions and explicit symbols. Keep dependency -> caller IMPACTS and reader -> known environment READS_ENV. Compiler metadata must never consume node slots or appear as content.
- Each scanner returns { symbols, imports, env } arrays. Use linear lexical passes, skip comments and literal decoys, avoid dynamic object keys and resolve only known nodes. WASM and fallback must agree on supported forms. No disk reads from in-memory artifacts or specifiers. Bound config inheritance and references to eight hops, ignore cycles and malformed metadata, reject traversal and symlinks. Never invent external package links.
- Independent modules under src/engines and matching tests: typescript.js and tests/typescript-compiler.test.js for JS/TS syntax and env, python.js and tests/python-compiler.test.js for Python syntax, stubs and package index, typescript-resolution.js for JSONC scopes, aliases, package entries and imports.
- Orchestrator owns spec.md, src/engines/repo-compiler.js, src/engines/structural-retriever.js, src/runtime.js, src/mcp/hydrascope-mcp.js, bin/hydrascope.js and tests/kotlin-compiler.test.js. Preserve Kotlin resolution and data packages, support quoted path segments and generic receivers. Keep readiness changes separate.
- Verify both modes, real read-only repositories, isolated imports, malformed and adversarial input, syntax, full tests, Lego and leak checks, two-hop compatibility and independent audits before commit.


## TS-to-HTML Surface Graph — STATUS: FROZEN 2026-12-22T17:10:00-08:00

Build a deterministic, `$0` LLM-cost, `<250ms` **TS-to-HTML Surface Graph** in HydraScope that proves 1:1 structural parity between TypeScript source graphs and exported single-file HTML artifacts across:
1. **3D Spatial Map Viewers** (`out/<slug>-3d-spatial-map.html`, `emitterMode: "bun_bundle"`, payload via `window.__EXAMPLE_DATA__`, global `window.__citrusViewer`).
2. **Folio Editorial Portfolio** (`index.html` / `<slug>-folio.html`, `emitterMode: "template_emitter"`, payload via `<script id="folio-inline-assets" type="application/json">`, CSS selectors in `design-system/tokens.ts`, `postMessage` via `sendViewerCommand`).
3. **Folio Presentation Deck** (`deck.html`, `emitterMode: "template_emitter"`, `[data-deck-*]` & `.deck-slide`).
4. **Selections Companion** (`selections.html`, `emitterMode: "template_emitter"`, payload via `<script id="selections-bootstrap" type="application/json">`, `<iframe id="viewerFrame" src="...">`, `data-vcmd` / `postMessage` into the 3D viewer).

---

## Frozen Invariants (Non-Negotiable)
- **INV-HS-HTML-01 (Sidecar-Only, Zero HTML Bloat, Zero Leaks):** Write provenance to sibling `<htmlPath>.hydrascope-manifest.json` only (never bloat the standalone `.html`). Store workspace-relative POSIX paths only; pass all outputs through `scrubSensitiveText` / `scrubSensitiveStrings` (`INV-HS-02`). Enforce `lstatSync` symlink rejection + `isInsideRoot` containment on all paths.
- **INV-HS-HTML-02 (6-Tool MCP Invariant):** Keep `HYDRASCOPE_MCP_TOOLS.length === 6` strictly. Auto-hydrate discovered `*.hydrascope-manifest.json` files during `hydrascope_ingest_directory` (or via optional flag) so `hydrascope_traverse_context` walks TS -> HTML without adding a 7th MCP tool.
- **INV-HS-HTML-03 (Fail-Closed Severity Split):**
  - **P0 (`ERROR`, fails `verifyHtmlSurfaceParity`):**
    1. Missing **required** DOM ID (`getElementById('x')!`, non-null `as HTML*`, or unguarded `getElementById('x').prop`) absent from static HTML and not created via `:CREATES_DOM`.
    2. Missing payload key read from `window.__*_DATA__` or missing `<script id="..." type="application/json">` container/key (`#folio-inline-assets`, `#selections-bootstrap`).
    3. Broken cross-surface link: `<iframe src="...">` target HTML missing on disk, OR a `postMessage` command (`setFolioMood`, `setPreset`, `setWallMode`, etc.) sent with no matching handler in the target viewer's TS graph.
    4. **Stale HTML:** Current on-disk SHA-256 of any `sourceModules[]`, `dataInputs[]`, or the `.html` itself differs from the sidecar manifest.
    5. Missing `window.__citrusViewer.<method>` called by render/verification scripts.
  - **P1 (`WARNING`, blocking only under `--strict`):**
    1. Missing optional/nullable DOM ID (`| null`, guarded `if (el)`, `?.`).
    2. Orphan static interactive HTML control (button/input with `id` or `data-*` action attribute never bound by JS or styled by CSS).
    3. Unmatched CSS `[data-*]` selector from `tokens.ts` (`body[data-mode="..."]`, `[data-section-id="..."]`).
    4. Unused payload key serialized into `window.__*_DATA__` or JSON `<script>` block.
- **INV-HS-HTML-04 (Dynamic DOM Exclusion):** Extract dynamic DOM creation (`createElement`, `.id = '...'`, `setAttribute('data-...', ...)`, template-HTML `id="..."`/`data-*="..."` injected into container elements like `#paletteGrid` or `#optionList`) as `:CREATES_DOM` edges so dynamically mounted HUDs (`tweaks-drawer.ts`, `redline-markup-overlay.ts`, `companion-renderer.ts`) produce zero false positives.
- **INV-HS-HTML-05 (HydraDB v0.4.0 & Offline Parity):** Deterministic 48-bit `surrogateVertexId`, standalone `MERGE` property maps (no trailing `SET` or `DETACH DELETE`), `@krusch/toolkit/http` `okEnvelope`/`errorEnvelope`, full offline `embedded_graph_fallback`.
- **INV-HS-HTML-06 (Zero `eval`, `<250ms` on 20–60 MB HTML):** Never `eval` HTML scripts. Use linear scanning + brace-depth top-level key extraction so multi-MB embedded base64 GLBs/PNGs are skipped in O(n) without parsing megabytes of base64 into objects (`MAX_HTML_BYTES = 128 * 1024 * 1024`).

---

## Sidecar Manifest Schema (`hydrascope-html-manifest/1`)
```json
{
  "schemaVersion": "hydrascope-html-manifest/1",
  "surfaceKind": "spatial-viewer | folio-editorial | folio-deck | folio-selections",
  "emitterMode": "bun_bundle | template_emitter",
  "builtAt": "ISO-8601",
  "projectId": "<slug>",
  "variant": "new-construction | pre-remodel | after-remodel",
  "builderFile": "<relPath>",
  "entrypoint": "<relPath>",
  "htmlPath": "<relPath>",
  "htmlSha256": "<64-hex>",
  "htmlBytes": 0,
  "scriptBundleSha256": "<64-hex>",
  "payloadSources": [
    { "kind": "window_global | json_script_id", "container": "__EXAMPLE_DATA__ | selections-bootstrap | folio-inline-assets", "keys": [] }
  ],
  "embeddedIframes": [
    { "iframeId": "viewerFrame", "relSrc": "../out/clark-3d-spatial-map.html" }
  ],
  "sourceModules": [
    { "relPath": "<relPath>", "bytes": 0, "sha256": "<64-hex>", "isEntrypoint": true }
  ],
  "dataInputs": [
    { "relPath": "<relPath>", "sha256": "<64-hex>" }
  ]
}
```

---

## Frozen Edge Types (`HTML_SURFACE_EDGE_TYPES`)
`BUNDLES_INTO`, `FEEDS_EXPORT`, `EMBEDS_IFRAME`, `EMITS_DOM`, `CONTAINS_DOM`, `BINDS_DOM`, `CREATES_DOM`, `STYLES_DOM`, `EMITS_PAYLOAD`, `CONTAINS_PAYLOAD`, `READS_PAYLOAD`, `SENDS_POSTMESSAGE`, `HANDLES_POSTMESSAGE`, `EXPOSES_GLOBAL`, `CALLS_GLOBAL`.

---

## Ordered Implementation Steps

### Part 1: HydraScope Engine (`src/engines/html-surface-graph.js` + wiring)
1. **Create `src/engines/html-surface-graph.js`:**
   - Export `HTML_SURFACE_EDGE_TYPES`, `MAX_HTML_BYTES`, `parseExportedViewerHtml(htmlText, relHtmlPath)`, `extractTsDomAndPayloadContracts(fileEntries)`, `compileHtmlSurfaceGraph({ repoGraph, workspaceRoot, htmlPaths, manifestPaths })`, `verifyHtmlSurfaceParity(surfaceGraph, { strict = false })`, and `traceTsChangeToHtml(surfaceGraph, changedRelPaths)`.
   - `parseExportedViewerHtml`:
     - Extract inline `<style>` `[data-*]` selectors before stripping `<style>` bodies.
     - Extract `<script id="..." type="application/json">` blocks (top-level keys via bounded brace-depth scanner).
     - Extract `window.(__[A-Z0-9_]+__)\s*=\s*\{` top-level keys via bounded brace-depth scanner (skip string/base64 values cleanly without `JSON.parse` on multi-MB blobs).
     - For template-emitted inline `<script>` blocks, also extract DOM bindings (`getElementById`, `querySelector(All)`, `data-vcmd`, `sendViewerCommand`) and dynamic `:CREATES_DOM` creations.
     - Strip `<style>` and `<script>` bodies, then extract static `id="..."` (tagName + interactive flag), `data-*="..."`, and `<iframe id="..." src="...">`.
     - Compute `htmlSha256` and `scriptBundleSha256`.
   - `extractTsDomAndPayloadContracts`:
     - Linear comment-skipping scan over TS/JS entries extracting required vs optional `getElementById`, `querySelector(All)` `#id`/`[data-*]`, `:CREATES_DOM`, CSS token `[data-*]` selectors (`tokens.ts`), payload reads (`const DATA = window.__EXAMPLE_DATA__` alias + destructuring + property reads + `JSON.parse(document.getElementById('...').textContent)`), `postMessage` senders (`data-vcmd`, `sendViewerCommand`, `postMessage`) and handlers (`window.addEventListener('message', ...)` / `case '...'` / `if (cmd === '...')`), and `window.__citrusViewer` method definitions & calls.
   - `compileHtmlSurfaceGraph`:
     - Validate all paths via `lstatSync` + `realpathSync` containment (`INV-HS-02`).
     - Support multi-HTML workspaces so `selections.html` -> `EMBEDS_IFRAME` -> `clark-3d-spatial-map.html` and cross-surface `SENDS_POSTMESSAGE` -> `HANDLES_POSTMESSAGE` resolve in one graph.
     - Verify live SHA-256 of every `sourceModules[]`, `dataInputs[]`, and `.html` file against the manifest to populate `stale` and `driftFiles[]`.
   - `verifyHtmlSurfaceParity` & `traceTsChangeToHtml`:
     - Return `okEnvelope` / `errorEnvelope` with `{ passed, strict, stale, errors, warnings, stats, driftFiles, missingRequiredDom, missingOptionalDom, orphanHtmlControls, missingPayloadKeys, unusedPayloadKeys, brokenIframes, unmatchedPostMessages, unmatchedGlobals }`.
2. **Wire `src/runtime.js`, `src/server.js`, and `bin/hydrascope.js`:**
   - Add `ingestHtmlSurface`, `verifyHtmlSurface`, and `traceHtmlImpact` to `src/runtime.js` (serialized under `withMutationLock`, scrubbed via `INV-HS-02`).
   - Auto-discover `*.hydrascope-manifest.json` in `out/` and `folio/` during `ingestDirectory` (best-effort, non-fatal if absent) and merge HTML surface nodes/edges so `hydrascope_traverse_context` walks TS -> HTML automatically while preserving `HYDRASCOPE_MCP_TOOLS.length === 6`.
   - Add CLI subcommand `verify-html` in `bin/hydrascope.js`: `node bin/hydrascope.js verify-html <projectDir> [--html <relPath>] [--strict] [--json]`.
3. **Write `tests/html-surface-graph.test.js`:**
   - Cover all 8 test scenarios: (1) Spatial Viewer 1:1 match (`bun_bundle`), (2) Folio Editorial + Deck + Selections 1:1 match (`template_emitter` + `tokens.ts` CSS), (3) cross-surface `<iframe>` & `postMessage` mismatch (`P0`), (4) missing required DOM ID (`P0`) vs nullable (`P1`) vs `:CREATES_DOM` (0 false positives), (5) missing `window.__EXAMPLE_DATA__` and `<script type="application/json">` payload key (`P0`), (6) stale `.ts`/`.json` SHA-256 detection (`P0`), (7) 2-hop reverse blast radius `traceTsChangeToHtml`, (8) 25 MB mock GLB/data-URI HTML `<250ms` + path traversal/symlink rejection (`INV-HS-02`).

### Part 2: Spatial Viewer Kit Pilot (`projects/pascal-spatial-viewer-kit`)
1. Inspect `projects/pascal-spatial-viewer-kit/package.json` and `template/src/build-3d-viewer.ts`.
2. Create `projects/pascal-spatial-viewer-kit/src/hydrascope-manifest-plugin.ts`:
   - `createHydraScopeBundlePlugin({ workspaceRoot })`: Bun `onLoad` plugin recording workspace `.ts`/`.tsx`/`.js`/`.mjs` modules (excluding `node_modules/`), `relPath`, `bytes`, and `sha256`.
   - `writeHydraScopeHtmlManifest(options)`: writes `<htmlPath>.hydrascope-manifest.json` matching `hydrascope-html-manifest/1` (zero host path leaks).
3. Export `"./hydrascope-manifest": "./src/hydrascope-manifest-plugin.ts"` in `package.json`, wire into `template/src/build-3d-viewer.ts`, and add unit tests in `src/__tests__/`.

### Part 3: Folio Engine Integration (`projects/pascal-folio-engine`)
1. Inspect `src/publisher/exporters.ts`, `src/selections/exporter.ts`, `src/selections/companion-renderer.ts`, and `src/verify/folio-verifier.ts`.
2. Add a small shared helper (e.g., `src/publisher/hydrascope-manifest.ts`) that emits `<htmlPath>.hydrascope-manifest.json` (`emitterMode: "template_emitter"`) alongside exported Editorial Folio, Presentation Deck, and Selections Companion HTML files, capturing `sourceModules[]`, `payloadSources[]`, `embeddedIframes[]`, and `dataInputs[]`.
3. Add a non-breaking manifest/contract check hook in `src/verify/folio-verifier.ts` and add regression tests in `src/__tests__/`.

---


### Integration decisions and ownership
Use { ok, tool, summary, data } envelopes for verification, trace and runtime, including failures. compileHtmlSurfaceGraph returns a graph with nodes, edges and surface findings. Reject malformed or unsafe provenance. Empty discovery leaves normal repo ingestion alone. Hash UTF-8 raw script bodies in document order concatenated without separators, including JSON. No duplicate HTML, no executable payload evaluation. Resolve all manifest paths against the supplied workspace, iframe URLs relative to their HTML. Distinguish absent optional embedded assets from required containers. Handle real slug-prefixed deck and selections companion output paths in publisher/exporters.ts.
Disjoint leases: viewer plugin + test, folio helper + test, graph engine + test. Parent owns all remaining wiring including package exports, runtime, server, CLI, viewer builder, folio publisher and verifier.

Implementation note: src/engines/html-digest-worker.js computes the same whole-file SHA-256 concurrently for large UTF-8 inputs. The parent owns this helper and the selections state test fixture correction.

### Astra audit remediation — STATUS: FROZEN 2026-12-22
Preserve /1, the existing six MCP tools, digest semantics and all original finding levels. Use local offline analysis. Validate before publication, capture consumed bytes, reject changed/deleted inputs and symlink destinations, omit private sidecars from public distributions. Use a common root and trusted input inventories. Unverifiable detached publication must never claim parity. Keep viewer runtime functionality separate from provenance. Support all eight actual Folio commands via validated parent-frame messages, compatible payloads and regression tests. Keep provenance outside HTML.
Disjoint implementations: html-ts-contracts.js plus tests/html-ts-contracts.test.js exports extractTsDomAndPayloadContracts(entries) returning existing {bindings, creates, reads, styles, calls, exposes, handles, sends} plus optional targetedSends. Viewer manifest plugin and builder own checked reads and publication. Folio publisher and helper own safe publication, privacy, portable manifests and verification. All envelopes retain {ok,tool,summary,data}. Orchestrator owns remaining graph, digest, runtime and watcher changes, graph/producer tests, Folio verifier integration, and viewer command bridge + template wiring. Apply only to the three pilot worktrees. Test the original adversarial fixtures and re-audit without pushing.

### Final Hardening Remediation — STATUS: FROZEN 2026-12-22
- **Disjoint File Ownership**:
  - **Agent A (`hydrascope-delta-watcher`)**: `src/engines/html-surface-graph.js`, `src/engines/html-ts-contracts.js`, `src/engines/html-digest-worker.js`, `src/engines/workspace-watcher.js`, `tests/html-surface-graph.test.js`, `tests/html-ts-contracts.test.js`.
  - **Agent B (`pascal-spatial-viewer-kit`)**: `src/hydrascope-manifest-plugin.ts`, `src/__tests__/hydrascope-manifest.test.ts`, `src/__tests__/folio-viewer-bridge.test.ts`, `template/src/folio-viewer-bridge.ts`, `template/src/viewer-app.ts`, `template/src/build-3d-viewer.ts`, `src/__tests__/scene-snapshot.test.ts` (minimal type fix only, do not stage), `src/__tests__/three-mep-cad-assembler.test.ts` (minimal type fix only), `template/tsconfig.json`.
  - **Agent C (`pascal-folio-engine`)**: `src/publisher/hydrascope-manifest.ts`, `src/publisher/exporters.ts`, `src/publisher/interactive-runtime.ts`, `src/selections/companion-renderer.ts`, `src/verify/folio-verifier.ts`, `src/__tests__/hydrascope-manifest.test.ts`, `src/__tests__/folio-engine.test.ts`, `src/__tests__/selections-engine.test.ts`.
  - **Orchestrator choke points**: `src/runtime.js`, `src/server.js`, `bin/hydrascope.js`, `spec.md`, isolated Clark+Folio integration, browser verification, local referees, and scoped local commits.
- **Preserved Invariants**: `hydrascope-html-manifest/1` compatibility, `HYDRASCOPE_MCP_TOOLS.length === 6`, `MAX_HTML_BYTES = 128 MiB`, `<250 ms` parser target, sidecar-only provenance, zero warning suppression or strict-mode weakening, zero fabricated DOM elements or artificial payload reads, zero edits to primary `projects/hydrascope`, `projects/clark-spatial-map`, `scripts/build-house.mjs`, or `projects/roughin-platform-stack`. Local commits only (`kruschdev <kruschdev@users.noreply.github.com>`); no push, no PR, no deploy.
