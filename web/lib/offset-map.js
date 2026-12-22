// The Reference panel's drawing: a machine Z rail to scale beside a side view of
// setter and stock that is not. Works out what to draw; the page draws it.
//
// Offsets are spindle positions with the current tool in: work Z0 is the machine Z
// where its tip is on the stock top, work Z0 + R the one where it triggers the
// setter. How far the tool sticks out is not known, only how it differs from the
// previous one.
import { REFERENCE_MISSING, REFERENCE_OK, REFERENCE_STALE, REFERENCE_UNKNOWN, REFERENCE_WRONG_WCS, referenceWcs } from './setter-reference.js';

// SVG units, about 1 px in a CNCjs sidebar
export const RAIL_TOP = 26;
export const RAIL_BOTTOM = 160;
export const LABEL_GAP = 13;
export const MARK_IDS = Object.freeze(['top', 'swap', 'trigger', 'workZ', 'stored', 'end']);

const HIGH = 92;
const LEVEL = 110;
const LOW = 128;
// how far the previous tool's tip, or the stored work Z0, is drawn from the present one
const DELTA_GAP = 16;

const at3 = (value) => Number(value.toFixed(3));
// never promises more room than there is
const roomDown = (value) => Math.floor(at3(at3(value) * 10)) / 10;

// Labels keep LABEL_GAP between them: pushed down in rail order, then back up from the end.
const spreadLabels = (marks) => {
    const spread = marks.map((mark) => ({ ...mark, labelY: mark.y })).sort((a, b) => a.y - b.y);
    spread.forEach((mark, i) => {
        if (i > 0) mark.labelY = Math.max(mark.labelY, spread[i - 1].labelY + LABEL_GAP);
    });
    let limit = RAIL_BOTTOM;
    for (let i = spread.length - 1; i >= 0; i -= 1) {
        spread[i].labelY = Math.min(spread[i].labelY, limit);
        limit = spread[i].labelY - LABEL_GAP;
    }
    return spread;
};

const captionOf = (state, storedWcs) => {
    if (state === REFERENCE_STALE) return 'Reference is stale';
    if (state === REFERENCE_WRONG_WCS) return storedWcs ? `Reference is for ${storedWcs}` : 'No reference for this WCS';
    if (state === REFERENCE_MISSING) return 'No reference stored';
    if (state === REFERENCE_UNKNOWN) return 'Offsets not read yet';
    return '';
};

// wcs: the WCS on display; state: referenceState(); result: the last Measure's
// { wcs, before, after } or null; toolChange: the settings, null while they are wrong.
// -> trigger: machine Z | null, only with the reference OK (R says nothing about any other work Z0)
//    marks: [{ id, label, y, labelY }] on the rail
//    setterTop, stockTop: levels of the side view; stockTop is null when work Z0 is not known
//    delta: { change: 'longer' | 'shorter', y } | null, y the previous tool's tip
//    drift: { mm, y } | null, y the stored work Z0
//    fit: { status: 'ok', longer, shorter }, mm the next tool may differ from the measured one |
//         { status: 'outside' }, the trigger is outside the setter search | null, not known
export const offsetMap = ({ reference, wcs, state, result, toolChange, zTravel }) => {
    const ok = state === REFERENCE_OK;
    const workZ = state === REFERENCE_UNKNOWN ? null : reference.wcs[wcs]?.[2] ?? null;
    const r = ok ? at3(reference.g593[2]) : null;
    const trigger = ok ? at3(workZ + reference.g593[2]) : null;
    const stored = state === REFERENCE_STALE ? reference.g593[0] : null;
    // as sent, 3 decimals: binary floats would put an exact boundary off the rail
    const swapZ = toolChange && at3(toolChange.swapZ);
    const searchEnd = toolChange && at3(swapZ - at3(toolChange.setterSearch));

    const marks = [
        { id: 'top', label: '0', z: 0 },
        { id: 'swap', label: 'Swap Z', z: swapZ },
        { id: 'trigger', label: 'Setter', z: trigger },
        { id: 'workZ', label: 'Work Z0', z: workZ },
        { id: 'stored', label: 'Stored Z0', z: stored },
        { id: 'end', label: 'End', z: searchEnd },
    ]
        // a position off the rail gets no mark rather than a wrong one
        .filter(({ z }) => z !== null && z <= 0 && at3(z) >= -at3(zTravel))
        .map(({ id, label, z }) => ({ id, label, y: RAIL_TOP + (-z / zTravel) * (RAIL_BOTTOM - RAIL_TOP) }));

    const side = Math.sign(r ?? 0);
    const setterTop = LEVEL - side * (LEVEL - HIGH);
    const stockTop = workZ === null ? null : LEVEL + side * (LOW - LEVEL);

    return {
        trigger,
        marks: spreadLabels(marks),
        setterTop,
        stockTop,
        delta: deltaOf({ ok, wcs, workZ, result, setterTop }),
        drift: stored === null ? null : driftOf(at3(at3(workZ) - at3(stored)), stockTop),
        fit: ok && toolChange ? fitOf(roomDown(swapZ - trigger), roomDown(trigger - searchEnd)) : null,
        caption: captionOf(state, referenceWcs(reference)),
    };
};

// Only while the work Z0 on display is the one Measure wrote.
const deltaOf = ({ ok, wcs, workZ, result, setterTop }) => {
    if (!ok || !result || result.wcs !== wcs) return null;
    if (!Number.isFinite(result.before) || !Number.isFinite(result.after)) return null;
    if (at3(result.after) !== at3(workZ)) return null;
    const mm = at3(result.after - result.before);
    if (mm === 0) return null;
    // both in the same spindle position: a shorter previous tool ends above the setter
    if (mm > 0) return { change: 'longer', y: setterTop - DELTA_GAP };
    return { change: 'shorter', y: setterTop + DELTA_GAP };
};

const driftOf = (mm, stockTop) => ({ mm, y: stockTop + Math.sign(mm) * DELTA_GAP });

// The setter search runs from the swap Z to its end.
const fitOf = (longer, shorter) => (longer < 0 || shorter < 0 ? { status: 'outside' } : { status: 'ok', longer, shorter });
