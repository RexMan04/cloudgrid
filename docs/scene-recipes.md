# H703B scene recipes

How the controller's built-in scenes work, and how CloudGrid builds its own. A
scene is a short recipe the light runs by itself, not a sequence of frames, so it
plays smoothly with no streaming and keeps going after the page closes.

**Sources.** Field names come from the Govee Home app (7.7.02):
`ParamsV2.RgbICEffect`, its DIY Workshop editor (`WorkShopM`), and the app's
strings. [teh-hippo/ha-govee-led-ble](https://github.com/teh-hippo/ha-govee-led-ble)
reads the same fields the same way. Rows marked **seen** were checked on the
ceiling by Kaden (one light lit, the others off). Everything else is from the app
and has not been seen.

## Sending one

1. `a3` stream: payload `[01, packetCount, 02, ...recipe]`, 17 bytes a packet, last index `ff`.
2. `33 05 04 <code lo> <code hi>` starts it.

Over Wi-Fi both go in one `ptReal` datagram. **Seen:** the scene code does not
matter when a recipe is uploaded (9999 worked), so custom scenes use 9999.

## Recipe

`[layerCount, {len, layer}...]`. Each layer is one effect. Layers are drawn
together; `priority` decides which wins where they overlap.

The light drives two strands and plays the recipe on each of them (**seen**).
Each strand is 45 dots, and one dot is one IC (**seen**: per-IC colours went
R, B, G, R, B, G dot by dot).

### Layer bytes

| Bytes | Field | Meaning |
| --- | --- | --- |
| 0 | area `num << 4 \| index` | The layer covers tenths `[index, index+num)` of the strand; `num` 0 = whole strand. **Seen:** num 3, index 0 lit the first 30% at the start end, rest off. |
| 1 | area mode | How the area is split. 0 = into N segments (**seen**). 1 = one block of N dots (**seen**, comet). 2 = random dots, between `a` (max) and `b` (min), re-picked each brightness cycle (**seen**). 3 = runs of `a` lit dots, `b` dark. |
| 2–3 | `a`, `b` | Mode 0/1: N as a big-endian 16-bit number. Modes 2/3: two bytes as above. |
| 4 | flag | 0 = brightness changes over time, the same on every dot. 2 = brightness graded along the dots (**seen**: comet's fading tail). |
| 5 | n | Number of 6-byte brightness entries that follow. |
| +6n | brightness | `max, min, order, speed, holdBright, holdDark`. Order: 0 bright→dark, 1 bright→dark→bright, 2 dark→bright, 3 dark→bright→dark. Speed 0 = static. **Seen:** order 3 fades random dots in and out; order 1 makes them pop. |
| | colour | `type, speed, hold, count, RGB×count`. Type (low bits): 0 one colour for the area, 1 per dot (**seen**), 2 per segment (**seen**), 3 per segment with a gradient (**seen**). Bit 7 reverses the direction. With speed > 0 each part fades on through the list over time (**seen**: smooth, like Aurora). |
| | move within area | `on << 4 \| order, offset, speed`. Order: 0 forward, 1 forward-then-back, 2 backward, 3 backward-then-forward; +4 adds enter/exit. Not checked yet. |
| | move whole area | `on << 4 \| order, offset, speed, priority`. Same orders. **Seen:** forward = away from the start, wrapping; order 2 runs the other way. Each step is `offset + 1` dots. Priority: higher wins on overlap (**seen**: twinkles over a background). |

### Speeds

Every speed byte is 0–255 and higher is faster. The scale is steep near the top
(**seen**, 45-dot strand):

| Speed | Whole-area move (1-dot steps) | Brightness fade (order 3, short holds) |
| --- | --- | --- |
| 200 | ~25 s a lap, at 2-dot steps | ~2 s in, ~2 s out |
| 215 | | ~¼ s |
| 240 | ~5 s a lap, at 2-dot steps | |
| 254 | very fast, still smooth | |

Brightness speed 190 with 20-unit holds looked frozen; 220 looked like flashes.

## CloudGrid's recipes

`SCENE_RECIPES` in [web/cloudgrid-core.js](../web/cloudgrid-core.js). They take the
colours painted on the grid, a speed of 1–100, and a direction. Comet, Twinkle, Chase, Flow and
Breathe were seen on the ceiling; the rest are new (2026-12-06).

| Recipe | Layers |
| --- | --- |
| Comet | One 10-dot block over 2 tenths, graded brightness (dark tail), whole-area move. Backward starts at tenth 9, flips the grade and the move, as the app's Meteor does. |
| Twinkle | A dim wash of the first colour (priority 1), plus 3–6 random dots in the other colours fading dark→bright→dark (priority 2). |
| Chase | One segment per colour, twice over, rotating with a whole-area move. |
| Flow | One gradient segment per colour, each fading on through the list. No movement, which is what keeps it smooth. |
| Rainbow | 4 segments (the 4 columns of a panel), each fading through 12 hues with no hold (duration 0), one hue behind its neighbour. Not yet seen. |
| Wave | Rainbow's layer in the design's colours, blended into a 12-step loop so neighbouring columns are close. Not yet seen. |
| Breathe | One segment per colour, all brightening and dimming together. |
| Sparkle | A dim still gradient of the design (priority 1) plus 4–8 random white dots fading fast (priority 2). Not yet seen. |
| Rainbow sparkle, Ocean | Rainbow's column fade (Ocean in blues and teals) under Sparkle's white dots. Not yet seen. |
| Confetti | 8–14 random dots, each a different hue, fading in and out over black. Not yet seen. |
| Fireflies | 2–5 random dots in warm yellow-greens, slow fades with a long dark hold. Not yet seen. |
| Marquee | Area mode 3: runs of 2 lit, 2 dark, moving along the strand (as Govee's Sky). Not yet seen. |

## Across strands and lights

- **Recipes always mirror a light's two strands** (**seen**). An area past the
  10th tenth doesn't reach the second strand: index 12, num 3 lit the last 4
  and first 8 dots of *both* strands (it wraps).
- **Painted designs with Clockwise move as one 90-dot loop** (**seen**): a comet
  painted on dots 0–9 runs out along strand 1, then strand 2. Both strands start
  at the controller, so it jumps back to the controller end between them. A lap
  takes about `0.975 × (101.5 − speed)` seconds (**seen**: 60 → 40.5 s, 80 →
  21 s, 100 → ~2 s).
- **Enter/exit** works on movement inside an area (order 4, **seen**: the comet
  leaves the strand, ~4 s dark, then re-enters). On whole-area movement, order 4
  stops movement entirely.
- **Each light gets its own recipe.** Lights started in the same Wi-Fi send begin
  together; how fast they drift apart is not measured yet.
- **The ceiling** (Kaden's calibration, confirmed with the Wire path test pattern
  on 2026-10-12): six 4×11 panels in a row, each a 44-dot strand zigzagging down
  and up its columns. Each light owns two neighbouring panels, left to right
  1F5C, 642D, 1F2F, and its two panels are mirror images: one strand starts
  top-left, the other top-right. A recipe plays the same on both strands of a
  light, so on the ceiling it shows mirrored around the middle of each pair. A
  column Wave rolls outward or inward per light, not straight across. Not yet
  seen on the ceiling.

## Streaming and the lights' own effects (seen 2026-10-12)

- Full-colour streamed frames (about 8 packets per light) are clean at 3 fps on
  all three lights; 4 fps skips and 5 fps mixes colours from different frames.
  One-dot frames were clean at 5 fps.
- A painted design with more than about 15 packets per light is partly dropped
  (88 distinct colours = 29 packets lit only part of one panel and froze).
- **Gradient** (painted design, dir 0x13, speed > 0) slides the colours along
  the wire with blending between dots: smooth, but it follows the zigzag and a
  light only cycles the colours it has on its dots. Listing extra colours with no
  dots does nothing.
- **Cycle** (dir 0x02) on a painted rainbow shuffled colours in place and looked
  worse than streaming.

## Open questions

- Movement within an area (Chase-style templates in the app use it), and the enter/exit flag.
- Mode 3 (lit/gap runs), and how several brightness entries combine.
- What the two brightness holds count in, and why 190 with long holds looked static.
