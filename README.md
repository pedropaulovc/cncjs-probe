# cncjs-probe

A [CNCjs](https://github.com/cncjs/cncjs) custom widget for zeroing with a touch
plate and measuring tool length. It is a port of the Probe tool in
[gSender](https://github.com/Sienci-Labs/gsender) by Sienci Labs: the same touch
plates, routines and settings, and the same G-code, run by CNCjs instead.

- Touch plates: Standard Block, AutoZero, Z Probe, 3D Probe and BitZero.
- Routines: Z, XYZ, XY, X and Y (Z only for the Z Probe puck), from any of the
  four stock corners, with tool diameter compensation (Auto and Tip for AutoZero
  and BitZero).
- Tool length: probes the current tool on a fixed sensor at a machine position
  and stores the result in CNCjs as `global.toolchange.TOOL_OFFSET`, like
  gSender's tool length wizard. It does not use a touch plate, so the plate
  selector and plate settings are hidden in that mode; to set work Z from a
  plate, use Zero's Z routine with your plate selected.
- Tool change: a setter-reference workflow for FluidNC that keeps work Z0 right
  across tool changes, including a program paused at `M6`. See
  [Tool change](#tool-change-setter-reference) below.
- The G-code that will run is shown before you start it. Routines run in the
  machine's units (G20 or G21), and settings are kept in the browser.

## Toolsetter touches count

gSender reads only the probe input (`Pn:P`) when it checks that the circuit is
connected, so on a FluidNC machine with a toolsetter (`Pn:T`) its connection
test never passes, although `G38.2` stops on either input. In this widget either
input is a touch. The indicator says which one fired ("Probe" or "Toolsetter"),
and a toolsetter touch passes the connection test.

## Install

```sh
npm install cncjs-probe
cncjs --mount /probe:node_modules/cncjs-probe/web
```

In CNCjs, add a **Custom Widget** and set its URL to `/probe/`. Open a port and
the widget follows that machine. It works with CNCjs's Grbl controller (Grbl,
grblHAL and FluidNC).

Opened on its own (any static server on the `web` directory), the page only
previews the G-code.

The widget reads `$13` (report inches), `$22` (homing), `$27` (homing pull-off)
and `$132` (Z max travel) from CNCjs's copy of the controller settings. FluidNC
4.x reports them in `$$`; FluidNC 3.x reports none of them. On a controller that
does not report `$132`, fill in **Settings → Z max travel ($132)** to use tool
length; without `$22` the Z probe distance is not limited by soft limits, and
without `$13` positions are taken as mm.

Tool length travels between sensor and work at **Safe Z**, a machine Z in mm
(default -10, gSender's metric value). It must be at least 2 mm above the
sensor Z. With **Machine Z range** on **Grbl** (the default) and homing on
(`$22` bit 0, so grblHAL's `3`/`5`/`7` count), machine Z runs from `-$132` up to
0. Safe Z must then stay inside Z travel and the homing pull-off (`$27`, or 1 mm
when unreported) away from the Z switch: below Z0 when Z homes up (the default),
above `-$132` when `$23` says it homes down. A sensor Z that leaves no room for
that is reported as a sensor problem. With homing off, or **Other** picked for a
setup whose machine Z is positive (FluidNC with a positive `mpos_mm`), only the
sensor clearance is checked, and a note next to the wizard buttons says so.

## Tool change (setter reference)

Measures each tool on a fixed toolsetter against a reference the controller
keeps, so work Z0 follows the tool. Work Z0 lives in G54 Z. The setter
reference R (setter trigger height minus G54 Z) lives in G59.3 Z, with a copy of
G54 Z in G59.3 X and G59.3 Y = 1 once a reference is stored. Measuring a new tool
sets G54 Z = setter trigger - R. It needs a controller with `#5063` (last probe
Z), the G54 and G59.3 parameters (`#5223`, `#5381`-`#5383`) and o-word `if`, as
FluidNC 4.x has, and runs the job in G54.

Each button sends one block through CNCjs's feeder. With the default settings
the blocks are the CNCjs macros this mode replaces, validated on a FluidNC 4.1.1
machine, with their comments removed:

| Button | What it does |
| --- | --- |
| Setter press test | Daily. Z goes to machine Z -12 at the current XY and creeps up until you press the setter plunger (ALARM 5 if it never triggers). Changes no offsets. |
| Z zero + setter reference (3D probe only) | With the 3D probe 3-8 mm above the stock: tap the stylus (the tap gate), then it touches the stock, sets G54 Z, and touches the setter to store the reference. A cutter would plunge into the stock. |
| Setter reference with current tool | After setting work Z0 some other way, with that same tool still in. |
| Go to tool change | Spindle off, up to the travel Z, over the setter, down to the swap Z. |
| Measure tool | Touches the setter and moves G54 Z by the length difference. The interlock stops it with ALARM 5 (after 0.1 mm up) when G54 Z changed since the reference, or no reference is stored. |
| Setter check | Three slow touches with the current tool; the PRB Z values in the console should agree within 0.01 mm. Changes no offsets. |
| Status | No motion: restores `G21 G94 G90 G49`, cancels a probe motion mode and prints `$/probe` and `$#`. Run it after any alarm. |

The safety logic stays in the controller's G-code: the interlock, the trigger
height latched in `#5063`, and the tap gates (a slow `G38.2` creep up). CNCjs
reports status about every 250 ms, so a page-side check could miss a quick tap.

While a block runs the widget says what to do ("Tap the stylus now", "Press the
setter plunger now", "Swap the tool, then Measure") next to the live touch
indicator; the tap wait it states is worked out from the tap gate settings when
the block is sent. If the toolsetter fires during Z zero's tap gate instead of
the 3D probe, the widget stops the block (feed hold) before the stock search,
since the probe is not proven. Only the gate counts as the tap: from its line
being sent until the first status report after its ack, so Z zero's later
setter touch is never taken for it. A step counts as done once the controller
acked its last line and a status report after that reads Idle. Nothing else
starts until then; a lost connection to CNCjs or a port opened again ends the
step, saying so.

The **Reference** panel reads the `$#` reply every block ends with (Status sends
it too, and the widget reads `$#` by itself in Tool change mode once the machine
is Idle with no program running or held at an M6, and the controller settings
are in, after joining a port and after a Zero routine has run): work Z0 (G54 Z),
R (G59.3 Z), the TLO and the state: **OK**,
**Stale** (G59.3 X is not G54 Z, to 3 decimals: work Z0 was changed after the
reference), **Missing** (G59.3 Y is not 1) or **Unknown** (not read yet). After
Measure it shows the previous and new G54 Z and how much longer or shorter the
new tool is. The panel only knows what `$#` said: a Z0 set from the Axes widget,
the console or the pendant shows up at the next read, and Measure's interlock
catches it in any case.

**Settings**, in machine mm and mm/min: setter X/Y (-531.006, -150.781), travel
Z (-5), swap Z (-85), setter search 265 mm at F800, stock search 20 mm at F150,
slow touch F30 after a 2 mm back-off, tap gate 5 mm at F10. Values are checked
as sent, rounded to 3 decimals. Travel and swap Z must lie in machine Z travel
(0 down to `-$132`, or -356 when unreported and Z max travel is empty), travel Z
at or below -0.1 (Measure's interlock moves 0.1 mm up from it), swap Z at or
below travel Z, and the setter search must end inside Z travel; distances and
feeds must be more than 0, the back-off less than the 5 mm slow touch, and the
tap gate less than 12 mm (the press test creeps up from -12).

### M6 in a program

Keep CNCjs's Tool Change Policy (Tool widget) on **Ignore M6 commands**. CNCjs
then comments the `M6` out and pauses the program. In Tool change mode the
widget shows "Program paused at M6 (…)" with **Go to tool change**, **Measure
tool** and **Resume program**. Resume program sends CNCjs's `gcode:resume`, the
same command as the toolbar's Resume, and is only enabled once a Measure finished
during this pause with the reference reading OK. Sending Go or Measure, a failed
line, Stop, an alarm, a controller reset or a Zero or Tool length routine lock it
again; a new `M6`, stopping the program or closing the port starts over. Z zero
and Setter reference are off while a program is paused.

CNCjs's own toolbar Resume stays available and is **not** gated by the widget:
it resumes whether or not the new tool was measured.

The macros leave the machine in `G0 G21 G90 G94 G49 G54`, spindle off, feed F30.
The program must turn the spindle back on, set `G20` again if it is in inches,
move XY before Z goes down, and give the first feed move an `F`.

## Safety

Probing moves the machine. Check the G-code preview, the selected corner and the
touch plate position before you start, keep a hand near the e-stop, and run the
first probe of a new setup slowly and well above the stock. The connection test
(on by default) makes you touch the plate to the tool before a routine can
start. **Stop** clears the remaining routine and puts the machine in feed hold;
reset or resume it from CNCjs.

## License

GNU General Public License v3.0; see [LICENSE](LICENSE). The probing routines,
settings and images come from gSender, Copyright (C) Sienci Labs Inc., under the
same license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
