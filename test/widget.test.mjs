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

const serveWidget = async (ctx, controllers) => {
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
    await page.locator('#gcode').filter({ hasText: 'G38.2' }).waitFor();
    return { ctx, page, errors };
}

const OPEN_PORT = () => [{ port: 'COM7', baudrate: 115200, rtscts: false, controller: { type: 'Grbl' }, workflow: { state: 'idle' } }];
const grblState = ({ activeState = 'Idle', pinState = '', units = 'G21' } = {}) => ({
    status: { activeState, mpos: { x: '-100.000', y: '-50.000', z: '-10.000' }, wpos: { x: '0.000', y: '0.000', z: '5.000' }, ...(pinState ? { pinState } : {}) },
    parserstate: { modal: { motion: 'G0', wcs: 'G54', plane: 'G17', units, distance: 'G90', feedrate: 'G94', program: 'M0', spindle: 'M5', coolant: 'M9' }, tool: '0', feedrate: '1000', spindle: '0' },
});

// settings: what controller:settings reports (null: not reported yet); saved: the
// widget's stored settings.
async function embedded({ settings = { settings: { $10: '1' } }, widget, saved } = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 1500 } });
    await serveWidget(ctx, OPEN_PORT);
    if (saved) await ctx.addInitScript((value) => localStorage.setItem('cncjs-probe:settings', value), JSON.stringify(saved));
    const host = await ctx.newPage();
    const errors = [];
    host.on('pageerror', (e) => errors.push(e.message));
    await host.goto(`http://cncjs.test/${widget ? `?widget=${encodeURIComponent(widget)}` : ''}`);
    const w = host.frameLocator('iframe[name="w"]');
    const frame = () => host.frame({ name: 'w' });
    const fire = (name, ...args) => frame().evaluate(([n, a]) => window.__socket.fire(n, ...a), [name, args]);
    const emitted = () => frame().evaluate(() => window.__emitted);
    if (!widget) {
        await w.locator('#status').filter({ hasText: 'COM7' }).waitFor();
        await host.waitForFunction(() => window.frames[0]?.__emitted?.some((e) => e[0] === 'open'));
        await fire('serialport:open', { port: 'COM7', baudrate: 115200, controllerType: 'Grbl', inuse: true });
        if (settings) await fire('controller:settings', 'Grbl', settings);
        await fire('controller:state', 'Grbl', grblState());
        await fire('workflow:state', 'idle');
    }
    return { ctx, host, w, fire, emitted, errors };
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

// The tool length grid's select matches its inputs, not .form-control's 34 / 30 px.
const assertFieldHeights = async (frame) => {
    await frame.getByRole('button', { name: 'Tool length', exact: true }).click();
    const height = (selector) => frame.locator(selector).evaluate((el) => el.getBoundingClientRect().height);
    assert.equal(await height('#tl-safe'), 26);
    assert.equal(await height('#tl-zrange'), 26);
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

test('standalone, the page loads with a preview and Run disabled', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        assert.deepEqual(errors, []);
        assert.match(await page.locator('#status').innerText(), /Preview only/);
        assert.equal(await page.getByRole('button', { name: 'Probe', exact: true }).isDisabled(), true);
        assert.equal(await page.getByTestId('touch-status').getAttribute('data-touch'), 'none');
        assert.equal(await page.getByLabel('Touch plate').inputValue(), 'Standard Block');
        assert.equal(await page.getByLabel('Connection test').isChecked(), true);
        const code = await page.locator('#gcode').innerText();
        assert.match(code, /^; Initial Probe setup/);
        assert.match(code, /\nG90$/);
    } finally {
        await ctx.close();
    }
});

test('switching plate types shows that plate\'s routines and settings', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByText('Settings', { exact: true }).click();
        const routines = () => page.locator('#commands button').allInnerTexts();
        const fields = () => page.locator('#fields label').allInnerTexts();
        const expected = {
            'Standard Block': { routines: ['Z', 'XYZ', 'XY', 'X', 'Y'], has: ['Block thickness (mm)', 'XY thickness (mm)', 'Final Z retract (mm)'], lacks: ['Puck thickness (mm)', 'Tip diameter (mm)'] },
            'Z Probe': { routines: ['Z'], has: ['Puck thickness (mm)', 'Z probe distance (mm)'], lacks: ['Block thickness (mm)', 'XY thickness (mm)'] },
            '3D Probe': { routines: ['Z', 'XYZ', 'XY', 'X', 'Y'], has: ['Tip diameter (mm)', 'Z offset (mm)', 'XY retract (mm)'], lacks: ['Block thickness (mm)'] },
            AutoZero: { routines: ['Z', 'XYZ', 'XY', 'X', 'Y'], has: ['AutoZero thickness (mm)', 'Final Z retract (mm)'], lacks: ['Fast find (mm/min)', 'Z probe distance (mm)'] },
            BitZero: { routines: ['Z', 'XYZ', 'XY', 'X', 'Y'], has: ['BitZero thickness (XYZ) (mm)', 'BitZero thickness (Z-only) (mm)'], lacks: ['Probe Movement Speed (mm/min)', 'Retraction (mm)'] },
        };
        for (const [plate, want] of Object.entries(expected)) {
            await page.getByLabel('Touch plate').selectOption(plate);
            assert.deepEqual(await routines(), want.routines, plate);
            const shown = await fields();
            for (const label of want.has) assert.ok(shown.includes(label), `${plate} should show ${label}: ${shown}`);
            for (const label of want.lacks) assert.ok(!shown.includes(label), `${plate} should not show ${label}`);
        }
        // the corner is not asked for the Z Probe puck
        await page.getByLabel('Touch plate').selectOption('Z Probe');
        assert.equal(await page.locator('#corner-row').isHidden(), true);
        // AutoZero offers Auto and Tip besides tool diameters on routines that use one
        await page.getByLabel('Touch plate').selectOption('AutoZero');
        await page.getByRole('button', { name: 'XYZ', exact: true }).click();
        const options = await page.getByLabel('Tool diameter', { exact: true }).locator('option').allInnerTexts();
        assert.deepEqual(options.slice(0, 2), ['Auto', 'Tip']);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('the preview follows routine, corner, diameter, settings and units', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        const code = () => page.locator('#gcode').innerText();
        await page.getByRole('button', { name: 'XYZ', exact: true }).click();
        assert.match(await code(), /G10 L20 P0 X0Y0Z0/);
        assert.match(await code(), /%X_RETRACT_DIRECTION=-1/);
        await page.getByRole('button', { name: 'TR', exact: true }).click();
        assert.match(await code(), /%X_RETRACT_DIRECTION=1/);
        await page.getByLabel('Tool diameter', { exact: true }).selectOption('3.175');
        assert.match(await code(), /%X_THICKNESS=11.588/);
        await page.getByText('Settings', { exact: true }).click();
        await page.getByLabel('Block thickness').fill('20');
        assert.match(await code(), /%Z_THICKNESS=20/);
        await page.getByRole('button', { name: 'inch', exact: true }).click();
        assert.match(await code(), /^G21\n/);
        assert.match(await code(), /G91 G20/);
        assert.match(await code(), /%Z_THICKNESS=0.787/);
        assert.equal(await page.getByLabel('Block thickness').inputValue(), '0.787');
        // settings persist across a reload
        await page.reload();
        await page.locator('#gcode').filter({ hasText: 'G38.2' }).waitFor();
        assert.match(await code(), /%Z_THICKNESS=0.787/);
        assert.equal(await page.getByRole('button', { name: 'XYZ', exact: true }).getAttribute('aria-pressed'), 'true');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('tool length mode previews gSender\'s wizard steps', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByRole('button', { name: 'Tool length', exact: true }).click();
        // the default sensor location is a placeholder
        assert.match(await page.locator('#code-note').innerText(), /Set the sensor location first\. Jog the tool tip/);
        assert.match(await page.locator('#tl-note').innerText(), /Set the sensor location first/);
        await page.getByLabel('Sensor Z').fill('-30');
        assert.match(await page.locator('#code-note').innerText(), /Z max travel/);
        await page.getByText('Settings', { exact: true }).click();
        await page.getByLabel('Z max travel ($132)').fill('120');
        const code = await page.locator('#gcode').innerText();
        assert.match(code, /%global\.toolchange\.PROBE_DISTANCE=88\.000/);
        assert.match(code, /%global\.toolchange\.TOOL_OFFSET=posz/);
        assert.match(code, /%toolchange_complete/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded with FluidNC 4.x settings, tool length uses $132 and a visible Safe Z kept off the switch', async () => {
    // as reported by the user's FluidNC 4.1.1
    const { ctx, w, errors } = await embedded({ settings: { settings: { $10: '1', $13: '0', $22: '1', $130: '531', $131: '180', $132: '356' } } });
    try {
        await w.getByRole('button', { name: 'Tool length', exact: true }).click();
        await w.getByText('Settings', { exact: true }).click();
        assert.equal(await w.getByLabel('Z max travel ($132)').count(), 0);
        const safeZ = w.getByLabel('Safe Z');
        assert.equal(await safeZ.inputValue(), '-10');
        await w.getByLabel('Sensor Z').fill('-30');
        const code = () => w.locator('#gcode').innerText();
        assert.match(await code(), /%global\.toolchange\.PROBE_DISTANCE=324\.000/);
        assert.match(await code(), /%global\.toolchange\.Z_SAFE_HEIGHT=-10\n/);
        const start = w.getByRole('button', { name: 'Start', exact: true });
        assert.equal(await start.isDisabled(), false);
        // gSender's inch-mode value, run as mm, would sit inside the homing pull-off
        await safeZ.fill('-0.5');
        assert.match(await w.locator('#code-note').innerText(), /pull-off \(1 mm\)/);
        assert.equal(await start.isDisabled(), true);
        // at or below the sensor approach height the tool would cross into the sensor
        await safeZ.fill('-29');
        assert.match(await w.locator('#code-note').innerText(), /2 mm above the sensor Z \(-30\)/);
        assert.equal(await start.isDisabled(), true);
        await safeZ.fill('-20');
        assert.match(await code(), /%global\.toolchange\.Z_SAFE_HEIGHT=-20\n/);
        assert.equal(await start.isDisabled(), false);
        // with the switch checks skipped, the warning sits next to the wizard buttons
        await w.getByLabel('Machine Z range').selectOption('other');
        assert.match(await w.locator('#tl-note').innerText(), /set to Other: Safe Z is only checked against the sensor/);
        assert.equal(await start.isDisabled(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a toolsetter touch passes the connection test and Start sends the preview', async () => {
    const { ctx, w, fire, emitted, errors } = await embedded();
    try {
        const sent = await emitted();
        const open = sent.find((e) => e[0] === 'open');
        assert.deepEqual(open.slice(1, 3), ['COM7', { controllerType: 'Grbl', baudrate: 115200, rtscts: false }]);
        assert.equal(sent.some((e) => e[0] === 'close'), false);
        await w.getByLabel('Touch plate').selectOption('Z Probe');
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
        const preview = (await w.locator('#gcode').innerText()).split('\n');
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
    const { ctx, w, fire, errors } = await embedded();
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

test('embedded in CNCjs, status reports leave the dropdowns alone', async () => {
    const { ctx, w, fire, errors } = await embedded();
    try {
        await w.getByRole('button', { name: 'XYZ', exact: true }).click();
        const marked = () => w.locator('#diameter option, #plate option').evaluateAll((els) => els.map((el) => el.dataset.mark));
        await w.locator('#diameter option, #plate option').evaluateAll((els) => els.forEach((el, i) => { el.dataset.mark = String(i); }));
        const before = await marked();
        for (const pinState of ['P', '', 'T']) await fire('controller:state', 'Grbl', grblState({ pinState }));
        assert.deepEqual(await marked(), before);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, routines follow the machine\'s G20', async () => {
    const { ctx, w, fire, errors } = await embedded();
    try {
        await fire('controller:state', 'Grbl', grblState({ units: 'G20' }));
        const code = await w.locator('#gcode').innerText();
        assert.match(code, /^G21\n/);
        assert.match(code, /G91 G20/);
        assert.match(code, /\nG90\nG20$/);
        assert.equal(await w.locator('#units-row').isHidden(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, the tool length steps send gSender\'s wizard with its context', async () => {
    const { ctx, w, fire, emitted, errors } = await embedded({ settings: { settings: { $132: '120' } } });
    try {
        await w.getByRole('button', { name: 'Tool length', exact: true }).click();
        await w.getByLabel('Sensor X').fill('-12.5');
        await w.getByLabel('Sensor Y').fill('-400');
        await w.getByLabel('Sensor Z').fill('-30');
        assert.equal(await w.getByRole('button', { name: 'Probe tool length' }).isDisabled(), true);
        await w.getByRole('button', { name: 'Start', exact: true }).click();
        // the connection test waits for the toolsetter
        assert.equal(await w.getByRole('button', { name: 'Probe tool length' }).isDisabled(), true);
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        await w.getByRole('button', { name: 'Probe tool length' }).click();
        await w.getByRole('button', { name: 'Resume' }).click();
        const commands = (await emitted()).filter((e) => e[0] === 'command');
        assert.equal(commands.length, 3);
        assert.ok(commands[0][3].includes('%global.toolchange.PROBE_DISTANCE=88.000'));
        assert.ok(commands[0][3].includes('%global.toolchange.PROBE_POS_X=-12.5'));
        assert.ok(commands[1][3].includes('%global.toolchange.TOOL_OFFSET=posz'));
        assert.ok(commands[2][3].includes('%toolchange_complete'));
        for (const c of commands) assert.deepEqual(c[4], { programFeedrate: 'F1000', spindleRate: '0' });
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, nothing can start while CNCjs is still feeding a routine', async () => {
    const { ctx, w, fire, errors } = await embedded({ settings: { settings: { $132: '120' } } });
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

test('embedded in CNCjs, tool length Start runs once per wizard and Cancel starts over', async () => {
    const { ctx, w, emitted, errors } = await embedded({ settings: { settings: { $132: '120' } } });
    try {
        await w.getByRole('button', { name: 'Tool length', exact: true }).click();
        await w.getByLabel('Sensor Z').fill('-30');
        const start = w.getByRole('button', { name: 'Start', exact: true });
        const cancel = w.locator('#tl-cancel');
        assert.equal(await cancel.isDisabled(), true);
        await start.click();
        assert.equal(await start.isDisabled(), true);
        await cancel.click();
        assert.equal(await start.isDisabled(), false);
        assert.equal((await emitted()).filter((e) => e[0] === 'command').length, 1);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, status reports keep a selection in the G-code preview', async () => {
    const { ctx, w, fire, errors } = await embedded();
    try {
        const pre = w.locator('#gcode');
        await pre.evaluate((el) => window.getSelection().selectAllChildren(el));
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P' }));
        assert.ok((await pre.evaluate(() => window.getSelection().toString())).includes('G38.2'));
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('removing the last tool on AutoZero falls back to Auto', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByLabel('Touch plate').selectOption('AutoZero');
        await page.getByRole('button', { name: 'XYZ', exact: true }).click();
        const diameter = page.getByLabel('Tool diameter', { exact: true });
        await diameter.selectOption('6.35');
        for (let i = 0; i < 5; i++) await page.getByRole('button', { name: 'Remove' }).click();
        assert.deepEqual(await diameter.locator('option').allInnerTexts(), ['Auto', 'Tip']);
        assert.equal(await diameter.inputValue(), 'Auto');
        assert.match(await page.locator('#gcode').innerText(), /AZ Probe XYZ Auto/);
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
        await page.locator('#gcode').filter({ hasText: 'G38.2' }).waitFor();
        await page.getByRole('button', { name: 'XYZ', exact: true }).click();
        assert.match(await page.locator('#gcode').innerText(), /G10 L20 P0 X0Y0Z0/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('an invalid entry\'s tooltip goes once the field shows a valid value again', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByText('Settings', { exact: true }).click();
        const field = page.getByLabel('Block thickness');
        const help = await field.getAttribute('title');
        await field.fill('-3');
        assert.equal(await field.getAttribute('aria-invalid'), 'true');
        await field.blur();
        assert.equal(await field.inputValue(), '15');
        assert.equal(await field.getAttribute('title'), help);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('framed by CNCjs from another origin, the widget explains it cannot probe', async () => {
    const { ctx, w, errors } = await embedded({ widget: 'http://widget.test' });
    try {
        await w.locator('#status').filter({ hasText: 'served by CNCjs itself' }).waitFor();
        assert.equal(await w.getByRole('button', { name: 'Probe', exact: true }).isDisabled(), true);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('tool length mode hides the touch plate and Zero-only controls, and Zero brings them back', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByText('Settings', { exact: true }).click();
        const fields = () => page.locator('#fields label').allInnerTexts();
        const zeroOnly = () => Promise.all([
            page.getByLabel('Touch plate'),
            page.getByRole('group', { name: 'Probing routine' }),
            page.getByRole('group', { name: 'Corner' }),
            page.locator('#probe-image'),
            page.getByRole('button', { name: 'Probe', exact: true }),
        ].map((el) => el.isVisible()));
        const zeroFields = await fields();
        assert.deepEqual(await zeroOnly(), [true, true, true, true, true]);
        assert.ok(zeroFields.includes('Block thickness (mm)'), zeroFields.join());

        for (const plate of ['Standard Block', 'Z Probe', '3D Probe', 'AutoZero', 'BitZero']) {
            await page.getByLabel('Touch plate').selectOption(plate);
            await page.getByRole('button', { name: 'Tool length', exact: true }).click();
            assert.deepEqual(await zeroOnly(), [false, false, false, false, false], plate);
            // only the settings the wizard reads: its feeds, retraction and the $132 stand-in
            assert.deepEqual(await fields(), ['Fast find (mm/min)', 'Slow find (mm/min)', 'Retraction (mm)', 'Z max travel ($132) (mm)'], plate);
            assert.equal(await page.getByRole('button', { name: 'Tool length', exact: true }).getAttribute('aria-pressed'), 'true');
            assert.match(await page.locator('#tl-help').innerText(), /fixed toolsetter at the Sensor position.*use Zero and the Z routine with your touch plate selected/s);
            // the connection test still gates the wizard's probe step
            assert.equal(await page.getByLabel('Connection test').isVisible(), true);
            await page.getByRole('button', { name: 'Zero', exact: true }).click();
            assert.equal(await page.getByLabel('Touch plate').inputValue(), plate);
        }
        await page.getByLabel('Touch plate').selectOption('Standard Block');
        assert.deepEqual(await zeroOnly(), [true, true, true, true, true]);
        assert.deepEqual(await fields(), zeroFields);
        assert.equal(await page.locator('#tl-help').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

const wizardSetup = async () => {
    const page = await embedded({ settings: { settings: { $132: '120' } } });
    const { w, fire } = page;
    await w.getByRole('button', { name: 'Tool length', exact: true }).click();
    await w.getByLabel('Sensor Z').fill('-30');
    await w.getByLabel('Connection test').uncheck();
    const busy = () => fire('feeder:status', { hold: false, queue: 12, pending: true });
    const idle = () => fire('feeder:status', { hold: false, queue: 0, pending: false });
    const buttons = {
        stop: w.getByRole('button', { name: 'Stop', exact: true }),
        start: w.getByRole('button', { name: 'Start', exact: true }),
        probe: w.getByRole('button', { name: 'Probe tool length' }),
        resume: w.getByRole('button', { name: 'Resume' }),
    };
    // which wizard buttons are enabled
    const enabled = async () => Object.fromEntries(await Promise.all(['start', 'probe', 'resume'].map(async (k) => [k, !(await buttons[k].isDisabled())])));
    return { ...page, busy, idle, ...buttons, enabled };
};

test('embedded in CNCjs, Stop during Start sends the wizard back to Start', async () => {
    const { ctx, w, emitted, errors, busy, idle, stop, start, enabled } = await wizardSetup();
    try {
        assert.equal(await stop.isVisible(), false);
        await start.click();
        await busy();
        assert.equal(await stop.isVisible(), true);
        await stop.click();
        assert.ok((await emitted()).some((e) => e[0] === 'command' && e[2] === 'feeder:stop'));
        await idle();
        assert.equal(await stop.isVisible(), false);
        assert.deepEqual(await enabled(), { start: true, probe: false, resume: false });
        assert.match(await w.locator('#message').innerText(), /run the tool length wizard again from Start/);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a Probe step cut short by Stop, alarm, reset or a failed line keeps Start and asks to probe again', async () => {
    const interruptions = {
        stop: async (page) => page.stop.click(),
        alarm: async (page) => page.fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' })),
        reset: async (page) => page.fire('serialport:read', 'Grbl 4.1 [FluidNC v4.1.1 (wifi) \'$\' for help]'),
        // the last line fails: its error ack also drains CNCjs's feeder
        error: async (page) => page.fire('serialport:read', 'error:20'),
    };
    for (const [how, interrupt] of Object.entries(interruptions)) {
        const page = await wizardSetup();
        try {
            await page.start.click();
            await page.busy();
            await page.idle();
            await page.probe.click();
            await page.busy();
            await interrupt(page);
            await page.idle();
            await page.fire('controller:state', 'Grbl', grblState());
            // Start's saved position, spindle and modes stand; no length was stored
            assert.deepEqual(await page.enabled(), { start: false, probe: true, resume: false }, how);
            assert.match(await page.w.locator('#message').innerText(), /probe the tool again; Start's saved position is kept/, how);
            assert.doesNotMatch(await page.w.locator('#tl-note').innerText(), /Tool length stored/, how);
            assert.deepEqual(page.errors, [], how);
        } finally {
            await page.ctx.close();
        }
    }
});

test('embedded in CNCjs, a finished wizard survives Stop, alarms and status lines from other routines', async () => {
    const page = await wizardSetup();
    try {
        await page.start.click();
        await page.busy();
        await page.idle();
        await page.probe.click();
        await page.busy();
        await page.idle();
        // finished: Resume, or probe again
        assert.deepEqual(await page.enabled(), { start: false, probe: true, resume: true });
        // a Zero routine, stopped, then an alarm and ordinary controller lines
        await page.busy();
        await page.stop.click();
        await page.idle();
        await page.fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' }));
        await page.fire('serialport:read', 'ok');
        await page.fire('controller:state', 'Grbl', grblState());
        assert.deepEqual(await page.enabled(), { start: false, probe: true, resume: true });
        assert.match(await page.w.locator('#tl-note').innerText(), /Tool length stored/);
        assert.match(await page.w.locator('#message').innerText(), /^Probing stopped/);
        assert.deepEqual(page.errors, []);
    } finally {
        await page.ctx.close();
    }
});

test('tool change mode previews the setter blocks and checks its settings together', async () => {
    const { ctx, page, errors } = await standalone();
    try {
        await page.getByRole('button', { name: 'Tool change', exact: true }).click();
        // its tap gates replace the connection test; no touch plate
        assert.equal(await page.getByLabel('Connection test').isVisible(), false);
        assert.equal(await page.getByLabel('Touch plate').isVisible(), false);
        assert.equal(await page.getByTestId('touch-status').isVisible(), true);
        const code = () => page.locator('#gcode').innerText();
        assert.match(await code(), /; Measure tool\nM5\nG21 G94 G90 G49 G54\nG53 G0 Z-5\no100 if \[\[#5381 NE #5223\] OR \[#5382 NE 1\]\]\n/);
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
        await page.locator('#gcode').filter({ hasText: 'G53 G0 Z-3' }).waitFor();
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
const toolChangeSetup = async ({ offsets = [] } = {}) => {
    const page = await embedded();
    await page.w.getByRole('button', { name: 'Tool change', exact: true }).click();
    const feeder = cncjsFeeder(page);
    await feeder.take();
    assert.deepEqual(feeder.lines(), ['$#']);
    await feeder.step({ replies: offsets });
    await page.fire('serialport:read', IDLE_REPORT);
    return {
        ...page,
        feeder,
        button: (name) => page.w.getByRole('button', { name, exact: true }),
        reply: async (...lines) => {
            for (const line of lines) await page.fire('serialport:read', line);
        },
        // clicks a button and takes the block it sent
        start: async (name) => {
            await page.w.getByRole('button', { name, exact: true }).click();
            await feeder.take();
        },
        prompt: () => page.w.locator('#tc-prompt-text').innerText(),
        message: () => page.w.locator('#message').innerText(),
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
        await feeder.through(3);
        assert.equal(await feeder.step({ ack: false }), 'G91 G38.2 Z5 F10');
        // a bumped 3D probe also stops the creep
        await fire('controller:state', 'Grbl', grblState({ pinState: 'P', activeState: 'Run' }));
        assert.equal(await prompt(), 'That was the 3D probe, not the setter.');
        await fire('controller:state', 'Grbl', grblState());
        await reply('ok');
        await feeder.step();
        await reply('<Idle|MPos:-100.000,-50.000,-9.000|FS:0,0|Pn:>');
        assert.match(await message(), /^The 3D probe stopped Z, not the setter/);

        await start('Setter press test');
        await feeder.through(3);
        await feeder.step({ ack: false });
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T', activeState: 'Run' }));
        assert.equal(await prompt(), 'Setter triggered.');
        assert.match(await w.locator('#tc-touch').innerText(), /Toolsetter/);
        await fire('controller:state', 'Grbl', grblState());
        await reply('ok');
        await feeder.step();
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

        // the interlock stops Measure
        await start('Measure tool');
        await feeder.through(4);
        assert.equal(await feeder.step({ replies: ['ALARM:5 (Probe fail)'], ack: false }), 'G91 G38.2 Z0.1 F10');
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Alarm' }));
        assert.match(await message(), /Measure tool did not finish\. ALARM 5 right after the interlock/);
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

        // a reference that went stale since locks it again
        await reply('[G54:0.000,0.000,-160.000]');
        assert.equal(await resume.isDisabled(), true);
        await reply('[G54:0.000,0.000,-165.500]');
        await resume.click();
        const sent = (await emitted()).filter((e) => e[0] === 'command');
        assert.deepEqual(sent.at(-1), ['command', 'COM7', 'gcode:resume']);
        assert.ok(sent.some((e) => e[2] === 'gcode' && e[3].includes('o100 if [[#5381 NE #5223] OR [#5382 NE 1]]')));
        await fire('workflow:state', 'running');
        assert.equal(await w.locator('#tc-m6').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
    }
});

test('embedded in CNCjs, a routine whose last feeder:status says pending lets the next one start once acked', async () => {
    const { ctx, w, fire, errors } = await embedded();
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
    const { ctx, w, fire, errors, button } = page;
    try {
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'ok');
        assert.equal(await w.locator('#tc-g54z').innerText(), '-180.594');
        // FluidNC gives the TLO per axis, Z third
        assert.equal(await w.locator('#tc-tlo').innerText(), '0.000');
        // nothing else was sent; coming back to the mode does not read again
        await w.getByRole('button', { name: 'Zero', exact: true }).click();
        await w.getByRole('button', { name: 'Tool change', exact: true }).click();
        assert.deepEqual(await sentBlocks(page), [['$#']]);

        // a Zero routine sets work offsets: what was read no longer stands
        await w.getByRole('button', { name: 'Zero', exact: true }).click();
        await w.getByLabel('Connection test').uncheck();
        await w.getByRole('button', { name: 'Probe', exact: true }).click();
        await w.getByRole('button', { name: 'Start probe' }).click();
        // switching before CNCjs reports the routine busy queues nothing behind it
        await w.getByRole('button', { name: 'Tool change', exact: true }).click();
        assert.equal(await w.locator('#tc-reference').getAttribute('data-state'), 'unknown');
        assert.equal((await sentBlocks(page)).length, 2);
        await fire('feeder:status', { hold: false, holdReason: null, queue: 0, pending: true, changed: true });
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Run' }));
        await fire('controller:state', 'Grbl', grblState());
        assert.equal((await sentBlocks(page)).length, 2);
        // read once the routine is acked and the machine is Idle
        await fire('serialport:read', 'ok');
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
    const { fire, feeder, start, reply, button } = page;
    await fire('workflow:state', 'paused');
    await fire('sender:status', { hold: true, holdReason: { data: 'M6', msg: 'M6 T2' }, sent: 120, total: 900, received: 120 });
    await start('Measure tool');
    await feeder.through(feeder.total() - 1);
    await feeder.step({ replies: ['[G54:0.000,0.000,-165.500]', '[G59.3:-165.500,1.000,-30.644]'] });
    await reply(IDLE_REPORT);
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
        await w.getByText('Settings', { exact: true }).click();
        await w.getByLabel('Tap gate feed').fill('12');
        // an input already touched when it is sent does not count as the tap
        await fire('controller:state', 'Grbl', grblState({ pinState: 'T' }));
        await start('Z zero + setter reference (3D probe only)');
        assert.equal(await prompt(), 'Tap the stylus now. Z creeps up for about 25 s; no tap = ALARM 5.');
        // the prompt says what was sent, whatever the settings say later
        await w.getByLabel('Tap gate feed').fill('10');
        assert.match(await prompt(), /about 25 s/);
        await feeder.through(2);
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
        await start('Z zero + setter reference (3D probe only)');
        // the tap came and went between status reports: the gate line is acked unseen
        await feeder.through(3);
        await feeder.step();
        await fire('controller:state', 'Grbl', grblState({ activeState: 'Run' }));
        // the deliberate setter touch, much later in the block
        await feeder.through(13);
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
        assert.equal(await w.locator('#tc-g54z').innerText(), '-180.594');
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
