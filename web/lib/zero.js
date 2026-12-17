// Zero mode: the 3D probe's XY, X and Y routines. The moves are gSender's
// (Probing.ts at e73082a: retract, move beside the stock, fast search, back
// off, slow touch, and the moves around the corner between X and Y), but work
// X and Y are set from the trigger the controller latched (#5061, #5062, in
// machine coordinates) instead of `G10 L20` where the probe stopped, which is
// past the trigger by its overtravel (0.106 mm after an F100 search on the
// user's FluidNC 4.1.1). Z, G59.3 and the TLO are never touched.
//
// Everything runs in machine mm in the active work coordinate system (G54-G59),
// as in Tool change: a block saves the controller's unit mode (#<_metric>), sets
// G21 G94, moves in G91, sets the active WCS (G10 L2 P0) in G90, clears the
// G38.2 motion mode with G90 G0, and restores G20 or G21. The [#…] expressions
// are the controller's (FluidNC 4.x); CNCjs passes them through unchanged.

// Lengths in mm, feeds in mm/min. effectiveTipDiameter is what the ball acts as
// once the stylus bends to trigger: 2.903 for the user's WP-500 (a φ3.007
// ball), measured on a 24.130 mm gauge block.
export const ZERO_DEFAULTS = {
    connectivityTest: true,
    probeFeedrate: 30,
    probeFastFeedrate: 150,
    retractionDistance: 2,
    direction: 0,
    effectiveTipDiameter: 2.903,
    xyRetract3D: 10,
};

export const ZERO_COMMANDS = [
    { id: 'XY Touch', axes: ['X', 'Y'] },
    { id: 'X Touch', axes: ['X'] },
    { id: 'Y Touch', axes: ['Y'] },
];

export const ZERO_LABELS = {
    effectiveTipDiameter: 'Effective tip diameter',
    xyRetract3D: 'XY retract',
    probeFastFeedrate: 'Fast find',
    probeFeedrate: 'Slow find',
    retractionDistance: 'Retraction',
};

// gSender's search length and the extra room it gives Y around the corner
const SEARCH = 30;
const CORNER_ROOM = 6;

// corner (bottom left, top left, top right, bottom right) -> the X and Y
// directions that probe toward the stock
const CORNERS = [[1, 1], [1, -1], [-1, -1], [-1, 1]];
export const probeDirections = (corner) => CORNERS[corner] ?? CORNERS[0];

const LATCHED = { X: '#5061', Y: '#5062' };

// at most 3 decimals, no exponent and no -0; the tip radius keeps 4 (2.903 / 2 = 1.4515)
const n = (value, decimals = 3) => String(Number(value.toFixed(decimals)));
const MAX_VALUE = 100000;

// -> { [key]: message } for every setting that cannot be sent; {} when all are
// usable. Checked as sent: a feed or length that rounds to 0 is no use, and
// the tip diameter is sent as a radius with 4 decimals.
export const zeroProblems = (probe) => {
    const problems = {};
    for (const key of Object.keys(ZERO_LABELS)) {
        const value = probe[key];
        if (!Number.isFinite(value)) problems[key] = 'Enter a number.';
        // no machine is this large; also keeps toFixed() from writing an exponent
        else if (Math.abs(value) >= MAX_VALUE) problems[key] = `Must be less than ${MAX_VALUE}.`;
        else if (key === 'effectiveTipDiameter') {
            if (Number((value / 2).toFixed(4)) <= 0) problems[key] = 'Must be more than 0.0001: it is sent as a radius with 4 decimals.';
        } else if (Number(value.toFixed(3)) <= 0) problems[key] = 'Must be more than 0 as sent, with 3 decimals.';
    }
    return problems;
};

// Search, back off, slow touch, then work zero = latched trigger ± tip radius:
// probing toward +X the edge is a radius further on, toward -X a radius back.
const axisProbe = (axis, dir, probe) => {
    const back = n(-dir * probe.retractionDistance);
    const radius = n(probe.effectiveTipDiameter / 2, 4);
    return [
        `G91 G38.2 ${axis}${n(dir * SEARCH)} F${n(probe.probeFastFeedrate)}`,
        `G91 G0 ${axis}${back}`,
        `G91 G38.2 ${axis}${n(dir * (probe.retractionDistance + 1))} F${n(probe.probeFeedrate)}`,
        'G90',
        `G10 L2 P0 ${axis}[${LATCHED[axis]} ${dir > 0 ? '+' : '-'} ${radius}]`,
        `G91 G0 ${axis}${back}`,
    ];
};

// The lines the Probe button sends for `command` (a ZERO_COMMANDS entry) from
// probe.direction's corner. restoreUnits: 'none' | 'G20' (when an earlier
// aborted block left a G20 machine in G21, restore G20 unconditionally instead
// of re-saving the stuck G21). -> { lines } or { reason }.
export const zeroBlock = (probe, { axes }, { restoreUnits = 'none' } = {}) => {
    const problems = Object.entries(zeroProblems(probe));
    if (problems.length) {
        const [key, message] = problems[0];
        return { reason: `Zero setting ${ZERO_LABELS[key]}: ${message}` };
    }
    const [dx, dy] = probeDirections(Number(probe.direction));
    const firstDir = axes[0] === 'X' ? dx : dy;
    const lines = restoreUnits === 'G20' ? ['G21 G94'] : ['#<_probe_metric>=#<_metric>', 'G21 G94'];
    // interlock: ALARM 5 if active WCS is outside G54-G59 (e.g. G59.3, where the setter reference lives)
    lines.push(
        'o100 if [[#5220 LT 1] OR [#5220 GT 6]]',
        `G91 G38.2 ${axes[0]}${n(-firstDir * 0.1)} F10`,
        'o100 endif',
    );
    if (axes.length === 1) {
        lines.push(...axisProbe(axes[0], firstDir, probe));
    } else {
        // X from beside the corner, then around it for Y
        const adjust = probe.xyRetract3D + probe.retractionDistance + probe.effectiveTipDiameter / 2;
        lines.push(
            `G91 G0 X${n(-dx * probe.retractionDistance)}`,
            `G91 G0 Y${n(dy * adjust)}`,
            ...axisProbe('X', dx, probe),
            `G91 G0 Y${n(-dy * (adjust + CORNER_ROOM))}`,
            `G91 G0 X${n(dx * adjust)}`,
            ...axisProbe('Y', dy, probe),
        );
    }
    lines.push('G90 G0', restoreUnits === 'G20' ? 'G20' : 'G[20 + #<_probe_metric>]');
    return { lines };
};
