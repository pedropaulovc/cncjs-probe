# cncjs-probe

A [CNCjs](https://github.com/cncjs/cncjs) custom widget for a FluidNC router with
a 3D probe and a fixed toolsetter:

- **Tool change**: a setter-reference workflow that keeps work Z0 right across
  tool changes, including a program paused at `M6`. See
  [Tool change](#tool-change-setter-reference).
- **Zero**: sets work X and Y with the 3D probe on a stock corner or edge (XY,
  X or Y), from the trigger the controller latched. The moves are those of the
  3D probe routines in [gSender](https://github.com/Sienci-Labs/gsender)'s Probe
  tool by Sienci Labs.

A touch indicator at the top says which input reads touched: **Probe** (the 3D
probe, `Pn:P`) or **Toolsetter** (`Pn:T`). Settings are kept in the browser, and
**Show G-code** shows what the active mode sends.

## Install

```sh
npm install cncjs-probe
cncjs --mount /probe:node_modules/cncjs-probe/web
```

In CNCjs, add a **Custom Widget** and set its URL to `/probe/`. Open a port and
the widget follows that machine, through CNCjs's Grbl controller. Both modes
send G-code with controller-side `#` parameters (`#5061`-`#5063`, `#5220`,
`#5223`-`#5323`, `#5381`-`#5383`, named parameters) and expressions, as FluidNC
4.x has; plain Grbl 1.1 rejects them.

Opened on its own (any static server on the `web` directory), the page only
previews the G-code.

The widget reads `$13` (report inches) and `$132` (Z max travel) from CNCjs's
copy of the controller settings. FluidNC 4.x reports them in `$$`; FluidNC 3.x
reports neither. On a controller that does not report `$132`, fill in
**Settings → Z max travel ($132)** in Tool change mode; without it, Z travel is
taken as 356 mm.

## Tool change (setter reference)

Measures each tool on a fixed toolsetter against a reference the controller
keeps, so work Z0 follows the tool. Work Z0 lives in the active work coordinate
system (`G54`–`G59`, `#5220` = 1–6). The setter reference R (setter trigger
height minus active WCS Z) lives in `G59.3 Z`, with a copy of active WCS Z in
`G59.3 X` and the active WCS number (`#5220`, 1–6) in `G59.3 Y`. Measuring a new
tool sets the active WCS Z (`G10 L2 P0`) to `setter trigger - R` and moves the Z
of every other WCS (`G54`–`G59`) by the same length difference. It needs a
controller with `#5063` (last probe Z), `#<_metric>`, named parameters, `#5220`,
the WCS and `G59.3` parameters (`#5223`–`#5323`, `#5381`–`#5383`) and o-word
`if`, as FluidNC 4.x has.

A longer or shorter tool moves the stock top by the same amount in every WCS, so
Measure tool works out the length difference once from the setter trigger,
Δ = (`setter trigger - R`) − active WCS Z, before writing anything. It sets the
active WCS Z to `setter trigger - R`, adds Δ to the Z of every other WCS of
`G54`–`G59` (X and Y stay), and refreshes the copy in `G59.3 X` last. Each WCS
whose Z0 was set with the tool just replaced stays right for the new tool: after
a `G55` setup with several tool changes, `G54` Z0 is still on its stock top. The
reference still belongs to one WCS: back in `G54`, the Reference panel reads
**Wrong WCS** until you click **Setter reference with current tool** there, with
no new Z touch-off since `G54` Z already matches the tool in the spindle. A WCS
that was never set, or whose Z0 was set with a tool later changed without
Measure tool, moves by Δ too and stays as wrong as it was. A Measure tool
stopped after its first offset write (Stop, a lost connection, a reset) leaves
the reference **Stale**, so its interlock refuses a retry that would move the
other WCSs twice; the other WCSs may or may not have moved by then, so check
their Z0 before using them.

Each button sends one block through CNCjs's feeder. Motion and probing blocks
save the controller's unit mode (`#<_probe_metric>=#<_metric>`), run in machine
mm (`G21`), and restore `G20` or `G21` (`G[20 + #<_probe_metric>]`) at the end,
leaving the active WCS selection untouched:

| Button | What it does |
| --- | --- |
| Setter press test | Daily. Z goes to machine Z -12 at the current XY and creeps up until you press the setter plunger (ALARM 5 if it never triggers). Changes no offsets. |
| Z zero + setter reference (3D probe only) | With the 3D probe 3-8 mm above the stock: tap the stylus (the tap gate), then it touches the stock, sets active WCS Z (`G10 L2 P0`), and touches the setter to store the reference. A cutter would plunge into the stock. |
| Setter reference with current tool | After setting work Z0 some other way, with that same tool still in. |
| Go to tool change | Spindle off, up to the travel Z, over the setter, down to the swap Z. |
| Measure tool | Touches the setter, sets active WCS Z (`G10 L2 P0`) to `setter trigger - R` and moves the Z of every WCS `G54`–`G59` by that same length difference. The interlock stops it with ALARM 5 (after 0.1 mm up), before any offset is written, when active WCS Z changed since the reference, the reference belongs to another WCS, or no reference is stored. |
| Setter check | Three slow touches with the current tool; the PRB Z values in the console should agree within 0.01 mm. Changes no offsets. |
| Status | No motion: restores `G94 G90 G49`, cancels a probe motion mode and prints `$/probe` and `$#`. Leaves `G20`/`G21` and the active WCS unchanged. Run it after any alarm. |

### Setter lock

A setter that never triggers (stuck, or broken open) would let a setter search
drive the tool into it at the search feed. So the four buttons that search for
the setter (Z zero + setter reference, Setter reference with current tool,
Measure tool and Setter check, including Measure in the M6 panel) stay off, with
"Run the Setter press test first", until a **Setter press test** has passed. Go
to tool change, Status and the press test itself are always available. The Setup
area shows **Setter: not verified**, **passed** or **failed**.

- The press test passes when the widget sees the toolsetter stop Z, in a status
  report during the creep or in the one it asks for once Z stopped.
- It fails when the 3D probe stops Z instead, or when it ends in an alarm (ALARM
  5: the setter did not respond).
- The passed state is persisted per port in the browser together with a volatile
  FluidNC parameter (`#<_cncjs_setter_ok>`), so page/widget reloads, socket
  reconnects and port close/reopen confirm the marker against the controller
  (showing **Setter: verifying…** briefly) and keep **Setter: passed** while the
  controller stayed up and homed. A 3D probe cannot satisfy this marker.
- The setter goes back to not verified when the controller is reset or rebooted
  (`#<_cncjs_setter_ok>` is cleared in FluidNC RAM), the machine homes (`Home`),
  you switch to another port, a press test does not finish (Stop, an error line,
  a lost connection), or a block that had already sent its setter search does
  not finish (an alarm, Stop, an error line, a lost connection). A press test
  whose touch the widget did not see leaves it not verified: run it again,
  holding the plunger until Z stops.

### While a block runs

The safety logic stays in the controller's G-code: the interlock, the trigger
height latched in `#5063`, and the tap gates (a slow `G38.2` creep up). CNCjs
reports status about every 250 ms, so a page-side check could miss a quick tap.

The widget says what to do ("Tap the stylus now", "Press the setter plunger
now", "Swap the tool, then Measure") next to the live touch indicator; the tap
wait it states is worked out from the tap gate settings when the block is sent.
If the toolsetter fires during Z zero's tap gate instead of the 3D probe, the
widget stops the block (feed hold) before the stock search, since the probe is
not proven. Only the gate counts as the tap: from its line being sent until the
first status report after its ack, so Z zero's later setter touch is never taken
for it. A step counts as done once the controller acked its last line and a
status report after that reads Idle. Nothing else starts until then; a lost
connection to CNCjs or a port opened again ends the step, saying so.

### Reference panel

The panel reads the `$#` reply every block ends with (Status sends it too, and
the widget reads `$#` by itself once the machine is Idle with no program running
or held at an M6 and the controller settings are in, after joining a port and
after a Zero routine has run): active WCS work Z0 (`G54`–`G59`), R (`G59.3 Z`),
the setter trigger (work Z0 + R) and the state: **OK**, **Stale** (G59.3 X is not
active WCS Z, to 3 decimals: work Z0 was changed after the reference), **Wrong WCS** (the reference
was stored for a different WCS than the active one), **Missing** (G59.3 Y is not
1–6) or **Unknown** (not read yet). After Measure it shows the previous and new
work Z0 and how much longer or shorter the new tool is. The panel only knows
what `$#` said: a Z0 set from the Axes widget, the console or the pendant shows
up at the next read, and Measure's interlock catches it in any case.

The drawing has two parts. On the left, to scale, the machine Z travel with the
swap Z, the setter trigger, work Z0 and the end of the setter search. On the
right, not to scale, the setter beside the stock: R is the height between them,
and after Measure Δ says whether the tool is longer or shorter than the previous
one. With the reference Stale, it shows how far work Z0 moved instead. The setter
trigger is only given while the reference reads OK, because R may not apply
otherwise. Below the drawing is how much longer or shorter the next tool can be
and still be measured, from the swap Z and setter search settings. **All work
offsets** lists the Z of `G54`–`G59`, and a nonzero TLO shows a warning.

These are spindle positions with the current tool in: how far a tool sticks out
of the spindle is not known, only the difference between tools.

### Settings

In machine mm and mm/min: setter X/Y (-531.006, -150.781), travel Z (-5), swap Z
(-85), setter search 265 mm at F800, stock search 20 mm at F150, slow touch F30
after a 2 mm back-off, tap gate 5 mm at F10. Values are checked as sent, rounded
to 3 decimals. Travel and swap Z must lie in machine Z travel (0 down to
`-$132`), travel Z at or below -0.1 (Measure's interlock moves 0.1 mm up from
it), swap Z at or below travel Z, and the setter search must end inside Z
travel; distances and feeds must be more than 0, the back-off less than the 5 mm
slow touch, and the tap gate less than 12 mm (the press test creeps up from
-12).

### M6 in a program

The widget keeps CNCjs's Tool Change Policy on **Ignore M6 commands** by itself:
each time it joins a port (or the port is opened again) and each time a program
starts or resumes, it reads the policy from CNCjs (`GET /api/tool`), sets it to
Ignore M6 commands if it is anything else, reads it back, and says what it found
and changed in its own alert above the step messages. The Setup line shows the
policy as read back (`M6 policy: …`). CNCjs's own Tool widget may show its old
choice until the page is reloaded; CNCjs uses the value the widget set. While
the policy reads anything else, or cannot be read, Resume program stays locked
and a paused program gets a note to stop it in CNCjs; Resume program also waits
for each check's read-back, and a lost connection or closed port forgets it.

With Ignore M6 commands CNCjs comments the `M6` out and pauses the program. In
Tool change mode the widget shows "Program paused at M6 (…)" with **Go to tool
change**, **Measure tool** and **Resume program**. Resume program sends CNCjs's
`gcode:resume`, the same command as the toolbar's Resume, and is only enabled
once a Measure finished
during this pause with the reference reading OK. Sending Go or Measure, a failed
line, Stop, an alarm, a controller reset or a Zero routine lock it again; a new
`M6`, stopping the program or closing the port starts over. Z zero and Setter
reference are off while a program is paused.

CNCjs's own toolbar Resume stays available and is **not** gated by the widget:
it resumes whether or not the new tool was measured.

The blocks leave the machine in `G0 G90 G94 G49`, spindle off, feed F30, with
the original unit mode (`G20` or `G21`) and active WCS (`G54`–`G59`) preserved.
If a block on a `G20` machine aborts mid-way (Stop, alarm or error), the widget
warns that modal units are in `G21`, keeps **Resume program** locked until
`G20` is restored, and sends `G20` on the next **Status** or retry. The program
must still turn the spindle back on, move XY before Z goes down, and give the
first feed move an `F` (and re-asserting `G20` after `M6` in inch programs is
good practice).

## Zero (3D probe XY)

Pick **XY**, **X** or **Y** and the corner of the stock (bottom left, top left,
top right or bottom right; for X or Y the corner says which edge and from which
side). The picture shows where to put the probe. **Probe** opens a checklist;
with **Connection test** on (the default), push the probe needle until the
indicator turns green before **Start probe** is enabled. Probe touches set work
X and/or Y from the trigger, compensated by the tip radius.

The moves are gSender's (move beside the stock, fast search, back off, slow
touch, and around the corner between X and Y), but the zero is not taken where
the probe stopped: the controller stops a little past the trigger (0.106 mm
after an F100 search on this machine). Each routine sets the active WCS (`G10 L2
P0`) from the trigger the controller latched, in machine coordinates: probing
toward +X `G10 L2 P0 X[#5061 + R]`, toward -X `X[#5061 - R]`, and the same for Y
with `#5062`, where R is half the effective tip diameter. That needs a
controller that evaluates `#5061`/`#5062` and `#<_metric>` in expressions, as
FluidNC 4.x does. Z, G59.3 and the tool length offset are left alone. Like Tool
change, Zero works in whatever WCS (`G54`–`G59`) is active: a routine saves
`#<_metric>`, runs in `G21 G94`, ends in `G90 G0`, and restores `G20` or `G21`
at the end.

A setting that rounds to 0 as sent (3 decimals; the tip diameter is sent as a
radius with 4), is not a number, or is 100000 or more is marked in Settings,
and **Probe** stays off until it is fixed.

Settings, in mm: **Effective tip diameter** (2.903), **XY retract** (10, how far
it moves clear of the edge), **Fast find** and **Slow find** (150 and 30
mm/min, the slow one the same as Tool change's slow touch) and **Retraction**
(2).

The effective tip diameter is what the ball acts as when the probe triggers: a
little under its real size, because the stylus bends first, and by how much
depends on the feed. Calibrate it at the **Slow find** feed, and calibrate again
if you change that feed: on this machine the same zero read 0.006 mm narrower at
F75 than at F30. The 2.903 default is this machine's WP-500 with its stock
M4 × 30 stylus and φ3 ruby ball (it mics 3.007), at F30. To calibrate it, probe
both outer faces of a part of known width W (a gauge block or a measured
parallel) with **X**, from a left corner and from a right corner, and read the
trigger X of each slow touch (the `[PRB:…]` line in the console, or
`(print,X=#5061)`). The effective diameter is the span between the two triggers
minus W: on a 24.130 mm gauge block the triggers averaged −268.973 and
−241.940, so 27.033 − 24.130 = 2.903. To check, zero X on the left face and
touch the right face: work X should read W within 0.01 mm.

Z is not zeroed here: use Tool change's **Z zero + setter reference**, which sets
work Z0 with the 3D probe and stores the setter reference in one go.

## Touched at rest

When the machine is Idle with nothing running and an input reads touched for
more than one status report, a note says so: "Toolsetter reads touched at rest:
setter unplugged or its wire broken", "3D probe reads touched at rest: stylus
deflected or resting on something", or both. Either way every probe move will
refuse to start (ALARM 4), because FluidNC ORs the two inputs. The note does not
block anything.

## If one device is out of service

**3D probe broken or missing.** Tool changes keep working with the stored
reference, because Measure only needs the setter. To set a new Z0 without the
probe, zero Z with a cutter (paper test, then the Axes widget's Z0) and click
**Setter reference with current tool** with that same cutter still in. XY
probing is not available.

**Toolsetter unplugged or its wire broken.** It is normally closed, so it reads
as touched (`T`). FluidNC ORs the two inputs, so every probe move, 3D probe XY
included, refuses to start with ALARM 4. That is deliberate: it fails safe. To
probe XY with the 3D probe anyway, put a normally-closed shunt or parking plug in
the setter jack. Z cannot be zeroed in the widget then (Z zero + setter
reference needs the setter): set Z0 by hand for each tool, and tool measurement
waits until the setter works.

**Setter that never triggers (stuck).** The daily Setter press test catches it
(ALARM 5), and the setter lock keeps the buttons that search for the setter off
until it passes a press test. Meanwhile:

- XY with the 3D probe still works.
- Set Z0 by hand with the cutter (paper test, then Z0), again after every tool
  change.
- A Z0 set with the 3D probe only holds for the probe tip, not for a cutter.

## Safety

Probing moves the machine. Check the G-code (Show G-code), the selected corner
and the probe position before you start, keep a hand near the e-stop, and run
the first probe of a new setup slowly and well clear of the stock. **Stop**
clears the remaining routine and puts the machine in feed hold; reset or resume
it from CNCjs.

## License

GNU General Public License v3.0; see [LICENSE](LICENSE). The 3D probe routines'
moves, settings and images come from gSender, Copyright (C) Sienci Labs Inc., under the
same license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
