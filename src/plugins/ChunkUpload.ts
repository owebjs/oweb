import {
    appendFile,
    mkdir,
    readFile,
    rename,
    rm,
    stat,
    truncate,
    writeFile,
} from 'node:fs/promises';
import nodePath from 'node:path';

export interface FileData {
    buffer: Buffer;
    /**
     * Name of the file inside `options.path`. Only a plain name is accepted (no directories,
     * no `..`). Prefer a server-generated upload id over the client's file name, so two uploads
     * can never write into each other.
     */
    fileName: string;
    currentChunk: number;
    totalChunks: number;
}

export interface ChunkUploadOptions {
    /**
     * Path to save file
     */
    path: string;
    /**
     * Max chunk size in bytes
     */
    maxChunkSize: number;
    /**
     * Max file size in bytes. Checked on every chunk.
     */
    maxFileSize?: number;
    /**
     * Upper bound for `totalChunks` (default 10 000).
     */
    maxChunks?: number;
}

export interface ChunkUploadResult {
    status: ChunkUploadStatus;
    uploadCompleted?: true;
    currentChunk?: number;
}

export enum ChunkUploadStatus {
    Success = 'SUCCESS',
    FileTooLarge = 'FILE_TOO_LARGE',
    ChunkTooLarge = 'CHUNK_TOO_LARGE',
    InvalidChunk = 'INVALID_CHUNK',
    /** The file name is not a plain name inside `options.path`. */
    InvalidFileName = 'INVALID_FILE_NAME',
    /** The final file already exists; it is never overwritten. */
    FileExists = 'FILE_EXISTS',
}

const DEFAULT_MAX_CHUNKS = 10_000;

const TEMP_SUFFIX = '.tmp';
const META_SUFFIX = '.tmp.meta';
// Characters Windows does not allow in file names (':' also opens NTFS alternate data streams),
// plus control characters and path separators.
const FORBIDDEN_CHARACTERS = /[\x00-\x1f<>:"/\\|?*]/;
// Device names Windows reserves, with or without an extension.
const RESERVED_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Resolves `fileName` inside `dir`, or null unless it is a plain file name that is valid on every
 * platform and cannot collide with the upload's own temporary files.
 */
function resolveInside(dir: string, fileName: unknown): string | null {
    if (typeof fileName !== 'string') return null;
    if (!fileName || fileName === '.' || fileName === '..') return null;
    // The meta file adds its suffix to the name; keep that within the usual 255-byte limit.
    if (Buffer.byteLength(fileName, 'utf8') + META_SUFFIX.length > 255) return null;
    if (FORBIDDEN_CHARACTERS.test(fileName) || RESERVED_NAMES.test(fileName)) return null;
    if (/[. ]$/.test(fileName)) return null;
    // Case-insensitive: on Windows and macOS `a.TMP` is the temp file of upload `a`.
    const lower = fileName.toLowerCase();
    if (lower.endsWith(TEMP_SUFFIX) || lower.endsWith(META_SUFFIX)) return null;

    const root = nodePath.resolve(dir);
    const target = nodePath.resolve(root, fileName);
    return nodePath.relative(root, target) === fileName ? target : null;
}

// Chunks of one upload are processed one at a time in this process, so a retried or concurrent
// chunk cannot pass the order check twice.
const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.catch(() => {});
    locks.set(key, settled);
    try {
        return await run;
    } finally {
        if (locks.get(key) === settled) locks.delete(key);
    }
}

async function sizeOf(filePath: string): Promise<number> {
    try {
        return (await stat(filePath)).size;
    } catch {
        return 0;
    }
}

async function exists(filePath: string): Promise<boolean> {
    try {
        await stat(filePath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Appends one chunk of an upload. Chunks must arrive in order, 1..totalChunks.
 *
 * Chunk numbers must be integers, `totalChunks` is capped, `maxFileSize` is enforced on every
 * chunk, chunk order is tracked in a `.tmp.meta` side file, names that would leave
 * `options.path` are rejected, and an existing file is never overwritten.
 */
export async function ChunkUpload(
    file: FileData,
    options: ChunkUploadOptions,
): Promise<ChunkUploadResult> {
    const { buffer, fileName, currentChunk, totalChunks } = file;
    const { path, maxChunkSize, maxFileSize } = options;
    const maxChunks = options.maxChunks ?? DEFAULT_MAX_CHUNKS;

    if (
        !Number.isInteger(currentChunk) ||
        !Number.isInteger(totalChunks) ||
        currentChunk < 1 ||
        totalChunks < 1 ||
        totalChunks > maxChunks ||
        currentChunk > totalChunks
    ) {
        return { status: ChunkUploadStatus.InvalidChunk };
    }

    if (!Buffer.isBuffer(buffer)) {
        return { status: ChunkUploadStatus.InvalidChunk };
    }

    if (buffer.length > maxChunkSize) {
        return { status: ChunkUploadStatus.ChunkTooLarge };
    }

    const filePath = resolveInside(path, fileName);
    if (!filePath) {
        return { status: ChunkUploadStatus.InvalidFileName };
    }

    await mkdir(path, { recursive: true });

    // Case variants of one name are the same file on case-insensitive file systems.
    const lockKey = process.platform === 'linux' ? filePath : filePath.toLowerCase();
    return withLock(lockKey, () =>
        appendChunk(filePath, buffer, currentChunk, totalChunks, maxFileSize),
    );
}

async function appendChunk(
    filePath: string,
    buffer: Buffer,
    currentChunk: number,
    totalChunks: number,
    maxFileSize: number | undefined,
): Promise<ChunkUploadResult> {
    const chunkPath = filePath + TEMP_SUFFIX;
    const metaPath = filePath + META_SUFFIX;

    if (await exists(filePath)) {
        return { status: ChunkUploadStatus.FileExists };
    }

    let sizeSoFar = 0;

    if (currentChunk === 1) {
        await rm(chunkPath, { force: true });
    } else {
        let meta: { next?: unknown; totalChunks?: unknown; size?: unknown } = {};
        try {
            meta = JSON.parse(await readFile(metaPath, 'utf8'));
        } catch {
            return { status: ChunkUploadStatus.InvalidChunk };
        }
        if (
            meta.next !== currentChunk ||
            meta.totalChunks !== totalChunks ||
            typeof meta.size !== 'number'
        ) {
            return { status: ChunkUploadStatus.InvalidChunk };
        }

        // The meta file records the bytes of every accepted chunk. If the temp file is shorter,
        // it was lost; if it is longer, an append finished but its meta update did not (crash,
        // error): drop those bytes so the retried chunk is not stored twice.
        const onDisk = await sizeOf(chunkPath);
        if (onDisk < meta.size || !(await exists(chunkPath))) {
            return { status: ChunkUploadStatus.InvalidChunk };
        }
        if (onDisk > meta.size) await truncate(chunkPath, meta.size);
        sizeSoFar = meta.size;
    }

    if (typeof maxFileSize === 'number' && sizeSoFar + buffer.length > maxFileSize) {
        await rm(chunkPath, { force: true });
        await rm(metaPath, { force: true });
        return { status: ChunkUploadStatus.FileTooLarge };
    }

    await appendFile(chunkPath, buffer);

    if (currentChunk === totalChunks) {
        if (await exists(filePath)) {
            await rm(chunkPath, { force: true });
            await rm(metaPath, { force: true });
            return { status: ChunkUploadStatus.FileExists };
        }
        // Rename first: if the process dies here, the meta still describes the temp file.
        await rename(chunkPath, filePath);
        await rm(metaPath, { force: true });
        return { status: ChunkUploadStatus.Success, uploadCompleted: true };
    }

    await writeFile(
        metaPath,
        JSON.stringify({ next: currentChunk + 1, totalChunks, size: sizeSoFar + buffer.length }),
    );
    return { status: ChunkUploadStatus.Success, currentChunk };
}
