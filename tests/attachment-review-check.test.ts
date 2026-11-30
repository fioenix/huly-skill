import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { attachPrepared, formatAttachText, prepareUploads, readCapped, removeStoredBlob, samePath, storageUnreachable, storeBlob } from '../src/utils/attachment-upload.js';
import { errorPayload, hulyError } from '../src/utils/errors.js';

// Found by the independent check of the review-1 fixes (fix-check A1.1, A1.2,
// A1.4, A1.5, A1.6).

const created: string[] = [];
const startCwd = process.cwd();
after(() => {
    process.chdir(startCwd);
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
    delete process.env.HULY_UPLOAD_ROOT;
    process.chdir(startCwd);
});

// Fixtures live under the temp directory the run started with, so a test that
// sets TMPDIR changes only the policy under test, never where files go.
const FIXTURES = realpathSync(tmpdir());

function filesIn(names: string[]): string[] {
    const dir = realpathSync(mkdtempSync(join(FIXTURES, 'huly-check-')));
    created.push(dir);
    process.env.HULY_UPLOAD_ROOT = dir;
    return names.map((name) => {
        const path = join(dir, name);
        writeFileSync(path, name);
        return path;
    });
}

/** An explicit temp directory for a test to set as TMPDIR, outside any system temp. */
function customTemp(): string {
    const [seed] = filesIn(['seed.txt']);
    const temp = join(dirname(seed), 'tmp');
    mkdirSync(temp);
    return temp;
}

function source(opts: { uploadErrors?: Record<string, Error> } = {}) {
    const keys: string[] = [];
    return {
        keys,
        async getTask() { return { _id: 'issue-1', space: 'project-1' }; },
        async uploadBlob(file: { key: string; name: string }) {
            keys.push(file.key);
            if (opts.uploadErrors?.[file.name]) throw opts.uploadErrors[file.name];
            return { _id: file.key };
        },
        async removeBlob() {},
        async addIssueAttachment(_task: any, attrs: any) { return `att-${attrs.name}`; },
    };
}

// --- A1.1: a call that already attached something is not retryable as is ----

test('a dropped connection after a file went up is not retryable with the same arguments', async () => {
    const src = source({ uploadErrors: { 'b.txt': hulyError('connection', 'fetch failed') } });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.code, 'connection');
        assert.equal(payload.retryable, false);
        assert.equal(payload.hint, undefined);
        assert.match(payload.error, /a\.txt/);
        return true;
    });
});

// Code review 2: the timed-out `put` keeps running, so its blob may still land.
test('a dropped connection or timeout while storing the first file is not retryable and names the key', async () => {
    for (const message of ['fetch failed', 'Upload timed out after 120s']) {
        const src = source({ uploadErrors: { 'a.txt': hulyError('connection', message) } });
        await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
            const payload = errorPayload(e);
            assert.equal(payload.code, 'connection');
            assert.equal(payload.retryable, false);
            assert.ok(payload.error.includes(src.keys[0]), payload.error);
            return true;
        });
    }
});

// Review round 2, N1: an upload that never started is still retryable.
function storingWith(put: () => Promise<never>) {
    const src = source();
    const storage = { put, remove: async () => {} };
    return Object.assign(src, {
        uploadBlob: (file: { key: string; data: Buffer; type: string }) => {
            src.keys.push(file.key);
            return storeBlob(storage, file.key, file.data, file.type, 1000);
        },
    });
}

const withCode = (code: string) => Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

test('a storage client that could not be opened leaves the call retryable, with no key', async () => {
    const src = source({ uploadErrors: { 'a.txt': storageUnreachable(new Error('Timed out loading the server config')) as Error } });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.code, 'connection');
        assert.equal(payload.retryable, true);
        assert.ok(!payload.error.includes(src.keys[0]), payload.error);
        return true;
    });
});

test('a refused, unresolved or retried-DNS connection to storage leaves the call retryable', async () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
        const src = storingWith(async () => { throw withCode(code); });
        await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
            const payload = errorPayload(e);
            assert.equal(payload.retryable, true, code);
            assert.ok(!payload.error.includes(src.keys[0]), payload.error);
            return true;
        });
    }
});

test('a reset after the upload started is still not retryable and names the key', async () => {
    const src = storingWith(async () => { throw withCode('ECONNRESET'); });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.retryable, false);
        assert.ok(payload.error.includes(src.keys[0]), payload.error);
        return true;
    });
});

// Code review 3: a failure of one file after put started names the key.
test('a file refused by storage after put started names its pending key, in JSON and text', async () => {
    const src = storingWith(async () => { throw Object.assign(new Error('File type forbidden'), { name: 'StorageError' }); });
    const result = await attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt'])));
    assert.equal(result.failed, 1);
    assert.equal(result.files[0].pendingKey, src.keys[0]);
    assert.match(formatAttachText('DELTA-42', result), new RegExp(`if it was stored, it is under ${src.keys[0]}`));
});

test('a file whose record was refused and blob removed names no pending key', async () => {
    const src = Object.assign(source(), { async addIssueAttachment() { throw new Error('record refused'); } });
    const result = await attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt'])));
    assert.equal(result.files[0].pendingKey, undefined);
});

// --- A1.2: a blob that may have landed is named by its key ------------------

test('a dropped connection while storing names the key the blob would be under', async () => {
    const src = source({ uploadErrors: { 'a.txt': hulyError('connection', 'Upload timed out after 120s') } });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt']))), (e: any) => {
        assert.ok(e.message.includes(src.keys[0]), e.message);
        return true;
    });
});

// --- A1.4: the read stops one byte past the cap -----------------------------

function fakeHandle(content: Buffer) {
    let offset = 0;
    return {
        async read(buffer: Buffer, at: number, length: number) {
            const n = Math.min(length, content.length - offset);
            content.copy(buffer, at, offset, offset + n);
            offset += n;
            return { bytesRead: n, buffer };
        },
    };
}

test('readCapped returns cap + 1 bytes of a larger file and all of a file at the cap', async () => {
    assert.equal((await readCapped(fakeHandle(Buffer.from('abcdef')) as any, 3)).toString(), 'abcd');
    assert.equal((await readCapped(fakeHandle(Buffer.from('abc')) as any, 3)).toString(), 'abc');
});

// --- A1.5: removing a blob checks and encodes its id ------------------------

test('removeStoredBlob refuses an unsafe id without a request and encodes a safe one', async () => {
    const removed: string[] = [];
    const storage = { remove: async (k: string) => { removed.push(k); } };
    await assert.rejects(removeStoredBlob(storage, '../etc'), (e: any) => e.code === 'invalid_input');
    assert.deepEqual(removed, []);
    await removeStoredBlob(storage, '0b0f6d1e-1111-4222-8333-944455556666');
    assert.deepEqual(removed, ['0b0f6d1e-1111-4222-8333-944455556666']);
});

// --- A1.6: a working directory above home, or temp itself, is too broad -----

test('without HULY_UPLOAD_ROOT a working directory that contains home is refused', async () => {
    process.chdir(dirname(homedir()));
    await assert.rejects(prepareUploads([join(homedir(), 'x.txt')]), (e: any) => /HULY_UPLOAD_ROOT/.test(e.message));
});

test('without HULY_UPLOAD_ROOT the temp directory itself is refused as a working directory', async () => {
    const temp = customTemp();
    delete process.env.HULY_UPLOAD_ROOT;
    process.chdir(temp);
    await withTmpdir(temp, async () => {
        await assert.rejects(prepareUploads(['x.txt']), (e: any) => /HULY_UPLOAD_ROOT/.test(e.message));
    });
});

// --- Security review 1: a configured HULY_UPLOAD_ROOT that broad is refused too

async function refusedAsRoot(root: string) {
    const [path] = filesIn(['a.txt']);
    process.env.HULY_UPLOAD_ROOT = root;
    await assert.rejects(prepareUploads([path]), (e: any) => {
        assert.equal(e.code, 'invalid_input');
        assert.match(e.message, /HULY_UPLOAD_ROOT .* is too broad/);
        return true;
    });
}

test('HULY_UPLOAD_ROOT=/ is refused as too broad', async () => {
    await refusedAsRoot('/');
});

test('HULY_UPLOAD_ROOT set to home is refused as too broad', async () => {
    await refusedAsRoot(homedir());
});

test('HULY_UPLOAD_ROOT set to the parent of home is refused as too broad', async () => {
    await refusedAsRoot(dirname(homedir()));
});

test('HULY_UPLOAD_ROOT set to the temp directory is refused as too broad', async () => {
    const temp = customTemp();
    await withTmpdir(temp, () => refusedAsRoot(temp));
});

// --- Security review 4: /tmp, /private/tmp and the parent of tmpdir() --------

test('without HULY_UPLOAD_ROOT a working directory of /tmp is refused', { skip: !existsSync('/tmp') }, async () => {
    process.chdir('/tmp');
    await assert.rejects(prepareUploads(['x.txt']), (e: any) => /is too broad/.test(e.message));
});

test('HULY_UPLOAD_ROOT=/tmp is refused as too broad', { skip: !existsSync('/tmp') }, async () => {
    await refusedAsRoot('/tmp');
});

test('HULY_UPLOAD_ROOT=/private/tmp is refused as too broad', { skip: !existsSync('/private/tmp') }, async () => {
    await refusedAsRoot('/private/tmp');
});

// A system-managed temp directory: /var/tmp, whose parent (/var, or /private/var
// on macOS) is not the filesystem root, which is refused on its own.
test('HULY_UPLOAD_ROOT set to the parent of a system temp directory is refused as too broad', { skip: !existsSync('/var/tmp') }, async () => {
    const parent = dirname(realpathSync('/var/tmp'));
    assert.notEqual(parent, '/');
    await withTmpdir('/var/tmp', () => refusedAsRoot(parent));
});

// --- Review round 2, N4: a hidden root, other shared temps, temp's ancestors --

function hiddenProject(): { root: string; path: string } {
    const [seed] = filesIn(['seed.txt']);
    const root = join(dirname(seed), '.config', 'proj');
    mkdirSync(root, { recursive: true });
    const path = join(root, 'history.jsonl');
    writeFileSync(path, 'transcript');
    return { root, path };
}

test('an explicit HULY_UPLOAD_ROOT inside a hidden directory is accepted', async () => {
    const { root, path } = hiddenProject();
    process.env.HULY_UPLOAD_ROOT = root;
    assert.deepEqual((await prepareUploads([path])).map((f) => f.name), ['history.jsonl']);
});

test('a hidden file below an explicit HULY_UPLOAD_ROOT inside a hidden directory is refused', async () => {
    const { root } = hiddenProject();
    const secret = join(root, '.netrc');
    writeFileSync(secret, 'synthetic');
    process.env.HULY_UPLOAD_ROOT = root;
    await assert.rejects(prepareUploads([secret]), (e: any) => {
        assert.equal(e.code, 'invalid_input');
        assert.match(e.message, /is a hidden file or inside a hidden directory/);
        return true;
    });
});

test('without HULY_UPLOAD_ROOT a working directory inside a hidden directory is refused', async () => {
    const { root } = hiddenProject();
    delete process.env.HULY_UPLOAD_ROOT;
    process.chdir(root);
    await assert.rejects(prepareUploads(['history.jsonl']), (e: any) =>
        /working directory .* is inside a hidden directory.*set HULY_UPLOAD_ROOT/.test(e.message));
});

test('HULY_UPLOAD_ROOT=/var/tmp is refused as too broad', { skip: !existsSync('/var/tmp') }, async () => {
    await refusedAsRoot('/var/tmp');
});

test('HULY_UPLOAD_ROOT=/dev/shm is refused as too broad', { skip: !existsSync('/dev/shm') }, async () => {
    await refusedAsRoot('/dev/shm');
});

// Only when tmpdir() is the system-managed per-user `…/T` itself: a custom
// TMPDIR deeper under /private/var/folders is not a system temp, so the policy
// rightly admits the roots this test expects refused.
test('HULY_UPLOAD_ROOT set to the grandparent of a macOS temp directory is refused', {
    skip: !/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(realpathSync(tmpdir())),
}, async () => {
    await refusedAsRoot(dirname(dirname(realpathSync(tmpdir()))));
    await refusedAsRoot('/private/var/folders');
    await refusedAsRoot('/private/var');
});

// --- Review round 2, N2: a project holding a custom TMPDIR is not too broad --

test('a project directory that holds a custom TMPDIR is accepted as a root', async () => {
    const [path] = filesIn(['report.txt']);
    const project = dirname(path);
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = join(project, 'tmp');
    mkdirSync(process.env.TMPDIR);
    try {
        const files = await prepareUploads([path]);
        assert.deepEqual(files.map((f) => f.name), ['report.txt']);
    } finally {
        if (savedTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmp;
    }
});

async function withTmpdir<T>(dir: string, run: () => Promise<T>): Promise<T> {
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
        return await run();
    } finally {
        if (savedTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmp;
    }
}

// The Linux CI case: tmpdir() is /tmp, so test projects live under the shared
// /tmp, and a TMPDIR set inside one must not make the project count as a
// system temp ancestor.
test('a project under /tmp that holds a custom TMPDIR is accepted as a root', { skip: !existsSync('/tmp') }, async () => {
    const project = realpathSync(mkdtempSync('/tmp/huly-check-'));
    created.push(project);
    const path = join(project, 'report.txt');
    writeFileSync(path, 'report');
    mkdirSync(join(project, 'tmp'));
    process.env.HULY_UPLOAD_ROOT = project;
    const files = await withTmpdir(join(project, 'tmp'), () => prepareUploads([path]));
    assert.deepEqual(files.map((f) => f.name), ['report.txt']);
});

// On macOS /tmp is /private/tmp, whose parent /private is not the filesystem
// root; on Linux the only ancestor is /, which is refused on its own.
test('with TMPDIR=/tmp, /tmp and its non-root ancestor stay refused', { skip: !existsSync('/tmp') || dirname(realpathSync('/tmp')) === '/' }, async () => {
    await withTmpdir('/tmp', async () => {
        await refusedAsRoot('/tmp');
        await refusedAsRoot(dirname(realpathSync('/tmp')));
    });
});

// --- Security review 2: files named like keys or credentials are refused ----

async function refusedAsSecret(name: string) {
    const [path] = filesIn([name]);
    await assert.rejects(prepareUploads([path]), (e: any) => {
        assert.equal(e.code, 'invalid_input');
        assert.ok(e.message.includes(path), e.message);
        assert.match(e.message, /looks like a key, certificate or credential/);
        return true;
    });
}

for (const name of ['key.pem', 'server.KEY', 'cert.p12', 'bundle.pfx']) {
    test(`a private key or certificate file (${name}) is refused`, () => refusedAsSecret(name));
}

for (const name of ['id_rsa', 'id_ed25519', 'id_ecdsa_work']) {
    test(`an SSH private key (${name}) is refused`, () => refusedAsSecret(name));
}

for (const name of ['terraform.tfstate', 'terraform.tfstate.backup']) {
    test(`Terraform state (${name}) is refused`, () => refusedAsSecret(name));
}

for (const name of ['credentials.json', 'AWS_Credential.txt', 'secrets.yaml', 'client_secret.json', 'service-account.json', 'my_service_account.json']) {
    test(`a name containing credential, secret or service-account (${name}) is refused`, () => refusedAsSecret(name));
}

// --- Review round 2, N5 and N6: more secrets refused, fewer ordinary files ---

function fileIn(rel: string, content: string | Buffer): string {
    const [seed] = filesIn(['seed.txt']);
    const path = join(dirname(seed), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
}

const ZIP = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(32)]);
const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAsynthetic\n-----END OPENSSH PRIVATE KEY-----\n';

for (const name of [
    'key.pem.bak', 'server.key.orig', 'cert.p12.old', 'deploy.pem~',
    'terraform.tfvars', 'prod.tfvars.json', 'prod.env', 'env.production',
    'AuthKey_ABC123.p8', 'putty.ppk', 'release.jks', 'app.keystore', 'vault.kdbx', 'kubeconfig',
    'my_secret_key.txt', 'Secret.txt', 'credential.txt',
]) {
    test(`a likely secret (${name}) is refused`, () => refusedAsSecret(name));
}

test('a file inside a secrets or credentials directory is refused', async () => {
    for (const rel of [join('secrets', 'db.yaml'), join('config', 'credentials', 'prod.yaml')]) {
        const path = fileIn(rel, 'x');
        await assert.rejects(prepareUploads([path]), (e: any) => /looks like a key, certificate or credential/.test(e.message));
    }
});

test('a file whose content is a private key is refused whatever its name', async () => {
    for (const content of [PRIVATE_KEY, `\n  ${PRIVATE_KEY}`, '-----BEGIN RSA PRIVATE KEY-----\nx\n', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nx\n']) {
        const path = fileIn('notes.txt', content);
        await assert.rejects(prepareUploads([path]), (e: any) => {
            assert.equal(e.code, 'invalid_input');
            assert.match(e.message, /holds a private key/);
            assert.ok(!e.message.includes('synthetic'));
            return true;
        });
    }
});

/** A minimal zip archive of empty entries with these names: local headers, central directory, end record. */
function zipWith(names: string[]): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const name of names) {
        const bytes = Buffer.from(name, 'latin1');
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(bytes.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(bytes.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, bytes);
        centrals.push(central, bytes);
        offset += 30 + bytes.length;
    }
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(names.length, 8);
    end.writeUInt16LE(names.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
}

const KEYNOTE = zipWith(['Metadata/Properties.plist', 'Index/Document.iwa', 'preview.jpg']);

test('a .key file that is a Keynote package passes; one that is not is refused', async () => {
    for (const [name, entry] of [['deck.key', 'Index/Document.iwa'], ['old-deck.key', 'index.apxl'], ['deck-09.key', 'Index.zip']]) {
        const deck = fileIn(name, zipWith(['Metadata/Properties.plist', entry]));
        assert.deepEqual((await prepareUploads([deck])).map((f) => f.name), [name]);
    }
    const server = fileIn('server.key', 'not a zip');
    await assert.rejects(prepareUploads([server]), (e: any) => /looks like a key, certificate or credential/.test(e.message));
});

test('a .key file with only a zip signature, or a zip that is not a Keynote package, is refused', async () => {
    for (const content of [ZIP, zipWith(['id_rsa', 'notes.txt']), zipWith(['Index/Document.iwa.txt'])]) {
        const path = fileIn('server.key', content);
        await assert.rejects(prepareUploads([path]), (e: any) => /looks like a key, certificate or credential/.test(e.message));
    }
});

test('a .pem file, its backup and a .p12 are refused even when they are Keynote packages', async () => {
    for (const name of ['bundle.pem', 'bundle.pem.bak', 'cert.p12']) {
        const path = fileIn(name, KEYNOTE);
        await assert.rejects(prepareUploads([path]), (e: any) => /looks like a key/.test(e.message));
    }
});

test('the refusal says how to send a file that is not a secret', async () => {
    const path = fileIn('server.key', 'x');
    await assert.rejects(prepareUploads([path]), (e: any) => /rename it or zip it/.test(e.message));
});

test('ordinary names that merely contain secret, credential or service-account pass', async () => {
    const names = ['secretary-notes.md', 'credentialing-process.docx', 'service-account-setup-guide.md', 'env.d.ts', 'environment.md'];
    const files = await prepareUploads(filesIn(names));
    assert.deepEqual(files.map((f) => f.name), names);
});

test('a symlink with an ordinary name pointing at a key file is refused', async () => {
    const [key] = filesIn(['deploy.pem']);
    const link = join(dirname(key), 'notes.txt');
    symlinkSync(key, link);
    await assert.rejects(prepareUploads([link]), (e: any) => /looks like a key/.test(e.message));
});

// --- Security review S3: a hard link can get around the name and root rules --

test('a file with more than one hard link is refused', async () => {
    const [key] = filesIn(['deploy-notes.txt']);
    const link = join(dirname(key), 'notes.txt');
    linkSync(key, link);
    await assert.rejects(prepareUploads([link]), (e: any) => {
        assert.equal(e.code, 'invalid_input');
        assert.match(e.message, /more than one hard link/);
        return true;
    });
});

test('a directory swapped for a symlink after the check no longer matches the opened file', async () => {
    const [seed] = filesIn(['seed.txt']);
    const dir = dirname(seed);
    mkdirSync(join(dir, 'a'));
    mkdirSync(join(dir, 'b'));
    const real = join(dir, 'a', 'f.txt');
    writeFileSync(real, 'checked');
    writeFileSync(join(dir, 'b', 'f.txt'), 'swapped');
    const opened = statSync(real);
    assert.equal(await samePath(real, opened), true);
    renameSync(join(dir, 'a'), join(dir, 'a-old'));
    symlinkSync(join(dir, 'b'), join(dir, 'a'));
    assert.equal(await samePath(real, opened), false);
});

// --- Code review 4: text output shows a blob that could not be removed -----

test('the text output names a stored file that could not be removed', async () => {
    const text = formatAttachText('DELTA-42', {
        uploaded: 1,
        failed: 1,
        files: [
            { path: '/w/a.txt', name: 'a.txt', type: 'text/plain', size: 3, attachmentId: 'att-1', blobId: 'blob-1' },
            {
                path: '/w/b.txt', name: 'b.txt', type: 'text/plain', size: 3, attachmentId: null, blobId: 'blob-2',
                uploadError: 'record refused', cleanupError: 'remove failed',
            },
        ],
    });
    assert.match(text, /Attached 1 of 2 file\(s\) to DELTA-42/);
    assert.match(text, /b\.txt .*upload failed: record refused/);
    assert.match(text, /stored file blob-2 could not be removed: remove failed/);
    assert.doesNotMatch(text.split('\n').find((l) => l.includes('a.txt'))!, /could not be removed/);
});

test('report.pdf, keynote.txt, id_rsa.pub and minutes-notes.md pass the name rules', async () => {
    const files = await prepareUploads(filesIn(['report.pdf', 'keynote.txt', 'id_rsa.pub', 'minutes-notes.md']));
    assert.deepEqual(files.map((f) => f.name), ['report.pdf', 'keynote.txt', 'id_rsa.pub', 'minutes-notes.md']);
});

// --- Review round 3, security 1: service-account backups stay refused ------

for (const name of ['service-account.json.bak', 'service_account.json.orig', 'gcp-service-account-prod.json.old', 'service-account.json~']) {
    test(`a service-account backup (${name}) is refused`, async () => {
        const path = fileIn(name, '{"type": "service_account", "private_key_id": "synthetic"}');
        await assert.rejects(prepareUploads([path]), (e: any) => /looks like a key, certificate or credential/.test(e.message));
    });
}

// --- Review round 3, security 4: secret and credential need both boundaries -

test('a name with secret or credential inside a longer word passes', async () => {
    const names = ['nonsecret-notes.md', 'topsecretary.txt', 'noncredential-list.md', 'NONSECRET.md'];
    assert.deepEqual((await prepareUploads(filesIn(names))).map((f) => f.name), names);
});

for (const name of ['client_secret.json', 'my_secret_key.txt', 'credentials.json', 'my secret.txt', 'db.secret.yaml', 'aws-credentials', 'clientSecret.json', '2secret.txt']) {
    test(`secret or credential between word breaks (${name}) is refused`, () => refusedAsSecret(name));
}

// --- Review round 3, code 2: a call-ending error names earlier blobs -------

test('a call ended by a later file names an earlier pending key and is not retryable', async () => {
    const puts: Record<string, () => Promise<never>> = {
        'a.txt': async () => { throw new SyntaxError('Unexpected token < in JSON'); },
        'b.txt': async () => { throw withCode('ECONNREFUSED'); },
    };
    const src = source();
    const storing = Object.assign(src, {
        uploadBlob: (file: { key: string; name: string; data: Buffer; type: string }) => {
            src.keys.push(file.key);
            return storeBlob({ put: puts[file.name], remove: async () => {} }, file.key, file.data, file.type, 1000);
        },
    });
    await assert.rejects(attachPrepared(storing, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.code, 'connection');
        assert.ok(payload.error.includes(src.keys[0]), payload.error);
        assert.ok(!payload.error.includes(src.keys[1]), payload.error);
        assert.equal(payload.retryable, false);
        return true;
    });
});

test('a call ended by a later file after an earlier cleanup failed is not retryable', async () => {
    const src = Object.assign(source({ uploadErrors: { 'b.txt': storageUnreachable(new Error('ECONNREFUSED')) as Error } }), {
        async addIssueAttachment() { throw new Error('record refused'); },
        async removeBlob() { throw new Error('remove failed'); },
    });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.match(payload.error, new RegExp(`stored file ${src.keys[0]} of a\\.txt could not be removed`));
        assert.equal(payload.retryable, false);
        return true;
    });
});

// The HTTP upload itself (status, redirect, deadline, response shape) is
// covered through the adapter in attachment-upload-http.test.ts.

// --- Review round 4, S1: camelCase on both sides, more backups, JSON keys ---

for (const name of ['googleClientSecret.json', 'clientSecretBackup.json', 'SecretKey.txt', 'dbCredentialsProd.yaml']) {
    test(`a camelCase compound with secret or credential (${name}) is refused`, () => refusedAsSecret(name));
}

test('camelCase words that only contain secret or credential still pass', async () => {
    const names = ['secretaryNotes.md', 'mySecretary.txt', 'nonsecretList.md', 'credentialingPlan.md'];
    assert.deepEqual((await prepareUploads(filesIn(names))).map((f) => f.name), names);
});

for (const name of [
    'service-account.json.backup', 'service-account.json.bk', 'service-account.json.copy', 'service-account.json.save',
    'service-account.json.prev', 'service-account.json copy', 'service-account.json (1)', 'service-account.json copy 2',
    'deploy.pem.backup', 'cert.p12.save', 'prod.tfvars.prev', 'prod.env.copy', 'kubeconfig (2)', 'server.key.bk',
]) {
    test(`a backup or duplicate of a key file (${name}) is refused`, () => refusedAsSecret(name));
}

for (const [name, content] of [
    ['gcp-export.json', '{"type": "service_account", "project_id": "synthetic", "private_key": "synthetic"}'],
    ['oauth-client.json', '{"installed": {"client_id": "synthetic", "client_secret": "synthetic"}}'],
    ['notes.txt', '﻿  [{"web": {"client_secret" : "synthetic"}}]'],
    ['download (1).json', '{\n  "private_key":\n "synthetic"\n}'],
] as const) {
    test(`a JSON document with a private_key or client_secret field (${name}) is refused whatever its name`, async () => {
        const path = fileIn(name, content);
        await assert.rejects(prepareUploads([path]), (e: any) => {
            assert.equal(e.code, 'invalid_input');
            assert.match(e.message, /holds a credential/);
            assert.ok(!e.message.includes('synthetic'), e.message);
            return true;
        });
    });
}

// --- Review round 4, C5: reconcile what was left before resending ---------

test('a call ended after an attach and a pending key says to reconcile before resending', async () => {
    const puts: Record<string, () => Promise<any>> = {
        'a.txt': async () => ({ _id: '0b0f6d1e-1111-4222-8333-944455556666' }),
        'b.txt': async () => { throw new SyntaxError('Unexpected token < in JSON'); },
        'c.txt': async () => { throw withCode('ECONNRESET'); },
    };
    const src = source();
    const storing = Object.assign(src, {
        uploadBlob: (file: { key: string; name: string; data: Buffer; type: string }) => {
            src.keys.push(file.key);
            return storeBlob({ put: puts[file.name], remove: async () => {} }, file.key, file.data, file.type, 1000);
        },
    });
    await assert.rejects(attachPrepared(storing, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt', 'c.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.equal(payload.retryable, false);
        assert.ok(payload.error.includes(src.keys[1]), payload.error);
        assert.match(payload.error, /already attached: a\.txt/);
        assert.match(payload.error, /reconcile .* before resending anything/);
        assert.doesNotMatch(payload.error, /send only the other files again/);
        return true;
    });
});

test('a call ended after an attach alone still says to send only the other files', async () => {
    const src = source({ uploadErrors: { 'b.txt': storageUnreachable(new Error('ECONNREFUSED')) as Error } });
    await assert.rejects(attachPrepared(src, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
        const payload = errorPayload(e);
        assert.match(payload.error, /already attached: a\.txt .*send only the other files again/);
        assert.doesNotMatch(payload.error, /reconcile/);
        return true;
    });
});

test('a call ended with only an earlier pending key says to reconcile it before resending', async () => {
    const puts: Record<string, () => Promise<never>> = {
        'a.txt': async () => { throw new SyntaxError('Unexpected token < in JSON'); },
        'b.txt': async () => { throw withCode('ECONNREFUSED'); },
    };
    const src = source();
    const storing = Object.assign(src, {
        uploadBlob: (file: { key: string; name: string; data: Buffer; type: string }) => {
            src.keys.push(file.key);
            return storeBlob({ put: puts[file.name], remove: async () => {} }, file.key, file.data, file.type, 1000);
        },
    });
    await assert.rejects(attachPrepared(storing, 'DELTA-42', await prepareUploads(filesIn(['a.txt', 'b.txt']))), (e: any) => {
        assert.match(errorPayload(e).error, /reconcile .* before resending anything/);
        return true;
    });
});

// --- Review round 4, S2: the Keynote entry must be a real file record -----

/** A one-entry Keynote zip with its central record patched by `patch` (offsets from that record). */
function patchedDeck(patch: (zip: Buffer, central: number) => void): Buffer {
    const zip = zipWith(['Index/Document.iwa']);
    const central = 30 + 'Index/Document.iwa'.length;
    assert.equal(zip.readUInt32LE(central), 0x02014b50);
    patch(zip, central);
    return zip;
}

for (const [label, deck] of [
    ['its local header offset past the data', patchedDeck((z, c) => z.writeUInt32LE(0xfffffff0, c + 42))],
    ['its local header offset at the central directory', patchedDeck((z, c) => z.writeUInt32LE(c, c + 42))],
    ['no local header signature at its offset', patchedDeck((z) => z.writeUInt32LE(0x12345678, 0))],
    ['a local header naming another entry', patchedDeck((z) => z.write('Index/Documenx.iwa', 30, 'latin1'))],
    ['the entry marked as an MS-DOS directory', patchedDeck((z, c) => z.writeUInt32LE(0x10, c + 38))],
    ['the entry marked as a Unix directory', patchedDeck((z, c) => z.writeUInt32LE((0o040755 << 16) >>> 0, c + 38))],
] as const) {
    test(`a .key zip whose Keynote entry has ${label} is refused`, async () => {
        const path = fileIn('deck.key', deck);
        await assert.rejects(prepareUploads([path]), (e: any) => /looks like a key, certificate or credential/.test(e.message));
    });
}

test('a .key zip whose Keynote entry has an intact local record and file attributes passes', async () => {
    const deck = patchedDeck((z, c) => z.writeUInt32LE((0o100644 << 16) >>> 0, c + 38));
    assert.deepEqual((await prepareUploads([fileIn('deck.key', deck)])).map((f) => f.name), ['deck.key']);
});

test('JSON that only mentions those words, or text that is not JSON, passes', async () => {
    const files = filesIn(['config.json', 'guide.md']);
    writeFileSync(files[0], '{"field": "private_key", "client_secret_rotation_days": 30, "privateKey": false}');
    writeFileSync(files[1], '# Setup\n\nPut "client_secret": "..." in the file.\n');
    assert.deepEqual((await prepareUploads(files)).map((f) => f.name), ['config.json', 'guide.md']);
});
