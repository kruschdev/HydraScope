# Changelog

All notable changes to `hydrascope` are documented in this file.

## [0.1.3] - 2026-12-31

### Added
- Incremental delta workspace watcher and TypeScript-to-HTML surface parity graph with the `hydrascope verify-html` CLI command (PR #1, `01f504f`).
- First-class Kotlin, TypeScript (`tsconfig`/workspace), and Python package graph compilation (`e0f7498`).
- KITE premise-gate and entity-merge API routes plus Ratchet governance checks (`16d2f21`).
- `@krusch/toolkit` composite readiness, recall fusion, and recall delta routes (`437f9ac`).

### Changed
- Declared `tree-sitter-wasms` and `web-tree-sitter` as optional peer dependencies and resolved WASM grammars from the repository root (`b09a191`).
- Upgraded GitHub Actions workflow actions to v7 (Node 24) and cleaned up unused helpers (`870e961`).
- Synchronized package, CLI, HTTP server, edge worker, and official MCP Registry (`server.json`) version metadata to `0.1.3`.

### Fixed
- Hardened compiler, ontology, runtime, edge worker, MCP server, and cockpit across a 7-round dual-family audit loop (PR #2, `b4a83e7`), reducing P0 findings to 0 across all 3 lenses with Lens 2 and Lens 3 double-locked.
- Scrubbed active graph outputs returned by `runtime.getGraph()` (`b06d76c`).
- Guarded `ensureVectorIndex` in the edge worker against concurrent mutations and snapshotted graph reads (`8c6724e`).
- Terminated `ffmpeg` child processes cleanly in `generate-loom-video` `finally` blocks (`c68c4a4`).

## [0.1.2] - 2026-11-23

### Added
- Added `mcpName` (`dev.krusch/hydrascope`) and `2025-12-11` `server.json` manifest for official MCP Registry publishing (`e815422`).
- Added HydraDB bi-temporal metric-to-surface slot propagation engine (`portfolio-metric-graph.js`, `0069829`).

### Changed
- Made `kuzu` an optional peerDependency and updated `@krusch/toolkit` (`aeaada1`).
- Resolved `@hydradb/selfgraph` over an HTTPS tarball and excluded `client/node_modules` from the published package (`21e43c0`).

### Fixed
- Hardened ontology query side effects, 2-hop scale handling, and deterministic edge IDs (`b9485cf`).
