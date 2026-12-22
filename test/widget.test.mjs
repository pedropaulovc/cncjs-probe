import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const webDir = fileURLToPath(new URL('../web/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.gif': 'image/gif' };
const bootstrapCss = readFile(fileURLToPath(new URL('../node_modules/bootstrap/dist/css/bootstrap.css', import.meta.url)), 'utf8');
let browser;

before(async () => {
    browser = await chromium.launch({ channel: process.env.PW_CHANNEL });
});
after(() => browser?.close());

// Stands in for CNCjs's socket.io 2.x client: records what the widget emits and
// lets a test play CNCjs's events into it.
const FAKE_SOCKET_IO = `
window.__emitted = [];
window.io = { connect(url, opts) {
  const handlers = {};
  const socket = {
    opts,
    on(name, fn) { (handlers[name] ||= []).push(fn); },
    emit(name, ...args) {
      window.__emitted.push([name, ...args]);
      if (name === 'open' && typeof args[2] === 'function') setTimeout(() => args[2](null));
    },
    disconnect() {},
    fire(name, ...args) { (handlers[name] || []).forEach((fn) => fn(...args)); },
  };
  window.__socket = socket;
  setTimeout(() => socket.fire('connect'));
  return socket;
} };`;

// Stands in for CNCjs's tool settings (tool.toolChangePolicy in .cncrc, served at
// GET/POST /api/tool). policy undefined: the key is missing. stuck: a POST
// answers like CNCjs but leaves the policy as it was. broken: every request
// fails. Counts the reads and keeps what was posted.
const cncjsTool = ({ policy, stuck = false, broken = false } = {}) => ({ policy, stuck, broken, gets: 0, posts: [] });

const serveWidget = async (ctx, controllers, tool = cncjsTool()) => {
    await ctx.route(/^http:\/\/(cncjs|widget)\.test\//, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/probe/')) {
            const rel = url.pathname.slice('/probe/'.length) || 'index.html';
            const file = path.join(webDir, rel);
            if (!file.startsWith(webDir)) return route.fulfill({ status: 404, body: '' });
            const body = await readFile(file).catch(() => null);
            if (!body) return route.fulfill({ status: 404, body: '' });
            return route.fulfill({ contentType: TYPES[path.extname(file)] ?? 'application/octet-stream', body });
        }
        if (url.pathname === '/socket.io/socket.io.js') return route.fulfill({ contentType: 'text/javascript', body: FAKE_SOCKET_IO });
        if (url.pathname === '/api/controllers') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(controllers()) });
        if (url.pathname === '/api/tool') {
            const request = route.request();
            if (request.headers().authorization !== 'Bearer tok123') return route.fulfill({ status: 401, contentType: 'application/json', body: '{"msg":"No authorization token was found"}' });
            if (tool.broken) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"msg":"boom"}' });
            if (request.method() === 'POST') {
                const body = request.postDataJSON();
                tool.posts.push(body);
                if (!tool.stuck) tool.policy = body.toolChangePolicy;
                return route.fulfill({ contentType: 'application/json', body: '{"err":false}' });
            }
            tool.gets += 1;
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify(tool.policy === undefined ? {} : { toolChangePolicy: tool.policy }) });
        }
        // CNCjs 1.11.5 bundles Bootstrap 3.3.7 in its main.css
        if (url.pathname === '/main.css') return route.fulfill({ contentType: 'text/css', body: `${await bootstrapCss}\nbody{min-width:960px}` });
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><head><link rel="stylesheet" href="/main.css"></head><body><iframe name="w"
          sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts"
          style="width:338px;height:1400px" src="${url.searchParams.get('widget') ?? 'http://cncjs.test'}/probe/?token=tok123"></iframe><script>
          addEventListener('message', e => {
            if (e.data?.token === 'tok123' && e.data.action?.type === 'connect')
              e.source.postMessage({ token: 'tok123', action: { type: 'change', payload: { port: 'COM7', controller: 'Grbl' } } }, '*');
          });</script>` });
    });
};

async function standalone() {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 1400 } });
    await serveWidget(ctx, () => []);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('http://widget.test/probe/');
    await page.locator('#gcode').filter({ hasText: 'G38.2' }).waitFor({ state: 'attached' });
    return { ctx, page, errors };
}

const grblState = ({ activeState = 'Idle', pinState = '', units = 'G21', wcs = 'G54' } = {}) => ({
    status: { activeState, mpos: { x: '-100.000', y: '-50.000', z: '-10.000' }, wpos: { x: '0.000', y: '0.000', z: '5.000' }, ...(pinState ? { pinState } : {}) },
    parserstate: { modal: { motion: 'G0', wcs, plane: 'G17', units, distance: 'G90', feedrate: 'G94', program: 'M0', spindle: 'M5', coolant: 'M9' }, tool: '0', feedrate: '1000', spindle: '0' },
});

// Opens in Zero: in Tool change the widget reads $# by itself on joining.
const ZERO = { mode: 'zero' };

// settings: what controller:settings reports (null: not reported yet); saved: the
// widget's stored settings; tool: CNCjs's tool settings (cncjsTool).
async function embedded({ settings = { settings: { $10: '1' } }, widget, saved, tool = cncjsTool() } = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 1500 } });
    let workflowState = 'idle';
    const controllers = () => [{ port: 'COM7', baudrate: 115200, rtscts: false, controller: { type: 'Grbl' }, workflow: { state: workflowState } }];
    await serveWidget(ctx, controllers, tool);
    if (saved) await ctx.addInitScript((value) => localStorage.setItem('cncjs-probe:settings', value), JSON.stringify(saved));
    const host = await ctx.newPage();
    const errors = [];
    host.on('pageerror', (e) => errors.push(e.message));
    await host.goto(`http://cncjs.test/${widget ? `?widget=${encodeURIComponent(widget)}` : ''}`);
    const w = host.frameLocator('iframe[name="w"]');
    const frame = () => host.frame({ name: 'w' });
    const fire = (name, ...args) => {
        if (name === 'workflow:state') workflowState = args[0];
        return frame().evaluate(([n, a]) => window.__socket.fire(n, ...a), [name, args]);
    };
    const emitted = () => frame().evaluate(() => window.__emitted);
    if (!widget) {
        await w.locator('#status').filter({ hasText: 'COM7' }).waitFor();
        await host.waitForFunction(() => window.frames[0]?.__emitted?.some((e) => e[0] === 'open'));
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        if (settings) await fire('controller:settings', 'Grbl', settings);
        await fire('controller:state', 'Grbl', grblState());
        await fire('workflow:state', 'idle');
        // the policy check on the port's serialport:open has been heard
        await host.waitForFunction(() => window.frames[0].document.getElementById('tc-policy').dataset.state !== 'unread');
    }
    return { ctx, host, w, fire, emitted, errors, tool };
}

const summaryMarker = (frame) => frame.locator('#settings > summary').evaluate((s) => {
    const before = getComputedStyle(s, '::before');
    const own = getComputedStyle(s);
    return {
        cursor: own.cursor,
        nativeMarker: own.listStyleType,
        markerWidth: before.borderLeftWidth,
        markerColor: before.borderLeftColor,
        markerTransform: before.transform,
        outline: own.outlineStyle,
    };
});

// Bootstrap 3's normalize (in CNCjs's main.css) sets summary { display: block },
// which hides the browser's own disclosure triangle.
const assertSettingsMarker = async (frame) => {
    const summary = frame.locator('#settings > summary');
    const closed = await summaryMarker(frame);
    assert.equal(closed.cursor, 'pointer');
    assert.equal(closed.nativeMarker, 'none');
    assert.equal(closed.markerWidth, '6px');
    assert.notEqual(closed.markerColor, 'rgba(0, 0, 0, 0)');
    assert.equal(closed.markerTransform, 'none');
    await summary.click();
    assert.notEqual((await summaryMarker(frame)).markerTransform, 'none');
    // keyboard focus shows an outline
    await summary.press('Shift+Tab');
    await frame.locator(':focus').press('Tab');
    assert.equal(await summary.evaluate((s) => s === document.activeElement), true);
    assert.equal((await summaryMarker(frame)).outline, 'solid');
};

// The Settings grid's inputs are 26 px, not .form-control's 34 / 30 px.
const assertFieldHeights = async (frame) => {
    const height = await frame.locator('#fields input').first().evaluate((el) => el.getBoundingClientRect().height);
    assert.equal(height, 26);
};

test('the Settings summary shows a disclosure marker, and grid fields line up, with the stand-in styles and with CNCjs\'s Bootstrap', async () => {
    const alone = await standalone();
    try {
        assert.equal(await alone.page.locator('#cncjs-fallback').count(), 1);
        await assertSettingsMarker(alone.page);
        await assertFieldHeights(alone.page);
        assert.deepEqual(alone.errors, []);
    } finally {
        await alone.ctx.close();
    }
    const { ctx, w, errors } = await embedded();
    try {
        await w.locator('#cncjs-fallback').waitFor({ state: 'detached' });
        await assertSettingsMarker(w);
        await assertFieldHeights(w);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('standalone, the page opens on Tool change with the G-code collapsed, and Zero previews the 3D probe with Run disabled', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        assert.match(await page.locator('#status').innerText(), /Preview only/);
        assert.deepEqual(await page.getByRole('group', { name: 'Mode' }).getByRole('button').allInnerTexts(), ['Tool change', 'Zero']);
        assert.equal(await page.getByRole('button', { name: 'Tool change', exact: true }).getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#code').evaluate((d) => d.open), false);
        assert.equal(await page.locator('#gcode').isVisible(), false);
        await page.getByText('Show G-code', { exact: true }).click();
        assert.equal(await page.locator('#gcode').isVisible(), true);
        await page.getByRole('button', { name: 'Zero', exact: true }).click();
        assert.equal(await page.getByRole('button', { name: 'Probe', exact: true }).isDisabled(), true);
        assert.equal(await page.getByTestId('touch-status').getAttribute('data-touch'), 'none');
        assert.equal(await page.getByLabel('Connection test').isChecked(), true);
        const code = await page.locator('#gcode').textContent();
        assert.match(code, /^#<_probe_metric>=#<_metric>\nG21 G94\n/);
        assert.match(code, /\nG10 L2 P0 X\[#5061 \+ 1\.4515\]\n/);
        assert.match(code, /\nG90 G0\nG\[20 \+ #<_probe_metric>\]$/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('Zero offers the 3D probe\'s XY, X and Y with their pictures, and each mode shows only its own settings', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByRole('button', { name: 'Zero', exact: true }).click();
        await page.getByText('Settings', { exact: true }).click();
        const fields = () => page.locator('#fields label').allInnerTexts();
        const image = () => page.locator('#probe-image').getAttribute('src');
        assert.deepEqual(await page.locator('#commands button').allInnerTexts(), ['XY', 'X', 'Y']);
        assert.deepEqual(await fields(), ['Effective tip diameter (mm)', 'XY retract (mm)', 'Fast find (mm/min)', 'Slow find (mm/min)', 'Retraction (mm)']);
        assert.match(await image(), /\/assets\/3D-XY\.gif$/);
        await page.getByRole('button', { name: 'X', exact: true }).click();
        assert.match(await image(), /\/assets\/3D-X\.gif$/);
        await page.getByRole('button', { name: 'Y', exact: true }).click();
        assert.match(await image(), /\/assets\/3D-Y\.gif$/);
        assert.equal(await page.getByRole('group', { name: 'Corner' }).isVisible(), true);
        assert.equal(await page.getByLabel('Connection test').isVisible(), true);

        await page.getByRole('button', { name: 'Tool change', exact: true }).click();
        assert.equal(await page.getByRole('group', { name: 'Probing routine' }).isVisible(), false);
        assert.equal((await fields())[0], 'Z max travel ($132) (mm)');
        assert.ok(!(await fields()).includes('Effective tip diameter (mm)'));
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('the preview follows routine, corner and settings, and they persist', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        const code = () => page.locator('#gcode').textContent();
        await page.getByRole('button', { name: 'Zero', exact: true }).click();
        assert.match(await code(), /G10 L2 P0 X\[#5061 \+ 1\.4515\]/);
        assert.match(await code(), /G91 G38\.2 X30 F150/);
        await page.getByRole('button', { name: 'TR', exact: true }).click();
        assert.match(await code(), /G91 G38\.2 X-30 F150/);
        await page.getByText('Settings', { exact: true }).click();
        assert.match(await code(), /\nG10 L2 P0 X\[#5061 - 1\.4515\]\n/);
        await page.getByLabel('Effective tip diameter').fill('4');
        assert.match(await code(), /\nG10 L2 P0 X\[#5061 - 2\]\n/);
        await page.getByRole('button', { name: 'X', exact: true }).click();
        assert.doesNotMatch(await code(), /Y/);
        // settings persist across a reload
        await page.reload();
        await page.locator('#gcode').filter({ hasText: 'G38.2' }).waitFor({ state: 'attached' });
        assert.match(await code(), /\nG10 L2 P0 X\[#5061 - 2\]\n/);
        assert.equal(await page.getByRole('button', { name: 'Zero', exact: true }).getAttribute('aria-pressed'), 'true');
        assert.equal(await page.getByRole('button', { name: 'X', exact: true }).getAttribute('aria-pressed'), 'true');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a toolsetter touch passes the connection test and Start sends the preview', async () => {
    const { ctx, w, fire, emitted, errors } = await embedded({ saved: ZERO });
    try {
        const sent = await emitted();
        const open = sent.find((e) => e[0] === 'open');
        assert.deepEqual(open.slice(1, 3), ['COM7', { controllerType: 'Grbl', baudrate: 115200, rtscts: false }]);
        assert.equal(sent.some((e) => e[0] === 'close'), false);
        const probe = w.getByRole('button', { name: 'Probe', exact: true });
        await assert.doesNotReject(probe.click());
        const start = w.getByRole('button', { name: 'Start probe' });
        assert.equal(await start.isDisabled(), true);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        const touch = w.getByTestId('touch-status');
        assert.equal(await touch.getAttribute('data-touch'), 'toolsetter');
        assert.match(await touch.innerText(), /Toolsetter/);
        assert.equal(await start.isDisabled(), false);
        // the confirmation holds after the touch ends
        await fire('controller:state', 'Grbl', grblState());
        assert.equal(await touch.getAttribute('data-touch'), 'none');
        assert.equal(await start.isDisabled(), false);
        const preview = (await w.locator('#gcode').textContent()).split('\n');
        await start.click();
        const command = (await emitted()).find((e) => e[0] === 'command');
        assert.deepEqual(command.slice(1, 3), ['COM7', 'gcode']);
        assert.deepEqual(command[3], preview);
        assert.equal(await w.getByText('Initiated probing cycle').isVisible(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, the probe input shows as Probe and Run waits for an idle machine', async () => {
    const { ctx, w, fire, errors } = await embedded({ saved: ZERO });
    try {
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        assert.equal(await w.getByTestId('touch-status').getAttribute('data-touch'), 'probe');
        assert.match(await w.getByTestId('touch-status').innerText(), /Probe/);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'PT' }));
        assert.equal(await w.getByTestId('touch-status').getAttribute('data-touch'), 'both');
        const probe = w.getByRole('button', { name: 'Probe', exact: true });
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' }));
        assert.equal(await probe.isDisabled(), true);
        await fire('controller:state', 'Grbl', grblState());
        await fire('workflow:state', 'running');
        assert.equal(await probe.isDisabled(), true);
        await fire('workflow:state', 'idle');
        assert.equal(await probe.isDisabled(), false);
        // with the connection test off Start is ready straight away
        await w.getByLabel('Connection test').uncheck();
        await probe.click();
        assert.equal(await w.getByRole('button', { name: 'Start probe' }).isDisabled(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a machine in G20 gets the unit-preserving routine on the active WCS', async () => {
    const { ctx, w, fire, errors } = await embedded({ saved: ZERO });
    try {
        const mm = await w.locator('#gcode').textContent();
        await fire('controller:state', 'Grbl', grblState({ units: 'G20', wcs: 'G55' }));
        assert.equal(await w.locator('#gcode').textContent(), mm);
        assert.match(mm, /^#<_probe_metric>=#<_metric>\nG21 G94\n/);
        assert.match(mm, /\nG90 G0\nG\[20 \+ #<_probe_metric>\]$/);
        assert.doesNotMatch(mm, /\bG54\b/);
        assert.match(await w.locator('#status').innerText(), /G55 · G20/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, nothing can start while CNCjs is still feeding a routine', async () => {
    const { ctx, w, fire, errors } = await embedded({ saved: ZERO, settings: { settings: { $132: '120' } } });
    try {
        const probe = w.getByRole('button', { name: 'Probe', exact: true });
        assert.equal(await probe.isDisabled(), false);
        // between moves the machine reports Idle while the feeder still holds lines
        await fire('feeder:status', { hold: false, queue: 12, pending: true });
        assert.equal(await probe.isDisabled(), true);
        assert.equal(await w.getByRole('button', { name: 'Stop' }).isVisible(), true);
        await fire('feeder:status', { hold: false, queue: 0, pending: false });
        assert.equal(await probe.isDisabled(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, status reports keep a selection in the G-code preview', async () => {
    const { ctx, w, fire, errors } = await embedded({ saved: ZERO });
    try {
        await w.getByText('Show G-code', { exact: true }).click();
        const pre = w.locator('#gcode');
        await pre.evaluate((el) => window.getSelection().selectAllChildren(el));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        assert.ok((await pre.evaluate(() => window.getSelection().toString())).includes('G38.2'));
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('with site storage blocked the widget still works for the page', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 1400 } });
    try {
        await serveWidget(ctx, () => []);
        await ctx.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } }));
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto('http://widget.test/probe/');
        await page.locator('#gcode').filter({ hasText: 'G38.2' }).waitFor({ state: 'attached' });
        await page.getByRole('button', { name: 'Zero', exact: true }).click();
        assert.match(await page.locator('#gcode').textContent(), /G10 L2 P0 X\[#5061 \+ 1\.4515\]/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('an invalid entry\'s tooltip goes once the field shows a valid value again', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByRole('button', { name: 'Zero', exact: true }).click();
        await page.getByText('Settings', { exact: true }).click();
        const field = page.getByLabel('Effective tip diameter');
        const help = await field.getAttribute('title');
        await field.fill('-3');
        assert.equal(await field.getAttribute('aria-invalid'), 'true');
        await field.blur();
        assert.equal(await field.inputValue(), '2.903');
        assert.equal(await field.getAttribute('title'), help);
        // a value that would go out as F0 is kept but marked, and nothing is sent
        const slow = page.getByLabel('Slow find');
        await slow.fill('0.0004');
        await slow.blur();
        assert.equal(await slow.getAttribute('aria-invalid'), 'true');
        assert.equal(await slow.getAttribute('title'), 'Must be more than 0 as sent, with 3 decimals.');
        assert.equal(await page.locator('#code-note').textContent(), 'Zero setting Slow find: Must be more than 0 as sent, with 3 decimals.');
        assert.equal(await page.locator('#gcode').textContent(), '');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('framed by CNCjs from another origin, the widget explains it cannot probe', async () => {
    const { ctx, w, errors } = await embedded({ widget: 'http://widget.test' });
    try {
        await w.locator('#status').filter({ hasText: 'served by CNCjs itself' }).waitFor();
        assert.equal(await w.getByRole('button', { name: 'Status', exact: true }).isDisabled(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('tool change mode previews the setter blocks and checks its settings together', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByRole('button', { name: 'Tool change', exact: true }).click();
        // its tap gates replace the connection test
        assert.equal(await page.getByLabel('Connection test').isVisible(), false);
        assert.equal(await page.getByTestId('touch-status').isVisible(), true);
        const code = () => page.locator('#gcode').textContent();
        assert.match(await code(), /; Measure tool\nM5\n#<_probe_metric>=#<_metric>\nG21 G94 G90 G49\nG53 G0 Z-5\no100 if \[\[#5220 LT 1\] OR \[#5220 GT 6\] OR \[#5381 NE #\[5203 \+ #5220 \* 20\]\] OR \[#5382 NE #5220\]\]\n/);
        await page.getByText('Settings', { exact: true }).click();
        assert.deepEqual(await page.locator('#fields label').allInnerTexts(), [
            'Z max travel ($132) (mm)',
            'Setter X (mm, machine)', 'Setter Y (mm, machine)', 'Travel Z (mm, machine)', 'Swap Z (mm, machine)',
            'Setter search (mm)', 'Setter search feed (mm/min)', 'Stock search (mm)', 'Stock search feed (mm/min)',
            'Slow touch feed (mm/min)', 'Back-off (mm)', 'Tap gate (mm)', 'Tap gate feed (mm/min)',
        ]);
        const swapZ = page.getByLabel('Swap Z');
        await swapZ.fill('-3');
        assert.equal(await swapZ.getAttribute('aria-invalid'), 'true');
        assert.match(await page.locator('#tc-note').innerText(), /Swap Z: Must be at or below the travel Z/);
        assert.equal(await code(), '');
        // fixing the other field clears both
        await page.getByLabel('Travel Z').fill('-2');
        assert.equal(await swapZ.getAttribute('aria-invalid'), null);
        assert.match(await code(), /\nG53 G0 Z-2\nG53 G0 X-531\.006 Y-150\.781\nG53 G0 Z-3\n/);
        await page.reload();
        await page.locator('#gcode').filter({ hasText: 'G53 G0 Z-3' }).waitFor({ state: 'attached' });
        assert.equal(await page.getByRole('button', { name: 'Tool change', exact: true }).getAttribute('aria-pressed'), 'true');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

// Plays what CNCjs 1.11.5 shows while its feeder runs the widget's last block:
// serialport:write for each line with the block's context, the controller's ack
// as serialport:read, and the one feeder:status a status tick may catch (queue 0,
// pending true once the last line is out). Its feeder never reports draining:
// the last line's ack clears `pending` without marking a change.
const cncjsFeeder = (page) => {
    let block = null;
    let next = 0;
    const take = async () => {
        const command = (await page.emitted()).filter((e) => e[0] === 'command' && e[2] === 'gcode').at(-1);
        block = { lines: command[3], context: command[4] };
        next = 0;
    };
    // writes the next line; `replies` come before its ack (or instead of it, with ack: false)
    const step = async ({ replies = [], ack = true } = {}) => {
        const line = block.lines[next];
        next += 1;
        await page.fire('serialport:write', `${line}\n`, { ...block.context, source: 'feeder' });
        if (next === block.lines.length) await page.fire('feeder:status', { hold: false, holdReason: null, queue: 0, pending: true, changed: true });
        for (const reply of replies) await page.fire('serialport:read', reply);
        if (ack) await page.fire('serialport:read', 'ok');
        return line;
    };
    const through = async (count) => {
        while (next < count) await step();
    };
    return { take, step, through, total: () => block.lines.length, lines: () => block.lines };
};

const statusReports = async (page) => (await page.emitted()).filter((e) => e[0] === 'command' && e[2] === 'statusreport').length;
const sentBlocks = async (page) => (await page.emitted()).filter((e) => e[0] === 'command' && e[2] === 'gcode').map((e) => e[3]);
const IDLE_REPORT = '<Idle|MPos:-100.000,-50.000,-5.000|FS:0,0>';

// Tool change mode on an idle machine: the widget reads $# by itself first;
// `offsets` are the controller's reply.
const toolChangeSetup = async ({ offsets = [], tool } = {}) => {
    const page = await embedded({ tool });
    await page.w.getByRole('button', { name: 'Tool change', exact: true }).click();
    const feeder = cncjsFeeder(page);
    await feeder.take();
    assert.deepEqual(feeder.lines(), ['$#']);
    await feeder.step({ replies: offsets });
    await page.fire('serialport:read', IDLE_REPORT);
    const button = (name) => page.w.getByRole('button', { name, exact: true });
    const reply = async (...lines) => {
        for (const line of lines) await page.fire('serialport:read', line);
    };
    // clicks a button and takes the block it sent
    const start = async (name) => {
        await button(name).click();
        await feeder.take();
    };
    return {
        ...page,
        feeder,
        button,
        reply,
        start,
        prompt: () => page.w.locator('#tc-prompt-text').innerText(),
        message: () => page.w.locator('#message').innerText(),
        setterState: () => page.w.locator('#tc-setter-check').innerText(),
        // a Setter press test the toolsetter passes, which lifts the setter lock:
        // the press stops the creep between status ticks, so the widget first sees
        // it held in the report it asks for once the block is acked
        passSetter: async () => {
            await start('Setter press test');
            await feeder.through(4);
            await feeder.step({ ack: false });
            await reply('ok');
            await feeder.through(feeder.total());
            // a controller:state CNCjs builds from the report before the ack, pins and all
            await page.fire('controller:state', 'Grbl', grblState());
            await reply('<Idle|MPos:-100.000,-50.000,-9.000|FS:0,0|Pn:T>');
            assert.equal(await page.w.locator('#tc-setter-check').innerText(), 'Setter: passed');
            await page.fire('controller:state', 'Grbl', grblState());
            const assign = (await sentBlocks(page)).at(-1)?.[0] ?? '';
            const match = /^#<_cncjs_setter_ok>=(\d+)$/.exec(assign);
            assert.ok(match, `expected setter marker assignment, got ${assign}`);
            return Number(match[1]);
        },
    };
};

test('embedded in CNCjs, the setter press test asks for the plunger and tells the setter from the probe', async () => {
    const page = await toolChangeSetup();
    const { ctx, w, fire, errors, feeder, start, prompt, message, reply } = page;
    try {
        await start('Setter press test');
        assert.match(await prompt(), /^Press the setter plunger now/);
        assert.equal(await w.locator('#tc-touch').getAttribute('data-touch'), 'none');
        // up to the creep, which runs until a touch
        await feeder.through(4);
        assert.equal(await feeder.step({ ack: false }), 'G91 G38.2 Z5 F10');
        // a bumped 3D probe also stops the creep
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P', activeState: 'Run' }));
        assert.equal(await prompt(), 'That was the 3D probe, not the setter.');
        await fire('controller:state', 'Grbl', grblState());
        await reply('ok');
        await feeder.through(feeder.total());
        await reply('<Idle|MPos:-100.000,-50.000,-9.000|FS:0,0|Pn:>');
        assert.match(await message(), /^The 3D probe stopped Z, not the setter/);

        await start('Setter press test');
        await feeder.through(4);
        await feeder.step({ ack: false });
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        assert.equal(await prompt(), 'Setter triggered.');
        assert.match(await w.locator('#tc-touch').innerText(), /Toolsetter/);
        await fire('controller:state', 'Grbl', grblState());
        await reply('ok');
        await feeder.through(feeder.total());
        await reply('<Idle|MPos:-100.000,-50.000,-9.000|FS:0,0|Pn:>');
        assert.equal(await message(), 'Setter press test passed: the toolsetter stopped Z.');
        assert.equal(await w.locator('#tc-prompt').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a program paused at M6 resumes only after a measurement with the reference OK', async () => {
    const page = await toolChangeSetup();
    const { ctx, w, fire, emitted, errors, button, feeder, start, reply, prompt, message } = page;
    try {
        await page.passSetter();
        await fire('workflow:state', 'paused');
        await fire('sender:status', { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, sent: 120, total: 900, received: 120 });
        await w.getByRole('heading', { name: 'Program paused at M6 (M6 T2)' }).waitFor();
        const resume = button('Resume program');
        assert.equal(await resume.isDisabled(), true);
        // no new work Z0 or reference in the middle of a program
        assert.equal(await button('Z zero + setter reference (3D probe only)').isDisabled(), true);
        assert.equal(await button('Setter reference with current tool').isDisabled(), true);
        assert.equal(await button('Measure tool').count(), 1);

        await start('Status');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,1.000,-30.644]', '[TLO:0.000]'] });
        await reply('<Idle|MPos:-100.000,-50.000,-5.000|FS:0,0>');
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'ok');
        assert.equal(await w.locator('#tc-r').innerText(), '-30.644');

        // the live bug: Go's rapids are all acked while the machine still moves,
        // and CNCjs never reports its feeder drained
        await start('Go to tool change');
        assert.equal(await prompt(), 'Moving to the tool change position.');
        const asked = await statusReports(page);
        await feeder.through(feeder.total());
        // the last ack asks for a status report
        assert.equal(await statusReports(page), asked + 1);
        assert.equal(await prompt(), 'Moving to the tool change position.');
        await reply('<Run|MPos:-531.006,-150.781,-40.000|FS:0,0>');
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Run' }));
        assert.equal(await w.getByRole('button', { name: 'Stop', exact: true }).isVisible(), true);
        await fire('controller:state', 'Grbl', grblState());
        assert.equal(await prompt(), 'Swap the tool, then Measure.');
        assert.equal(await w.getByRole('button', { name: 'Stop', exact: true }).isVisible(), false);
        assert.equal(await button('Measure tool').isDisabled(), false);
        assert.equal(await resume.isDisabled(), true);

        // the interlock stops Measure (FluidNC emits [PRB:...:0] right before ALARM:5)
        await start('Measure tool');
        await feeder.through(5);
        assert.equal(await feeder.step({ replies: ['[PRB:0.000,0.000,0.000:0]', 'ALARM:5 (Probe fail)'], ack: false }), 'G91 G38.2 Z0.1 F10');
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' }));
        assert.match(await message(), /Measure tool did not finish\. ALARM 5 right after the interlock/);
        // the interlock comes before the setter search, so the setter stands even after [PRB:...:0]
        assert.equal(await page.setterState(), 'Setter: passed');
        await fire('controller:state', 'Grbl', grblState());
        assert.equal(await resume.isDisabled(), true);

        await start('Measure tool');
        assert.equal(await prompt(), 'Measuring the tool on the setter.');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]', '[TLO:0.000]'] });
        assert.equal(await resume.isDisabled(), true);
        await reply('<Idle|MPos:-531.006,-150.781,-5.000|FS:0,0>');
        assert.equal(await resume.isDisabled(), false);
        assert.equal(await w.locator('#tc-before').innerText(), '-180.594');
        assert.equal(await w.locator('#tc-after').innerText(), '-165.500');
        assert.equal(await w.locator('#tc-diff').innerText(), 'The new tool is 15.094 mm longer than the previous one.');
        assert.equal(await w.locator('#tc-map-delta-label').textContent(), 'Δ longer');
        assert.deepEqual(await mapCollisions(w), []);

        // a reference that went stale since locks it again
        await reply('[G54:0.000,0.000,-160.000]');
        assert.equal(await resume.isDisabled(), true);
        await reply('[G54:0.000,0.000,-165.500]');
        await resume.click();
        const sent = (await emitted()).filter((e) => e[0] === 'command');
        assert.deepEqual(sent.at(-1), ['command', 'COM7', 'gcode:resume']);
        assert.ok(sent.some((e) => e[2] === 'gcode' && e[3].includes('o100 if [[#5220 LT 1] OR [#5220 GT 6] OR [#5381 NE #[5203 + #5220 * 20]] OR [#5382 NE #5220]]')));
        await fire('workflow:state', 'running');
        assert.equal(await w.locator('#tc-m6').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a routine whose last feeder:status says pending lets the next one start once acked', async () => {
    const { ctx, w, fire, errors } = await embedded({ saved: ZERO });
    try {
        const probe = w.getByRole('button', { name: 'Probe', exact: true });
        // a tick caught the last line in flight; its ack drains the feeder silently
        await fire('feeder:status', { hold: false, holdReason: null, queue: 3, pending: true, changed: true });
        await fire('serialport:read', 'ok');
        assert.equal(await probe.isDisabled(), true);
        await fire('feeder:status', { hold: false, holdReason: null, queue: 0, pending: true, changed: true });
        assert.equal(await probe.isDisabled(), true);
        await fire('serialport:read', 'ok');
        assert.equal(await probe.isDisabled(), false);
        assert.equal(await w.getByRole('button', { name: 'Stop', exact: true }).isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

const OFFSETS = ['[G54:0.000,0.000,-180.594]', '[G59.3:-180.594,1.000,-30.644]', '[TLO:0.000,0.000,0.000,0.000]'];

test('embedded in CNCjs, Tool change reads $# by itself once, and again after a Zero routine', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, errors, button, feeder, reply } = page;
    try {
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'ok');
        assert.equal(await w.locator('#tc-workz').innerText(), '-180.594');
        // FluidNC gives the TLO per axis, Z third
        assert.equal(await w.locator('#tc-tlo').isVisible(), false);
        // nothing else was sent; coming back to the mode does not read again
        await w.getByRole('button', { name: 'Zero', exact: true }).click();
        await w.getByRole('button', { name: 'Tool change', exact: true }).click();
        assert.deepEqual(await sentBlocks(page), [['$#']]);

        // a Zero routine sets work offsets: what was read no longer stands
        await w.getByRole('button', { name: 'Zero', exact: true }).click();
        await w.getByLabel('Connection test').uncheck();
        await w.getByRole('button', { name: 'Probe', exact: true }).click();
        await w.getByRole('button', { name: 'Start probe' }).click();
        await feeder.take();
        // switching before CNCjs reports the routine busy queues nothing behind it
        await w.getByRole('button', { name: 'Tool change', exact: true }).click();
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'unknown');
        assert.equal((await sentBlocks(page)).length, 2);
        await feeder.through(feeder.total());
        assert.equal((await sentBlocks(page)).length, 2);
        // read once the routine is acked and an Idle report confirms it finished
        await reply(IDLE_REPORT);
        assert.deepEqual((await sentBlocks(page)).at(-1), ['$#']);
        // while that block is followed nothing else can start
        assert.equal(await button('Status').isDisabled(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a block can be sent only once, even before CNCjs reports its feeder busy', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, errors, button } = page;
    try {
        await button('Go to tool change').click();
        for (const name of ['Go to tool change', 'Measure tool', 'Status', 'Setter check']) {
            assert.equal(await button(name).isDisabled(), true, name);
        }
        await button('Go to tool change').click({ force: true });
        assert.equal((await sentBlocks(page)).length, 2);
        assert.equal(await w.getByRole('button', { name: 'Stop', exact: true }).isVisible(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

// Gets a program held at M6 to a measured tool, Resume unlocked.
const measuredAtM6 = async (page) => {
    const { fire, feeder, start, reply, button, message } = page;
    await fire('workflow:state', 'paused');
    await fire('sender:status', { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, sent: 120, total: 900, received: 120 });
    if (await page.setterState() !== 'Setter: passed') await page.passSetter();
    await start('Measure tool');
    await feeder.through(feeder.total() - 1);
    await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
    await reply(IDLE_REPORT);
    assert.match(await message(), /Tool measured: work Z0 in every WCS \(G54-G59\) moved with the tool length\./);
    assert.equal(await button('Resume program').isDisabled(), false);
};

test('embedded in CNCjs, an error line, Stop or a reset during an M6 pause lock Resume again', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, errors, feeder, start, reply, button, message, prompt } = page;
    try {
        await measuredAtM6(page);
        // a check that fails on a line
        await start('Status');
        await feeder.step({ replies: ['error:20 (Unsupported or invalid g-code command found in block)'], ack: false });
        assert.match(await message(), /^The controller answered "error:20.*Status did not finish\..*run Status before/);
        assert.equal(await button('Resume program').isDisabled(), true);

        await measuredAtM6(page);
        await start('Go to tool change');
        await feeder.through(2);
        await w.getByRole('button', { name: 'Stop', exact: true }).click();
        const sent = (await page.emitted()).filter((e) => e[0] === 'command').map((e) => e[2]);
        assert.deepEqual(sent.slice(-2), ['feeder:stop', 'feedhold']);
        assert.match(await message(), /Go to tool change did not finish/);
        assert.equal(await button('Resume program').isDisabled(), true);
        assert.equal(await w.locator('#tc-prompt').isVisible(), false);

        // Go finished, then a reset: the head may not be parked any more
        await start('Go to tool change');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);
        assert.equal(await prompt(), 'Swap the tool, then Measure.');
        await reply('Grbl 4.1 [FluidNC v4.1.1 (wifi) \'$\' for help]');
        assert.equal(await w.locator('#tc-prompt').isVisible(), false);
        await measuredAtM6(page);
        await reply('ALARM:3 (Reset while in motion)');
        assert.equal(await button('Resume program').isDisabled(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, closing the port clears the M6 pause, the measurement and the feeder', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, fire, errors, feeder, start } = page;
    try {
        await measuredAtM6(page);
        await start('Status');
        await feeder.step();
        await fire('feeder:status', { hold: false, holdReason: null, queue: 3, pending: true, changed: true });
        await fire('serialport:close', { port: 'COM7' });
        assert.equal(await w.locator('#tc-m6').isVisible(), false);
        assert.equal(await w.locator('#tc-result').isVisible(), false);
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'unknown');
        assert.equal(await w.locator('#tc-note').innerText(), '');
        assert.equal(await w.getByRole('button', { name: 'Stop', exact: true }).isVisible(), false);
        assert.match(await w.locator('#message').innerText(), /^The port closed\. Status did not finish/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a program paused at M0 offers no tool change step', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, fire, errors, button } = page;
    try {
        await fire('workflow:state', 'paused');
        await fire('sender:status', { hold: true, holdReason: { data: 'M0', msg: 'M0' }, sent: 40, total: 900, received: 40 });
        assert.equal(await w.locator('#tc-m6').isVisible(), false);
        assert.match(await w.locator('#tc-note').innerText(), /paused, but not at an M6/);
        for (const name of ['Go to tool change', 'Measure tool', 'Status', 'Setter press test']) {
            assert.equal(await button(name).isDisabled(), true, name);
        }
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, Z zero stops if the toolsetter fires in its tap gate, and its wait follows the settings', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, fire, errors, feeder, start, prompt, message } = page;
    try {
        await page.passSetter();
        await w.getByText('Settings', { exact: true }).click();
        await w.getByLabel('Tap gate feed').fill('12');
        // an input already touched when it is sent does not count as the tap
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        await start('Z zero + setter reference (3D probe only)');
        assert.equal(await prompt(), 'Tap the stylus now. Z creeps up for about 25 s; no tap = ALARM 5.');
        // the prompt says what was sent, whatever the settings say later
        await w.getByLabel('Tap gate feed').fill('10');
        assert.match(await prompt(), /about 25 s/);
        await feeder.through(7);
        await feeder.step({ ack: false });
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        assert.match(await prompt(), /^Tap the stylus now/);
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Run' }));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        const sent = (await page.emitted()).filter((e) => e[0] === 'command').map((e) => e[2]);
        assert.deepEqual(sent.slice(-2), ['feeder:stop', 'feedhold']);
        assert.match(await message(), /^The toolsetter fired during the tap gate, not the 3D probe.*stopped before the stock search/);
        assert.equal(await w.locator('#tc-prompt').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, Z zero ignores its own setter touch after a tap gate whose tap was missed', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, fire, errors, feeder, start, reply, prompt, message } = page;
    try {
        await page.passSetter();
        await start('Z zero + setter reference (3D probe only)');
        // the tap came and went between status reports: the gate line is acked unseen
        const asked = await statusReports(page);
        await feeder.through(8);
        await feeder.step();
        // the widget asks for a report once the gate is acked; that report closes the gate
        assert.equal(await statusReports(page), asked + 1);
        await reply('<Run|MPos:-100.000,-50.000,-7.000|FS:150,0>');
        // the deliberate setter touch, much later in the block
        await feeder.through(18);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        assert.match(await prompt(), /^Tap the stylus now/);
        const commands = (await page.emitted()).filter((e) => e[0] === 'command').map((e) => e[2]);
        assert.equal(commands.includes('feedhold'), false);
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Run' }));
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-178.581]', '[G59.3:-178.581,1.000,-30.650]'] });
        await reply(IDLE_REPORT);
        assert.equal(await message(), 'Work Z0 and setter reference stored.');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

// Waits for an asynchronous condition (rejoining CNCjs); returns whether it held.
const until = async (check) => {
    for (let i = 0; i < 100 && !(await check()); i += 1) await new Promise((r) => setTimeout(r, 20));
    return check();
};

test('embedded in CNCjs, a lost connection or a reopened port ends the block in flight', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, fire, errors, feeder, start, button, message } = page;
    try {
        await start('Go to tool change');
        await feeder.through(2);
        await fire('disconnect');
        assert.match(await message(), /^The connection to CNCjs was lost\. Go to tool change did not finish\. Check where the machine is/);
        await fire('connect');
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        await fire('controller:state', 'Grbl', grblState());
        // once joined again the port is read again, then everything is free
        assert.equal(await until(async () => (await sentBlocks(page)).length === 3), true);
        await feeder.take();
        assert.deepEqual(feeder.lines(), ['$#']);
        await feeder.step({ replies: OFFSETS });
        await fire('serialport:read', IDLE_REPORT);
        assert.equal(await button('Status').isDisabled(), false);

        await start('Status');
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        assert.match(await message(), /^The port was opened again\. Status did not finish/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, the automatic $# waits for the controller settings and follows a reopened port', async () => {
    const page = await embedded({ settings: null, saved: { mode: 'toolChange' } });
    const { ctx, w, fire, errors } = page;
    try {
        // Idle, but $13 is not known: $# could be in inches
        assert.deepEqual(await sentBlocks(page), []);
        await fire('controller:settings', 'Grbl', { settings: { $13: '1' } });
        assert.deepEqual(await sentBlocks(page), [['$#']]);
        const feeder = cncjsFeeder(page);
        await feeder.take();
        await feeder.step({ replies: ['[G54:0.000,0.000,-7.1100]', '[G59.3:-7.1100,0.0394,-1.2065]'] });
        await fire('serialport:read', IDLE_REPORT);
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'ok');
        assert.equal(await w.locator('#tc-workz').innerText(), '-180.594');
        // CNCjs sends no workflow:state when the port is opened again on an idle machine
        await fire('serialport:close', { port: 'COM7' });
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        assert.equal((await sentBlocks(page)).length, 1);
        await fire('controller:state', 'Grbl', grblState());
        assert.equal((await sentBlocks(page)).length, 2);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

const SETTER_BUTTONS = ['Z zero + setter reference (3D probe only)', 'Setter reference with current tool', 'Measure tool', 'Setter check'];

test('embedded in CNCjs, the setter lock keeps the setter searches off until a press test passes', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, errors, button, setterState, passSetter } = page;
    try {
        assert.equal(await setterState(), 'Setter: not verified');
        assert.equal(await w.locator('#tc-lock').isVisible(), true);
        for (const name of SETTER_BUTTONS) {
            assert.equal(await button(name).isDisabled(), true, name);
            assert.equal(await button(name).getAttribute('title'), 'Run the Setter press test first', name);
        }
        for (const name of ['Setter press test', 'Go to tool change', 'Status']) assert.equal(await button(name).isDisabled(), false, name);
        await passSetter();
        for (const name of SETTER_BUTTONS) assert.equal(await button(name).isDisabled(), false, name);
        assert.match(await button('Setter check').getAttribute('title'), /^Three slow touches/);
        assert.equal(await w.locator('#tc-lock').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a press test the 3D probe stops or that ends in an alarm fails the setter', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, fire, errors, button, feeder, start, reply, message, setterState, passSetter } = page;
    try {
        await passSetter();
        // the 3D probe, not the setter, stops the creep
        await start('Setter press test');
        await feeder.through(4);
        await feeder.step({ ack: false });
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P', activeState: 'Run' }));
        await fire('controller:state', 'Grbl', grblState());
        await reply('ok');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);
        assert.equal(await setterState(), 'Setter: failed');
        assert.match(await message(), /^The 3D probe stopped Z, not the setter/);
        for (const name of SETTER_BUTTONS) assert.equal(await button(name).isDisabled(), true, name);

        // the 3D probe still held in the report asked for once Z stopped
        await passSetter();
        await start('Setter press test');
        await feeder.through(4);
        await feeder.step({ ack: false });
        await reply('ok');
        await feeder.through(feeder.total());
        await reply('<Idle|MPos:-100.000,-50.000,-9.000|FS:0,0|Pn:P>');
        assert.equal(await setterState(), 'Setter: failed');
        await fire('controller:state', 'Grbl', grblState());

        // the setter never triggers
        await passSetter();
        await start('Setter press test');
        await feeder.through(4);
        await feeder.step({ replies: ['[PRB:0.000,0.000,0.000:0]', 'ALARM:5 (Probe fail)'], ack: false });
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' }));
        assert.equal(await setterState(), 'Setter: failed');
        assert.match(await message(), /Setter press test did not finish\. ALARM 5 means the setter did not respond.*Setter: failed\./);
        await fire('controller:state', 'Grbl', grblState());
        for (const name of SETTER_BUTTONS) assert.equal(await button(name).isDisabled(), true, name);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, an alarm in a setter search, a reset or homing asks for the press test again', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, fire, errors, feeder, start, reply, message, setterState, passSetter } = page;
    try {
        await passSetter();
        await start('Setter check');
        await feeder.through(6);
        assert.equal(await feeder.step({ replies: ['ALARM:5 (Probe fail)'], ack: false }), 'G91 G38.2 Z-265 F800');
        assert.equal(await setterState(), 'Setter: not verified');
        assert.match(await message(), /Setter: not verified any more\. Run the Setter press test/);
        await fire('controller:state', 'Grbl', grblState());

        await passSetter();
        await reply('Grbl 4.1 [FluidNC v4.1.1 (wifi) \'$\' for help]');
        assert.equal(await setterState(), 'Setter: not verified');

        // homing (via controller:state or raw status report) invalidates the setter
        await passSetter();
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Home' }));
        assert.equal(await setterState(), 'Setter: not verified');
        await fire('controller:state', 'Grbl', grblState());

        await passSetter();
        await reply('<Home|MPos:0.000,0.000,0.000|FS:0,0>');
        assert.equal(await setterState(), 'Setter: not verified');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a press test or setter search that does not finish asks for the press test again', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, fire, errors, feeder, start, reply, message, setterState, passSetter } = page;
    const stop = () => w.getByRole('button', { name: 'Stop', exact: true }).click();
    try {
        // Z stopped, but no report showed which input
        await passSetter();
        await start('Setter press test');
        await feeder.through(4);
        await feeder.step({ ack: false });
        await reply('ok');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);
        assert.equal(await setterState(), 'Setter: not verified');
        assert.match(await message(), /did not see which input fired/);

        // Stop in the press test
        await passSetter();
        await start('Setter press test');
        await feeder.through(4);
        await stop();
        assert.equal(await setterState(), 'Setter: not verified');

        // Stop or an error line once the setter search went out
        await passSetter();
        await start('Setter check');
        await feeder.through(7);
        await stop();
        assert.equal(await setterState(), 'Setter: not verified');
        assert.match(await message(), /Setter: not verified any more/);
        await passSetter();
        await start('Setter check');
        await feeder.through(7);
        await feeder.step({ replies: ['error:9'], ack: false });
        assert.equal(await setterState(), 'Setter: not verified');

        // Stop before the search leaves it passed
        await passSetter();
        await start('Setter check');
        await feeder.through(4);
        await stop();
        assert.equal(await setterState(), 'Setter: passed');

        // a lost connection while a setter search is in flight asks for the press test again
        await start('Setter check');
        await feeder.through(7);
        await fire('disconnect');
        assert.equal(await setterState(), 'Setter: not verified');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a passed setter verifies #<_cncjs_setter_ok> across reconnects, reopens and reloads, and re-locks on reboot or port switch', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, host, w, fire, errors, feeder, reply, button, setterState, passSetter } = page;
    const verifyBlock = ['o100 if [EXISTS[#<_cncjs_setter_ok>]]', 'D#<_cncjs_setter_ok>', 'o100 endif', '$#'];
    const finishVerify = async ({ token = null } = {}) => {
        await feeder.take();
        assert.deepEqual(feeder.lines(), verifyBlock);
        await feeder.step();
        await feeder.step({ replies: token === null ? [] : [`[MSG:INFO: Value is ${token}.000]`] });
        await feeder.step();
        await feeder.step({ replies: [...OFFSETS, '[PRB:-531.006,-150.781,-211.238:1]'] });
        await reply(IDLE_REPORT);
    };
    try {
        const token = await passSetter();
        // transient socket disconnect downgrades to verifying… and waits for serialport:open + controller:state
        await fire('disconnect');
        assert.equal(await setterState(), 'Setter: verifying…');
        await fire('connect');
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        await fire('controller:state', 'Grbl', grblState());
        assert.equal(await until(async () => (await sentBlocks(page)).at(-1)?.[0] === verifyBlock[0]), true);
        // an error on the verify block fails safe to not verified with no retry loop
        const beforeError = (await sentBlocks(page)).length;
        await feeder.take();
        await feeder.step({ replies: ['error:9'], ack: false });
        assert.equal(await setterState(), 'Setter: not verified');
        assert.equal((await sentBlocks(page)).length, beforeError);
        await fire('controller:state', 'Grbl', grblState());

        // passing again, then port close + reopen without controller reset or homing verifies cleanly
        const token2 = await passSetter();
        await fire('serialport:close', { port: 'COM7' });
        assert.equal(await setterState(), 'Setter: verifying…');
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        await fire('controller:state', 'Grbl', grblState());
        await finishVerify({ token: token2 });
        assert.equal(await setterState(), 'Setter: passed');
        for (const name of SETTER_BUTTONS) assert.equal(await button(name).isDisabled(), false, name);

        // full page / iframe reload keeps Setter: passed when FluidNC still returns the token
        await host.reload();
        await w.locator('#status').filter({ hasText: 'COM7' }).waitFor();
        await host.waitForFunction(() => window.frames[0]?.__emitted?.some((e) => e[0] === 'open'));
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        // before controller:settings arrives, badge shows verifying… and setter buttons stay locked
        await fire('controller:state', 'Grbl', grblState());
        await fire('workflow:state', 'idle');
        assert.equal(await setterState(), 'Setter: verifying…');
        for (const name of SETTER_BUTTONS) assert.equal(await button(name).isDisabled(), true, `${name} while verifying`);
        await fire('controller:settings', 'Grbl', { settings: { $10: '1' } });
        await finishVerify({ token: token2 });
        assert.equal(await setterState(), 'Setter: passed');

        // reload after an overnight reboot: even if a 3D probe ran ([PRB:...:1]), missing token re-locks the setter
        await host.reload();
        await w.locator('#status').filter({ hasText: 'COM7' }).waitFor();
        await host.waitForFunction(() => window.frames[0]?.__emitted?.some((e) => e[0] === 'open'));
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        await fire('controller:settings', 'Grbl', { settings: { $10: '1' } });
        await fire('controller:state', 'Grbl', grblState());
        await fire('workflow:state', 'idle');
        await finishVerify({ token: null });
        assert.equal(await setterState(), 'Setter: not verified');
        for (const name of SETTER_BUTTONS) assert.equal(await button(name).isDisabled(), true, name);

        // switching to another port clears the previous port's stored session
        await passSetter();
        await host.evaluate(() => window.frames[0].postMessage({ token: 'tok123', action: { type: 'change', payload: { port: 'COM8', controller: 'Grbl' } } }, '*'));
        assert.equal(await setterState(), 'Setter: not verified');
        await host.evaluate(() => window.frames[0].postMessage({ token: 'tok123', action: { type: 'change', payload: { port: 'COM7', controller: 'Grbl' } } }, '*'));
        assert.equal(await setterState(), 'Setter: not verified');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, M6 measured progress survives reload for the same M6 but clears on non-M6 or different job', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, host, w, fire, errors, feeder, reply, button, setterState } = page;
    const reloadAndJoin = async (workflow, sender) => {
        await host.reload();
        await w.locator('#status').filter({ hasText: 'COM7' }).waitFor();
        await host.waitForFunction(() => window.frames[0]?.__emitted?.some((e) => e[0] === 'open'));
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        await fire('controller:settings', 'Grbl', { settings: { $10: '1' } });
        await fire('controller:state', 'Grbl', grblState());
        await fire('workflow:state', workflow);
        if (sender) await fire('sender:status', sender);
        await host.waitForFunction(() => window.frames[0].document.getElementById('tc-policy').dataset.state !== 'unread');
    };
    try {
        const token = await page.passSetter();
        await fire('workflow:state', 'paused');
        const m6Sender = { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, name: 'part.nc', sent: 120, total: 900, received: 120 };
        await fire('sender:status', m6Sender);
        await page.start('Measure tool');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
        await reply(IDLE_REPORT);
        assert.equal(await button('Resume program').isDisabled(), false);

        // reload while still paused at the exact same M6
        await reloadAndJoin('paused', m6Sender);
        await feeder.take();
        await feeder.step();
        await feeder.step({ replies: [`[MSG:INFO: Value is ${token}.000]`] });
        await feeder.step();
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
        await reply(IDLE_REPORT);
        assert.equal(await setterState(), 'Setter: passed');
        assert.equal(await button('Resume program').isDisabled(), false);

        // reload when a different job is paused at the same line number -> must re-measure
        await reloadAndJoin('paused', { ...m6Sender, name: 'other.nc' });
        await feeder.take();
        await feeder.step();
        await feeder.step({ replies: [`[MSG:INFO: Value is ${token}.000]`] });
        await feeder.step();
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
        await reply(IDLE_REPORT);
        assert.equal(await button('Resume program').isDisabled(), true);

        // measure again, then reload when paused at M0 (non-M6) -> M6 panel clears and Resume is hidden
        await page.start('Measure tool');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
        await reply(IDLE_REPORT);
        assert.equal(await button('Resume program').isDisabled(), false);
        await reloadAndJoin('paused', { hold: true, holdReason: { data: 'M0', msg: 'M0' }, name: 'other.nc', sent: 120, total: 900, received: 120 });
        assert.equal(await w.locator('#tc-m6').isVisible(), false);

        // socket disconnect also clears stale sender so reconnect waits for a fresh sender:status
        await fire('sender:status', m6Sender);
        assert.equal(await w.locator('#tc-m6').isVisible(), true);
        await fire('disconnect');
        assert.equal(await w.locator('#tc-m6').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

// Texts of the drawing that run into each other, off it, or (R, Δ and the notes) into a block.
const mapCollisions = (w) => w.locator('#tc-map').evaluate((svg) => {
    const box = (el) => el.getBoundingClientRect();
    const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 3;
    const texts = [...svg.querySelectorAll('text')].filter((t) => t.textContent && box(t).width);
    const blocks = [...svg.querySelectorAll('rect, .tool')].filter((el) => box(el).width);
    const frame = box(svg);
    return texts.flatMap((t, i) => {
        const inside = ['Setter', 'Stock'].includes(t.textContent);
        const outside = box(t).left < frame.left - 1 || box(t).right > frame.right + 1 || box(t).bottom > frame.bottom + 1;
        return [
            ...(outside ? [`${t.textContent} off the drawing`] : []),
            ...texts.slice(i + 1).filter((other) => hit(box(t), box(other))).map((other) => `${t.textContent} / ${other.textContent}`),
            ...(inside ? [] : blocks.filter((b) => hit(box(t), box(b))).map((b) => `${t.textContent} on ${b.id || 'tool'}`)),
        ];
    });
});

test('embedded in CNCjs, the offset map follows the reference, and its texts stay readable in every state', async () => {
    const page = await toolChangeSetup({ offsets: ['[G54:0.000,0.000,-182.750]', '[G55:0.000,0.000,-120.250]', '[G59.3:-182.750,1.000,-25.000]', '[TLO:0.000]'] });
    const { ctx, w, fire, errors, reply } = page;
    const shown = async () => (await w.locator('#tc-map text').evaluateAll((all) => all.filter((t) => t.getBoundingClientRect().width).map((t) => t.textContent)));
    const says = async (...lines) => {
        for (const line of lines) await reply(line);
    };
    const shot = async (name) => {
        assert.deepEqual(await mapCollisions(w), [], name);
    };
    try {
        assert.equal(await w.locator('#tc-trigger').innerText(), '-207.750');
        assert.equal(await w.locator('#tc-fit').innerText(), 'The next tool can be up to 122.7 mm longer or 142.2 mm shorter than this one.');
        await shot('ok-setter-below');

        await says('[G54:0.000,0.000,-215.000]', '[G59.3:-215.000,1.000,25.000]');
        assert.equal(await w.locator('#tc-trigger').innerText(), '-190.000');
        await shot('ok-setter-above');
        await says('[G59.3:-215.000,1.000,0.200]');
        await shot('ok-near-level');
        await says('[G59.3:-215.000,1.000,0.000]');
        assert.equal((await shown()).includes('R'), false);
        await shot('ok-level');

        // stale: R may not belong to this work Z0, so no trigger is claimed
        await says('[G59.3:-227.250,1.000,-25.000]');
        assert.equal(await w.locator('#tc-trigger').innerText(), '—');
        assert.equal(await w.locator('#tc-fit').isVisible(), false);
        assert.ok((await shown()).includes('moved +12.250'));
        assert.match(await w.locator('#tc-state-note').innerText(), /^Work Z0 moved \+12\.250 mm\. /);
        await shot('stale-up');
        await says('[G59.3:-214.000,1.000,-25.000]');
        assert.ok((await shown()).includes('moved -1.000'));
        await shot('stale-down');
        // labels pushed down to the end of the rail
        await says('[G54:0.000,0.000,-355.000]', '[G59.3:-354.000,1.000,-1.000]');
        await shot('stale-bottom');

        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55' }));
        assert.ok((await shown()).includes('Reference is for G54'));
        await shot('wrong-wcs');
        await fire('controller:state', 'Grbl', grblState());
        await says('[G59.3:0.000,0.000,0.000]');
        assert.ok((await shown()).includes('No reference stored'));
        await shot('missing');

        await says('[TLO:4.500]');
        assert.match(await w.locator('#tc-tlo').innerText(), /4\.500 mm is active/);
        // FluidNC: one value per axis, Z third
        await says('[TLO:0.000,0.000,3.250,0.000]');
        assert.match(await w.locator('#tc-tlo').innerText(), /3\.250 mm is active/);
        await w.locator('#tc-offsets > summary').click();
        assert.equal(await w.locator('#tc-wcs-G55-z').innerText(), '-120.250');
        assert.equal(await w.locator('#tc-wcs-G56-z').innerText(), '—');
        await shot('tlo-and-offsets');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, active WCS G55 works, unsupported G59.3 blocks offset writes, and aborted G20 blocks restore inches', async () => {
    const page = await toolChangeSetup({ offsets: ['[G54:0.000,0.000,-180.594]', '[G55:0.000,0.000,-120.250]', '[G59.3:-180.594,1.000,-30.644]', '[TLO:0.000]'] });
    const { ctx, w, fire, errors, feeder, start, reply, button, message } = page;
    try {
        await page.passSetter();
        // unsupported WCS G59.3 shows Wrong WCS and disables offset-writing buttons in both modes
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G59.3', units: 'G20' }));
        assert.equal(await w.locator('#tc-workz-label').innerText(), 'Work Z0 (G59.3 Z)');
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'wrong-wcs');
        assert.equal(await w.locator('#tc-state').innerText(), 'Wrong WCS');
        for (const name of ['Z zero + setter reference (3D probe only)', 'Setter reference with current tool', 'Measure tool']) {
            assert.equal(await button(name).isDisabled(), true, `${name} in G59.3`);
        }
        assert.equal(await button('Status').isDisabled(), false);
        await w.getByRole('button', { name: 'Zero', exact: true }).click();
        assert.equal(await button('Probe').isDisabled(), true);
        await w.getByRole('button', { name: 'Tool change', exact: true }).click();

        // switch controller to G55 while reference is still for G54
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        assert.equal(await w.locator('#tc-workz-label').innerText(), 'Work Z0 (G55 Z)');
        assert.equal(await w.locator('#tc-workz').innerText(), '-120.250');
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'wrong-wcs');
        assert.equal(await w.locator('#tc-state').innerText(), 'Wrong WCS');
        assert.match(await w.locator('#tc-state-note').innerText(), /stored for G54, but the active WCS is G55/);

        // during an M6 pause in G55 + G20, Measure aborts after switching to G21:
        // even when CNCjs's parserstate stays stale at G20 across ALARM + $X unlock, restoreUnits stays aborted
        await fire('workflow:state', 'paused');
        await fire('sender:status', { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, name: 'inch.nc', sent: 120, total: 900, received: 120 });
        await start('Measure tool');
        await feeder.through(5);
        await feeder.step({ replies: ['[PRB:0.000,0.000,0.000:0]', 'ALARM:5 (Probe fail)'], ack: false });
        // CNCjs still reports stale modal units G20 during Alarm and on first Idle after $X unlock
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20', activeState: 'Alarm' }));
        assert.match(await message(), /Modal units were switched to G21; run Status or send G20 to restore inches/);
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));

        // retrying Measure still sends G20 directly (does not save stuck G21!) and restores G20 at the end
        await start('Measure tool');
        assert.equal(feeder.lines().includes('#<_probe_metric>=#<_metric>'), false);
        assert.equal(feeder.lines().at(-2), 'G20');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G55:0.000,0.000,-110.000]', '[G59.3:-110.000,2.000,-30.644]', '[TLO:0.000]'] });
        await reply(IDLE_REPORT);
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'ok');
        assert.equal(await w.locator('#tc-before-label').innerText(), 'Previous G55 Z');
        assert.equal(await w.locator('#tc-after-label').innerText(), 'New G55 Z');
        assert.equal(await w.locator('#tc-before').innerText(), '-120.250');
        assert.equal(await w.locator('#tc-after').innerText(), '-110.000');
        assert.equal(await w.locator('#tc-diff').innerText(), 'The new tool is 10.250 mm longer than the previous one.');
        assert.equal(await button('Resume program').isDisabled(), false);

        // if Go aborts after Measure on a G20 machine, stopping the paused job (paused -> idle) keeps Status restoring G20
        await start('Go to tool change');
        await feeder.through(3);
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G21', activeState: 'Run' }));
        await w.getByRole('button', { name: 'Stop', exact: true }).click();
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G21' }));
        await fire('workflow:state', 'idle');
        await start('Status');
        assert.equal(feeder.lines()[0], 'G20 G94 G90 G49');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);

        // manual G20 from CNCjs console clears restoreUnits once acked (even if parserstate stayed stale at G20),
        // while non-modal $J= jogs, comments, and rejected G20 (error:9) keep it armed
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        await start('Go to tool change');
        await feeder.through(3);
        await w.getByRole('button', { name: 'Stop', exact: true }).click();
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        await fire('serialport:write', '$J=G91 G20 X1 F100\n', {});
        await reply('ok');
        await fire('serialport:write', 'G20\n', {});
        await reply('error:9');
        await start('Status');
        assert.equal(feeder.lines()[0], 'G20 G94 G90 G49');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);

        await start('Go to tool change');
        await feeder.through(3);
        await w.getByRole('button', { name: 'Stop', exact: true }).click();
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        await fire('serialport:write', 'G20\n', {});
        await reply('ok');
        await start('Status');
        assert.equal(feeder.lines()[0], 'G94 G90 G49');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);

        // Zero routine tracked via BLOCK_MARKER: aborting on error warns and arms G20 restore; clean retry clears it
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        await w.getByRole('button', { name: 'Zero', exact: true }).click();
        await w.getByLabel('Connection test').uncheck();
        await w.getByRole('button', { name: 'Probe', exact: true }).click();
        await w.getByRole('button', { name: 'Start probe' }).click();
        await feeder.take();
        await feeder.through(2);
        await feeder.step({ replies: ['error:9'], ack: false });
        assert.match(await message(), /Zero probe did not finish.*Modal units were switched to G21/);
        // retrying Zero sends G20 directly and clears restoreUnits on clean completion
        await w.getByRole('button', { name: 'Probe', exact: true }).click();
        await w.getByRole('button', { name: 'Start probe' }).click();
        await feeder.take();
        assert.equal(feeder.lines().at(-1), 'G20');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);
        await w.getByRole('button', { name: 'Tool change', exact: true }).click();
        // auto $# runs after Zero finished
        await feeder.take();
        assert.deepEqual(feeder.lines(), ['$#']);
        await feeder.step({ replies: ['[G55:0.000,0.000,-110.000]', '[G59.3:-110.000,2.000,-30.644]'] });
        await reply(IDLE_REPORT);
        await start('Status');
        assert.equal(feeder.lines()[0], 'G94 G90 G49');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);

        // if a G20 block aborts and the operator moves on to a new metric job (workflow running),
        // restoreUnits clears so the metric job is not forced into G20
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G20' }));
        await start('Go to tool change');
        await feeder.through(3);
        await w.getByRole('button', { name: 'Stop', exact: true }).click();
        await fire('controller:state', 'Grbl', grblState({ wcs: 'G55', units: 'G21' }));
        await fire('workflow:state', 'running');
        await fire('workflow:state', 'idle');
        await start('Status');
        assert.equal(feeder.lines()[0], 'G94 G90 G49');
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, an input touched at rest for more than one status report gets a hint', async () => {
    const { ctx, w, fire, errors } = await embedded({ saved: ZERO });
    try {
        const hint = w.locator('#rest-hint');
        // one report is a passing touch
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        assert.equal(await hint.isVisible(), false);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        assert.equal(await hint.innerText(), 'Toolsetter reads touched at rest: setter unplugged or its wire broken. Every probe move will refuse to start (ALARM 4).');
        await fire('controller:state', 'Grbl', grblState());
        assert.equal(await hint.isVisible(), false);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        assert.match(await hint.innerText(), /^3D probe reads touched at rest: stylus deflected or resting on something\./);
        // pushing the needle for the connection test is on purpose
        await w.getByRole('button', { name: 'Probe', exact: true }).click();
        assert.equal(await hint.isVisible(), false);
        // and nothing is at rest while the machine moves
        await w.getByRole('button', { name: 'Cancel', exact: true }).click();
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        assert.equal(await hint.isVisible(), false);
        // a stuck setter stays stuck while the needle is pushed too
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'PT' }));
        assert.match(await hint.innerText(), /^Toolsetter reads touched at rest/);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'PT' }));
        assert.match(await hint.innerText(), /^Toolsetter and 3D probe read touched at rest/);
        // nor at rest once CNCjs feeds a routine
        await fire('feeder:status', { hold: false, holdReason: null, queue: 3, pending: true, changed: true });
        assert.equal(await hint.isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a status report that changes nothing writes nothing to the page', async () => {
    // CNCjs's Custom Widget re-measures the frame on every mutation inside it
    for (const saved of [ZERO, { mode: 'toolChange' }]) {
        const { ctx, w, fire, errors } = await embedded({ saved });
        try {
            await fire('controller:state', 'Grbl', grblState());
            await w.locator('body').evaluate(() => {
                window.__mutations = [];
                new MutationObserver((records) => window.__mutations.push(...records.map((r) => `${r.type} ${r.target.id || r.target.parentElement?.id} ${r.attributeName ?? ''}`)))
                    .observe(document.body, { attributes: true, characterData: true, childList: true, subtree: true });
            });
            await fire('controller:state', 'Grbl', grblState());
            await fire('controller:state', 'Grbl', grblState());
            assert.deepEqual(await w.locator('body').evaluate(() => window.__mutations), [], saved.mode);
            assert.deepEqual(errors, []);
        } finally {
            await ctx.close();
        }
    }
});

const policyText = (w) => w.locator('#tc-policy').innerText();
const policyMessage = (w) => w.locator('#policy-message').innerText();

test('embedded in CNCjs, the widget sets CNCjs\'s Tool Change Policy from Send M6 to Ignore M6 commands and reads it back', async () => {
    const tool = cncjsTool({ policy: 1 });
    const page = await toolChangeSetup({ offsets: OFFSETS, tool });
    const { ctx, w, errors } = page;
    try {
        assert.equal(await policyText(w), 'M6 policy: Ignore M6');
        assert.equal(tool.policy, 0);
        assert.deepEqual(tool.posts, [{ toolChangePolicy: 0 }]);
        // read, set, read back
        assert.equal(tool.gets, 2);
        assert.equal(await policyMessage(w), 'CNCjs Tool Change Policy was Send M6 commands; set to Ignore M6 commands.');
        await measuredAtM6(page);
        // a step's message does not hide it
        assert.equal(await policyMessage(w), 'CNCjs Tool Change Policy was Send M6 commands; set to Ignore M6 commands.');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a Tool Change Policy that reads back other than Ignore M6 keeps Resume program locked and says to stop the program', async () => {
    const tool = cncjsTool({ policy: 1, stuck: true });
    const page = await toolChangeSetup({ offsets: OFFSETS, tool });
    const { ctx, w, fire, errors, feeder, start, reply, button } = page;
    try {
        assert.equal(await policyText(w), 'M6 policy: Send M6');
        assert.deepEqual(tool.posts, [{ toolChangePolicy: 0 }]);
        assert.match(await policyMessage(w), /^CNCjs Tool Change Policy was Send M6 commands and still reads Send M6 commands after setting it to Ignore M6 commands/);
        await fire('workflow:state', 'paused');
        await fire('sender:status', { hold: true, holdReason: { data: 'M0' }, sent: 80, total: 900, received: 80 });
        assert.match(await w.locator('#tc-note').innerText(), /^The program is paused, but not at an M6: resume or stop it in CNCjs first\. CNCjs's Tool Change Policy is Send M6 commands/);
        await fire('sender:status', { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, sent: 120, total: 900, received: 120 });
        await page.passSetter();
        await start('Measure tool');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
        await reply(IDLE_REPORT);
        // measured with the reference OK, which alone would unlock it
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'ok');
        assert.equal(await button('Resume program').isDisabled(), true);
        assert.match(await w.locator('#tc-m6-note').innerText(), /Tool Change Policy is Send M6 commands, not Ignore M6 commands.*stop the program in CNCjs/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a missing Tool Change Policy counts as Ignore M6 commands and nothing is posted', async () => {
    const tool = cncjsTool();
    const page = await toolChangeSetup({ offsets: OFFSETS, tool });
    const { ctx, w, errors } = page;
    try {
        assert.equal(await policyText(w), 'M6 policy: Ignore M6');
        assert.equal(tool.gets, 1);
        assert.deepEqual(tool.posts, []);
        assert.equal(await w.locator('#policy-message').isVisible(), false);
        await measuredAtM6(page);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a program start or resume checks the Tool Change Policy again and sets it back', async () => {
    const tool = cncjsTool({ policy: 0 });
    const page = await toolChangeSetup({ offsets: OFFSETS, tool });
    const { ctx, w, fire, errors } = page;
    try {
        assert.equal(await policyText(w), 'M6 policy: Ignore M6');
        // one check on joining; going idle is no program start
        assert.equal(tool.gets, 1);
        assert.deepEqual(tool.posts, []);
        // changed in CNCjs's Tool widget after the widget joined
        tool.policy = 3;
        await fire('workflow:state', 'running');
        const said = 'CNCjs Tool Change Policy was Manual Tool Change (TLO); set to Ignore M6 commands.';
        assert.equal(await until(async () => (await policyMessage(w)) === said), true);
        assert.deepEqual(tool.posts, [{ toolChangePolicy: 0 }]);
        assert.equal(tool.policy, 0);
        assert.equal(await policyText(w), 'M6 policy: Ignore M6');

        // changed again while the program is paused; the resume checks it
        await fire('workflow:state', 'paused');
        tool.policy = 2;
        await fire('workflow:state', 'running');
        const again = 'CNCjs Tool Change Policy was Manual Tool Change (WCS); set to Ignore M6 commands.';
        assert.equal(await until(async () => (await policyMessage(w)) === again), true);
        assert.deepEqual(tool.posts, [{ toolChangePolicy: 0 }, { toolChangePolicy: 0 }]);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, an unreadable Tool Change Policy keeps Resume program locked until a reopened port reads it again', async () => {
    const tool = cncjsTool({ policy: 1, broken: true });
    const page = await toolChangeSetup({ offsets: OFFSETS, tool });
    const { ctx, w, fire, errors, feeder, start, reply, button } = page;
    try {
        assert.equal(await policyText(w), 'M6 policy: unreadable');
        assert.match(await policyMessage(w), /^Could not read or set CNCjs's Tool Change Policy \(boom\): Resume program stays locked\./);
        assert.deepEqual(tool.posts, []);
        await fire('workflow:state', 'paused');
        await fire('sender:status', { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, sent: 120, total: 900, received: 120 });
        await page.passSetter();
        await start('Measure tool');
        await feeder.through(feeder.total() - 1);
        await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
        await reply(IDLE_REPORT);
        assert.equal(await button('Resume program').isDisabled(), true);
        assert.match(await w.locator('#tc-m6-note').innerText(), /Tool Change Policy could not be read, not Ignore M6 commands/);

        // CNCjs answers again, already on Ignore M6; the port is closed and opened again
        tool.broken = false;
        tool.policy = 0;
        await fire('serialport:close', { port: 'COM7' });
        assert.equal(await policyText(w), 'M6 policy: not read yet');
        assert.equal(await w.locator('#policy-message').isVisible(), false);
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        assert.equal(await until(async () => (await policyText(w)) === 'M6 policy: Ignore M6'), true);
        assert.equal(await w.locator('#policy-message').isVisible(), false);
        assert.deepEqual(tool.posts, []);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, Zero replaces Initiated probing cycle with a success message on completion and re-reads $# after an abort', async () => {
    const page = await toolChangeSetup({ offsets: OFFSETS });
    const { ctx, w, fire, errors, feeder, start, reply, button } = page;
    try {
        // Switch to Zero mode and run X Touch to completion
        await button('Zero').click();
        await button('X').click();
        await button('Probe').click();
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        await fire('controller:state', 'Grbl', grblState());
        await start('Start probe');
        assert.equal(await w.locator('#message').innerText(), 'Initiated probing cycle');
        assert.match(await w.locator('#message').getAttribute('class'), /\balert-info\b/);
        await feeder.through(feeder.total());
        await reply(IDLE_REPORT);
        assert.equal(await w.locator('#message').innerText(), 'Probing finished: work zero updated.');
        assert.match(await w.locator('#message').getAttribute('class'), /\balert-success\b/);

        // Consume the post-Zero $# auto-read so ui.autoRead returns to 'done' before testing abort recovery
        await button('Tool change').click();
        await feeder.take();
        assert.deepEqual(feeder.lines(), ['$#']);
        await feeder.step({ replies: OFFSETS });
        await reply(IDLE_REPORT);

        // Start a second Zero routine, switch to Tool change while it runs, and abort with ALARM:5 while activeState is still stale Idle
        await button('Zero').click();
        await button('Probe').click();
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        await fire('controller:state', 'Grbl', grblState());
        await start('Start probe');
        await button('Tool change').click();
        const beforeAbort = (await sentBlocks(page)).length;
        await feeder.step();
        await reply('ALARM:5');
        // Must NOT fire $# synchronously into the alarmed controller or overwrite the Zero abort warning
        assert.equal((await sentBlocks(page)).length, beforeAbort, 'must not auto-read $# on stale Idle during abort');
        assert.match(await w.locator('#message').innerText(), /Zero probe did not finish/);
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' }));
        assert.equal((await sentBlocks(page)).length, beforeAbort);
        // Once unlocked and confirmed Idle via controller:state, $# auto-reads
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Idle' }));
        const afterIdle = (await sentBlocks(page)).slice(beforeAbort);
        assert.equal(afterIdle.some((lines) => lines.includes('$#')), true, 'aborted Zero routine must auto-read $# once Idle is confirmed');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});
