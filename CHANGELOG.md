# Changelog

## [Unreleased]

## [0.2.5] - 2026-12-21

- **Offset map in the Reference panel.** A drawing shows work Z0 and the setter
  trigger on the machine Z travel, and beside it whether the setter sits above or
  below the stock top (R), whether the last tool measured is longer or shorter, and
  how far work Z0 moved when the reference is **Stale**. The panel also shows the
  setter trigger, how much longer or shorter the next tool can be and still be
  measured, and, under **All work offsets**, the Z of `G54`–`G59`. The TLO row is
  gone: a nonzero TLO now shows a warning instead.

## [0.2.4] - 2026-12-19

- **Measure tool keeps every work offset right.** A tool-length change moves
  the stock top by the same amount in every WCS, but **Measure tool** (also
  Measure in the M6 panel) used to set only the active WCS Z, so a `G54` Z0 set
  before a `G55` setup with tool changes was silently off by the length
  difference. Measure tool now works out the difference once from the setter
  trigger (`#<_probe_tool_delta>=[#5063 - #5383 - #[5203 + #5220 * 20]]`),
  after the unchanged interlock and before writing any offset, sets the active
  WCS Z to `setter trigger - R` exactly as before, then adds the difference to
  the Z of every other WCS of `G54`–`G59` (`G10 L2 P1`–`P6`, each adding the
  difference times `[#5220 NE n]`, so the active one adds 0 and no o-word
  branch is left open by a Stop), and refreshes the `G59.3 X` copy last. A Measure
  stopped after its first write leaves the reference **Stale**, so the
  interlock refuses a retry that would move the other WCSs twice. The `G59.3`
  reference still belongs to one WCS and its copy follows the active WCS Z: in
  another WCS, run **Setter reference with current tool** (no new Z touch-off)
  before measuring there. A WCS that was never set moves by the difference too.

## [0.2.3] - 2026-12-16

- **Zero completion message.** When a Zero probing routine finishes cleanly,
  the status banner now updates from `Initiated probing cycle` to
  `Probing finished: work zero updated.` (green success alert) instead of
  staying stuck on `Initiated probing cycle`.
- **Re-read `$#` after an aborted Zero routine.** Re-arm `$#` auto-read when a
  Zero routine starts so an aborted Zero routine still refreshes the Reference
  panel when returning to Tool change mode.
- **Fix `isManualG20` comment stripping.** Strip `(...)` comments before
  `;...` comments (up to line break) so lines like `(note; ok) G20` and
  multi-line `; G20\n...` are parsed accurately.

## [0.2.2] - 2026-12-16

- **Preserve `G20`/`G21` modal units across every button.** Every Tool change
  and Zero motion/probing block saves `#<_metric>` into `#<_probe_metric>`
  before switching to `G21` and restores `G[20 + #<_probe_metric>]` at the end.
  **Status** no longer sends `G21`. If a `G20` block aborts mid-way (Stop,
  alarm, error, disconnect, or port close), the widget warns that the controller
  was left in `G21`, gates M6 **Resume program**, and restores `G20` on the next
  **Status** or retry (or clears the gate once a manual modal `G20` is
  acknowledged).
- **Use the active work coordinate system (`G54`–`G59`).** Offset-writing
  blocks no longer force `G54`: **Zero**, **Z zero + setter reference**,
  **Setter reference with current tool**, and **Measure tool** write to the
  active WCS via `G10 L2 P0`, store `#5220` (`1`–`6`) in `G59.3 Y`, interlock
  against `#[5203 + #5220 * 20]` and `#5220`, and block unsupported WCS
  (`G59.1`–`G59.3`) in both UI and G-code. The Reference panel parses
  `G54`–`G59`, displays the active WCS Z, and flags **Wrong WCS** (locking M6
  **Resume program**) when the stored reference belongs to a different WCS.
- **Keep setter verification across reloads, reconnects, and port close/reopen.**
  Per-port session state (`setterCheck`, controller verification token, pending
  unit restore, numbered M6 pause progress, and last measurement) is persisted
  in `localStorage`. When **Setter press test** passes, the widget writes a
  volatile FluidNC parameter (`#<_cncjs_setter_ok>=<token>`) and confirms it
  on reload/reconnect/reopen via `EXISTS` + `D#<_cncjs_setter_ok>` (showing
  `Setter: verifying…` until confirmed), so reboots cannot bypass the lock and
  3D probes cannot falsely unlock it. Reset, homing (`$H` / `Home`), port
  switch, failed press test, or an aborted setter search still invalidate the
  setter state.

## [0.2.1] - 2026-12-09

- The widget now sets CNCjs's Tool Change Policy to **Ignore M6 commands**
  itself, instead of relying on the operator to keep it there: with any other
  policy a program runs through its `M6` lines (with "Send M6 commands", FluidNC
  without an ATC acks them and carries on) or CNCjs runs its own tool change.
  On joining a port, on a port opened again and each time a program starts or
  resumes it reads the policy from CNCjs, sets it if needed, reads it back and
  says what it changed in its own alert. The Setup line shows the policy read
  back; while it is anything else or cannot be read, Resume program stays
  locked and a paused program gets a note to stop it in CNCjs.

## [0.2.0] - 2026-12-07

- New **Tool change** mode, the first tab and the default: the setter-reference
  workflow for FluidNC 4.x. Work Z0 lives in G54 Z and the setter reference in
  G59.3 (X = copy of G54 Z, Y = 1 = stored, Z = R). Buttons for the setter
  press test, Z zero + setter reference (3D probe only), setter reference with
  the current tool, go to tool change, measure tool, setter check and status.
  With the default settings each sends the same G-code as the CNCjs macros it
  replaces, validated on the machine; the interlock, the latched trigger height
  (`#5063`) and the tap gates stay in the controller's G-code.
- While a block runs the widget prompts for the stylus tap, the setter press and
  the tool swap next to the live touch indicator, with the tap wait worked out
  from the tap gate settings, and says whether the setter or the 3D probe fired
  in the press test. If the toolsetter fires during Z zero's tap gate, the widget
  stops the block before the stock search; only the gate (until the report after
  its ack) counts, not Z zero's own setter touch later on. An input already
  touched when a block is sent does not count as the tap. Alarms and error lines
  end the step with what they most likely mean; so does a lost connection to
  CNCjs or a port opened again.
- A Reference panel reads the `$#` reply: work Z0, setter reference R, TLO, and
  whether the reference is OK, stale, missing or not read yet. After Measure it
  shows the previous and new work Z0 and how much longer or shorter the tool is.
  In Tool change mode the widget reads `$#` by itself when the machine is Idle
  with no program running (or held at an M6) and the controller settings are in
  (`$13`), after joining or reopening a port and after a Zero routine has run.
- A program paused at `M6` (Tool Change Policy "Ignore M6 commands") gets a
  panel with Go to tool change, Measure tool and **Resume program**. Resume
  program sends `gcode:resume` and is only enabled after a measurement in that
  pause with the reference OK; sending Go or Measure, a failed line, Stop, an
  alarm, a reset or a Zero routine lock it again. CNCjs's own toolbar Resume is
  not gated.
- Setter lock: Z zero + setter reference, Setter reference with current tool,
  Measure tool (also in the M6 panel) and Setter check stay off, with "Run the
  Setter press test first", until a Setter press test has passed in this page; a
  stuck setter would otherwise let their setter search drive the tool into it.
  The Setup area shows Setter: not verified, passed or failed. The press test
  passes on the toolsetter touch in a status report during the creep or in the
  one the widget asks for once Z stopped, and fails when the 3D probe stops Z or
  it ends in an alarm. A page load, a lost connection to CNCjs, the port closing
  or opening again, a controller reset, a press test that does not finish, or a
  setter search that does not finish (alarm, Stop, error line, lost connection)
  make it not verified again. Nothing is stored between page loads.
- A note when the machine is Idle with nothing running and an input reads
  touched for more than one status report: the toolsetter (setter unplugged or
  its wire broken), the 3D probe (stylus deflected or resting on something), or
  both. Every probe move would refuse to start with ALARM 4.
- **Zero sets work X/Y from the latched trigger.** The XY, X and Y routines
  keep gSender's moves but set G54 with `G10 L2 P1 X[#5061 ± R]` (Y with
  `#5062`) instead of gSender's `G10 L20` at the stop position, which the
  controller reaches past the trigger (0.106 mm after an F100 search on the
  user's machine), so every XY zero carried the overtravel. R is half the new
  **Effective tip diameter** setting, default 2.903 mm (the WP-500's φ3 ball,
  measured on a 24.130 mm gauge block); the README explains how to calibrate it
  from the trigger span on a part of known width. The routines run in machine
  mm and G54, like Tool change (`G21 G94 G54` … `G90 G0`, leaving the machine in
  G21 and G54), with no `%` variables and no probe dwell, and never touch Z,
  G59.3 or the TLO. They need a controller that evaluates `#5061`/`#5062` in
  expressions (FluidNC 4.x). The Zero settings are in mm; one that is not a
  number, is 100000 or more, or rounds to 0 as sent is marked and keeps Probe
  off. A stored tip diameter is dropped, and a stored setting of the wrong type
  takes its default. **Slow find** defaults to 30 mm/min (gSender: 75), the
  feed the default diameter was calibrated at and Tool change's slow touch; the
  effective diameter has to be calibrated at the Slow find feed.
- The widget only writes to its page what changed: CNCjs re-measures a Custom
  Widget's frame on every change inside it, and status reports re-render the
  widget several times a second. Each mode's G-code preview is worked out once
  per settings change.
- A tap gate's window closes on the raw status report the widget asks for once
  the gate is acked, not on a controller:state, which may still carry the pins
  from before the ack.
- Breaking: the widget is cut down to a 3D probe and a fixed toolsetter. Removed:
  the Standard Block, AutoZero, Z Probe and BitZero touch plates with their
  settings (thicknesses, the tool diameter list with Auto and Tip, the plate
  selector); the 3D probe's Z and XYZ routines (Tool change's Z zero + setter
  reference sets work Z0); the Tool length mode (gSender's tool length wizard
  and `global.toolchange.*`); the Preview units toggle; and the Probe Movement
  Speed, Z probe distance, final Z retract and Z offset settings, which XY, X
  and Y do not use. Stored settings for them are dropped. **Zero** keeps the 3D
  probe's XY, X and Y with the corner selector.
- Settings show only the active mode's fields, and the G-code preview sits in a
  **Show G-code** section, collapsed by default.
- Settings for the setter position, travel and swap Z, search distances and
  feeds, back-off and tap gate, in machine mm, checked together as sent (swap Z
  at or below travel Z, both inside Z travel, travel Z at or below -0.1 for the
  interlock, the setter search ending inside Z travel).
- A Tool change step counts as finished once the controller has acked its last
  line and a status report after that ack reads Idle, not when CNCjs's feeder
  drains: rapids are acked while the machine still moves. Stop stays visible,
  and nothing else can start, until then.
- Fix: after a routine whose last line was still running at a CNCjs status tick,
  the widget could keep thinking the feeder was busy (CNCjs does not report the
  drain), leaving Stop shown and Probe disabled. The ack of the last line now
  counts as the feeder draining.

## [0.1.2] - 2026-11-20

- Tool length mode hides the touch plate selector and everything that only
  applies to Zero: the Z/XYZ/XY/X/Y routines, corner, plate image, Probe button
  and the plate-only settings (block/puck/AutoZero/BitZero thicknesses, Z offset,
  tip diameter, XY settings). Its Settings list keeps what the wizard reads:
  Fast find, Slow find, Retraction and Z max travel. A help line says it targets
  a fixed toolsetter at the Sensor position and points to Zero's Z routine with
  your touch plate for setting work Z. Switching back to Zero restores
  everything.
- Breaking for CNCjs macros that read `global.toolchange.PROBE_THICKNESS_MM`:
  Tool length no longer writes it. gSender stores the selected plate's thickness
  there for its own tool change macros; the wizard's G-code never reads it, and
  Tool length mode has no plate any more. A macro that needs a plate thickness
  should set its own value.
- Stop now shows in Tool length mode too while CNCjs's feeder is running a
  routine; it used to sit in the Zero section only.
- The tool length wizard follows each step through CNCjs's feeder. If Stop, an
  alarm (e.g. a probe that never touches), a controller reset or a closed port
  cuts a step short, an unfinished Start goes back to Start and an unfinished
  Probe asks to probe again, keeping Start's saved position, spindle and modes;
  it no longer claims a length was stored. A finished wizard is left alone when
  a later Zero routine is stopped.

## [0.1.1] - 2026-11-20

- Safe Z must clear the sensor Z by 2 mm and, on a homed Grbl range, stay inside
  Z travel (`$132`); the pull-off check follows `$23`'s Z homing direction and
  applies when `$22` bit 0 enables homing (grblHAL's `$22=3/5/7` included). A
  Machine Z range setting (Grbl / Other) replaces guessing from positions: with
  homing off or Other, only the sensor clearance is checked, and a note next to
  the wizard buttons says so. A sensor Z with no room above it is reported as a
  sensor problem, and a positive one points at Machine Z range. The default
  sensor location (0, 0, 0) counts as unset, so tool length asks for the sensor
  before checking Safe Z against it.
- The Settings and G-code sections show a disclosure triangle, a pointer cursor
  and a keyboard focus outline under CNCjs's stylesheet, whose Bootstrap 3
  normalize hides the browser's own marker. The Machine Z range select is as
  tall as the fields beside it.
- BitZero on a Grbl reporting inches sets the machine's units once at the end
  instead of capturing them at run time; G20 machines no longer get a second
  `G20`.

## [0.1.0] - 2026-11-20

- First release: gSender's Probe tool as a CNCjs custom widget, ported from
  gSender e73082a. Standard Block, AutoZero, Z Probe, 3D Probe and BitZero touch
  plates; Z, XYZ, XY, X and Y routines from any stock corner with tool diameter
  compensation; gSender's tool length wizard against a fixed sensor. The G-code
  matches gSender's for the same settings, and runs in the machine's units.
- A toolsetter touch (`Pn:T`, as FluidNC reports it) counts like a probe touch
  (`Pn:P`): it passes the connection test, and the indicator names the input.
- Shows the G-code before it runs; keeps settings in the browser; follows the
  port selected in CNCjs and only starts when the controller is idle and no
  program is running.
- Fixes over gSender for running under CNCjs: on a Grbl reporting inches
  (`$13=1`), BitZero centring and the tool length wizard's saved position and
  `TOOL_OFFSET` use mm, as gSender's server makes them; on G20 machines BitZero
  uses its thickness settings instead of falling back to 13 / 15.5 mm; BitZero
  on a Grbl reporting inches puts the operator's units mode back at the end
  instead of leaving the machine in G20; the tool length wizard travels at a
  Safe Z setting in machine mm (default -10) checked against the homing pull-off,
  where gSender used -0.5 mm on inch-reporting machines (its inch value run
  under G21, inside the pull-off of the Z switch).
