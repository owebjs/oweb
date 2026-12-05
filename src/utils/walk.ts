import { existsSync, readdirSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { mergePaths } from './utils';
import { Hook } from '../structures/Hook';
import { warn } from './logger';

export interface WalkResult {
    name: string;
    path: string;
    hooks: (typeof Hook)[];
    rel: string;
    filePath: string;
}

// Route files. Other modules in the tree (helpers such as `config.mjs`) are not routes.
const ROUTE_EXTENSIONS = ['.js', '.ts'];
// A hook file may use any extension Node can load; a hook that is not recognised would be skipped.
const HOOK_EXTENSIONS = ['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts'];
const HOOK_BASENAME = '_hooks';
// Source extension -> the extension a compiler emits for it.
const COMPILED_EXTENSION: Record<string, string> = { '.ts': '.js', '.mts': '.mjs', '.cts': '.cjs' };

const isDeclarationFile = (fileName: string) => /\.d\.[cm]?ts$/.test(fileName);

const isRouteFile = (fileName: string) =>
    ROUTE_EXTENSIONS.includes(path.extname(fileName)) && !isDeclarationFile(fileName);

export const isHookFile = (fileName: string) =>
    HOOK_EXTENSIONS.includes(path.extname(fileName)) &&
    !isDeclarationFile(fileName) &&
    path.basename(fileName, path.extname(fileName)) === HOOK_BASENAME;

/**
 * One hook file per folder. A source file next to its compiled output (`_hooks.ts` +
 * `_hooks.js`, as `tsc` without `outDir` leaves them) resolves to the compiled file; any other
 * combination is ambiguous and fails startup.
 */
const pickHookFile = (candidates: string[], directory: string): string | undefined => {
    if (candidates.length <= 1) return candidates[0];

    if (candidates.length === 2) {
        const [a, b] = candidates;
        if (COMPILED_EXTENSION[path.extname(a)] === path.extname(b)) return b;
        if (COMPILED_EXTENSION[path.extname(b)] === path.extname(a)) return a;
    }

    throw new Error(`More than one hook file in ${directory}: ${candidates.join(', ')}`);
};

const isScopeDir = (dir: string) => {
    const lastdir = path.basename(dir);
    return lastdir.startsWith('(') && lastdir.endsWith(')');
};

/**
 * True when `childDir` is `parentDir` or inside it, compared by path segments (a string prefix
 * would make `admin/_hooks` apply to the sibling `administrators/`).
 */
const isSameOrInside = (parentDir: string, childDir: string) => {
    const relative = path.relative(parentDir, childDir);
    if (relative === '') return true;
    // `..admin` is a folder inside parentDir; only `..` or `../…` leaves it.
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** Directory → the hook file actually found there (with its real extension). */
type HookFiles = Map<string, string>;

/**
 * Picks the hooks that apply to files in `directory`, outermost first.
 *
 * A folder named `(scope)` that has its own `_hooks` file is a boundary: hooks above it do not
 * apply below it. The order is always outermost-first, and every parent hook a boundary drops is
 * logged once, so a boundary is never silent.
 */
const resolveHookChain = (hookFiles: HookFiles, directory: string, warned: Set<string>) => {
    const applicable = [...hookFiles.keys()]
        .filter((hookDir) => isSameOrInside(hookDir, directory))
        .sort((a, b) => a.length - b.length); // outermost first

    let boundary = -1;
    for (let i = applicable.length - 1; i >= 0; i--) {
        if (isScopeDir(applicable[i])) {
            boundary = i;
            break;
        }
    }

    if (boundary <= 0) return applicable;

    const dropped = applicable.slice(0, boundary);
    const key = applicable[boundary];
    if (!warned.has(key)) {
        warned.add(key);
        warn(
            `Scope boundary ${key}: parent hooks are NOT applied below it: ${dropped
                .map((d) => path.join(d, hookFiles.get(d)!))
                .join(', ')}`,
            'Hooks',
        );
    }

    return applicable.slice(boundary);
};

const loadHook = async (hookFile: string): Promise<typeof Hook> => {
    let imported: any;
    try {
        imported = await import(pathToFileURL(hookFile).href);
    } catch (e) {
        // Fail closed: serving the routes without a hook that failed to load would leave them
        // unprotected.
        throw new Error(`Failed to load hook ${hookFile}: ${(e as Error).message}`, { cause: e });
    }

    if (typeof imported?.default !== 'function') {
        throw new Error(`Hook ${hookFile} must have a default export (a Hook class).`);
    }

    return imported.default;
};

export const walk = async (
    directory: string,
    tree: string[] = [],
    fallbackDir?: string,
    hookFiles: HookFiles = new Map(),
    hookCache: Map<string, typeof Hook> = new Map(),
    warned: Set<string> = new Set(),
): Promise<WalkResult[]> => {
    const results: WalkResult[] = [];
    const directoryResolve = path.resolve(directory);
    const entries = readdirSync(directory).sort((a, b) => a.localeCompare(b));

    // Register this folder's hook before walking anything in it, so files and folders that sort
    // before `_hooks` (`_actions/`, `_bulk.post.ts`) still get it.
    const hookFileName = pickHookFile(entries.filter(isHookFile), directoryResolve);
    if (hookFileName) {
        hookFiles.set(directoryResolve, hookFileName);
    }

    for (const fileName of entries) {
        if (isHookFile(fileName)) continue;

        const filePath = path.join(directory, fileName);
        const fileStats = statSync(filePath);

        if (fileStats.isDirectory()) {
            results.push(
                ...(await walk(
                    filePath,
                    [...tree, fileName],
                    fallbackDir,
                    hookFiles,
                    hookCache,
                    warned,
                )),
            );
            continue;
        }

        if (!isRouteFile(fileName)) continue;

        const chain = resolveHookChain(hookFiles, directoryResolve, warned);
        const hookFunctions: (typeof Hook)[] = [];

        for (const hookDir of chain) {
            const hookName = hookFiles.get(hookDir)!;
            let target: string;

            if (fallbackDir) {
                let rootWalkDir = directoryResolve;
                for (let i = 0; i < tree.length; i++) {
                    rootWalkDir = path.dirname(rootWalkDir);
                }

                const fallbackRoot = path.isAbsolute(fallbackDir)
                    ? fallbackDir
                    : path.join(process.cwd(), fallbackDir);
                const targetDir = path.join(fallbackRoot, path.relative(rootWalkDir, hookDir));
                // The fallback tree is either the same sources or their compiled output.
                const ext = path.extname(hookName);
                const sameName = path.join(targetDir, hookName);
                target = existsSync(sameName)
                    ? sameName
                    : path.join(targetDir, HOOK_BASENAME + (COMPILED_EXTENSION[ext] ?? ext));
            } else {
                // Import the file that exists (`_hooks.ts` when running from sources).
                target = path.join(hookDir, hookName);
            }

            let hook = hookCache.get(target);
            if (!hook) {
                hook = await loadHook(target);
                hookCache.set(target, hook);
            }
            hookFunctions.push(hook);
        }

        results.push({
            name: fileName,
            path: directory,
            hooks: hookFunctions,
            rel: mergePaths(...tree, fileName),
            filePath,
        });
    }

    return results;
};
