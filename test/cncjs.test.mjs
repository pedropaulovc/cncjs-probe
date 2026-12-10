import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { pinToolPolicy } from '../web/lib/cncjs.js';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

// CNCjs's /api/tool answering `answer` to every GET; records the POSTs.
const fakeTool = (answer) => {
    const posts = [];
    globalThis.fetch = async (path, init = {}) => {
        assert.equal(path, '/api/tool');
        if (init.method === 'POST') {
            posts.push(JSON.parse(init.body));
            return Response.json({ err: false });
        }
        return Response.json(answer);
    };
    return posts;
};

const live = () => new AbortController().signal;

test('only a missing key or the number 0 counts as Ignore M6 commands; anything else is set', async () => {
    for (const answer of [{}, { toolChangePolicy: 0 }]) {
        const posts = fakeTool(answer);
        assert.deepEqual(await pinToolPolicy('tok', live()), { found: 0, policy: 0 });
        assert.deepEqual(posts, []);
    }
    // CNCjs compares the stored value with ===: none of these is 0 to it
    for (const stored of ['0', null, '', false]) {
        const posts = fakeTool({ toolChangePolicy: stored });
        const { found } = await pinToolPolicy('tok', live());
        assert.equal(found, stored);
        assert.deepEqual(posts, [{ toolChangePolicy: 0 }]);
    }
});

test('an answer that is not CNCjs\'s tool settings is unreadable, and nothing is set', async () => {
    for (const answer of [[], 0, 'x', true]) {
        const posts = fakeTool(answer);
        await assert.rejects(pinToolPolicy('tok', live()), /did not answer \/api\/tool/);
        assert.deepEqual(posts, []);
    }
});

test('an aborted check sends nothing more', async () => {
    const controller = new AbortController();
    const posts = [];
    globalThis.fetch = async (path, init = {}) => {
        if (init.signal?.aborted) throw init.signal.reason;
        if (init.method === 'POST') posts.push(JSON.parse(init.body));
        // the port closes while CNCjs answers the first read
        controller.abort();
        return Response.json({ toolChangePolicy: 1 });
    };
    await assert.rejects(pinToolPolicy('tok', controller.signal));
    assert.deepEqual(posts, []);
});
