# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-07

- New **Tool change** mode, next to Zero and Tool length: the setter-reference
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
  alarm, a reset or a Zero or Tool length routine lock it again. CNCjs's own
  toolbar Resume is not gated.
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
- Fix: a Tool length Start or Probe answered with an `error:` line could count as
  done once CNCjs's feeder drained; it now ends the step like Stop.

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
