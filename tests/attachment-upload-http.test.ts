import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { attachPrepared, prepareUploads, storeBlob, uploadStorage } from '../src/utils/attachment-upload.js';
import { errorPayload } from '../src/utils/errors.js';

// The upload request is made by our own adapter, not through a swapped global
// `fetch`: every case here also checks that the global is left as it was.

const originalFetch = globalThis.fetch;
const created: string[] = [];
after(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
    delete process.env.HULY_UPLOAD_ROOT;
    assert.equal(globalThis.fetch, originalFetch, 'globalThis.fetch is unchanged');
});

function filesIn(names: string[]): string[] {
    const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'huly-http-')));
    created.push(dir);
    process.env.HULY_UPLOAD_ROOT = dir;
    return names.map((name) => {
        const path = join(dir, name);
        writeFileSync(path, name);
        return path;
    });
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

async function server(handle: Handler) {
    const requests: { path: string; headers: IncomingMessage['headers']; body: Buffer }[] = [];
    let closed = 0;
    const http = createServer((req, res) => {
        const chunks: Buffer[] = [];
        res.on('close', () => closed++);
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            requests.push({ path: req.url ?? '', headers: req.headers, body });
            handle(req, res, body);
        });
    });
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    const { port } = http.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}/upload`,
        base: `http://127.0.0.1:${port}`,
        requests,
        closed: () => closed,
        close: () => new Promise<void>((done) => {
            http.closeAllConnections();
            http.close(() => done());
        }),
    };
}

/** A source whose uploads go through the adapter to `uploadUrl`. */
function storing(uploadUrl: string | null, opts: { send?: typeof fetch; deadlineMs?: number } = {}) {
    const keys: string[] = [];
    const removed: string[] = [];
    const storage = uploadStorage({ remove: async (key: string) => { removed.push(key); } }, { uploadUrl, token: 'synthetic-token' }, opts.send);
    return {
        keys,
        removed,
        storage,
        async getTask() { return { _id: 'issue-1', space: 'project-1' }; },
        async uploadBlob(file: { key: string; name: string; data: Buffer; type: string }) {
            keys.push(file.key);
            return await storeBlob(storage, file.key, file.data, file.type, opts.deadlineMs ?? 2000);
        },
        async removeBlob() {},
        async addIssueAttachment(_task: any, attrs: any) { return `att-${attrs.name}`; },
    };
}

const ok = (id: string) => JSON.stringify([{ id, metadata: { lastModified: 1, contentType: 'text/plain', etag: 'e', size: 5 } }]);

test('a stored file returns the SDK blob shape and is sent as the SDK sends it', async () => {
    const srv = await server((req, res, body) => {
        const name = /filename="([^"]+)"/.exec(body.toString('latin1'))?.[1] ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(ok(name));
    });
    try {
        const src = storing(srv.url);
        const result = await attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt'])));
        assert.equal(result.failed, 0);
        assert.equal(result.files[0].blobId, src.keys[0]);
        const sent = srv.requests[0];
        assert.equal(sent.path, '/upload');
        assert.equal(sent.headers.authorization, 'Bearer synthetic-token');
        assert.match(String(sent.headers['content-type']), /^multipart\/form-data; boundary=/);
        const body = sent.body.toString('latin1');
        assert.match(body, new RegExp(`name="file"; filename="${src.keys[0]}"`));
        assert.match(body, /Content-Type: text\/plain/i);
        assert.match(body, /\r\n\r\na\.txt\r\n/);

        const blob = await src.storage.put(src.keys[0], Buffer.from('hello'), 'text/plain', 5);
        assert.deepEqual(blob, {
            _class: 'core:class:Blob',
            _id: src.keys[0],
            space: 'core:space:Configuration',
            modifiedOn: 1,
            modifiedBy: 'core:account:System',
            provider: '',
            contentType: 'text/plain',
            etag: 'e',
            version: null,
            size: 5,
        });
    } finally {
        await srv.close();
    }
});

for (const status of [401, 403]) {
    test(`an upload refused with HTTP ${status} ends the call as auth, even when its body stalls`, async () => {
        const srv = await server((_req, res) => {
            res.writeHead(status, { 'content-type': 'text/plain' });
            res.write('Unauth');
            // The body never ends: the status alone decides.
        });
        try {
            const src = storing(srv.url, { deadlineMs: 500 });
            await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
                const payload = errorPayload(e);
                assert.equal(payload.code, 'auth');
                assert.match(payload.error, new RegExp(`HTTP ${status}`));
                return true;
            });
            assert.equal(srv.requests.length, 1, 'the second file is not sent');
        } finally {
            await srv.close();
        }
    });
}

test('an upload refused with HTTP 415 stays a failure of that file, with its key', async () => {
    const srv = await server((_req, res) => {
        res.writeHead(415, { 'content-type': 'text/plain' });
        res.end('File type not supported');
    });
    try {
        const src = storing(srv.url);
        const result = await attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt'])));
        assert.equal(result.failed, 2);
        assert.match(result.files[0].uploadError!, /HTTP 415.*File type not supported/);
        assert.equal(result.files[0].pendingKey, src.keys[0]);
        assert.equal(srv.requests.length, 2);
    } finally {
        await srv.close();
    }
});

test('a redirected upload is not followed and ends the call, keeping the key', async () => {
    const srv = await server((req, res) => {
        if (req.url === '/upload') {
            res.writeHead(302, { location: '/elsewhere' });
            res.end();
        } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(ok('x'));
        }
    });
    try {
        const src = storing(srv.url);
        await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
            const payload = errorPayload(e);
            assert.equal(payload.code, 'connection');
            assert.equal(payload.retryable, false);
            assert.match(payload.error, /redirect/i);
            assert.ok(payload.error.includes(src.keys[0]), payload.error);
            return true;
        });
        assert.deepEqual(srv.requests.map((r) => r.path), ['/upload'], 'the redirect is not followed and no later file is sent');
    } finally {
        await srv.close();
    }
});

test('a redirect to a refused endpoint still keeps the key', async () => {
    const refused = await server(() => {});
    const refusedUrl = refused.url;
    await refused.close();
    const srv = await server((_req, res) => {
        res.writeHead(307, { location: refusedUrl });
        res.end();
    });
    try {
        const src = storing(srv.url);
        await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
            const payload = errorPayload(e);
            assert.equal(payload.retryable, false);
            assert.ok(payload.error.includes(src.keys[0]), payload.error);
            return true;
        });
    } finally {
        await srv.close();
    }
});

test('a response body stalled past the deadline aborts the request and keeps the key', async () => {
    const srv = await server((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('[{"id":');
    });
    try {
        const src = storing(srv.url, { deadlineMs: 200 });
        const started = Date.now();
        await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
            const payload = errorPayload(e);
            assert.equal(payload.code, 'connection');
            assert.equal(payload.retryable, false);
            assert.match(payload.error, /timed out/);
            assert.ok(payload.error.includes(src.keys[0]), payload.error);
            return true;
        });
        assert.ok(Date.now() - started < 1500, 'the deadline decides, not the stalled body');
        const until = Date.now() + 2000;
        while (srv.closed() === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
        assert.equal(srv.closed(), 1, 'the request was aborted');
    } finally {
        await srv.close();
    }
});

test('a refused connection leaves the call retryable, with no key', async () => {
    const srv = await server(() => {});
    const url = srv.url;
    await srv.close();
    const src = storing(url);
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.code, 'connection');
        assert.equal(payload.retryable, true);
        assert.ok(!payload.error.includes(src.keys[0]), payload.error);
        return true;
    });
});

const coded = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
const failingFetch = (cause: unknown) => (async () => { throw new TypeError('fetch failed', { cause }); }) as unknown as typeof fetch;

// Node sets the first attempt's code on the aggregate too; without it the codes
// are only in `.errors`.
for (const topCode of [true, false]) {
    test(`a dual-stack refusal (an AggregateError of refusals${topCode ? '' : ', no code of its own'}) leaves the call retryable, with no key`, async () => {
        const both = new AggregateError([coded('ECONNREFUSED'), coded('ECONNREFUSED')], 'connect');
        if (topCode) Object.assign(both, { code: 'ECONNREFUSED' });
        const src = storing('http://storage.test/upload', { send: failingFetch(both) });
        await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
            const payload = errorPayload(e);
            assert.equal(payload.code, 'connection');
            assert.equal(payload.retryable, true);
            assert.ok(!payload.error.includes(src.keys[0]), payload.error);
            return true;
        });
    });
}

test('an AggregateError with any cause past connecting keeps the key', async () => {
    const mixed = Object.assign(new AggregateError([coded('ECONNREFUSED'), coded('ECONNRESET')], 'connect'), { code: 'ECONNREFUSED' });
    const src = storing('http://storage.test/upload', { send: failingFetch(mixed) });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.code, 'connection');
        assert.equal(payload.retryable, false);
        assert.ok(payload.error.includes(src.keys[0]), payload.error);
        return true;
    });
});

for (const [label, body] of [['an empty array', '[]'], ['an object', '{}'], ['an entry without id', '[{"error":"quota exceeded"}]'], ['text that is not JSON', 'not json']]) {
    test(`a successful upload whose response is ${label} is a clear failure of that file, with its key`, async () => {
        const srv = await server((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(body);
        });
        try {
            const src = storing(srv.url);
            const result = await attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt'])));
            assert.equal(result.failed, 1);
            assert.match(result.files[0].uploadError!, /Storage returned an (unexpected|unreadable) upload response/);
            assert.equal(result.files[0].pendingKey, src.keys[0]);
        } finally {
            await srv.close();
        }
    });
}

test('a server with no upload endpoint fails each file without a request or a key', async () => {
    let sent = 0;
    const src = storing(null, { send: (async () => { sent++; throw new Error('unreachable'); }) as unknown as typeof fetch });
    const result = await attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt'])));
    assert.equal(result.failed, 1);
    assert.match(result.files[0].uploadError!, /no upload endpoint/);
    assert.equal(result.files[0].pendingKey, undefined);
    assert.equal(sent, 0);
});

test('removal goes to the storage client the adapter was given', async () => {
    const src = storing('http://storage.test/upload', { send: failingFetch(coded('ECONNREFUSED')) });
    await src.storage.remove('k-1');
    assert.deepEqual(src.removed, ['k-1']);
});
