// The Reference panel's drawing: what it claims about the setter, the stock and the next tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LABEL_GAP, RAIL_BOTTOM, RAIL_TOP, offsetMap } from '../web/lib/offset-map.js';
import { DEFAULT_TOOL_CHANGE, emptyReference, referenceState } from '../web/lib/setter-reference.js';

const mapOf = ({ z = -182.75, copy = z, r = -25, stored = 1, active = 'G54', wcs = { G54: [0, 0, z] }, g593 = [copy, stored, r], ...rest } = {}) => {
    const reference = { ...emptyReference(), wcs, g593 };
    return offsetMap({ reference, wcs: active ?? 'G54', state: referenceState(reference, active), result: null, toolChange: DEFAULT_TOOL_CHANGE, zTravel: 356, ...rest });
};
const ids = (map) => map.marks.map((m) => m.id);

test('the setter is drawn on the side of the stock top that R says, level at 0', () => {
    const below = mapOf({ r: -25 });
    assert.ok(below.setterTop > below.stockTop);
    const above = mapOf({ r: 25 });
    assert.ok(above.setterTop < above.stockTop);
    const level = mapOf({ r: 0 });
    assert.equal(level.setterTop, level.stockTop);
    assert.equal(below.trigger, -207.75);
});

test('the setter trigger is only claimed with the reference OK', () => {
    const cases = { stale: { copy: -195 }, wrongWcs: { stored: 2 }, missing: { stored: 0 }, unknown: { active: null }, unread: { g593: null } };
    for (const [name, options] of Object.entries(cases)) {
        const map = mapOf(options);
        assert.equal(map.trigger, null, name);
        assert.equal(map.fit, null, name);
        assert.equal(ids(map).includes('trigger'), false, name);
        assert.notEqual(map.caption, '', name);
    }
    assert.equal(mapOf({ active: null }).stockTop, null);
});

test('a stale reference shows how far and which way work Z0 moved', () => {
    const up = mapOf({ copy: -195 });
    assert.equal(up.drift.mm, 12.25);
    assert.ok(up.drift.y > up.stockTop);
    const down = mapOf({ copy: -180 });
    assert.equal(down.drift.mm, -2.75);
    assert.ok(down.drift.y < down.stockTop);
});

test('the length change is shown only for the work Z0 that Measure wrote', () => {
    const result = { wcs: 'G54', before: -195, after: -182.75 };
    const longer = mapOf({ result });
    assert.equal(longer.delta.change, 'longer');
    assert.ok(longer.delta.y < longer.setterTop);
    const shorter = mapOf({ result: { ...result, before: -170 } });
    assert.equal(shorter.delta.change, 'shorter');
    assert.ok(shorter.delta.y > shorter.setterTop);
    assert.equal(mapOf({ result: { ...result, before: -182.75 } }).delta, null);
    assert.equal(mapOf({ result: { ...result, before: null } }).delta, null);
    assert.equal(mapOf({ result: { ...result, wcs: 'G55' } }).delta, null);
    assert.equal(mapOf({ result: { ...result, after: -183 } }).delta, null);
});

test('the room for the next tool is what the setter search covers, rounded down', () => {
    assert.deepEqual(mapOf().fit, { status: 'ok', longer: 122.7, shorter: 142.2 });
    assert.deepEqual(mapOf({ z: -186.2, r: -25 }).fit, { status: 'ok', longer: 126.2, shorter: 138.8 });
    // settings count as sent, to 3 decimals
    const sent = { ...DEFAULT_TOOL_CHANGE, swapZ: -85.0004, setterSearch: 265.0004 };
    assert.equal(mapOf({ z: -349.901, r: 0, toolChange: sent }).fit.shorter, 0);
    assert.deepEqual(mapOf({ z: -50 }).fit, { status: 'outside' });
    assert.equal(mapOf({ toolChange: null }).fit, null);
});

test('rail marks are to scale, keep off-rail positions out, and their labels never crowd', () => {
    const map = mapOf();
    const y = Object.fromEntries(map.marks.map((m) => [m.id, m.y]));
    assert.equal(y.top, RAIL_TOP);
    assert.ok(Math.abs((y.trigger - y.workZ) / (RAIL_BOTTOM - RAIL_TOP) - 25 / 356) < 1e-9);
    assert.equal(ids(mapOf({ z: -400 })).includes('workZ'), false);
    // a search that ends exactly at the bottom of the travel
    const exact = { ...DEFAULT_TOOL_CHANGE, swapZ: -85.1, setterSearch: 271.1 };
    assert.ok(ids(mapOf({ toolChange: exact, zTravel: 356.2 })).includes('end'));
    for (const options of [{}, { r: 0 }, { r: 0.2 }, { z: 0, r: 0 }, { z: -350, r: 0 }, { z: -355, r: -1 }, { z: -84, r: -1 }, { z: -350, copy: -349 }]) {
        const labels = mapOf(options).marks.map((m) => m.labelY);
        labels.forEach((label, i) => {
            assert.ok(label >= RAIL_TOP - 1e-9 && label <= RAIL_BOTTOM + 1e-9, JSON.stringify(options));
            if (i > 0) assert.ok(label - labels[i - 1] >= LABEL_GAP - 1e-9, JSON.stringify(options));
        });
    }
});
