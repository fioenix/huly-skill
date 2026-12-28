import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

// Bundled for the same reason as tests/wiring.test.ts: tsx cannot load client.ts.
const ROOT = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'huly-title-'));
let mod: any;

before(async () => {
    const out = await build({
        stdin: {
            contents: "export { updateIssue } from './src/services/issues.ts'; export { updateTaskCommand } from './src/commands/update.ts'; export { registerHulyTools } from './src/mcp/tools.ts'; export { HulyClient } from './src/client.ts';",
            resolveDir: ROOT,
            loader: 'ts',
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        write: false,
        logLevel: 'silent',
        nodePaths: [join(ROOT, 'node_modules/.pnpm/node_modules')],
        define: { 'import.meta.url': '"file:///bundle"', __HULY_VERSION__: '"test"' },
    });
    const file = join(scratch, 'title.cjs');
    writeFileSync(file, out.outputFiles[0].text);
    mod = createRequire(file)(file);
});
after(() => rmSync(scratch, { recursive: true, force: true }));

function fakeClient() {
    const calls: any[] = [];
    const client: any = {
        getTask: async () => ({ _id: 't1', space: 's1', title: 'Old' }),
        updateTask: async (id: string, updates: any) => { calls.push([id, updates]); },
    };
    return { client, calls };
}

test('updateIssue renames a task and touches nothing else', async () => {
    const { client, calls } = fakeClient();
    const changes = await mod.updateIssue(client, 'DELTA-1', { title: '  New title ' });
    assert.deepEqual(calls, [['DELTA-1', { title: 'New title' }]]);
    assert.deepEqual(changes, ["Title → 'New title'"]);
});

test('updateIssue refuses a blank title before writing anything', async () => {
    const { client, calls } = fakeClient();
    await assert.rejects(mod.updateIssue(client, 'DELTA-1', { title: '   ', priority: 'HIGH' }), /title/i);
    assert.equal(calls.length, 0);
});

test('updateIssue leaves the title alone when none is given', async () => {
    const { client, calls } = fakeClient();
    await mod.updateIssue(client, 'DELTA-1', { priority: 'HIGH' });
    assert.equal('title' in calls[0][1], false);
});

/** Runs the real entry point with the network methods of HulyClient stubbed out. */
async function recordUpdates(t: any, run: () => Promise<unknown>) {
    const { client, calls } = fakeClient();
    const proto = mod.HulyClient.prototype;
    t.mock.method(proto, 'connect', async () => {});
    t.mock.method(proto, 'disconnect', async () => {});
    t.mock.method(proto, 'getTask', client.getTask);
    t.mock.method(proto, 'updateTask', client.updateTask);
    await run();
    return calls;
}

test('huly update task --title sends the new title', async (t) => {
    const calls = await recordUpdates(t, () =>
        mod.updateTaskCommand().exitOverride().parseAsync(['task', 'DELTA-1', '--title', 'New title'], { from: 'user' }));
    assert.deepEqual(calls, [['DELTA-1', { title: 'New title' }]]);
});

test('huly_update_task sends the new title', async (t) => {
    const tools = new Map<string, any>();
    mod.registerHulyTools({
        registerTool: (name: string, def: any, handler: any) => tools.set(name, { ...def, handler }),
    });
    const { inputSchema, handler } = tools.get('huly_update_task');
    const args = inputSchema.parse({ taskId: 'DELTA-1', title: 'New title' });
    let result: any;
    const calls = await recordUpdates(t, async () => { result = await handler(args); });
    assert.equal(result.isError, false);
    assert.deepEqual(calls, [['DELTA-1', { title: 'New title' }]]);
});
