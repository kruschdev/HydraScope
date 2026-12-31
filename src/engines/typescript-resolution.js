import path from 'node:path';

const { basename, dirname, extname, join, normalize } = path.posix;
const REMAPS = new Map([
    ['.js', ['.ts', '.tsx', '.d.ts', '.js', '.jsx']],
    ['.jsx', ['.tsx', '.jsx']],
    ['.mjs', ['.mts', '.d.mts', '.mjs']],
    ['.cjs', ['.cts', '.d.cts', '.cjs']],
]);
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts', '.js', '.jsx', '.mjs', '.cjs'];
const PROBES = ['', ...EXTENSIONS, ...EXTENSIONS.map(ext => '/index' + ext)];
const MAX_HOPS = 8;

function relative(value) {
    return typeof value === 'string' && value.length > 0 && !/^(?:\/|[a-zA-Z][\w+.-]*:)|[\\\0]/.test(value);
}

function internal(value) {
    return relative(value) && value !== '..' && !value.startsWith('../');
}

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Discard comments and trailing commas in a single pass. Leave strings and their
// escapes intact and keep whitespace between tokens separated by comments.
function parseConfig(text) {
    if (typeof text !== 'string') return null;
    const chars = [];
    let comma = -1;
    for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
        const c = text[i];
        if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
            chars.push(' ');
        } else if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            if (end < 0) return null;
            i = end + 1;
            chars.push(' ');
        } else if (c === '"') {
            comma = -1;
            chars.push(c);
            while (++i < text.length) {
                chars.push(text[i]);
                if (text[i] === '"') break;
                if (text[i] === '\\') chars.push(text[++i]);
            }
        } else {
            if ((c === ']' || c === '}') && comma >= 0) chars[comma] = ' ';
            if (!/\s/.test(c)) comma = c === ',' ? chars.length : -1;
            chars.push(c);
        }
    }
    try {
        const value = JSON.parse(chars.join(''));
        return record(value) ? value : null;
    } catch {
        return null;
    }
}

// Prefer exact mappings, then the longest literal prefix, then the longest suffix.
function matchMapping(table, name) {
    if (!record(table)) return null;
    if (Object.hasOwn(table, name)) return { value: table[name], capture: '' };
    let best = null;
    for (const key of Object.keys(table)) {
        const star = key.indexOf('*');
        if (star < 0 || star !== key.lastIndexOf('*') || key.length - 1 > name.length) continue;
        if (best && (star < best.star || (star === best.star && key.length <= best.length))) continue;
        if (!name.startsWith(key.slice(0, star)) || !name.endsWith(key.slice(star + 1))) continue;
        const capture = name.slice(star, name.length - key.length + star + 1);
        best = { value: table[key], capture, star, length: key.length };
    }
    return best;
}

const IMPORT_CONDITIONS = new Set([
    'bun', 'node', 'node-addons', 'import', 'module', 'browser', 'development', 'production', 'default'
]);
const REQUIRE_CONDITIONS = new Set([
    'bun', 'node', 'node-addons', 'require', 'development', 'production', 'default'
]);

const NULL_IGNORED_CONDITIONS = new Set(['browser', 'development']);

function* targets(value, depth = 0, mode = 'import') {
    if (typeof value === 'string') {
        yield value;
    } else if (depth < MAX_HOPS && Array.isArray(value)) {
        let emitted = false;
        let sawNull = false;
        for (const item of value) {
            if (item === null) {
                sawNull = true;
                continue;
            }
            for (const t of targets(item, depth + 1, mode)) {
                if (t === null) {
                    sawNull = true;
                    break;
                }
                emitted = true;
                yield t;
            }
        }
        if (!emitted && sawNull) {
            yield null;
        }
    } else if (depth < MAX_HOPS && record(value)) {
        const allowed = mode === 'require' ? REQUIRE_CONDITIONS : IMPORT_CONDITIONS;
        let emitted = false;
        for (const [cond, item] of Object.entries(value)) {
            if (!allowed.has(cond)) continue;
            if (item === null) {
                if (NULL_IGNORED_CONDITIONS.has(cond)) continue;
                yield null;
                return;
            }
            for (const t of targets(item, depth + 1, mode)) {
                if (t === null) {
                    if (NULL_IGNORED_CONDITIONS.has(cond)) break;
                    yield null;
                    return;
                }
                emitted = true;
                yield t;
            }
        }
        if (!emitted && Object.hasOwn(value, 'types')) {
            yield* targets(value.types, depth + 1, mode);
        }
    }
}

function* directories(dir) {
    while (true) {
        yield dir;
        if (dir === '.') return;
        dir = dirname(dir);
    }
}

function readScopes(configs, start, namedPackages = new Map()) {
    // Multiple references may extend the same base. Cache by remaining
    // depth so an earlier shallow visit cannot bypass the hop limit.
    const inheritedOptions = new Map();
    const seenDepth = new Map();
    const active = new Set();
    const scopes = [];
    const scopeIndexByFile = new Map();
    function visit(file, depth, inherited) {
        if (!file || depth > MAX_HOPS || active.has(file)) return {};
        const key = depth + ':' + file;
        if (inherited && inheritedOptions.has(key)) return inheritedOptions.get(key);
        if (!inherited) {
            const prevDepth = seenDepth.get(file);
            if (prevDepth !== undefined && prevDepth <= depth) return {};
            seenDepth.set(file, depth);
        }
        active.add(file);
        const config = configs.get(file);
        const dir = dirname(file);
        function lookup(ref, isExtends = false) {
            if (!relative(ref)) return;
            if (isExtends && !ref.startsWith('.')) {
                if (ref.includes('//')) return;
                const parts = ref.split('/');
                if (parts.includes('..')) return;
                const count = ref.startsWith('@') ? 2 : 1;
                const pkgName = parts.slice(0, count).join('/');
                const pkg = namedPackages.get(pkgName);
                if (!pkg) return;
                const subpath = parts.slice(count).join('/');
                const exports = pkg.manifest?.exports;
                if (exports !== undefined) {
                    const map = record(exports) && Object.keys(exports).some(k => k.startsWith('.'));
                    const match = map ? matchMapping(exports, subpath ? './' + subpath : '.') : (!subpath ? { value: exports, capture: '' } : null);
                    if (!match) return;
                    for (const pattern of targets(match.value)) {
                        if (pattern === null) return;
                        if (!pattern.startsWith('./')) continue;
                        const target = pattern.replaceAll('*', () => match.capture);
                        if (!relative(target) || target.split('/').includes('..')) continue;
                        const candidate = normalize(join(pkg.dir, target));
                        if (!internal(candidate)) continue;
                        const hit = [candidate, candidate + '.json', join(candidate, 'tsconfig.json')].find(k => configs.has(k));
                        if (hit) return hit;
                    }
                    return;
                }
                const base = subpath ? join(pkg.dir, subpath) : join(pkg.dir, 'tsconfig.json');
                if (!internal(base)) return;
                return [base, base + '.json', join(base, 'tsconfig.json')].find(k => configs.has(k));
            }
            const rel = join(dir, ref);
            if (!internal(rel)) return;
            return [rel, rel + '.json', join(rel, 'tsconfig.json')].find(k => configs.has(k));
        }
        const options = {};
        for (const ref of Array.isArray(config.extends) ? config.extends : [config.extends]) {
            Object.assign(options, visit(lookup(ref, true), depth + 1, true));
        }
        const local = config.compilerOptions;
        if (relative(local?.baseUrl)) options.base = join(dir, local.baseUrl);
        if (record(local?.paths)) {
            options.paths = local.paths;
            options.pathsOrigin = dir;
        }
        if (options.paths) {
            options.origin = options.base ?? options.pathsOrigin;
        }
        // Inherited filters stay relative to the config that declared them.
        for (const name of ['files', 'include', 'exclude']) {
            if (Array.isArray(config[name])) {
                options[name] = config[name].filter(relative).map(item => join(dir, item)).filter(internal);
            }
        }
        if (!inherited) {
            if (Array.isArray(config.references)) {
                for (const ref of config.references) visit(lookup(ref?.path, false), depth + 1, false);
            }
            const emptyScope =
                (options.files?.length === 0 && !options.include?.length) ||
                (!options.files && options.include?.length === 0);
            const solution = file === start[0] && emptyScope && Array.isArray(config.references);
            const entry = { ...options, dir, solution };
            if (scopeIndexByFile.has(file)) {
                scopes[scopeIndexByFile.get(file)] = entry;
            } else {
                scopeIndexByFile.set(file, scopes.length);
                scopes.push(entry);
            }
        }
        active.delete(file);
        if (inherited) inheritedOptions.set(key, options);
        return options;
    }
    for (const file of start) visit(file, 0, false);
    return scopes;
}

// Match path segments with ** and individual characters with * or ?.
// Only the most recent wildcard is retried. Cap retries for hostile long
// patterns such as a wildcard followed by a near-matching repeated suffix.
function wildcardMatch(pattern, input, star, equals) {
    let i = 0;
    let j = 0;
    let retry = -1;
    let consumed = 0;
    let budget = Math.min(262144, (pattern.length + 1) * (input.length + 1) + 64);
    while (j < input.length) {
        if (--budget < 0) return false;
        if (pattern[i] === star) {
            retry = ++i;
            consumed = j;
        } else if (i < pattern.length && equals(pattern[i], input[j])) {
            i++;
            j++;
        } else if (retry >= 0) {
            i = retry;
            j = ++consumed;
        } else {
            return false;
        }
    }
    while (pattern[i] === star) i++;
    return i === pattern.length;
}

function matchSegment(pattern, segment) {
    if (!/[?*]/.test(pattern)) return pattern === segment;
    return wildcardMatch(pattern, segment, '*', (p, c) => p === '?' || p === c);
}

function matchesFile(pattern, file, parts) {
    if (!/[?*]/.test(pattern)) {
        const prefix = pattern.endsWith('/') ? pattern : pattern + '/';
        return pattern === '.' || pattern === './' || file === pattern || file.startsWith(prefix);
    }
    const clean = pattern.replace(/\/+$/, '');
    const segs = clean.split('/');
    const lastSeg = segs.at(-1) || '';
    if (wildcardMatch(segs, parts, '**', matchSegment)) return true;
    // TypeScript include/exclude directory globs (including dot-dirs like .storybook) implicitly cover descendants.
    if (pattern.endsWith('/') || (lastSeg && !/[?*]/.test(lastSeg) && lastSeg.lastIndexOf('.') <= 0)) {
        return wildcardMatch([...segs, '**'], parts, '**', matchSegment);
    }
    return false;
}

function covers(scope, file) {
    const { dir, files, include, exclude } = scope;
    if (files?.includes(file)) return true;
    if (!include && (files || (dir !== '.' && !file.startsWith(dir + '/')))) return false;
    const parts = file.split('/');
    const matches = pattern => matchesFile(pattern, file, parts);
    return (!include || include.some(matches)) && !exclude?.some(matches);
}

/**
 * Resolve only indexed artifacts. workspacePrefix places a nested scan under its
 * trusted repository root, so parent config paths keep their original origin.
 */
export function createTypeScriptResolver(codeByPath, metadata, workspacePrefix = '') {
    const prefix = normalize(workspacePrefix || '.');
    const root = internal(prefix) ? prefix : '.';
    const code = new Map();
    const configs = new Map();
    const byDir = new Map();
    const packages = new Map();
    const named = new Map();
    for (const [file, node] of codeByPath) {
        if (internal(file) && internal(normalize(file)) && /\.[cm]?[jt]sx?$/i.test(file)) {
            code.set(join(root, file), node);
        }
    }
    for (const [key, text] of metadata) {
        if (!relative(key)) continue;
        const file = join(root, key);
        if (!internal(file)) continue;
        const dir = dirname(file);
        const name = basename(file);
        if (name === 'package.json') {
            const manifest = parseConfig(text) || {};
            const pkg = { dir, manifest };
            packages.set(dir, pkg);
            if (typeof manifest.name === 'string' && manifest.name) {
                named.set(manifest.name, named.has(manifest.name) ? null : pkg);
            }
        } else if (/^[jt]sconfig[^/]*\.json$/i.test(name)) {
            const config = parseConfig(text);
            if (!config) continue;
            configs.set(file, config);
            if (!byDir.has(dir)) byDir.set(dir, []);
            byDir.get(dir).push(file);
        }
    }

    const cache = new Map();
    const scopesByDir = new Map();
    function context(file) {
        if (cache.has(file)) return cache.get(file);
        let pkg;
        let scopes;
        for (const dir of directories(dirname(file))) {
            pkg ??= packages.get(dir);
            if (!scopes && byDir.has(dir)) {
                if (!scopesByDir.has(dir)) {
                    const first = join(dir, 'tsconfig.json');
                    const start = configs.has(first) ? [first] : byDir.get(dir).sort();
                    scopesByDir.set(dir, readScopes(configs, start, named));
                }
                const candidates = scopesByDir.get(dir);
                let matched = candidates.filter(scope => covers(scope, file));
                // Vite tests may live outside the referenced source projects.
                // Use explicit solution aliases only when no project owns the file.
                if (!matched.length) {
                    matched = candidates.filter(scope => scope.solution && (scope.paths || scope.base));
                }
                if (matched.length) scopes = matched;
            }
            if (pkg && scopes) break;
        }
        const result = { pkg, scopes };
        cache.set(file, result);
        return result;
    }

    function probe(file) {
        if (!internal(file)) return null;
        if (file === '.' || file.endsWith('/')) file = join(file, 'index');
        const ext = extname(file);
        const remap = REMAPS.get(ext);
        const stem = remap ? file.slice(0, -ext.length) : file;
        for (const suffix of remap || PROBES) {
            const hit = code.get(stem + suffix);
            if (hit) return hit;
        }
        return null;
    }

    function packageTarget(pkg, value, capture = '', requireRelative = false, mode = 'import', allowBarePackage = false, depth = 0) {
        if (depth >= MAX_HOPS || value === null) return null;
        for (const pattern of targets(value, 0, mode)) {
            if (pattern === null) return null;
            const target = pattern.replaceAll('*', () => capture);
            if (requireRelative && !pattern.startsWith('./')) {
                if (allowBarePackage && !pattern.startsWith('#') && !pattern.startsWith('/') && relative(target) && !target.split('/').includes('..')) {
                    const bareHit = workspace(target, pkg, mode, depth + 1);
                    if (bareHit) return bareHit;
                }
                continue;
            }
            if (!relative(target) || target.split('/').includes('..')) continue;
            const rel = normalize(target);
            const hit = probe(join(pkg.dir, rel));
            if (hit) return hit;
            // Build output is normally excluded from scans. Workspace exports
            // often point at dist/index.js or dist/src/index.js.
            if (rel.startsWith('dist/')) {
                const source = rel.slice(5).replace(/\.d\.([cm]?)ts$/, '.$1js');
                const alternative = probe(join(pkg.dir, source.startsWith('src/') ? source : 'src/' + source));
                if (alternative) return alternative;
            }
        }
        return null;
    }

    function workspace(name, local, mode = 'import', depth = 0) {
        if (depth >= MAX_HOPS) return null;
        const parts = name.split('/');
        const count = name.startsWith('@') ? 2 : 1;
        const packageName = parts.slice(0, count).join('/');
        const pkg = local?.manifest.name === packageName ? local : named.get(packageName);
        if (!pkg) return null;
        const subpath = parts.slice(count).join('/');
        const { exports, source, module, types, typings, main } = pkg.manifest;
        const map = record(exports) && Object.keys(exports).some(key => key.startsWith('.'));
        const match = map ? matchMapping(exports, subpath ? './' + subpath : '.') : null;
        // An explicit exports map closes every entry it does not expose.
        if (exports !== undefined) {
            if (map) return match ? packageTarget(pkg, match.value, match.capture, true, mode, false, depth) : null;
            return subpath ? null : packageTarget(pkg, exports, '', true, mode, false, depth);
        }
        return packageTarget(pkg, subpath
            ? ['src/' + subpath, subpath]
            : [source, module, types, typings, main, 'src/index', 'index'], '', false, mode, false, depth);
    }

    return (importerPath, specifier, importKind = 'import') => {
        const mode = importKind === 'require' ? 'require' : 'import';
        if (!relative(specifier) || !internal(normalize(importerPath))) return null;
        const raw = specifier.split('?', 1)[0];
        const name = raw.startsWith('#') ? raw : raw.split('#', 1)[0];
        const file = join(root, importerPath);
        if (name.startsWith('./') || name.startsWith('../') || name === '.' || name === '..') {
            const isDirOnly = name === '.' || name === '..' || name.endsWith('/') || name.endsWith('/.') || name.endsWith('/..');
            const joined = join(dirname(file), name);
            return probe(isDirOnly && joined !== '.' && !joined.endsWith('/') ? joined + '/' : joined);
        }
        if (!name || name.includes('//') || name.split('/').includes('..')) return null;
        const { pkg, scopes } = context(file);
        if (name.startsWith('#')) {
            const match = matchMapping(pkg?.manifest.imports, name);
            return match ? packageTarget(pkg, match.value, match.capture, true, mode, true, 0) : null;
        }
        for (const scope of scopes || []) {
            const match = matchMapping(scope.paths, name);
            if (Array.isArray(match?.value)) {
                for (const pattern of match.value) {
                    if (!relative(pattern) || !internal(scope.origin)) continue;
                    const hit = probe(join(scope.origin, pattern.replaceAll('*', () => match.capture)));
                    if (hit) return hit;
                }
            }
            if (internal(scope.base)) {
                const hit = probe(join(scope.base, name));
                if (hit) return hit;
            }
        }
        if (!scopes && (name.startsWith('@/') || name.startsWith('~/'))) {
            const part = name.slice(2);
            const candidates = new Set([
                probe(join(pkg?.dir || root, 'src', part)),
                probe(join(root, part)),
            ]);
            candidates.delete(null);
            return candidates.size === 1 ? candidates.values().next().value : null;
        }
        return workspace(name, pkg, mode, 0);
    };
}
