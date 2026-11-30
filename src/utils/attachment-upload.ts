import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { hulyError } from './errors.js';
import { attachment, tracker } from '../huly-types.js';
import { allowedRoots, describeError, formatSize, isSafeBlobId } from './task-detail.js';

/**
 * Upload local files as attachments of an issue. Shared by `huly attach` and
 * the `huly_add_attachment` MCP tool. Every path is checked and every file read
 * before anything is sent, so a bad argument never leaves half the files on
 * the server; the client is passed in so this module loads outside the bundle.
 */

export interface UploadLimits {
    maxFileBytes: number;
    maxTotalBytes: number;
    maxFiles: number;
}

const MiB = 1024 * 1024;
// `put` in the SDK buffers the whole file in memory before sending it.
export const UPLOAD_LIMITS: UploadLimits = { maxFileBytes: 50 * MiB, maxTotalBytes: 200 * MiB, maxFiles: 20 };

// The SDK's `put` has no timeout of its own; matches the download side.
export const UPLOAD_TIMEOUT_MS = 120_000;

type CallErrorCode = 'auth' | 'connection';

/**
 * Mark an error that no later file in the same call could escape: a refused
 * credential or a dropped connection. The client passes what it catches
 * through here, which decides by the error's class and status, never its
 * message: a storage `NetworkError`, an HTTP 401 or 403, a Huly status of
 * Unauthorized, Forbidden, TokenExpired or ConnectionClosed, or a Node network
 * code. Anything else, such as an upload refused with "File type forbidden",
 * is returned as is and stays a failure of that one file.
 */
export function toCallError(e: unknown): unknown {
    const explicit = callErrorCode(e);
    if (explicit) return e;
    const code = callErrorClass(e);
    if (!code) return e;
    return Object.assign(hulyError(code, describeError(e)), { cause: e });
}

/**
 * Opening the storage client failed: a refused credential, or else storage
 * could not be reached. Nothing was sent, so no blob can land.
 */
export function storageUnreachable(e: unknown): unknown {
    const code = callErrorCode(e) ?? callErrorClass(e) ?? 'connection';
    const error = (e as { code?: unknown })?.code === code ? e : Object.assign(hulyError(code, describeError(e)), { cause: e });
    return notStarted(error);
}

/** Marks an upload that never reached `put`'s request, so a retry cannot store the file twice. */
function notStarted(e: unknown): unknown {
    return e && typeof e === 'object' ? Object.assign(e, { uploadStarted: false }) : e;
}

function uploadStarted(e: unknown): boolean {
    return (e as { uploadStarted?: unknown })?.uploadStarted !== false;
}

// Failures to connect at all: no byte of the upload went out.
const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

function callErrorClass(e: unknown): CallErrorCode | null {
    const err = e as { name?: unknown; status?: any; response?: { status?: unknown }; code?: unknown; cause?: { code?: unknown } } | null;
    if (!err || typeof err !== 'object') return null;
    if (err.name === 'NetworkError') return 'connection';
    const status = typeof err.status === 'number' ? err.status : err.response?.status;
    if (status === 401 || status === 403) return 'auth';
    const platform = typeof err.status?.code === 'string' ? err.status.code : '';
    if (/:(Unauthorized|Forbidden|TokenExpired)$/.test(platform)) return 'auth';
    if (/:ConnectionClosed$/.test(platform)) return 'connection';
    return NETWORK_CODES.has(nodeErrorCode(e)) ? 'connection' : null;
}

/**
 * A Node network error's code, on the error itself or down its causes (fetch
 * puts it on its own error's cause), including the attempts of an
 * `AggregateError` (a dual-stack connect that failed on every address).
 */
function nodeErrorCode(e: unknown, depth = 0): string {
    const at = e as { code?: unknown; cause?: unknown; errors?: unknown } | null;
    if (!at || typeof at !== 'object' || depth > 6) return '';
    if (typeof at.code === 'string' && NETWORK_CODES.has(at.code)) return at.code;
    if (Array.isArray(at.errors)) {
        for (const inner of at.errors) {
            const code = nodeErrorCode(inner, depth + 1);
            if (code) return code;
        }
    }
    return nodeErrorCode(at.cause, depth + 1);
}

/**
 * Whether a failure is known to precede the first request: every underlying
 * cause, down `cause` and across the attempts of an `AggregateError`, is a
 * failure to connect at all. Any other code, or no code, may have sent bytes.
 */
function beforeFirstRequest(e: unknown, depth = 0): boolean {
    const at = e as { code?: unknown; cause?: unknown; errors?: unknown } | null;
    if (!at || typeof at !== 'object' || depth > 6) return false;
    if (Array.isArray(at.errors) && at.errors.length > 0) return at.errors.every((inner) => beforeFirstRequest(inner, depth + 1));
    if (typeof at.code === 'string' && CONNECT_CODES.has(at.code)) return true;
    if (typeof at.code === 'string' && /^(E[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+)$/.test(at.code)) return false;
    return beforeFirstRequest(at.cause, depth + 1);
}

/** Only an explicit code ends the call; a message that merely mentions "forbidden" does not. */
function callErrorCode(e: unknown): CallErrorCode | null {
    const code = (e as { code?: unknown })?.code;
    return code === 'auth' || code === 'connection' ? code : null;
}

export interface BlobStorage {
    put(objectName: string, data: Buffer, contentType: string, size?: number, options?: { signal?: AbortSignal }): Promise<{ _id?: unknown } | undefined>;
    remove(objectName: string): Promise<void>;
}

/** What the pinned SDK's `StorageClientImpl.put` returns for a stored file. */
export interface StoredBlob {
    _class: string;
    _id: string;
    space: string;
    modifiedOn: unknown;
    modifiedBy: string;
    provider: string;
    contentType: unknown;
    etag: unknown;
    version: null;
    size: unknown;
}

/**
 * Uploads through our own request instead of the SDK's `put`, which follows
 * redirects, has no way to be cancelled, and throws away the HTTP status and
 * the connect code that decide whether the call can go on. The request is the
 * one `put` makes (a multipart `file` field named after the key, posted to the
 * upload URL with the bearer token) and the result has the shape `put`
 * returns. `send` defaults to whatever the global `fetch` is at call time, so
 * the proxy wrapper set up at startup applies; nothing global is replaced.
 * Removal goes to `files`, the SDK storage client.
 */
export function uploadStorage(
    files: Pick<BlobStorage, 'remove'>,
    target: { uploadUrl: string | null; token: string },
    send: typeof fetch = (input, init) => globalThis.fetch(input, init),
): BlobStorage {
    return {
        put: (key, data, type, _size, options) => postBlob(send, target, key, data, type, options?.signal),
        remove: (key) => files.remove(key),
    };
}

async function postBlob(
    send: typeof fetch,
    target: { uploadUrl: string | null; token: string },
    key: string,
    data: Buffer,
    type: string,
    signal: AbortSignal | undefined,
): Promise<StoredBlob> {
    if (!target.uploadUrl) throw notStarted(new Error('Storage has no upload endpoint (the server config sets no UPLOAD_URL)'));
    const form = new FormData();
    form.append('file', new File([new Uint8Array(data)], key, { type }));
    let response: Response;
    try {
        response = await send(target.uploadUrl, {
            method: 'POST',
            body: form,
            headers: { Authorization: `Bearer ${target.token}` },
            // The first endpoint may have stored the file before redirecting,
            // and following it would hide that behind the next one's outcome.
            redirect: 'manual',
            signal,
        });
    } catch (e) {
        // A connection error; whether bytes went out is decided from its causes.
        throw Object.assign(new Error(`Network error ${describeError(e)}`), { name: 'NetworkError', cause: e });
    }
    const status = response.status;
    if (status >= 300 && status < 400) {
        discard(response);
        throw Object.assign(
            hulyError('connection', `Storage redirected the upload (HTTP ${status}); the redirect was not followed, and the first endpoint may have stored the file`),
            { status },
        );
    }
    if (status === 401 || status === 403) {
        // The status decides; a body that never ends cannot hold the call up.
        discard(response);
        throw Object.assign(hulyError('auth', `Storage refused the upload credential (HTTP ${status})`), { status });
    }
    if (!response.ok) {
        const text = await bodyStart(response);
        throw Object.assign(new Error(`Storage refused the upload (HTTP ${status})${text ? `: ${text}` : ''}`), { status });
    }
    let result: unknown;
    try {
        result = await response.json();
    } catch (e) {
        throw new Error(`Storage returned an unreadable upload response: ${describeError(e)}`);
    }
    const first = Array.isArray(result) ? (result[0] as Record<string, any> | undefined) : undefined;
    if (!first || typeof first !== 'object' || !Object.hasOwn(first, 'id')) {
        const reason = first && typeof first === 'object' && typeof first.error === 'string' ? `: ${first.error}` : '';
        throw new Error(`Storage returned an unexpected upload response${reason}`);
    }
    const meta = first.metadata && typeof first.metadata === 'object' ? first.metadata : {};
    return {
        _class: 'core:class:Blob',
        _id: first.id,
        space: 'core:space:Configuration',
        modifiedOn: meta.lastModified,
        modifiedBy: 'core:account:System',
        provider: '',
        contentType: meta.contentType,
        etag: meta.etag,
        version: null,
        size: meta.size,
    };
}

function discard(response: Response): void {
    response.body?.cancel().catch(() => {});
}

/** The first bytes of an error response, for its message; the rest is not waited for. */
async function bodyStart(response: Response, limit = 512): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < limit) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        reader.cancel().catch(() => {});
    }
    return describeError(Buffer.concat(chunks).subarray(0, limit).toString('utf8'));
}

/**
 * Store one blob under `key`, which the caller generates so it can clean up
 * after any failure. At the deadline the request is aborted, along with any
 * read of its response; the file may still have been stored, so the caller
 * keeps the key.
 */
export async function storeBlob(
    storage: BlobStorage,
    key: string,
    data: Buffer,
    type: string,
    timeoutMs: number = UPLOAD_TIMEOUT_MS,
): Promise<{ _id: string }> {
    let timer: NodeJS.Timeout | undefined;
    const abort = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(hulyError('connection', `Upload timed out after ${Math.round(timeoutMs / 1000)}s`));
            abort.abort();
        }, timeoutMs);
    });
    let blob: { _id?: unknown } | undefined;
    try {
        blob = await Promise.race([storage.put(key, data, type, data.byteLength, { signal: abort.signal }), timeout]);
    } catch (e) {
        const error = toCallError(e);
        throw beforeFirstRequest(e) ? notStarted(error) : error;
    } finally {
        clearTimeout(timer);
    }
    const id = typeof blob?._id === 'string' ? blob._id : '';
    // The id is later spliced into the files URL, like the ones read back.
    if (!isSafeBlobId(id)) {
        let left = '';
        try {
            await storage.remove(key);
        } catch (removeError) {
            left = `; the file sent under ${key} could not be removed: ${describeError(removeError)}`;
        }
        throw hulyError('unknown', `Storage returned an invalid file reference${left}`);
    }
    return { _id: id };
}

/** Remove a stored blob; the id is spliced into the files URL, so an unsafe one is refused unsent. */
export async function removeStoredBlob(storage: Pick<BlobStorage, 'remove'>, blobId: string): Promise<void> {
    if (!isSafeBlobId(blobId)) throw hulyError('invalid_input', 'Invalid attachment file reference');
    try {
        await storage.remove(encodeURIComponent(blobId));
    } catch (e) {
        throw toCallError(e);
    }
}

/** Record a stored blob in the issue's `attachments` collection, which also bumps its count. */
export async function addAttachmentRecord(
    client: { addCollection: (...args: any[]) => Promise<string> },
    issue: { _id: string; space: string },
    attrs: { name: string; file: string; type: string; size: number; lastModified: number },
    classes: { attachment: string; issue: string },
): Promise<string> {
    try {
        return await client.addCollection(classes.attachment, issue.space, issue._id, classes.issue, 'attachments', attrs);
    } catch (e) {
        throw toCallError(e);
    }
}

/**
 * What `HulyClient` does, kept here so it is tested: the client module only
 * loads inside the bundle. The blob goes up under the generated key; the name
 * is for the record alone.
 */
export async function uploadFile(storage: BlobStorage, file: { key: string; name: string; data: Buffer; type: string }): Promise<{ _id: string }> {
    return await storeBlob(storage, file.key, file.data, file.type);
}

export async function recordAttachment(
    client: { addCollection: (...args: any[]) => Promise<string> },
    issue: { _id: string; space: string },
    attrs: { name: string; file: string; type: string; size: number; lastModified: number },
): Promise<string> {
    return await addAttachmentRecord(client, issue, attrs, {
        attachment: attachment.class.Attachment,
        issue: tracker.class.Issue,
    });
}

/** A partial upload still prints every result, but a script must not read it as done. */
export function attachExitCode(result: { failed: number }): number {
    return result.failed > 0 ? 1 : 0;
}

/** The text view of `huly attach`; kept here so it is tested outside the bundle. */
export function formatAttachText(taskId: string, result: { uploaded: number; files: UploadedFile[] }): string {
    let output = `📎 Attached ${result.uploaded} of ${result.files.length} file(s) to ${taskId}:\n`;
    for (const file of result.files) {
        output += `  - ${file.name} (${file.type}, ${formatSize(file.size)})`;
        if (file.uploadError) output += ` ⚠️ upload failed: ${file.uploadError}`;
        if (file.cleanupError) output += ` ⚠️ stored file ${file.blobId} could not be removed: ${file.cleanupError}`;
        if (file.pendingKey) output += ` (if it was stored, it is under ${file.pendingKey})`;
        output += '\n';
    }
    return output;
}

export interface PreparedFile {
    path: string;
    name: string;
    type: string;
    size: number;
    lastModified: number;
    data: Buffer;
}

export interface UploadedFile {
    path: string;
    name: string;
    type: string;
    size: number;
    attachmentId: string | null;
    blobId: string | null;
    uploadError?: string;
    cleanupError?: string;
    /** The key a failed file's blob is under if `put` stored it before failing. */
    pendingKey?: string;
}

export interface AttachmentUploadSource {
    getTask(taskId: string): Promise<any | null>;
    uploadBlob(file: { key: string; name: string; data: Buffer; type: string }): Promise<{ _id: string }>;
    removeBlob(blobId: string): Promise<void>;
    addIssueAttachment(task: any, attrs: { name: string; file: string; type: string; size: number; lastModified: number }): Promise<string>;
}

const MIME_TYPES: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain',
    '.log': 'text/plain',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.yaml': 'application/yaml',
    '.yml': 'application/yaml',
    '.zip': 'application/zip',
    '.gz': 'application/gzip',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
};

/**
 * Key a blob is stored under. The upload endpoint keeps the key it is sent,
 * so the file name would let two uploads of `report.pdf` overwrite each other
 * across the workspace; the name lives on the attachment record instead.
 */
export function blobObjectName(): string {
    return randomUUID();
}

export function mimeTypeFor(name: string): string {
    return MIME_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

export async function prepareUploads(paths: string[], limits: Partial<UploadLimits> = {}): Promise<PreparedFile[]> {
    const caps = { ...UPLOAD_LIMITS, ...limits };
    const given = paths.map((p) => p.trim());
    if (given.length === 0) throw hulyError('invalid_input', 'No file to attach');
    if (given.some((p) => !p)) throw hulyError('invalid_input', 'A file path is empty');
    if (given.length > caps.maxFiles) {
        throw hulyError('invalid_input', `At most ${caps.maxFiles} files can be attached in one call (got ${given.length})`);
    }

    const roots = await uploadRoots();
    const files: PreparedFile[] = [];
    let used = 0;
    for (const input of given) {
        const file = await readAllowed(input, roots, caps, used);
        used += file.size;
        files.push(file);
    }
    return files;
}

/**
 * Where files may be read from. Unlike downloads, the temp directory is not a
 * default: reading sends a file to a workspace many people see, and temp is
 * shared with every other process. A working directory of home or the
 * filesystem root would expose everything under it, so that needs an explicit
 * HULY_UPLOAD_ROOT, which is held to the same breadth rule. Only the working
 * directory default is refused inside a hidden directory: an explicit root
 * there (a checkout under `.claude/worktrees/…`) is the operator's choice.
 */
async function uploadRoots(): Promise<string[]> {
    if (process.env.HULY_UPLOAD_ROOT?.trim()) {
        const roots = (await allowedRoots('HULY_UPLOAD_ROOT')).roots;
        for (const root of roots) refuseRoot(root, `HULY_UPLOAD_ROOT ${root}`, 'set it to the directory that holds the files', await tooBroad(root), false);
        return roots;
    }
    const cwd = await realpath(process.cwd());
    refuseRoot(cwd, `The working directory ${cwd}`, 'set HULY_UPLOAD_ROOT to the directory that holds the files', await tooBroad(cwd), true);
    return [cwd];
}

/**
 * A working directory inside a hidden directory (`~/.claude`, `~/.config`)
 * would make every file below it pass the "never hidden" rule, which only
 * looks below the root, without anyone having chosen that root.
 */
function refuseRoot(root: string, what: string, fix: string, broad: boolean, refuseHidden: boolean): void {
    if (broad) throw hulyError('invalid_input', `${what} is too broad to upload from; ${fix}`);
    const hidden = refuseHidden && root.split(sep).find((segment) => segment.startsWith('.'));
    if (hidden) {
        throw hulyError(
            'invalid_input',
            `${what} is inside a hidden directory (${hidden}), where the rule that hidden files are never uploaded cannot apply; ${fix}`,
        );
    }
}

/**
 * Home itself or any directory above it (`/Users`, `/`), and the shared temp
 * directories themselves; a project or scratch directory below them is fine.
 * Temp means `tmpdir()`, the shared `/tmp`, `/var/tmp` (under `/private` on
 * macOS) and `/dev/shm`, and, when `tmpdir()` is one the system manages (the
 * macOS per-user `…/T`, or one of those shared ones), every directory above it:
 * on macOS its parent also holds the cache directory. A TMPDIR set inside a
 * project leaves the project usable, even when the project is under `/tmp`.
 */
const MACOS_USER_TEMP = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/;
const SHARED_TEMPS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/dev/shm'];

async function tooBroad(dir: string): Promise<boolean> {
    const home = await realpath(homedir()).catch(() => homedir());
    const temp = await realpath(tmpdir()).catch(() => tmpdir());
    const temps = [temp];
    for (const shared of SHARED_TEMPS) {
        temps.push(await realpath(shared).catch(() => shared));
    }
    const systemTemp = MACOS_USER_TEMP.test(temp) || temps.slice(1).includes(temp);
    return isAncestorOrSelf(dir, home) || temps.includes(dir) || dir === parse(dir).root || (systemTemp && isAncestorOrSelf(dir, temp));
}

function isAncestorOrSelf(dir: string, of: string): boolean {
    const rel = relative(dir, of);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Text in the very issue an agent is working on can talk it into any path, so
 * a file is read only when its real path sits inside an allowed root and no
 * part of it below that root is hidden (`.env`, `.ssh/…`), including what a
 * symlink points to. Errors name the path as given, never where it resolved.
 */
async function readAllowed(input: string, roots: string[], caps: UploadLimits, used: number): Promise<PreparedFile> {
    const cap = caps.maxFileBytes;
    const left = caps.maxTotalBytes - used;
    const path = resolve(input);
    let real: string;
    try {
        real = await realpath(path);
    } catch (e: any) {
        throw hulyError('invalid_input', `File cannot be read: ${input} (${e?.code ?? 'unknown'})`);
    }

    const rel = relativeToRoot(real, roots);
    if (rel === null) {
        throw hulyError(
            'invalid_input',
            `${input} is outside ${roots.join(' or ')}; set HULY_UPLOAD_ROOT to allow another directory`,
        );
    }
    if (rel.split(sep).some((segment) => segment.startsWith('.'))) {
        throw hulyError('invalid_input', `${input} is a hidden file or inside a hidden directory`);
    }
    // The name as given and the name it resolves to, so a link cannot rename a key.
    const givenRel = relativeToRoot(path, roots);
    const segments = [...rel.split(sep), ...(givenRel ? givenRel.split(sep) : [basename(path)])];
    const secret = secretName([basename(path), basename(real)], segments);
    if (secret && !secret.byContent) throw secretFile(input, secret.label);

    // The real path is opened without following a final symlink, so swapping
    // the file for one after the check fails instead of reading elsewhere.
    // O_NONBLOCK keeps a FIFO from hanging the open; fstat then refuses it.
    let handle: FileHandle;
    try {
        handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch (e: any) {
        throw hulyError('invalid_input', `File cannot be read: ${input} (${e?.code ?? 'unknown'})`);
    }
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw hulyError('invalid_input', `${input} is not a regular file`);
        // A hard link is a second name for a file the rules above never saw.
        if (stat.nlink > 1) throw hulyError('invalid_input', `${input} has more than one hard link and is never uploaded`);
        // A directory on the way swapped for a symlink after the check: what
        // was opened is no longer what the real path names.
        if (!(await samePath(real, stat))) throw hulyError('invalid_input', `${input} changed while it was being checked`);
        if (stat.size > cap) throw overCap(input, stat.size, cap);
        // Refused from the size alone, so a file past the call total is never read.
        if (stat.size > left) throw overTotal(caps.maxTotalBytes);
        const data = await readCapped(handle, Math.min(cap, left));
        // A file that grew after fstat is judged by what was actually read.
        if (data.byteLength > cap) throw overCap(input, data.byteLength, cap);
        if (data.byteLength > left) throw overTotal(caps.maxTotalBytes);
        if (PRIVATE_KEY_HEADER.test(data.subarray(0, 4096).toString('latin1'))) {
            throw hulyError('invalid_input', `${input} holds a private key and is never uploaded`);
        }
        if (isCredentialJson(data)) {
            throw hulyError('invalid_input', `${input} holds a credential (a "private_key" or "client_secret" field) and is never uploaded`);
        }
        if (secret && !isKeynotePackage(data)) throw secretFile(input, secret.label);
        const name = basename(path);
        return { path, name, type: mimeTypeFor(name), size: data.byteLength, lastModified: Math.round(stat.mtimeMs), data };
    } finally {
        await handle.close().catch(() => {});
    }
}

/**
 * Base names refused as likely secrets, case-insensitively, even when not
 * hidden: an agent's working directory is often a repository holding them.
 * A key file's backup or copy counts as the key: a `.bak`, `.backup`, `.bk`,
 * `.orig`, `.old`, `.copy`, `.save`, `.prev` or `~` suffix, or a trailing
 * ` copy`, ` copy 2` or ` (1)` duplicate marker.
 * `*.key` is judged by content instead (`byContent`): an Apple Keynote file,
 * a zip holding a Keynote document entry, passes; `*.pem` never does.
 * Kept short and listed in the docs; a name can still hide a secret, so a
 * private-key header, or a JSON document with a `private_key` or
 * `client_secret` field, is refused whatever the name.
 */
const BACKUP = String.raw`(\.(bak|backup|bk|orig|old|copy|save|prev)|~| copy( \d+)?| \(\d+\))?$`;
const SECRET_NAMES: { label: string; pattern: RegExp; byContent?: boolean }[] = [
    { label: '*.p12, *.pfx, *.ppk, *.jks, *.keystore, *.kdbx', pattern: new RegExp(String.raw`\.(p12|pfx|ppk|jks|keystore|kdbx)${BACKUP}`, 'i') },
    { label: 'AuthKey_*.p8', pattern: new RegExp(String.raw`^authkey_.*\.p8${BACKUP}`, 'i') },
    { label: 'id_rsa, id_dsa, id_ecdsa, id_ed25519', pattern: /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/i },
    { label: '*.tfstate, *.tfvars', pattern: new RegExp(String.raw`\.tfstate(\.|$)|\.tfvars(\.json)?${BACKUP}`, 'i') },
    // `env.d.ts`, `env.example` and the like are code or templates, not secrets.
    { label: '*.env, env.*', pattern: new RegExp(String.raw`\.env${BACKUP}|^env\.(?!(example|sample|template|dist|md|txt|ts|js|mjs|cjs|py|rb|go|rs)$)[a-z0-9_-]+${BACKUP}`, 'i') },
    { label: 'kubeconfig', pattern: new RegExp(String.raw`^kubeconfig(\.ya?ml)?${BACKUP}`, 'i') },
    { label: 'service-account *.json', pattern: new RegExp(String.raw`service[-_]?account.*\.json${BACKUP}`, 'i') },
    { label: '*.pem', pattern: new RegExp(String.raw`\.pem${BACKUP}`, 'i') },
    { label: '*.key', pattern: new RegExp(String.raw`\.key${BACKUP}`, 'i'), byContent: true },
];

/**
 * Whole words only, on every segment below the root: `secrets/db.yaml`,
 * `client_secret.json`, `my secret.txt`, not `secretary-notes.md` or
 * `nonsecret-notes.md`. Anything but a letter breaks a word (`_`, `-`, `.`,
 * a space, a digit; path separators split segments), and so does a lower-case
 * letter before an upper-case one, on either side (`clientSecret.json`,
 * `clientSecretBackup.json`).
 */
const SECRET_WORDS = {
    label: 'secret, credential',
    test(segment: string): boolean {
        for (const match of segment.matchAll(/secrets?|credentials?/gi)) {
            const before = segment[match.index - 1] ?? '';
            const after = segment[match.index + match[0].length] ?? '';
            const camelBefore = /[a-z]/.test(before) && /[A-Z]/.test(match[0][0]);
            const camelAfter = /[a-z]/.test(match[0][match[0].length - 1]) && /[A-Z]/.test(after);
            if ((!/[a-z]/i.test(before) || camelBefore) && (!/[a-z]/i.test(after) || camelAfter)) return true;
        }
        return false;
    },
};

const PRIVATE_KEY_HEADER = /^\s*-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;

// How much of a JSON document is searched for a credential field.
const JSON_SCAN_BYTES = 1024 * 1024;
const CREDENTIAL_FIELD = /"(private_key|client_secret)"\s*:/;

/**
 * Whether `data` is a JSON document (it opens with `{` or `[`, after an
 * optional BOM and whitespace) with a `"private_key"` or `"client_secret"`
 * field in its first MiB: a Google service-account key or OAuth client
 * export, whatever the file is called.
 */
function isCredentialJson(data: Buffer): boolean {
    const head = data.subarray(0, JSON_SCAN_BYTES).toString('utf8');
    return /^﻿?\s*[[{]/.test(head) && CREDENTIAL_FIELD.test(head);
}
const ZIP_HEADER = Buffer.from('PK\x03\x04', 'latin1');
const ZIP_END = Buffer.from('PK\x05\x06', 'latin1');
const ZIP_ENTRY = 0x02014b50;
// What a Keynote package holds: `Index/Document.iwa` since Keynote 6, `index.apxl` or `Index.zip` before.
const KEYNOTE_ENTRIES = new Set(['Index/Document.iwa', 'index.apxl', 'Index.zip']);

/**
 * Whether `data` is a zip whose central directory names a Keynote entry that
 * is a file with its local record in place (`isFileRecord`). The
 * end record is looked for only where a zip may put it (the last 22 bytes plus
 * the longest comment), and the walk stops at the first entry that does not
 * fit in `data`, so a crafted header cannot send it past what was read.
 */
function isKeynotePackage(data: Buffer): boolean {
    if (data.byteLength < 22 || !data.subarray(0, 4).equals(ZIP_HEADER)) return false;
    const end = data.lastIndexOf(ZIP_END, data.byteLength - 22);
    if (end < 0 || end < data.byteLength - 22 - 0xffff) return false;
    const count = data.readUInt16LE(end + 10);
    let at = data.readUInt32LE(end + 16);
    for (let i = 0; i < count; i++) {
        if (at + 46 > data.byteLength || data.readUInt32LE(at) !== ZIP_ENTRY) return false;
        const nameEnd = at + 46 + data.readUInt16LE(at + 28);
        if (nameEnd > data.byteLength) return false;
        const name = data.toString('latin1', at + 46, nameEnd);
        if (KEYNOTE_ENTRIES.has(name) && isFileRecord(data, at, name)) return true;
        at = nameEnd + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    }
    return false;
}

const ZIP_LOCAL = 0x04034b50;
const DOS_DIRECTORY = 0x10;
const UNIX_TYPE = 0o170000;
const UNIX_DIRECTORY = 0o040000;

/**
 * Whether the central record at `at` describes a file whose local record is
 * where it says: the local header signature at the recorded offset, before the
 * central record, naming the same entry, and no directory attribute (MS-DOS or
 * Unix) on the entry.
 */
function isFileRecord(data: Buffer, at: number, name: string): boolean {
    const attributes = data.readUInt32LE(at + 38);
    if (attributes & DOS_DIRECTORY || ((attributes >>> 16) & UNIX_TYPE) === UNIX_DIRECTORY) return false;
    const local = data.readUInt32LE(at + 42);
    if (local + 30 > at || data.readUInt32LE(local) !== ZIP_LOCAL) return false;
    const localNameEnd = local + 30 + data.readUInt16LE(local + 26);
    return localNameEnd <= at && data.toString('latin1', local + 30, localNameEnd) === name;
}

/** The first rule a name or segment breaks; a rule judged by content only when no other one applies. */
function secretName(names: string[], segments: string[]): { label: string; byContent: boolean } | null {
    if (segments.some((segment) => SECRET_WORDS.test(segment))) return { label: SECRET_WORDS.label, byContent: false };
    const hits = SECRET_NAMES.filter((s) => names.some((name) => s.pattern.test(name)));
    const strict = hits.find((s) => !s.byContent);
    if (strict) return { label: strict.label, byContent: false };
    return hits.length > 0 ? { label: hits[0].label, byContent: true } : null;
}

function secretFile(input: string, label: string) {
    return hulyError(
        'invalid_input',
        `${input} looks like a key, certificate or credential file (${label}) and is never uploaded; if it is not a secret, rename it or zip it`,
    );
}

/**
 * Whether `real` still names the file that was opened (exported for its test).
 * Best-effort: two lookups after the open, so a directory on the path swapped
 * and swapped back between them goes unseen.
 */
export async function samePath(real: string, opened: { dev: number; ino: number }): Promise<boolean> {
    try {
        if ((await realpath(real)) !== real) return false;
        const now = await lstat(real);
        return now.dev === opened.dev && now.ino === opened.ino;
    } catch {
        return false;
    }
}

function relativeToRoot(real: string, roots: string[]): string | null {
    for (const root of roots) {
        const rel = relative(root, real);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
    }
    return null;
}

/** Read at most cap + 1 bytes, enough to tell a file over the cap without reading all of it. */
export async function readCapped(handle: Pick<FileHandle, 'read'>, cap: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
        const chunk = Buffer.alloc(Math.min(1024 * 1024, cap + 1 - total));
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        total += bytesRead;
        if (total > cap) break;
    }
    return Buffer.concat(chunks, total);
}

function overCap(input: string, size: number, cap: number) {
    return hulyError('invalid_input', `${input} is ${formatSize(size)}, over the ${formatSize(cap)} limit per file`);
}

function overTotal(total: number) {
    return hulyError('invalid_input', `Files total over the ${formatSize(total)} limit for one call`);
}

/**
 * Send prepared files one by one. The task is looked up first, so an unknown
 * task leaves nothing behind. A failure on one file is reported on that file
 * and the rest still go, except a refused credential or a dropped connection,
 * which every later file would hit too: that ends the call as an error naming
 * what already went up, so a retry does not attach those twice. A blob whose
 * record was refused is removed again; after a dropped connection the record
 * may exist, so the blob is kept rather than left for a record to point at.
 */
export async function attachPrepared(
    source: AttachmentUploadSource,
    taskId: string,
    files: PreparedFile[],
): Promise<{ taskId: string; uploaded: number; failed: number; files: UploadedFile[] }> {
    const task = await source.getTask(taskId);
    if (!task) throw hulyError('not_found', `Task not found: ${taskId}`);

    const results: UploadedFile[] = [];
    for (const file of files) {
        const entry: UploadedFile = {
            path: file.path,
            name: file.name,
            type: file.type,
            size: file.size,
            attachmentId: null,
            blobId: null,
        };
        // Kept so a blob that may have landed before a dropped connection can be named.
        const key = blobObjectName();
        let blobId: string | null = null;
        try {
            blobId = (await source.uploadBlob({ key, name: file.name, data: file.data, type: file.type }))._id;
            entry.attachmentId = await source.addIssueAttachment(task, {
                name: file.name,
                file: blobId,
                type: file.type,
                size: file.size,
                lastModified: file.lastModified,
            });
            entry.blobId = blobId;
        } catch (e) {
            const fatal = callErrorCode(e);
            const keepBlob = fatal === 'connection' && blobId !== null;
            if (blobId && !keepBlob) {
                try {
                    await source.removeBlob(blobId);
                } catch (removeError) {
                    // Still on the server: say so rather than lose track of it.
                    entry.blobId = blobId;
                    entry.cleanupError = describeError(removeError);
                }
            }
            // The key is named only once `put` started, since only then can a blob land under it.
            const pendingKey = blobId === null && uploadStarted(e) ? key : null;
            if (fatal) throw callFailure(e, fatal, entry, keepBlob ? blobId : null, pendingKey, results);
            entry.uploadError = describeError(e);
            if (pendingKey) entry.pendingKey = pendingKey;
        }
        results.push(entry);
    }
    const failed = results.filter((r) => r.uploadError !== undefined).length;
    return { taskId, uploaded: results.length - failed, failed, files: results };
}

function callFailure(
    e: unknown,
    code: CallErrorCode,
    entry: UploadedFile,
    keptBlob: string | null,
    pendingKey: string | null,
    done: UploadedFile[],
) {
    const parts = [`Upload of ${entry.name} failed: ${describeError(e)}`];
    if (keptBlob) parts.push(`its stored file ${keptBlob} was kept, since the attachment may already have been recorded`);
    // The thrown error is all the caller gets, so every blob left behind, by this
    // file or an earlier one, must be named in it.
    if (entry.cleanupError) parts.push(`its stored file ${entry.blobId} could not be removed: ${entry.cleanupError}`);
    const leftEarlier = done.filter((d) => d.cleanupError);
    for (const earlier of leftEarlier) {
        parts.push(`the stored file ${earlier.blobId} of ${earlier.name} could not be removed: ${earlier.cleanupError}`);
    }
    const pendingEarlier = done.filter((d) => d.pendingKey);
    for (const earlier of pendingEarlier) {
        parts.push(`if ${earlier.name} was stored before it failed, it is under ${earlier.pendingKey}`);
    }
    const mayHaveStored = pendingKey !== null && code === 'connection';
    if (mayHaveStored) parts.push(`if it was stored before the failure, it is under ${pendingKey}`);
    const attached = done.filter((d) => d.attachmentId);
    // Repeating the same call would attach those files twice, or store this one
    // or an earlier one twice: a cut-off upload may still have been stored
    // under its key, and a blob that could not be removed is still there.
    const leftBehind = keptBlob || mayHaveStored || entry.cleanupError || leftEarlier.length > 0 || pendingEarlier.length > 0;
    const attachedList = attached.map((d) => `${d.name} (${d.attachmentId})`).join(', ');
    if (leftBehind) {
        // A file whose outcome is uncertain must not be sent again blindly.
        if (attached.length > 0) parts.push(`already attached: ${attachedList}`);
        parts.push(
            'reconcile the pending keys and stored files named here (check whether each was stored, and attach or remove it) before resending anything'
            + (attached.length > 0 ? ', then resend only files neither attached nor stored' : ''),
        );
    } else if (attached.length > 0) {
        parts.push(`already attached: ${attachedList}; send only the other files again`);
    }
    const retryable = attached.length > 0 || leftBehind ? { retryable: false } : {};
    return Object.assign(hulyError(code, parts.join('; ')), { cause: e }, retryable);
}
