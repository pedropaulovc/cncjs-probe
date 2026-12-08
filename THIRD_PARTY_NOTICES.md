# Third-party notices

## gSender

cncjs-probe ports code and images from gSender by Sienci Labs Inc.

- Source: https://github.com/Sienci-Labs/gsender
- Commit: `e73082afb83ee2377ed2077537c45fec33efaba0`
- Copyright (C) 2021-2026 Sienci Labs Inc.
- License: GNU General Public License v3.0 (the license of this package; see
  `LICENSE`)

Each ported file starts with a header naming its upstream path. All were ported
from TypeScript/React to plain browser JavaScript.

| cncjs-probe | gSender (`src/app/src/...` unless noted) |
| --- | --- |
| `web/lib/zero.js` | the moves of the 3D probe's XY, X and Y routines in `lib/Probing.ts` (rewritten; see below) |
| `web/lib/constants.js` | `constants/index.ts` (the constants the Run gating uses) |
| `web/lib/probe-options.js` | `features/Probe/index.tsx` (Run gating) |
| `web/app.js`, `web/index.html` | the Zero mode follows `features/Probe/Probe.tsx`, `RunProbe.tsx`, `ProbeCircuitStatus.tsx`, `ProbeImage.tsx` and the Probe section of `features/Config/assets/SettingsMenu.ts` |
| `web/assets/3D-*.gif` | `features/Probe/assets/3D-X.gif`, `3D-XY.gif`, `3D-Y.gif` (unmodified) |

Changes from gSender: only the 3D probe's XY, X and Y routines are kept. They
keep gSender's moves but set work X/Y with `G10 L2 P1` from the trigger the
controller latched (`#5061`, `#5062`) instead of `G10 L20` at the stop
position, in machine mm, without the `%` variable header or the probe delay.
Touch detection also counts the toolsetter input (`Pn:T`); the widget talks to
CNCjs over its socket.io; settings live in the browser's local storage. The
Tool change mode is not from gSender.

## CNCjs (tests only)

`test/vendor/cncjs/` holds unmodified files from CNCjs 1.11.5, Copyright (c)
2015-2017 Cheton Wu, MIT License (see `test/vendor/cncjs/LICENSE`). They are
used by the tests and are not part of the npm package.
