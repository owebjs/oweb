import type { ParsedPath } from 'node:path';

export const mergePaths = (...paths: string[]) =>
    '/' +
    paths
        .map((path) => path.replace(/^\/|\/$/g, ''))
        .filter((path) => path !== '')
        .join('/');

// Stop at the first `]` so `[a]-[b]` is two params.
const regBackets = /\[([^\]]*)\]/g;

const transformBrackets = (value: string) => value.replace(regBackets, (_, s) => `:${s}`);

export const convertParamSyntax = (path: string) => {
    const subpaths = [];

    for (const subpath of path.split('/')) {
        subpaths.push(transformBrackets(subpath));
    }

    return mergePaths(...subpaths);
};

export const convertCatchallSyntax = (url: string) => url.replace(/:\.\.\.\w+/g, '*');

export const formatSSE = (chunk: any) => {
    if (typeof chunk === 'object') {
        try {
            chunk = JSON.stringify(chunk);
        } catch (e) {
            chunk = String(chunk);
        }
    }
    // One `data:` line per line of the payload, so a value containing "\n\n" or "\nevent:"
    // cannot end the event early or inject new ones.
    return (
        String(chunk)
            .split(/\r\n|\r|\n/)
            .map((line) => `data: ${line}\n`)
            .join('') + '\n'
    );
};

export const buildRoutePath = (parsedFile: ParsedPath) => {
    const directory = parsedFile.dir === parsedFile.root ? '' : parsedFile.dir;
    // Only `index` and `index.<method>` are index routes (`indexer.ts` is `/indexer`).
    const isIndex = parsedFile.name === 'index' || parsedFile.name.startsWith('index.');
    const name = isIndex ? parsedFile.name.slice('index'.length) : `/${parsedFile.name}`;

    return directory + name;
};

export const buildRouteURL = (path: string) => {
    const paths = path.split('/');

    //remove paranthesis used to group hooks to normalize the path
    const normalizedPath = paths
        .map((x) => {
            if (x.startsWith('(') && x.endsWith(')')) {
                x = x.slice(1, -1);
            }
            return x;
        })
        .join('/');

    let method = 'get';

    // Take every `[param=matcher]` out of the path, anywhere in a segment
    // (`[a=integer]-[b=integer]`). The matcher name is everything up to the closing bracket.
    const matchers: { paramName: string; matcherName: string }[] = [];
    const pathWithoutMatchers = normalizedPath.replace(
        /\[([^\]=]+)=([^\]]+)\]/g,
        (_, paramName: string, matcherName: string) => {
            // A catch-all `[...rest]` becomes `*`, and Fastify exposes its value as params['*'].
            matchers.push({
                paramName: paramName.startsWith('...') ? '*' : paramName,
                matcherName,
            });
            return `[${paramName}]`;
        },
    );

    const paramURL = convertParamSyntax(pathWithoutMatchers);
    let url = convertCatchallSyntax(paramURL);

    for (const m of ['.DELETE', '.POST', '.PATCH', '.GET', '.PUT']) {
        if (path.endsWith(m) || path.endsWith(m.toLowerCase())) {
            method = m.toLowerCase().slice(1);
            url = url.slice(0, url.length - m.length);
            break;
        }
    }

    return {
        url,
        method,
        matchers,
    };
};
