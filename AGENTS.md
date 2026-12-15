# Blossom

Blossom is a painting app that runs in the browser. It is for people who draw, and it has to be
worth using next to Photoshop, CLIP Studio Paint, or Procreate without any of the AI features. Judge
a change by what it is like to paint with.

A model can also continue your painting, on request or optionally when you pause. You preview the
suggestion on the canvas, then accept it as ordinary artwork, undoable like any other edit. It is a
static site with no backend, and generation uses the artist's own OpenRouter key. Accounts, servers,
and co-op are out of scope.

Nothing here is final, this file included. If something can be done better, change it and say why.
Do not ship a feature that is not solid.

## Architecture

- `src/engine` is the document: sparse premultiplied tiles, brushes, layers, selections, transforms,
  linear undo, and compositing. It uses no browser APIs, so pixel behavior can be tested exactly.
- `src/assist` is crop geometry, the OpenRouter adapter, OAuth, and the request lifecycle.
- `src/worker` runs the engine off the main thread, composites for display with WebGL2, and keeps
  the painting and its edit log in IndexedDB.
- `src/input` turns Pointer Events into strokes and navigation, including the stabilizer.
- `src/app/studio.ts` is the application, outside React. `src/ui` only renders its store and calls
  its methods. Pointer samples and pixels never pass through React.

On phones and tablets the interface is floating frosted pills, labelled edge sliders, a layer rail
with thumbnails, and a single console on phones. It is plain CSS with self-hosted fonts.

Rules that keep this reliable:

- Speed never changes a pixel. Every fast path in the engine sits beside a test that holds it, byte
  for byte, to the plain code it replaced: `brush-oracle.ts` is the brush as first written, the
  `*.exact.test.ts` files keep the old selection, fill, adjustment, and Assist code, and
  `old-codec.reference.ts` the old file writing. `pnpm bench` prints a fingerprint of what each job
  painted beside how long it took. A change that moves a fingerprint is a change to the painting.
- CPU tiles are the source of truth. `Painting.composite` defines export and model input.
- Zoomed out, the screen reads smaller copies of the painting. Only the part under a change is
  redrawn, and only in the one or two copies the view reads (`#refreshSmall`), since rebuilding all
  of them costs as much as the whole painting on every frame of a stroke. The rest wait until a
  view needs them. A browser that will not draw one size of a texture from another is found out at
  startup, and gets the driver's own mipmaps instead.
- The GPU composites a disposable copy for display, because measurement showed it about 20 times
  faster on a low-end GPU. `debug.parity` must stay at zero, since the screen has to match
  what gets exported. Losing the context loses nothing.
- Tiles and the document naming them commit in one IndexedDB transaction, so a save is never partial.
  One tab at a time owns the Sketchbook, and undo history lasts while a painting stays open.
- The Sketchbook holds every painting, and nothing is ever replaced (`Library` in `storage.ts`). Each
  painting has its own document, tiles, and prefixed log, and all of it goes in one transaction when
  deleted. Reopening goes straight to the last painting, so the Sketchbook is a place, not a gate. An
  untouched blank sheet is dropped on the way out, and a backup is a zip of `.blossom` files that
  Open restores.
- A painting that could not be saved is the only copy, so nothing replaces it until the artist agrees
  (`replaceCurrent` throws `UNSAVED`). Whatever replaces it is read first, so one that will not open
  costs nothing, and a painting that cannot be read stays in the Sketchbook. `e2e/safekeeping.spec.ts`
  breaks storage on purpose to hold this.
- Each save notes where the recording was (`logPosition`), since the two are written separately. On
  opening, edits the painting never had are dropped from the log, and a log missing some gets a
  picture of the painting.
- Committed tiles are immutable. Undo holds references to them and replays nothing.
- Because of that, a composite on the CPU is kept a tile at a time for as long as the same tiles go
  into it (`#composed`). The bucket, the wand, the eyedropper, an export, and an Assist capture only
  pay for what changed since the last of them, and the bucket and wand composite only the tiles
  their region reaches (`#everyLayer`). Nothing is kept while a stroke or a transform is rewriting
  tiles where they stand.
- A mark works out only the pixels it can change: the rows of its outline, less any pixel already as
  dark as the mark can make it. It notes which pixels came out different (`changedFrom`), and only
  those are blended onto the layer. That blend waits until something looks (`#settleStroke`), so on
  a device that gets several batches of samples between frames they share one pass. Anything new
  that reads a layer's tiles during a stroke has to come through `layers`, `compositeStack`, or
  `snapshot`, which settle it first.
- Results are placed by the mapping recorded at capture, never by the current view.
- Blend modes and clipping are defined by `src/engine/blend.ts` and matched by a shader in the
  presenter, with the modes in the same order. The GPU may round differently by a level or two when
  partial opacities or blend modes stack, and `debug.parity` tests hold it to that.
- PSD is an exchange format, and `.blossom` is the native one. Groups and pixel masks come across
  as groups and masks, text rasterizes, and adjustment layers, effects, and vector masks are left
  out. A group mask has nowhere to live, so it is copied onto the layers inside it. Pixels reduce
  to 8 bits, and import tells the artist what did not come across. It is tested against files written by
  `ag-psd`, not yet against files from Photoshop.
- A tile is compressed once (`tile-codec.ts`), and the autosave, a `.blossom` file, and the timelapse
  log are all handed the same bytes, because a committed tile never changes. Tiles read from storage
  or a file keep the bytes they came from, so saving them elsewhere compresses nothing, and the
  inflater (`pixel-inflate.ts`) notes whether those bytes can be joined, by reading them. What is
  written is ordinary raw DEFLATE that every earlier version reads, from an encoder of our own
  (`pixel-deflate.ts`) that finds runs of one color a pixel at a time. Every tile's stream ends on a
  byte with no final block, so a log's starting picture is those streams laid end to end.
  `old-codec.reference.ts` is how it was all written before, and `compatibility.test.ts` holds the
  two to each other in both directions. Never compress a tile with fflate's streaming deflate, which
  writes unreadable data for some tiles, at every level.
- Compressing on the painting thread always gives way every few milliseconds, including the picture
  a log starts from, which is noted in an instant (`captureBase`) and packed afterwards.
- A result is a real layer, not a picture on paper. Models that can return transparency do, because
  only they can tell white cloth from white paper, and it costs about three times as much, so
  automatic suggestions skip it. Line art is always taken as ink alone (`matte.ts`), so every shape
  stays open to paint behind it. A result that redraws most of the paint under it stands alone. A
  small edit keeps only its changes, and covers paint only where it really removed it.
- Layers live in a tree of groups, and every layer keeps `folder` only so old logs replay (`migrateFolders`
  turns the rest into groups when a painting opens). A new group is Pass through at full opacity, which
  is drawn as if the group were not there, so organizing never changes a painting. A group that blends
  or fades is composited as a unit, on the CPU into 8-bit tiles to match the GPU's scratch tile, one
  per level of nesting. Anything done to several layers is one undo step (`#batch`).
- A layer mask is a sparse tile map with a fill for everywhere unpainted, so brushes, undo, and files
  all treat it as tiles. Painting goes through `Surface`, so anything that writes tiles works on a mask.
  A mask moves with its layer in a transform. Alpha lock keeps a layer's alpha, so the eraser refuses.
- At desktop sizes with a mouse or pen the workspace is docked (`desktop.tsx`). The floating pills
  stay for phones and tablets. Browser tests default to a width that shows the pills, and
  `e2e/desktop.spec.ts` covers the docked layout.
- Every painting has a background chosen when it is created: a color or nothing (`Painting.paper`).
  The canvas, blend modes, saved files, what a model sees, how its result is cut out, and the bucket
  all read that one setting, and it changes later as an ordinary undoable edit. A transparent
  painting really has no paper, and is shown to a model on white. Export starts from the painting's
  background and can differ for one image.
- Everything done to a painting is recorded in its journal, saved with it. Commands are logged as
  they are sent, so a new edit cannot be forgotten. A trace export adds the images a model saw this
  session, and never holds the key.
- A timelapse is a replay. Every edit is logged with its pen samples, and the video is repainted from
  that log in its own worker, so painting never waits and strokes are seen forming. Live editing and
  replay share `applyEdit`, and live strokes use the same rounded samples the log stores, so a replay
  matches exactly, which `e2e/replay.spec.ts` holds it to. Any new edit has to be logged the same way.
  A video always ends on the real painting, since later brush changes can alter an old replay. Past
  the size ceilings the older half of a log collapses into a starting image. Sharing a file shares its
  history, so "Save copy without history" and a per-painting off switch exist for that.
- Pausing a recording drops a picture of the whole painting into the log when it resumes (`rebase`), so
  a replay stays exact with a jump in it. History reports what was recorded (strokes, sittings,
  images, suggestions) and says when part of the painting was not, because it is a record and not proof of who made something.
- Mirror view, value check, and the dim workspace change only what the screen shows. Exports, covers,
  and models never see them.
- A brush is plain data (`BrushProfile` in `brush-profile.ts`), held to its limits on the way in, so
  a shared file or a log can never ask for an impossible brush. Every stroke carries its resolved
  settings, so editing or deleting a brush can never change a painting. A stroke with no settings
  is from before brushes could be edited, and paints with `LEGACY_PROFILES`, which must never
  change. `brush-legacy.test.ts` holds them to hashes taken from that engine. Smudge has one tip.
  Built-in brushes are never edited: the first change makes a copy, and the collection lives in the
  browser, apart from any painting.
- Hue, saturation, levels, and blur act on one layer under the selection, and Apply is one undo step.
  Hue, saturation, and levels preview in a shader (`adjust.ts` defines them, the presenter matches
  to within a few levels, and `debug.adjustParity` tests it), since one pixel at a time is cheap on a
  low-end GPU at any size. Blur needs neighbors, so it previews on the CPU over only what is on
  screen, shrunk when the area is huge, and Apply always does the whole layer at full size. A preview
  is a separate input to the display stack and never touches the layer, so Cancel has nothing to undo.
  Hue uses an HSL rotation with no trigonometry, and blur is arithmetic, so a replay is exact.
  An adjustment is about color and paint, so it refuses with a notice while the mask is what brushes
  land on, and on anything locked or hidden, including by a parent group. Blur on an alpha-locked
  layer keeps the layer's alpha and changes only color.
- Canvas size and scale change every layer as one undo step, keeping locked and hidden layers in
  step. Paint moved off the canvas is removed, with undo the only way back. `canvas.cutOff` is what
  lets the dialog say so before it happens. The live worker rebuilds the Presenter whenever a size
  changes, including from undo and redo, and the view fits the new sheet afterward. A suggestion made
  for the old size is dropped, since its mapping no longer means anything.
- A video has one size, so it takes the shape the painting ended on. Earlier parts of a differently
  shaped painting are shown whole, centered on the workspace field, so a crop or added space can be
  seen happening. The filmstrip has no fixed frame, so each picture keeps its own shape.
- A canvas change carries each layer's mask with it. A mask's absent tiles are its fill, not empty,
  so `offsetMask` and `scaleMask` keep unpainted areas sparse and fill reaches every new pixel. An
  undo of a canvas change rewrites tile maps in place, because other history steps hold the same
  mask objects. A base image (a log's start, a rebase, a collapse) carries the selection and whether
  edits land on the mask, since neither is in a saved painting and the next edit in the log depends
  on both.
- A selection is a coverage mask, not a shape, so what edits obey and the outline on screen cannot
  disagree. It is part of undo history but not of a saved painting. Brushes, the eraser, suggestions,
  and transforms all respect it. A suggestion is clipped by the selection from when it was requested.
  A press inside the marquee in New mode drags it, by whole pixels and only as far as the painting's
  edge, without touching any paint. Holding Shift or Alt, or pressing outside, still draws.
- A transform previews by writing the lifted artwork into scratch tiles in the layer itself, so the
  preview is what committing produces, at any layer opacity. Each frame puts back and reports only
  what differs from the frame before, so dragging a small piece of a large layer costs the piece. Saving keeps using the original tiles
  until the commit, which is one undo step. Only the newest position is drawn each frame, and anything
  else the artist does commits first, so nothing has to be blocked. Whole-pixel moves and flips copy
  exactly. Art moved off the painting is gone once committed.
- Models redraw the whole image, softening lines they did not mean to touch. Continue keeps only the
  pixels that really changed (`changeMask`), so accepting a bow adds a bow. It checks both directions
  so removals survive, which simply thresholding changed pixels would not. Refine
  and Texture exist to repaint, so they keep everything. Changes are judged at the size the model
  worked in, because it drifts by its own pixels, and removals compare whole colors.
- What a request may change: a selection if there is one, otherwise everything on screen for a
  prompted Continue or any marks, and otherwise a close crop around recent strokes. A fixed box
  around the last stroke is what made "finish her hair" fail, with visible rectangular seams.
- Marks are directions for the model, drawn with Mark up. They exist on screen and in the image
  sent, and never in the painting, an export, or the main undo history. Results are judged against
  the bare painting. Directions scrawled with an ordinary brush also work, because the prompt tells
  the model to read loud markup as directions and keep anything that belongs to the picture.
- The prompt leads with the artist's words. Its sentences were chosen by testing real models, so
  test real models before changing them.
- Nothing moves when state changes. A control or canvas shifting under a raised pen turns the next
  stroke into an accident, so anything that comes and goes has reserved space or floats, and
  `e2e/desktop.spec.ts` measures it. Popups animate in from whatever opened them.
- Every action has a pointer route as well as any key: a right-click or long-press menu, a visible
  button, or both. Windows reports a pen held still as a right-click, so a menu never opens during
  a stroke. Selects, the model picker, switches, and dialogs are ours, not the browser's.
- A suggestion has been paid for, so painting hides it rather than discarding it, and only the artist
  or a new request replaces one. Automatic mode shows it again at the next pause instead of paying
  for another.
- Blossom is a complete painting app without Assist. It stays off screen until the artist asks for it
  or connects a key, and that choice is remembered (`assistVisible`). Nothing about models or prices
  appears before then.
- A request is never retried automatically, because a retry can bill twice. Automatic suggestions
  are off by default, run one at a time, and turn themselves off on any failure.
- Browser code must work over plain LAN HTTP, where `crypto.subtle` and `crypto.randomUUID` are
  missing. OAuth falls back to a pasted key there.

## Commands

```bash
pnpm dev          # Binds 0.0.0.0 for testing on other devices
pnpm check        # Format, lint, types, unit tests, and browser tests
pnpm exec vitest run --since-last-run  # After a change: only the unit tests it affects. `pnpm test` once before you finish
pnpm bench        # Times the engine and fingerprints what it painted. BENCH_ONLY=stroke,fill narrows it
pnpm bench:browser # Times the whole app in Chrome on this machine's GPU
node bench/ab.mjs ../other-checkout          # This checkout against another, turn about
node bench/ab.mjs ../other-checkout browser  # The same for the whole app
node bench/chart.mjs                         # Draws what ab.mjs measured, into bench/results
pnpm test:real    # Spends one real request. Needs OPENROUTER_KEY_FILE
pnpm test:compare # Spends one request per model and fixture. Needs COMPARE_MODELS and COMPARE_BUDGET
```

Only spend on a key when its owner agreed to that spend. `COMPARE_FAKE=1 COMPARE_MODELS=a/x,a/fails`
tests the comparison harness for free. `SOFTWARE_GL=1` runs browser tests on machines without a GPU.

Measure speed in a bundle, never under the test runner. Vitest turns every imported constant into a
lookup, which makes a loop over pixels look several times slower than what ships, and has sent an
optimization after a cost that was not there. `bench/run.mjs` bundles a benchmark the way the app is
bundled. Other work on the machine moves timings by half, so compare two versions by running them
turn about and keeping the quietest round of each, which is what `bench/ab.mjs` does. Rust compiled to WebAssembly was tried for the pixel loops
and was no faster than V8, so the engine stays one language.

Do not use `npx`, `pnpm dlx`, or anything else that downloads and runs a package.

Browser tests fake only OpenRouter's responses, and run against a production build that also exposes
`window.studio`. They prove behavior, not feel: pen and touch quality need real hardware, namely a
pen display, a phone, and Safari.

The site is static files. `wrangler.jsonc` puts a copy on anyone's own Cloudflare account, and
`wrangler.production.jsonc` is `blossom.tyranny.me`, which `.github/workflows/deploy.yml` deploys
after CI passes on `main`. `vite.config.ts` writes `licenses.txt`, the license of every package the
app ships.
