/**
 * @module engines/structural-retriever
 * @description Pre-flight ontology answerability gate, temporal `asOf` active-node filter,
 * multi-hop structural BFS + `:GOVERNS` / `:SUPERSEDES` resolver, and live decision
 * supersession mutator for HydraScope (`INV-HS-01..05`).
 */

import { okEnvelope, errorEnvelope } from '@krusch/toolkit/http';
import { FORBIDDEN_OBJECT_KEYS, scrubSensitiveText } from '../utils/scrubber.js';
import {
    isValidIsoDate,
    normalizeIsoDateOrTimestamp,
    validateOptionalAsOf,
    validateSupersedePayload,
    MAX_CUSTOM_DECISIONS,
    MAX_QUERY_CHARS
} from '../utils/validation.js';

const PATH_NOISE = new Set(['src', 'docs', 'md', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'pyi', 'kt', 'kts']);

const STOP_AND_FRAMING_WORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'before', 'after',
    'between', 'both', 'by', 'can', 'could', 'did', 'do', 'does', 'doing', 'done',
    'down', 'during', 'each', 'either', 'for', 'from', 'further', 'had', 'has',
    'have', 'having', 'here', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its',
    'just', 'may', 'might', 'more', 'most', 'must', 'my', 'need', 'needs', 'needed',
    'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once', 'only', 'or', 'other',
    'our', 'ours', 'out', 'over', 'own', 'per', 'same', 'shall', 'should', 'so',
    'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
    'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'upon',
    'us', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while',
    'who', 'whom', 'why', 'will', 'with', 'within', 'without', 'would', 'you', 'your',
    // Generic engineering imperative / question framing words
    'update', 'updating', 'updated', 'change', 'changing', 'changed', 'implement',
    'implementing', 'modify', 'modifying', 'refactor', 'refactoring', 'touch',
    'touching', 'touched', 'verify', 'verifying', 'verification', 'trace', 'tracing',
    'break', 'breaking', 'broken', 'downstream', 'upstream', 'accounting', 'check',
    'checks', 'checking', 'impact', 'impacts', 'impacted', 'affect', 'affects',
    'affected', 'setting', 'settings', 'control', 'controls', 'controlled',
    'threshold', 'thresholds', 'scale', 'scales', 'scaling', 'manifest', 'manifests',
    'group', 'groups', 'lag', 'item', 'items', 'browser', 'incoming', 'outgoing',
    'current', 'currently', 'active', 'retired', 'legacy', 'old', 'new', 'latest',
    'safe', 'safely', 'ensure', 'make', 'sure', 'handle', 'handles', 'handling',
    'store', 'storing', 'stored', 'use', 'uses', 'using', 'used', 'work', 'works',
    'working', 'configure', 'configured', 'configuration', 'rule', 'rules', 'policy',
    'policies', 'module', 'modules', 'file', 'files', 'function', 'functions',
    'method', 'methods', 'code', 'codebase', 'system', 'service', 'services',
    'architecture', 'decision', 'decisions', 'record', 'records', 'invariant',
    'invariants', 'postmortem', 'incident', 'incidents', 'blast', 'radius',
    'tuned', 'tuning', 'tune', 'happens', 'happen', 'find', 'show', 'list',
    'explain', 'tell', 'govern', 'governs', 'governed', 'allow', 'allowed',
    'prevent', 'prevents', 'stop', 'stops', 'year', 'end', 'user', 'users',
]);

const EXTERNAL_SUBSYSTEM_TERMS = new Set([
    'kafka', 'zookeeper', 'pulsar', 'rabbitmq', 'activemq', 'nats', 'kinesis', 'sqs', 'sns',
    'kubernetes', 'k8s', 'kubectl', 'helm', 'horizontalpodautoscaler', 'hpa', 'istio',
    'envoy', 'linkerd', 'nomad', 'openshift', 'eks', 'gke', 'aks',
    'graphql', 'apollo', 'grpc', 'protobuf', 'trpc', 'soap',
    'mongodb', 'mongoose', 'cassandra', 'scylladb', 'dynamodb', 'couchbase', 'neo4j',
    'arangodb', 'cockroachdb', 'clickhouse', 'bigquery', 'redshift', 'spanner',
    'elasticsearch', 'opensearch', 'solr', 'algolia', 'meilisearch', 'pinecone',
    'weaviate', 'qdrant', 'milvus', 'chromadb',
    'terraform', 'ansible', 'pulumi', 'cloudformation',
    'celery', 'temporal', 'airflow', 'dagster', 'prefect', 'flink', 'hadoop',
    'memcached', 'etcd', 'consul', 'vault', 'keycloak', 'auth0', 'okta', 'cognito',
    'supabase', 'firebase', 'prisma', 'typeorm', 'sequelize', 'drizzle',
]);

const COMMON_ECOSYSTEM_PASCAL_WORDS = new Set([
    'javascript', 'typescript', 'ecmascript', 'nodejs', 'nextjs', 'nuxtjs', 'vuejs',
    'reactjs', 'angularjs', 'sveltekit', 'fastapi', 'github', 'gitlab', 'bitbucket',
    'macos', 'ios', 'ipad', 'iphone', 'android', 'oauth', 'openid', 'websocket',
    'websockets', 'webpack', 'esbuild', 'postcss', 'tailwind', 'bootstrap', 'pytorch',
    'tensorflow', 'playwright', 'puppeteer', 'pytest', 'linkedin', 'youtube', 'devops',
    'devsecops', 'openapi', 'dockerfile', 'makefile', 'powershell', 'markdown',
    'filesystem', 'localhost', 'middleware', 'endpoint', 'endpoints', 'callback',
    'callbacks', 'timestamp', 'timestamps', 'database', 'databases', 'username',
    'password', 'hostname', 'pathname', 'filepath', 'frontend', 'backend', 'fullstack',
    'codebase', 'workflow', 'workflows', 'webhook', 'webhooks', 'timeout', 'timeouts',
    'rollback', 'rollouts', 'rollout', 'failover', 'hotfix', 'lifecycle', 'runtime',
    'readonly', 'readme', 'changelog', 'roadmap', 'runbook', 'postmortem', 'playbook',
    'dashboard', 'workspace', 'quickstart', 'benchmark', 'benchmarks', 'bytecode',
    'stacktrace', 'devtools', 'sysadmin', 'checksum', 'fingerprint', 'handshake',
    'heartbeat', 'deadlock', 'hashmap', 'hashtable',
]);

const DECISION_NODE_KINDS = new Set(['decision', 'adr', 'rule', 'invariant']);

function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(lowerText, phrase) {
    if (!lowerText || !phrase) return false;
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(phrase)}(?![a-z0-9_])`, 'i');
    return re.test(lowerText);
}

function truncateUtf8ByBytes(text, maxBytes) {
    if (!text || maxBytes <= 0) return '';
    const str = String(text);
    if (UTF8_ENCODER.encode(str).byteLength <= maxBytes) return str;
    let low = 0;
    let high = str.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (UTF8_ENCODER.encode(str.slice(0, mid)).byteLength <= maxBytes) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    if (low > 0 && low < str.length) {
        const prev = str.charCodeAt(low - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) {
            low -= 1;
        }
    }
    return str.slice(0, low);
}

const FORWARD_TRAVERSAL_TYPES = new Set([
    'IMPACTS',
    'CALLS',
    'IMPORTS',
    'READS_ENV',
    'TOUCHED',
    'TUNED_IN',
    'DEFINES',
    'CONTAINS',
]);

const REVERSE_TRAVERSAL_TYPES = new Set([
    'TUNED_IN',
    'READS_ENV',
    'TOUCHED',
    'CALLS',
    'IMPORTS',
    'DEFINES',
    'CONTAINS',
]);

/**
 * Estimate UTF-8 token count deterministically (~4 bytes per token).
 *
 * @param {string} text
 * @returns {number}
 */
const UTF8_ENCODER = new TextEncoder();

export function estimateStructuralTokens(text) {
    if (!text) return 0;
    return Math.ceil(UTF8_ENCODER.encode(String(text)).byteLength / 4);
}

/**
 * Scrub private RFC1918/Tailscale/loopback IPs, local user-home paths, emails, and Bearer tokens (`INV-HS-02`).
 *
 * @param {unknown} raw
 * @returns {string}
 */
function scrubSafeText(raw) {
    return scrubSensitiveText(raw);
}

/**
 * Lightweight deterministic English morphological stemmer for lowercase domain nouns.
 *
 * @param {string} token
 * @returns {string}
 */
function stemDomainWord(token) {
    const w = String(token || '').toLowerCase();
    if (w.length <= 3 || EXTERNAL_SUBSYSTEM_TERMS.has(w)) return w;
    if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
    if (w.endsWith('ches') || w.endsWith('shes') || w.endsWith('xes') || w.endsWith('zes') || w.endsWith('ses')) {
        return w.slice(0, -2);
    }
    if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
    if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
    if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) {
        return w.slice(0, -1);
    }
    return w;
}

/**
 * Split camelCase, PascalCase, snake_case, and kebab-case identifiers into lowercase sub-words.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function splitIdentifierParts(raw) {
    const text = String(raw || '');
    if (!text) return [];
    const expanded = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
        .replace(/[/_.:-]+/g, ' ');
    return (expanded.toLowerCase().match(/[a-z0-9]{2,}/g) || []);
}

/**
 * Normalize a node ID by stripping common type prefixes (`sym:`, `file:`, `adr:`, `decision:`, `env:`, `inc:`, `pr:`, `inv:`).
 *
 * @param {string} id
 * @returns {string}
 */
function bareLogicalId(id) {
    return String(id || '').replace(/^[a-z_]+:/i, '').trim();
}

/**
 * Build a fast ontology + node grounding lookup index from `graph`.
 *
 * @param {object} graph
 */
function buildOntologyIndex(graph) {
    const exactTerms = new Map();
    const stemmedTerms = new Map();
    const synonyms = new Map();
    const nodeById = new Map();
    const bareIdToNodeId = new Map();

    const addTerm = (term, nodeId = null, skipNoise = false) => {
        const clean = String(term || '').trim().toLowerCase();
        if (!clean || clean.length < 2) return;
        if (skipNoise && PATH_NOISE.has(clean)) return;
        let exactSet = exactTerms.get(clean);
        if (!exactSet) {
            exactSet = new Set();
            exactTerms.set(clean, exactSet);
        }
        if (nodeId) exactSet.add(nodeId);

        if (!EXTERNAL_SUBSYSTEM_TERMS.has(clean)) {
            const stemmed = stemDomainWord(clean);
            if (stemmed && stemmed.length >= 3 && !(skipNoise && PATH_NOISE.has(stemmed))) {
                let stemSet = stemmedTerms.get(stemmed);
                if (!stemSet) {
                    stemSet = new Set();
                    stemmedTerms.set(stemmed, stemSet);
                }
                if (nodeId) stemSet.add(nodeId);
            }
        }
    };

    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    for (const node of nodes) {
        if (!node || !node.id) continue;
        nodeById.set(node.id, node);
        const bare = bareLogicalId(node.id);
        if (bare) {
            bareIdToNodeId.set(bare.toLowerCase(), node.id);
            addTerm(bare, node.id, true);
            for (const part of splitIdentifierParts(bare)) {
                addTerm(part, node.id, true);
            }
        }
        addTerm(node.id, node.id, true);

        if (node.path) {
            addTerm(node.path, node.id, true);
            const base = String(node.path).split('/').pop() || '';
            if (base) {
                addTerm(base, node.id, true);
                addTerm(base.replace(/(?:\.d)?\.[^.]+$/, ''), node.id, true);
            }
            for (const part of splitIdentifierParts(node.path)) {
                if (!PATH_NOISE.has(part)) {
                    addTerm(part, node.id, true);
                }
            }
        }

        if (node.title) {
            for (const tok of (String(node.title).toLowerCase().match(/[a-z0-9_-]{2,}/g) || [])) {
                addTerm(tok, node.id, true);
            }
            for (const part of splitIdentifierParts(node.title)) {
                addTerm(part, node.id, true);
            }
        }

        if (Array.isArray(node.symbols)) {
            for (const sym of node.symbols) {
                addTerm(sym, node.id, true);
                for (const part of splitIdentifierParts(sym)) {
                    addTerm(part, node.id, true);
                }
            }
        }

        if (Array.isArray(node.synonyms)) {
            for (const syn of node.synonyms) {
                const key = String(syn || '').trim().toLowerCase();
                if (!key || PATH_NOISE.has(key)) continue;
                synonyms.set(key, node.id);
                for (const part of splitIdentifierParts(key)) {
                    addTerm(part, node.id, true);
                }
            }
        }

        if (node.content) {
            const contentStr = String(node.content);
            const artifactIds = new Set(contentStr.match(/\b(?:ADR|INC|PR|INV)-[A-Za-z0-9_-]+\b/g) || []);
            for (const aid of artifactIds) addTerm(aid, node.id);
            const envVars = new Set(contentStr.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) || []);
            for (const envKey of envVars) {
                addTerm(envKey, node.id);
                for (const part of splitIdentifierParts(envKey)) {
                    addTerm(part, node.id, true);
                }
            }
            const camelTokens = new Set(contentStr.match(/\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b/g) || []);
            for (const ct of camelTokens) {
                addTerm(ct, node.id);
                for (const part of splitIdentifierParts(ct)) {
                    addTerm(part, node.id, true);
                }
            }
            const contentWords = new Set(contentStr.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || []);
            for (const cw of contentWords) {
                if (!STOP_AND_FRAMING_WORDS.has(cw) && !EXTERNAL_SUBSYSTEM_TERMS.has(cw) && !PATH_NOISE.has(cw)) {
                    addTerm(cw, node.id, true);
                }
            }
        }
    }

    const ont = graph?.ontology || {};
    if (Array.isArray(ont.terms)) {
        for (const term of ont.terms) {
            if (typeof term === 'string' && !FORBIDDEN_OBJECT_KEYS.has(term) && !PATH_NOISE.has(term.toLowerCase())) {
                addTerm(term, null, true);
            }
        }
    } else if (ont.terms && typeof ont.terms === 'object') {
        for (const [term, mapped] of Object.entries(ont.terms)) {
            if (FORBIDDEN_OBJECT_KEYS.has(term) || PATH_NOISE.has(term.toLowerCase())) continue;
            if (Array.isArray(mapped)) {
                if (mapped.length === 0) addTerm(term, null, true);
                for (const id of mapped) addTerm(term, id, true);
            } else if (typeof mapped === 'string') {
                addTerm(term, mapped, true);
            } else if (mapped) {
                addTerm(term, null, true);
            }
        }
    }

    if (Array.isArray(ont.knownConcepts)) {
        for (const concept of ont.knownConcepts) {
            addTerm(concept, null, true);
            for (const part of splitIdentifierParts(concept)) {
                addTerm(part, null, true);
            }
        }
    }

    if (ont.synonyms && typeof ont.synonyms === 'object') {
        for (const [phrase, target] of Object.entries(ont.synonyms)) {
            if (FORBIDDEN_OBJECT_KEYS.has(phrase)) continue;
            const cleanPhrase = String(phrase || '').trim().toLowerCase();
            if (!cleanPhrase || PATH_NOISE.has(cleanPhrase)) continue;
            const targetStr = Array.isArray(target) ? String(target[0] || '') : String(target || '');
            synonyms.set(cleanPhrase, targetStr);
        }
    }

    return { exactTerms, stemmedTerms, synonyms, nodeById, bareIdToNodeId };
}

/**
 * Determine whether `node` is active at `asOf` (`INV-HS-05`).
 *
 * @param {object} node
 * @param {string | null} [asOf=null]
 * @returns {boolean}
 */
function currentUtcDate() {
    return new Date().toISOString().slice(0, 10);
}

export function isNodeActiveAt(node, asOf = null) {
    if (!node || typeof node !== 'object') return false;
    const asOfCheck = validateOptionalAsOf(asOf);
    const cleanAsOf = asOfCheck.ok ? asOfCheck.value : null;
    const validFrom = normalizeIsoDateOrTimestamp(node.validFrom);
    const retiredAt = normalizeIsoDateOrTimestamp(node.retiredAt);
    const todayUtc = currentUtcDate();
    const targetDate = cleanAsOf || todayUtc;

    if (validFrom && targetDate < validFrom) {
        return false;
    }

    if (node.isCurrent === false) {
        if (!retiredAt) {
            return false;
        }
        if (retiredAt > todayUtc && (!cleanAsOf || cleanAsOf >= todayUtc)) {
            return false;
        }
        return Boolean(cleanAsOf && cleanAsOf < retiredAt);
    }

    return !retiredAt || targetDate < retiredAt;
}

/**
 * Pre-flight ontology answerability check (`0` LLM tokens burned on ungrounded traps).
 *
 * @param {object} graph
 * @param {string} query
 * @returns {object} `INV-LEGO-01` envelope
 */
export function checkAnswerable(graph, query, prebuiltIndex = null) {
    if (!graph || !Array.isArray(graph.nodes)) {
        return errorEnvelope(
            'INVALID_GRAPH',
            'A compiled graph with a nodes array is required.',
            null,
            'hydrascope.check_answerable'
        );
    }

    const rawQuery = String(query ?? '').trim().slice(0, MAX_QUERY_CHARS);
    if (!rawQuery) {
        return okEnvelope('hydrascope.check_answerable', 'Rejected empty query pre-flight', {
            answerable: false,
            groundedTerms: [],
            synonymMatches: [],
            missingTerms: [],
            reason: 'Query is empty.',
        });
    }

    const idx = prebuiltIndex || buildOntologyIndex(graph);
    const strippedDatesQuery = rawQuery.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
    const lowerQuery = strippedDatesQuery.toLowerCase();

    const groundedSet = new Set();
    const synonymMatches = [];
    const missingSet = new Set();
    const ungroundedDomainCandidates = [];

    for (const [phrase, target] of idx.synonyms.entries()) {
        if (phrase.length >= 3 && !PATH_NOISE.has(phrase) && containsWholePhrase(lowerQuery, phrase)) {
            synonymMatches.push(`${phrase} -> ${target}`);
            groundedSet.add(phrase);
        }
    }

    // 1. Check explicit structured identifiers in raw query (ADR/INC/PR/INV, camelCase/PascalCase, snake_case/ENV_VAR)
    const explicitArtifactIds = strippedDatesQuery.match(/\b(?:ADR|INC|PR|INV)-[A-Za-z0-9_-]+\b/gi) || [];
    for (const rawId of explicitArtifactIds) {
        const lower = rawId.toLowerCase();
        if (idx.exactTerms.has(lower) || idx.bareIdToNodeId.has(lower)) {
            groundedSet.add(rawId);
        } else {
            missingSet.add(lower);
        }
    }

    const explicitCamelOrPascal =
        strippedDatesQuery.match(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g) || [];
    for (const ident of explicitCamelOrPascal) {
        const lower = ident.toLowerCase();
        if (idx.exactTerms.has(lower) || idx.bareIdToNodeId.has(lower)) {
            groundedSet.add(ident);
        } else if (
            !EXTERNAL_SUBSYSTEM_TERMS.has(lower) &&
            COMMON_ECOSYSTEM_PASCAL_WORDS.has(lower)
        ) {
            continue;
        } else {
            missingSet.add(lower);
        }
    }

    const explicitSnakeOrEnv = strippedDatesQuery.match(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g) || [];
    for (const ident of explicitSnakeOrEnv) {
        const lower = ident.toLowerCase();
        if (idx.exactTerms.has(lower) || idx.bareIdToNodeId.has(lower)) {
            groundedSet.add(ident);
        } else {
            missingSet.add(lower);
        }
    }

    // 2. Tokenize query words, strip stop/framing words, check external tech traps and ontology grounding
    const rawTokens = lowerQuery.match(/[a-z0-9][a-z0-9_-]*/g) || [];
    for (const token of rawTokens) {
        if (/^\d+$/.test(token) || token.length < 2) continue;

        if (EXTERNAL_SUBSYSTEM_TERMS.has(token)) {
            if (idx.exactTerms.has(token)) {
                groundedSet.add(token);
            } else {
                missingSet.add(token);
            }
            continue;
        }

        if (STOP_AND_FRAMING_WORDS.has(token) || PATH_NOISE.has(token)) continue;
        const stemmed = stemDomainWord(token);
        if (STOP_AND_FRAMING_WORDS.has(stemmed)) continue;

        if (idx.exactTerms.has(token) || idx.stemmedTerms.has(stemmed)) {
            groundedSet.add(token);
        } else if (!missingSet.has(token)) {
            ungroundedDomainCandidates.push(token);
        }
    }

    const groundedTerms = [...groundedSet];
    if (missingSet.size > 0) {
        const missingTerms = [...missingSet];
        const reason = `Ungrounded subsystem or identifier not present in workspace ontology: ${missingTerms.join(', ')}.`;
        return okEnvelope('hydrascope.check_answerable', `Blocked ungrounded query (${missingTerms.join(', ')})`, {
            answerable: false,
            groundedTerms,
            synonymMatches,
            missingTerms,
            reason,
        });
    }

    if (groundedTerms.length === 0 && synonymMatches.length === 0) {
        const missingTerms = ungroundedDomainCandidates.slice(0, 6);
        const reason = missingTerms.length > 0
            ? `Zero workspace concepts matched query terms: ${missingTerms.join(', ')}.`
            : 'Query contains no grounded workspace symbols, artifacts, or domain concepts.';
        return okEnvelope('hydrascope.check_answerable', 'Blocked ungrounded query (0 ontology matches)', {
            answerable: false,
            groundedTerms: [],
            synonymMatches: [],
            missingTerms,
            reason,
        });
    }

    return okEnvelope(
        'hydrascope.check_answerable',
        `Query grounded across ${groundedTerms.length} workspace concept(s)`,
        {
            answerable: true,
            groundedTerms,
            synonymMatches,
            missingTerms: [],
            reason: `Grounded in workspace ontology (${groundedTerms.slice(0, 5).join(', ')}).`,
        }
    );
}

/**
 * Normalize an edge to `{ from, to, type, reason }`.
 *
 * @param {object} edge
 * @returns {{ from: string, to: string, type: string, reason: string } | null}
 */
function normalizeEdge(edge) {
    if (!edge) return null;
    const from = String(edge.from ?? edge.source ?? '').trim();
    const to = String(edge.to ?? edge.target ?? '').trim();
    const type = String(edge.type ?? '').trim().toUpperCase();
    if (!from || !to || !type) return null;
    return {
        from,
        to,
        type,
        reason: String(edge.reason ?? ''),
    };
}

/**
 * Score candidate seed nodes by structural symbol/ID/synonym/title match and graph degree.
 */
function selectSeedNodes(graph, query, idx, cleanAsOf = null, adj = null) {
    const rawQuery = String(query || '').replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
    const lowerQuery = rawQuery.toLowerCase();
    const queryTokens = (lowerQuery.match(/[a-z0-9][a-z0-9_-]*/g) || []).filter(
        (t) => t.length >= 2 && !PATH_NOISE.has(t) && !STOP_AND_FRAMING_WORDS.has(t) && !STOP_AND_FRAMING_WORDS.has(stemDomainWord(t))
    );
    const preparedQueryTokens = queryTokens.map((tok) => [tok, stemDomainWord(tok)]);

    const edges = (Array.isArray(graph.edges) ? graph.edges : []).map(normalizeEdge).filter(Boolean);
    const degreeByNode = new Map();
    for (const e of edges) {
        degreeByNode.set(e.from, (degreeByNode.get(e.from) || 0) + 1);
        degreeByNode.set(e.to, (degreeByNode.get(e.to) || 0) + 1);
    }

    const synonymTargetBoost = new Map();
    for (const [phrase, target] of idx.synonyms.entries()) {
        if (phrase.length >= 3 && !PATH_NOISE.has(phrase) && containsWholePhrase(lowerQuery, phrase)) {
            const resolved = idx.nodeById.has(target)
                ? target
                : (idx.bareIdToNodeId.get(target.toLowerCase()) || target);
            synonymTargetBoost.set(resolved, (synonymTargetBoost.get(resolved) || 0) + 90);
            const termNodes = idx.exactTerms.get(target.toLowerCase());
            if (termNodes) {
                for (const nid of termNodes) {
                    synonymTargetBoost.set(nid, (synonymTargetBoost.get(nid) || 0) + 65);
                }
            }
        }
    }

    const scored = [];
    for (const node of graph.nodes) {
        if (!node || !node.id) continue;
        let lexicalScore = 0;

        const bareId = bareLogicalId(node.id).toLowerCase();
        const fullId = String(node.id).toLowerCase();
        if (bareId.length >= 3 && !PATH_NOISE.has(bareId) && lowerQuery.includes(bareId)) {
            lexicalScore += 125;
        } else if (fullId.length >= 3 && !PATH_NOISE.has(fullId) && lowerQuery.includes(fullId)) {
            lexicalScore += 125;
        }

        if (synonymTargetBoost.has(node.id)) {
            lexicalScore += synonymTargetBoost.get(node.id);
        }

        if (Array.isArray(node.synonyms)) {
            for (const syn of node.synonyms) {
                const s = String(syn || '').trim().toLowerCase();
                if (s.length >= 3 && !PATH_NOISE.has(s) && containsWholePhrase(lowerQuery, s)) {
                    lexicalScore += 80;
                }
            }
        }

        const symbolSet = new Set();
        const symbolParts = new Set();
        for (const sym of (Array.isArray(node.symbols) ? node.symbols : [])) {
            const lowerSym = String(sym).toLowerCase();
            symbolSet.add(lowerSym);
            if (lowerSym.length >= 3 && !PATH_NOISE.has(lowerSym) && lowerQuery.includes(lowerSym)) {
                lexicalScore += 120;
            }
            for (const p of splitIdentifierParts(sym)) {
                if (PATH_NOISE.has(p)) continue;
                symbolParts.add(p);
                symbolParts.add(stemDomainWord(p));
            }
        }

        const pathParts = new Set();
        if (node.path) {
            const baseStem = (String(node.path).split('/').pop() || '').replace(/(?:\.d)?\.[^.]+$/, '').toLowerCase();
            if (baseStem.length >= 3 && !PATH_NOISE.has(baseStem) && lowerQuery.includes(baseStem)) {
                lexicalScore += 55;
            }
            for (const p of splitIdentifierParts(node.path)) {
                if (PATH_NOISE.has(p)) continue;
                pathParts.add(p);
                pathParts.add(stemDomainWord(p));
            }
        }

        const titleParts = new Set();
        if (node.title) {
            for (const p of splitIdentifierParts(node.title)) {
                if (PATH_NOISE.has(p)) continue;
                titleParts.add(p);
                titleParts.add(stemDomainWord(p));
            }
        }

        let contentLower = null;
        for (const [tok, stem] of preparedQueryTokens) {
            let matchedStructured = false;
            if (symbolSet.has(tok) || symbolParts.has(tok) || symbolParts.has(stem)) {
                lexicalScore += 30;
                matchedStructured = true;
            }
            if (pathParts.has(tok) || pathParts.has(stem)) {
                lexicalScore += 22;
                matchedStructured = true;
            }
            if (titleParts.has(tok) || titleParts.has(stem)) {
                lexicalScore += 18;
                matchedStructured = true;
            }
            const ontHitNodes = idx.exactTerms.get(tok) || idx.stemmedTerms.get(stem);
            if (ontHitNodes && ontHitNodes.has(node.id)) {
                lexicalScore += 14;
                matchedStructured = true;
            }
            if (!matchedStructured) {
                if (contentLower === null) contentLower = String(node.content || '').toLowerCase();
                if (contentLower.includes(tok)) {
                    lexicalScore += 3;
                }
            }
        }

        if (lexicalScore <= 0) continue;

        const kind = String(node.kind || '').toLowerCase();
        const degree = degreeByNode.get(node.id) || 0;
        let structuralAdjust = Math.min(20, degree * 6);
        if (['symbol', 'file', 'module', 'pr', 'incident', 'env', 'decision', 'adr', 'invariant'].includes(kind)) {
            structuralAdjust += 12;
        } else if (degree === 0) {
            structuralAdjust -= 18;
        }
        if (degree === 0) {
            structuralAdjust -= 12;
        }

        const totalScore = lexicalScore + structuralAdjust;
        if (totalScore > 0) {
            scored.push({ node, score: totalScore, degree });
        }
    }

    scored.sort((a, b) => b.score - a.score || b.degree - a.degree || (a.node.id < b.node.id ? -1 : 1));
    if (scored.length === 0) return [];

    // Apply temporal filtering and :SUPERSEDES lineage resolution BEFORE slicing top seeds.
    const activeById = new Map();
    for (const entry of scored) {
        if (isNodeActiveAt(entry.node, cleanAsOf)) {
            const prev = activeById.get(entry.node.id);
            if (!prev || entry.score > prev.score) {
                activeById.set(entry.node.id, {
                    ...entry,
                    retiredMembers: [],
                    usedSupersedesEdges: [],
                });
            }
        } else {
            const lineage = resolveSupersedesComponent(entry.node.id, idx.nodeById, edges, cleanAsOf, adj);
            for (const replacement of lineage.activeMembers) {
                const repDegree = degreeByNode.get(replacement.id) || entry.degree;
                const prev = activeById.get(replacement.id);
                if (!prev || entry.score > prev.score) {
                    activeById.set(replacement.id, {
                        node: replacement,
                        score: entry.score,
                        degree: repDegree,
                        retiredMembers: lineage.retiredMembers,
                        usedSupersedesEdges: lineage.usedSupersedesEdges,
                    });
                }
            }
        }
    }

    const activeRanked = [...activeById.values()].sort(
        (a, b) => b.score - a.score || b.degree - a.degree || (a.node.id < b.node.id ? -1 : 1)
    );
    if (activeRanked.length === 0) {
        return { seeds: [], retiredMembers: [], usedSupersedesEdges: [] };
    }

    const topSeeds = [activeRanked[0]];
    if (activeRanked.length > 1 && activeRanked[1].score >= Math.max(40, activeRanked[0].score * 0.68)) {
        topSeeds.push(activeRanked[1]);
    }
    const hasDecisionSeed = topSeeds.some((s) =>
        DECISION_NODE_KINDS.has(String(s.node.kind || '').toLowerCase())
    );
    if (!hasDecisionSeed) {
        const bestDecision = activeRanked.find(
            (entry) =>
                DECISION_NODE_KINDS.has(String(entry.node.kind || '').toLowerCase()) &&
                entry.score >= 80 &&
                !topSeeds.some((s) => s.node.id === entry.node.id)
        );
        if (bestDecision) {
            topSeeds.push(bestDecision);
        }
    }

    const retiredMembers = [];
    const usedSupersedesEdges = [];
    for (const seed of topSeeds) {
        retiredMembers.push(...seed.retiredMembers);
        usedSupersedesEdges.push(...seed.usedSupersedesEdges);
    }
    return {
        seeds: topSeeds.map(({ node, score, degree }) => ({ node, score, degree })),
        retiredMembers,
        usedSupersedesEdges,
    };
}

/**
 * Walk the connected `:SUPERSEDES` lineage component around `startNodeId` and partition
 * active member(s) at `asOf` vs retired predecessors (`retiredAt <= asOf` or `!asOf && !active`).
 */
function buildAdjacencyIndex(edges) {
    const outAdj = new Map();
    const inAdj = new Map();
    const supersedesAdj = new Map();
    const incomingGoverns = new Map();
    const pushAdj = (map, key, val) => {
        let list = map.get(key);
        if (!list) {
            list = [];
            map.set(key, list);
        }
        list.push(val);
    };
    for (const e of edges) {
        pushAdj(outAdj, e.from, e);
        pushAdj(inAdj, e.to, e);
        if (e.type === 'SUPERSEDES') {
            pushAdj(supersedesAdj, e.from, e);
            pushAdj(supersedesAdj, e.to, e);
        } else if (e.type === 'GOVERNS') {
            pushAdj(incomingGoverns, e.to, e);
        }
    }
    return { outAdj, inAdj, supersedesAdj, incomingGoverns };
}

function resolveSupersedesComponent(startNodeId, nodeById, edges, asOf, adj = null) {
    const asOfCheck = validateOptionalAsOf(asOf);
    const cleanAsOf = asOfCheck.ok ? asOfCheck.value : null;
    const componentIds = new Set();
    const queue = [startNodeId];
    const usedSupersedesEdges = [];

    while (queue.length > 0) {
        const currId = queue.shift();
        if (!currId || componentIds.has(currId)) continue;
        const currNode = nodeById.get(currId);
        if (!currNode) continue;
        componentIds.add(currId);

        if (currNode.supersededBy && nodeById.has(currNode.supersededBy) && !componentIds.has(currNode.supersededBy)) {
            queue.push(currNode.supersededBy);
        }

        const supList = adj ? (adj.supersedesAdj.get(currId) || []) : edges;
        for (const e of supList) {
            if (e.type !== 'SUPERSEDES') continue;
            if (e.from === currId && !componentIds.has(e.to)) {
                usedSupersedesEdges.push(e);
                queue.push(e.to);
            } else if (e.to === currId && !componentIds.has(e.from)) {
                usedSupersedesEdges.push(e);
                queue.push(e.from);
            }
        }
    }

    const activeMembers = [];
    const retiredMembers = [];
    for (const memberId of componentIds) {
        const member = nodeById.get(memberId);
        if (!member) continue;
        if (isNodeActiveAt(member, cleanAsOf)) {
            activeMembers.push(member);
        } else {
            const memberValidFrom = normalizeIsoDateOrTimestamp(member.validFrom);
            const memberRetiredAt = normalizeIsoDateOrTimestamp(member.retiredAt);
            const todayUtc = currentUtcDate();
            const targetDate = cleanAsOf || todayUtc;
            const notYetEffective = Boolean(memberValidFrom && targetDate < memberValidFrom);
            const emergencyRevoked =
                member.isCurrent === false &&
                Boolean(memberRetiredAt && memberRetiredAt > todayUtc) &&
                (!cleanAsOf || cleanAsOf >= todayUtc);
            const retiredByDate =
                !notYetEffective &&
                (emergencyRevoked ||
                    Boolean(memberRetiredAt && memberRetiredAt <= targetDate) ||
                    (member.isCurrent === false && !memberRetiredAt));
            if (retiredByDate) {
                let supersededBy = member.supersededBy || null;
                if (!supersededBy) {
                    const supCandidates = adj ? (adj.supersedesAdj.get(member.id) || []) : edges;
                    const incomingSup = supCandidates.find((e) => e.type === 'SUPERSEDES' && e.to === member.id);
                    if (incomingSup) supersededBy = incomingSup.from;
                }
                retiredMembers.push({
                    id: member.id,
                    kind: member.kind || 'decision',
                    title: member.title || member.id,
                    path: member.path || null,
                    retiredAt: memberRetiredAt || null,
                    supersededBy,
                });
            }
        }
    }

    return { componentIds, activeMembers, retiredMembers, usedSupersedesEdges };
}

/**
 * Extract a compact high-signal structural excerpt when full file content exceeds remaining budget.
 */
function formatCompactNodeExcerpt(node, maxTokens, precomputedFullTokens = undefined) {
    const rawContent = String(node.content || '').trim();
    if (!rawContent) return '';
    const fullTokens = precomputedFullTokens !== undefined ? precomputedFullTokens : estimateStructuralTokens(rawContent);
    if (fullTokens <= maxTokens) return rawContent;

    const maxBytes = Math.max(48, Math.floor(maxTokens * 4) - 16);
    const lines = rawContent.split('\n');
    const kept = [];
    let usedBytes = 0;

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const lineBytes = UTF8_ENCODER.encode(line).byteLength + 1;
        if (usedBytes + lineBytes > maxBytes) break;
        kept.push(line);
        usedBytes += lineBytes;
    }

    if (kept.length > 0) {
        const marker = '\n// ... [truncated to structural budget]';
        const markerBytes = UTF8_ENCODER.encode(marker).byteLength;
        const body = kept.join('\n');
        if (UTF8_ENCODER.encode(body).byteLength + markerBytes <= Math.max(48, Math.floor(maxTokens * 4))) {
            return `${body}${marker}`;
        }
        return `${truncateUtf8ByBytes(body, Math.max(0, Math.floor(maxTokens * 4) - markerBytes))}${marker}`;
    }
    const suffix = '...';
    return `${truncateUtf8ByBytes(rawContent, Math.max(0, maxBytes - suffix.length))}${suffix}`;
}

/**
 * Build a readable OpenCypher query trace representing the executed HydraDB `v0.4.0` traversal.
 */
function buildDisplayCypherQuery(seedIds, maxHops, asOf) {
    const seedList = JSON.stringify(seedIds);
    const hopBound = Math.max(1, Math.min(6, Number(maxHops) || 3));
    const safeAsOf = asOf && isValidIsoDate(asOf) ? asOf.trim() : null;
    const temporalClause = safeAsOf
        ? `WHERE (n.valid_from IS NULL OR n.valid_from <= '${safeAsOf}') AND (n.retired_at IS NULL OR n.retired_at > '${safeAsOf}')`
        : `WHERE n.is_current <> false AND n.retired_at IS NULL`;

    return [
        `MATCH (seed:GraphNode) WHERE seed.logical_id IN ${seedList}`,
        `OPTIONAL MATCH path = (seed)-[:IMPACTS|CALLS|IMPORTS|READS_ENV|TOUCHED|TUNED_IN*1..${hopBound}]-(n:GraphNode)`,
        temporalClause,
        `OPTIONAL MATCH (gov:GraphNode)-[:GOVERNS]->(n)`,
        `OPTIONAL MATCH (activeGov:GraphNode)-[:SUPERSEDES*1..3]->(gov)`,
        `RETURN DISTINCT seed.logical_id, n.logical_id, gov.logical_id, activeGov.logical_id`,
    ].join('\n');
}

/**
 * Traverse minimum-token structural context with pre-flight answerability,
 * live HydraDB `v0.4.0` OpenCypher execution (when configured), and `asOf` temporal filtering.
 *
 * @param {object} graph
 * @param {object} [options={}]
 * @returns {Promise<object>} `INV-LEGO-01` envelope
 */
export async function traverseStructuralContext(
    graph,
    { query = '', asOf = null, tokenBudget = 900, maxHops = 3, hydraClient = null } = {}
) {
    if (!graph || !Array.isArray(graph.nodes)) {
        return errorEnvelope(
            'INVALID_GRAPH',
            'A compiled graph with a nodes array is required.',
            null,
            'hydrascope.traverse'
        );
    }

    const asOfCheck = validateOptionalAsOf(asOf);
    if (!asOfCheck.ok) {
        return errorEnvelope(asOfCheck.code, asOfCheck.message, null, 'hydrascope.traverse');
    }
    const cleanAsOf = asOfCheck.value;
    const boundedQuery = String(query ?? '').slice(0, MAX_QUERY_CHARS);
    const effectiveBudget = Math.max(120, Math.min(16000, Number(tokenBudget) || 900));
    const effectiveMaxHops = Math.max(1, Math.min(6, Number(maxHops) || 3));
    const fullRepoTokens =
        Number(graph.totalRepoTokens) > 0
            ? Number(graph.totalRepoTokens)
            : graph.nodes.reduce((sum, n) => sum + (Number(n?.tokens) || estimateStructuralTokens(n?.content || '')), 0);

    // Step 1: Pre-flight ontology answerability gate (build OntologyIndex once and reuse)
    const idx = buildOntologyIndex(graph);
    const answerCheck = checkAnswerable(graph, boundedQuery, idx);
    const answerability = answerCheck.data;
    if (!answerability.answerable) {
        return okEnvelope(
            'hydrascope.traverse',
            `Blocked ungrounded query pre-flight (0 tokens burned): ${answerability.reason}`,
            {
                answerability,
                asOf: cleanAsOf,
                seedNodes: [],
                selectedNodeIds: [],
                traversedNodes: [],
                traversedEdges: [],
                retiredBlockedNodes: [],
                contextText: '',
                tokenCount: 0,
                fullRepoTokens,
                tokenSavingsRatio: fullRepoTokens > 0 ? 1 : 0,
                cypherQuery: '// Blocked pre-flight by checkAnswerable (0 tokens burned)',
                hydraExecution: {
                    liveQueried: false,
                    mode: 'blocked-preflight',
                    cypherStatements: [],
                    lastReadEpoch: null,
                    lastBookmark: null,
                    latencyMs: 0,
                },
            }
        );
    }

    // Step 2: O(|E|) adjacency indexing & temporally-aware structural seed selection
    const edges = (Array.isArray(graph.edges) ? graph.edges : []).map(normalizeEdge).filter(Boolean);
    const adj = buildAdjacencyIndex(edges);
    const seedSelection = selectSeedNodes(graph, boundedQuery, idx, cleanAsOf, adj);

    const retiredBlockedMap = new Map();
    const traversedEdgeMap = new Map();
    const recordEdge = (edge) => {
        if (!edge) return;
        const key = `${edge.from}|${edge.type}|${edge.to}`;
        if (!traversedEdgeMap.has(key)) {
            traversedEdgeMap.set(key, edge);
        }
    };

    const lineageCache = new Map();
    const getLineage = (id) => {
        let hit = lineageCache.get(id);
        if (!hit) {
            hit = resolveSupersedesComponent(id, idx.nodeById, edges, cleanAsOf, adj);
            for (const cid of hit.componentIds) {
                lineageCache.set(cid, hit);
            }
            lineageCache.set(id, hit);
        }
        return hit;
    };

    const activeSeedEntries = Array.isArray(seedSelection) ? seedSelection : seedSelection.seeds;
    if (!Array.isArray(seedSelection)) {
        for (const r of seedSelection.retiredMembers) retiredBlockedMap.set(r.id, r);
        for (const se of seedSelection.usedSupersedesEdges) recordEdge(se);
    }

    const seedNodes = activeSeedEntries.map((s) => ({
        id: s.node.id,
        kind: s.node.kind || 'file',
        title: s.node.title || s.node.id,
        path: s.node.path || null,
        score: s.score,
    }));

    // Step 3: Live HydraDB v0.4.0 OpenCypher execution when configured (INV-HS-03)
    let hydraExecution = {
        liveQueried: false,
        mode: 'in-memory-mirror',
        cypherStatements: [],
        lastReadEpoch: null,
        lastBookmark: null,
        latencyMs: 0,
    };

    let liveDiscoveredLogicalIds = [];
    const seedIds = seedNodes.map((s) => s.id);
    if (seedIds.length > 0 && hydraClient && typeof hydraClient.isConfigured === 'function' && hydraClient.isConfigured()) {
        try {
            const rawHydra = await hydraClient.traverseMultiHop({
                seedLogicalIds: seedIds,
                seedIds,
                maxHops: effectiveMaxHops,
                asOf: cleanAsOf,
                ...(typeof graph?.namespace === 'string' && graph.namespace.trim()
                    ? { namespace: graph.namespace.trim() }
                    : {}),
            });
            const payload = rawHydra?.data && typeof rawHydra.data === 'object' ? rawHydra.data : rawHydra;
            if (Array.isArray(payload?.discoveredLogicalIds)) {
                liveDiscoveredLogicalIds = payload.discoveredLogicalIds;
            }
            hydraExecution = {
                liveQueried: Boolean(rawHydra?.ok !== false && (payload?.liveQueried ?? true)),
                mode: payload?.mode || (rawHydra?.ok === false ? 'fallback-mirror' : 'hydradb-v0.4.0'),
                cypherStatements: Array.isArray(payload?.cypherStatements)
                    ? payload.cypherStatements
                    : (payload?.cypherUsed ? [payload.cypherUsed] : []),
                lastReadEpoch: payload?.lastReadEpoch ?? null,
                lastBookmark: payload?.lastBookmark ?? null,
                latencyMs: Number(payload?.latencyMs ?? 0),
            };
        } catch (err) {
            hydraExecution = {
                liveQueried: false,
                mode: 'fallback-mirror',
                cypherStatements: [],
                lastReadEpoch: null,
                lastBookmark: null,
                latencyMs: 0,
                fallbackReason: scrubSafeText(err?.message || 'HydraDB unreachable'),
            };
        }
    }

    // Step 4: Deterministic Temporal + Structural BFS (0..maxHops) + :GOVERNS / :SUPERSEDES resolution
    const reachedMap = new Map();
    const bfsQueue = [];

    for (const seed of activeSeedEntries) {
        reachedMap.set(seed.node.id, {
            node: seed.node,
            hop: 0,
            role: 'seed',
            priority: 1,
        });
        bfsQueue.push({ id: seed.node.id, hop: 0 });

        // If a seed is a governing decision/invariant, also pull active targets it GOVERNS at hop 1
        for (const e of adj.outAdj.get(seed.node.id) || []) {
            if (e.type === 'GOVERNS') {
                const target = idx.nodeById.get(e.to);
                if (target && isNodeActiveAt(target, cleanAsOf) && !reachedMap.has(target.id)) {
                    recordEdge(e);
                    reachedMap.set(target.id, {
                        node: target,
                        hop: 1,
                        role: 'governed_target',
                        priority: 2,
                    });
                    bfsQueue.push({ id: target.id, hop: 1 });
                }
            }
        }
    }

    let bfsIdx = 0;
    while (bfsIdx < bfsQueue.length) {
        const { id: currId, hop } = bfsQueue[bfsIdx++];
        if (hop >= effectiveMaxHops) continue;

        const outEdges = adj.outAdj.get(currId) || [];
        const inEdges = adj.inAdj.get(currId) || [];
        for (let pass = 0; pass < 2; pass++) {
            const list = pass === 0 ? outEdges : inEdges;
            for (const edge of list) {
                let nextId = null;
                let edgePriority = 3;

                if (pass === 0 && FORWARD_TRAVERSAL_TYPES.has(edge.type)) {
                    nextId = edge.to;
                    edgePriority =
                        edge.type === 'IMPACTS' ||
                        edge.type === 'READS_ENV' ||
                        edge.type === 'TUNED_IN' ||
                        edge.type === 'TOUCHED'
                            ? 2
                            : 3;
                } else if (pass === 1 && REVERSE_TRAVERSAL_TYPES.has(edge.type)) {
                    nextId = edge.from;
                    edgePriority = edge.type === 'TUNED_IN' || edge.type === 'READS_ENV' || edge.type === 'TOUCHED' ? 2 : 4;
                }

                if (!nextId) continue;
                const candidate = idx.nodeById.get(nextId);
                if (!candidate) continue;

                if (!isNodeActiveAt(candidate, cleanAsOf)) {
                    const lineage = getLineage(candidate.id);
                    for (const r of lineage.retiredMembers) retiredBlockedMap.set(r.id, r);
                    for (const se of lineage.usedSupersedesEdges) recordEdge(se);
                    for (const activeRep of lineage.activeMembers) {
                        if (!reachedMap.has(activeRep.id)) {
                            reachedMap.set(activeRep.id, {
                                node: activeRep,
                                hop: hop + 1,
                                role: 'superseding_replacement',
                                priority: 2,
                            });
                            bfsQueue.push({ id: activeRep.id, hop: hop + 1 });
                        }
                    }
                    continue;
                }

                recordEdge(edge);
                if (!reachedMap.has(candidate.id)) {
                    reachedMap.set(candidate.id, {
                        node: candidate,
                        hop: hop + 1,
                        role: `hop_${hop + 1}_${edge.type.toLowerCase()}`,
                        priority: edgePriority,
                    });
                    bfsQueue.push({ id: candidate.id, hop: hop + 1 });
                }
            }
        }
    }

    // Fold live HydraDB v0.4.0 OpenCypher-discovered nodes directly into reachedMap / retiredBlockedMap
    // while strictly enforcing temporal eligibility along the full path and the `effectiveMaxHops` budget.
    if (hydraExecution.liveQueried && liveDiscoveredLogicalIds.length > 0) {
        const activeParentHop = (nodeId) => {
            let bestHop = Infinity;
            for (const edge of adj.inAdj.get(nodeId) || []) {
                const parent = reachedMap.get(edge.from);
                if (parent && parent.hop < effectiveMaxHops && FORWARD_TRAVERSAL_TYPES.has(edge.type)) {
                    bestHop = Math.min(bestHop, parent.hop + 1);
                } else if (parent && parent.hop < effectiveMaxHops && edge.type === 'GOVERNS') {
                    bestHop = Math.min(bestHop, parent.hop + 1);
                }
            }
            for (const edge of adj.outAdj.get(nodeId) || []) {
                const parent = reachedMap.get(edge.to);
                if (parent && parent.hop < effectiveMaxHops && REVERSE_TRAVERSAL_TYPES.has(edge.type)) {
                    bestHop = Math.min(bestHop, parent.hop + 1);
                }
            }
            return bestHop;
        };

        for (const rawLid of liveDiscoveredLogicalIds) {
            const lid = String(rawLid || '').trim();
            if (!lid) continue;
            const liveNode = idx.nodeById.get(lid);
            if (!liveNode) continue;
            const reachableHop = activeParentHop(liveNode.id);
            if (!isNodeActiveAt(liveNode, cleanAsOf)) {
                if (reachableHop > effectiveMaxHops && !reachedMap.has(liveNode.id)) continue;
                const lineage = getLineage(liveNode.id);
                for (const r of lineage.retiredMembers) retiredBlockedMap.set(r.id, r);
                for (const se of lineage.usedSupersedesEdges) recordEdge(se);
                for (const activeRep of lineage.activeMembers) {
                    if (!reachedMap.has(activeRep.id) && reachableHop <= effectiveMaxHops) {
                        reachedMap.set(activeRep.id, {
                            node: activeRep,
                            hop: reachableHop,
                            role: 'hydradb_opencypher_replacement',
                            priority: 2,
                        });
                    }
                }
            } else if (!reachedMap.has(liveNode.id)) {
                // Only admit live discoveries that connect via an active-at-asOf path within effectiveMaxHops
                if (reachableHop <= effectiveMaxHops) {
                    reachedMap.set(liveNode.id, {
                        node: liveNode,
                        hop: reachableHop,
                        role: 'hydradb_opencypher_hop',
                        priority: 3,
                    });
                }
            }
        }
    }

    // Inspect incoming :GOVERNS and connected :SUPERSEDES chains on every reached node
    const snapshotIds = [...reachedMap.keys()];
    for (const nodeId of snapshotIds) {
        const lineageSelf = getLineage(nodeId);
        for (const r of lineageSelf.retiredMembers) retiredBlockedMap.set(r.id, r);
        for (const se of lineageSelf.usedSupersedesEdges) recordEdge(se);

        for (const edge of adj.incomingGoverns.get(nodeId) || []) {
            const govNode = idx.nodeById.get(edge.from);
            if (!govNode) continue;

            if (isNodeActiveAt(govNode, cleanAsOf)) {
                recordEdge(edge);
                if (!reachedMap.has(govNode.id)) {
                    const targetHop = reachedMap.get(nodeId)?.hop ?? 0;
                    reachedMap.set(govNode.id, {
                        node: govNode,
                        hop: targetHop + 1,
                        role: 'governing_policy',
                        priority: 2,
                    });
                }
                continue;
            }

            // Governance node is inactive at `cleanAsOf`: record retired lineage without
            // falsely transferring its `:GOVERNS` edge onto unrelated historical versions.
            const lineage = getLineage(govNode.id);
            for (const r of lineage.retiredMembers) retiredBlockedMap.set(r.id, r);
            for (const se of lineage.usedSupersedesEdges) recordEdge(se);

            // Only include an active replacement version if it explicitly carries its own `:GOVERNS`
            // edge to `nodeId`. Never synthesize cross-version `:GOVERNS` transfers.
            for (const activeGov of lineage.activeMembers) {
                const explicitEdge = (adj.incomingGoverns.get(nodeId) || []).find(
                    (g) => g.from === activeGov.id
                );
                if (!explicitEdge) continue;
                recordEdge(explicitEdge);
                if (!reachedMap.has(activeGov.id)) {
                    const targetHop = reachedMap.get(nodeId)?.hop ?? 0;
                    reachedMap.set(activeGov.id, {
                        node: activeGov,
                        hop: targetHop + 1,
                        role: 'governing_policy',
                        priority: 2,
                    });
                }
            }
        }
    }

    // Step 5: Assemble minimum-token structural context respecting tokenBudget
    const orderedEntries = [...reachedMap.values()].sort(
        (a, b) => a.priority - b.priority || a.hop - b.hop || (a.node.id < b.node.id ? -1 : 1)
    );

    const retiredBlockedNodes = [...retiredBlockedMap.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    const headerLines = [
        `// HydraScope Structural Slice | Workspace: ${graph.workspaceName || 'repo'}${cleanAsOf ? ` | As-Of: ${cleanAsOf}` : ' | Mode: Current'}`,
    ];
    for (const ret of retiredBlockedNodes) {
        headerLines.push(
            `// [RETIRED: ${ret.id}${ret.supersededBy ? ` -> Superseded by ${ret.supersededBy}` : ''}${ret.retiredAt ? ` (retired ${ret.retiredAt})` : ''}]`
        );
    }
    const headerBlock = headerLines.join('\n');
    let usedTokens = estimateStructuralTokens(headerBlock) + 2;

    const traversedNodes = [];
    const bodySections = [headerBlock];
    const activeIncludedIds = new Set();

    const entryRawTokens = orderedEntries.map((item) => {
        const precomputed = Number(item.node.tokens);
        return precomputed > 0 ? precomputed : estimateStructuralTokens(item.node.content || '');
    });
    let remainingNeededTokens = 0;
    for (let k = 0; k < entryRawTokens.length; k++) {
        remainingNeededTokens += entryRawTokens[k] + 24;
    }

    let consecutiveHeaderSkips = 0;
    for (let i = 0; i < orderedEntries.length; i++) {
        const entry = orderedEntries[i];
        const rawTokens = entryRawTokens[i];
        const totalNeededForRemaining = remainingNeededTokens;
        remainingNeededTokens -= rawTokens + 24;

        const remainingSlots = Math.max(1, orderedEntries.length - i);
        const remainingBudget = effectiveBudget - usedTokens;
        if (remainingBudget < 24) break;

        const metaHeader = `--- [${entry.node.id}] (${entry.node.kind || 'node'} | hop=${entry.hop}${entry.node.path ? ` | ${entry.node.path}` : ''}) ---`;
        const metaTokens = estimateStructuralTokens(metaHeader) + 2;
        if (remainingBudget <= metaTokens + 12) {
            if (remainingBudget < 32 && ++consecutiveHeaderSkips >= 8) break;
            continue;
        }
        consecutiveHeaderSkips = 0;

        const hardCeilingForNode = Math.max(12, remainingBudget - metaTokens - 2);
        const fairShareForNode = Math.max(
            16,
            Math.floor(((remainingBudget - metaTokens * remainingSlots) * 0.9) / remainingSlots)
        );
        const maxExcerptTokens =
            totalNeededForRemaining <= remainingBudget
                ? hardCeilingForNode
                : Math.min(hardCeilingForNode, fairShareForNode);

        const excerpt = formatCompactNodeExcerpt(entry.node, Math.min(rawTokens, maxExcerptTokens), rawTokens);
        let section = excerpt ? `${metaHeader}\n${excerpt}` : metaHeader;
        let sectionTokens = estimateStructuralTokens(section) + 1;
        if (usedTokens + sectionTokens > effectiveBudget) {
            if (traversedNodes.length === 0) {
                const maxFirstBytes = Math.max(32, (effectiveBudget - usedTokens) * 4);
                section = truncateUtf8ByBytes(section, maxFirstBytes);
                sectionTokens = estimateStructuralTokens(section);
            } else {
                const fallbackHeaderOnlyTokens = estimateStructuralTokens(metaHeader) + 1;
                if (usedTokens + fallbackHeaderOnlyTokens <= effectiveBudget) {
                    bodySections.push(metaHeader);
                    usedTokens += fallbackHeaderOnlyTokens;
                    activeIncludedIds.add(entry.node.id);
                    traversedNodes.push({
                        id: entry.node.id,
                        kind: entry.node.kind || 'file',
                        title: entry.node.title || entry.node.id,
                        path: entry.node.path || null,
                        symbols: Array.isArray(entry.node.symbols) ? entry.node.symbols : [],
                        hop: entry.hop,
                        role: entry.role,
                        tokens: fallbackHeaderOnlyTokens,
                        validFrom: entry.node.validFrom || null,
                        retiredAt: entry.node.retiredAt || null,
                        isCurrent: entry.node.isCurrent !== false,
                        supersededBy: entry.node.supersededBy || null,
                    });
                }
                continue;
            }
        }

        bodySections.push(section);
        usedTokens += sectionTokens;
        activeIncludedIds.add(entry.node.id);
        traversedNodes.push({
            id: entry.node.id,
            kind: entry.node.kind || 'file',
            title: entry.node.title || entry.node.id,
            path: entry.node.path || null,
            symbols: Array.isArray(entry.node.symbols) ? entry.node.symbols : [],
            hop: entry.hop,
            role: entry.role,
            tokens: sectionTokens,
            validFrom: entry.node.validFrom || null,
            retiredAt: entry.node.retiredAt || null,
            isCurrent: entry.node.isCurrent !== false,
            supersededBy: entry.node.supersededBy || null,
        });
    }

    const retiredIds = new Set(retiredBlockedNodes.map((r) => r.id));
    const traversedEdges = [...traversedEdgeMap.values()].filter(
        (e) =>
            (activeIncludedIds.has(e.from) || retiredIds.has(e.from)) &&
            (activeIncludedIds.has(e.to) || retiredIds.has(e.to))
    );

    let contextText = bodySections.join('\n\n');
    const maxContextBytes = effectiveBudget * 4;
    if (UTF8_ENCODER.encode(contextText).byteLength > maxContextBytes) {
        contextText = truncateUtf8ByBytes(contextText, maxContextBytes);
    }
    const tokenCount = estimateStructuralTokens(contextText);
    const tokenSavingsRatio =
        fullRepoTokens > 0 ? Number(Math.max(0, (fullRepoTokens - tokenCount) / fullRepoTokens).toFixed(4)) : 0;
    const cypherQuery =
        hydraExecution.cypherStatements.length > 0
            ? hydraExecution.cypherStatements.join('\n\n')
            : buildDisplayCypherQuery(seedIds, effectiveMaxHops, cleanAsOf);

    return okEnvelope(
        'hydrascope.traverse',
        `Traversed ${traversedNodes.length} active node(s), blocked ${retiredBlockedNodes.length} retired node(s) in ${tokenCount} tokens`,
        {
            answerability,
            asOf: cleanAsOf,
            seedNodes,
            selectedNodeIds: traversedNodes.map((n) => n.id),
            traversedNodes,
            traversedEdges,
            retiredBlockedNodes,
            contextText,
            tokenCount,
            fullRepoTokens,
            tokenSavingsRatio,
            cypherQuery,
            hydraExecution,
        }
    );
}

/**
 * Supersede an existing architectural decision in `graph` (`:SUPERSEDES` + `:GOVERNS`)
 * and synchronize the mutation to HydraDB `v0.4.0` when configured.
 *
 * @param {object} graph
 * @param {object} [options={}]
 * @returns {Promise<object>} `INV-LEGO-01` envelope
 */
export async function supersedeDecisionInGraph(
    graph,
    {
        oldId,
        newId,
        title,
        content,
        governsIds = [],
        effectiveAt = new Date().toISOString().slice(0, 10),
        hydraClient = null,
    } = {}
) {
    if (!graph || !Array.isArray(graph.nodes)) {
        return errorEnvelope('INVALID_GRAPH', 'Valid graph object is required.', null, 'hydrascope.supersede');
    }

    const validation = validateSupersedePayload({
        oldId,
        newId,
        title,
        content,
        governsIds,
        effectiveAt,
    });
    if (!validation.ok) {
        return errorEnvelope(validation.code, validation.message, null, 'hydrascope.supersede');
    }

    const {
        oldId: cleanOldId,
        newId: cleanNewId,
        title: rawTitle,
        content: rawContent,
        governsIds: sanitizedGovernsIds,
        effectiveAt: cleanEffectiveAt,
    } = validation.value;
    const cleanTitle = scrubSensitiveText(rawTitle);
    const cleanContent = scrubSensitiveText(rawContent);

    const dynamicCount = graph.nodes.filter((n) => n?._dynamicSupersede === true).length;
    if (dynamicCount >= MAX_CUSTOM_DECISIONS) {
        return errorEnvelope(
            'DECISION_LIMIT_REACHED',
            `Workspace has reached the maximum of ${MAX_CUSTOM_DECISIONS} dynamic supersessions. Reset workspace to add more.`,
            { limit: MAX_CUSTOM_DECISIONS },
            'hydrascope.supersede'
        );
    }

    const oldNode =
        graph.nodes.find((n) => n.id === cleanOldId) ||
        graph.nodes.find((n) => bareLogicalId(n.id).toLowerCase() === bareLogicalId(cleanOldId).toLowerCase());

    if (!oldNode) {
        return errorEnvelope(
            'DECISION_NOT_FOUND',
            `Decision node "${cleanOldId}" does not exist in workspace graph.`,
            { oldId: cleanOldId },
            'hydrascope.supersede'
        );
    }

    if (!DECISION_NODE_KINDS.has(String(oldNode.kind || '').toLowerCase())) {
        return errorEnvelope(
            'INVALID_DECISION_NODE',
            `Node "${oldNode.id}" (kind="${oldNode.kind || 'unknown'}") is not a decision, ADR, rule, or invariant.`,
            { oldId: oldNode.id, kind: oldNode.kind || null },
            'hydrascope.supersede'
        );
    }

    if (oldNode.isCurrent === false || oldNode.supersededBy) {
        const errCode = oldNode.isCurrent === false ? 'DECISION_ALREADY_RETIRED' : 'DECISION_ALREADY_SUPERSEDED';
        return errorEnvelope(
            errCode,
            oldNode.isCurrent === false
                ? `Decision node "${oldNode.id}" is already retired${oldNode.supersededBy ? ` by ${oldNode.supersededBy}` : ''}. Supersede the currently active replacement instead.`
                : `Decision node "${oldNode.id}" is already superseded by ${oldNode.supersededBy}. Supersede the scheduled replacement instead.`,
            { oldId: oldNode.id, supersededBy: oldNode.supersededBy || null },
            'hydrascope.supersede'
        );
    }

    const oldValidFrom = normalizeIsoDateOrTimestamp(oldNode.validFrom);
    if (oldValidFrom && cleanEffectiveAt < oldValidFrom) {
        return errorEnvelope(
            'INVALID_EFFECTIVE_DATE',
            `effectiveAt (${cleanEffectiveAt}) cannot precede "${oldNode.id}" validFrom (${oldValidFrom}).`,
            { oldId: oldNode.id, validFrom: oldValidFrom, effectiveAt: cleanEffectiveAt },
            'hydrascope.supersede'
        );
    }

    const hasPrefix = oldNode.id.includes(':') && !cleanNewId.includes(':');
    const resolvedNewId = hasPrefix ? `${oldNode.id.split(':')[0]}:${cleanNewId}` : cleanNewId;
    const resolvedNewBare = bareLogicalId(resolvedNewId).toLowerCase();

    if (
        resolvedNewId === oldNode.id ||
        graph.nodes.some(
            (n) =>
                n.id === resolvedNewId ||
                bareLogicalId(n.id).toLowerCase() === resolvedNewBare
        )
    ) {
        return errorEnvelope(
            'DUPLICATE_DECISION_ID',
            `Decision node "${resolvedNewId}" already exists in workspace graph.`,
            { newId: resolvedNewId },
            'hydrascope.supersede'
        );
    }

    // Resolve and validate ALL explicit governsIds BEFORE mutating any graph state.
    const existingEdgesList = Array.isArray(graph.edges) ? graph.edges : [];
    const inheritedTargets = existingEdgesList
        .map(normalizeEdge)
        .filter((e) => e && e.type === 'GOVERNS' && e.from === oldNode.id)
        .map((e) => e.to);

    let requestedTargets = inheritedTargets;
    if (sanitizedGovernsIds.length > 0) {
        const resolvedTargets = [];
        const unresolvedTargets = [];
        for (const gid of sanitizedGovernsIds) {
            let match = graph.nodes.find((n) => n.id === gid) || null;
            if (!match && !gid.includes(':')) {
                const targetBare = gid.toLowerCase();
                const bareMatches = graph.nodes.filter(
                    (n) => bareLogicalId(n.id).toLowerCase() === targetBare
                );
                if (bareMatches.length === 1) {
                    match = bareMatches[0];
                }
            }
            if (match) {
                resolvedTargets.push(match.id);
            } else {
                unresolvedTargets.push(gid);
            }
        }
        if (unresolvedTargets.length > 0) {
            return errorEnvelope(
                'GOVERNED_TARGET_NOT_FOUND',
                `Unresolved governsIds target(s): ${unresolvedTargets.join(', ')}.`,
                { unresolvedTargets },
                'hydrascope.supersede'
            );
        }
        requestedTargets = resolvedTargets;
    }

    const todayUtc = currentUtcDate();
    const isFutureEffective = cleanEffectiveAt > todayUtc;

    oldNode.isCurrent = isFutureEffective ? true : false;
    oldNode.retiredAt = cleanEffectiveAt;
    oldNode.supersededBy = resolvedNewId;

    if (!Array.isArray(graph.edges)) {
        graph.edges = [];
    }

    const existingNodeIds = new Set(graph.nodes.map((n) => n.id));
    const existingEdgeKeys = new Set(
        graph.edges
            .map(normalizeEdge)
            .filter(Boolean)
            .map((e) => `${e.from}|${e.type}|${e.to}`)
    );

    const baseTotalRepoTokens =
        Number(graph.totalRepoTokens) > 0
            ? Number(graph.totalRepoTokens)
            : graph.nodes.reduce(
                  (sum, n) => sum + (Number(n?.tokens) || estimateStructuralTokens(n?.content || '')),
                  0
              );

    const slug = bareLogicalId(resolvedNewId)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
    const newNode = {
        id: resolvedNewId,
        kind: oldNode.kind || 'decision',
        title: cleanTitle,
        path: `docs/adr/${slug}.md`,
        symbols: [bareLogicalId(resolvedNewId)],
        synonyms: Array.isArray(oldNode.synonyms) ? [...oldNode.synonyms] : [],
        content: cleanContent,
        tokens: estimateStructuralTokens(cleanContent),
        validFrom: cleanEffectiveAt,
        retiredAt: null,
        isCurrent: true,
        supersededBy: null,
        _dynamicSupersede: true,
    };

    graph.nodes.push(newNode);
    graph.totalRepoTokens = baseTotalRepoTokens + newNode.tokens;

    const newEdges = [
        {
            from: newNode.id,
            to: oldNode.id,
            type: 'SUPERSEDES',
            reason: `Supersedes ${oldNode.id} effective ${cleanEffectiveAt}`,
        },
    ];

    for (const targetId of new Set(requestedTargets)) {
        if (!targetId || targetId === newNode.id || !existingNodeIds.has(targetId)) continue;
        const key = `${newNode.id}|GOVERNS|${targetId}`;
        if (existingEdgeKeys.has(key)) continue;
        existingEdgeKeys.add(key);
        newEdges.push({
            from: newNode.id,
            to: targetId,
            type: 'GOVERNS',
            reason: `Active decision ${newNode.id} governs ${targetId}`,
        });
    }
    graph.edges.push(...newEdges);

    // Update graph ontology safely using null-prototype map (`SEC-01` prototype & Array.length protection)
    if (!graph.ontology || typeof graph.ontology !== 'object') {
        graph.ontology = { terms: Object.create(null), knownConcepts: [], synonyms: Object.create(null) };
    }
    if (!graph.ontology.terms || typeof graph.ontology.terms !== 'object' || Array.isArray(graph.ontology.terms)) {
        const migrated = Object.create(null);
        if (Array.isArray(graph.ontology.terms)) {
            for (const existing of graph.ontology.terms) {
                if (typeof existing === 'string' && !FORBIDDEN_OBJECT_KEYS.has(existing)) {
                    migrated[existing] = [];
                }
            }
        }
        graph.ontology.terms = migrated;
    }
    if (!Array.isArray(graph.ontology.knownConcepts)) {
        graph.ontology.knownConcepts = [];
    }

    const newConceptTokens = new Set([
        bareLogicalId(newNode.id).toLowerCase(),
        ...splitIdentifierParts(cleanTitle).filter((w) => !PATH_NOISE.has(w)),
        ...(cleanContent.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || []).filter(
            (w) => !STOP_AND_FRAMING_WORDS.has(w) && !EXTERNAL_SUBSYSTEM_TERMS.has(w) && !PATH_NOISE.has(w)
        ),
    ]);
    for (const tok of newConceptTokens) {
        if (!tok || FORBIDDEN_OBJECT_KEYS.has(tok) || PATH_NOISE.has(tok)) continue;
        if (!Object.hasOwn(graph.ontology.terms, tok) || !Array.isArray(graph.ontology.terms[tok])) {
            graph.ontology.terms[tok] = [];
        }
        if (!graph.ontology.terms[tok].includes(newNode.id)) {
            graph.ontology.terms[tok].push(newNode.id);
        }
        if (!graph.ontology.knownConcepts.includes(tok)) {
            graph.ontology.knownConcepts.push(tok);
        }
    }

    let hydraSync = {
        liveSynced: false,
        mode: 'in-memory-mirror',
        latencyMs: 0,
    };
    if (hydraClient && typeof hydraClient.isConfigured === 'function' && hydraClient.isConfigured()) {
        try {
            const syncRes = await hydraClient.syncGraphSnapshot({
                nodes: [oldNode, newNode],
                edges: newEdges,
                ...(typeof graph?.namespace === 'string' && graph.namespace.trim()
                    ? { namespace: graph.namespace.trim() }
                    : {}),
            });
            const payload = syncRes?.data && typeof syncRes.data === 'object' ? syncRes.data : syncRes;
            hydraSync = {
                liveSynced: Boolean(syncRes?.ok !== false && (payload?.liveSynced ?? true)),
                mode: payload?.mode || 'hydradb-v0.4.0',
                nodesWritten: payload?.nodesWritten ?? 2,
                edgesWritten: payload?.edgesWritten ?? newEdges.length,
                latencyMs: Number(payload?.latencyMs ?? 0),
            };
        } catch (err) {
            hydraSync = {
                liveSynced: false,
                mode: 'fallback-mirror',
                latencyMs: 0,
                fallbackReason: scrubSafeText(err?.message || 'HydraDB sync skipped'),
            };
        }
    }

    return okEnvelope(
        'hydrascope.supersede',
        `Superseded ${oldNode.id} with ${newNode.id} effective ${cleanEffectiveAt}`,
        {
            retiredNode: {
                id: oldNode.id,
                title: oldNode.title,
                retiredAt: oldNode.retiredAt,
                isCurrent: oldNode.isCurrent,
                supersededBy: oldNode.supersededBy,
            },
            newNode,
            addedEdges: newEdges,
            effectiveAt: cleanEffectiveAt,
            hydraSync,
        }
    );
}
