<p align="center"><a href="https://blossom.tyranny.me"><img alt="Blossom" src=".github/banner.png" width="1280"></a></p>

<p align="center">
  <a href="https://github.com/tyrannyme/blossom/actions/workflows/ci.yml"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/tyrannyme/blossom/ci.svg?variant=outline&amp;size=sm&amp;font=geist&amp;mode=dark"><img alt="CI status" src="https://shieldcn.dev/github/tyrannyme/blossom/ci.svg?variant=outline&amp;size=sm&amp;font=geist&amp;mode=light"></picture></a>
  <a href="https://blossom.tyranny.me"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/badge/site-blossom.tyranny.me.svg?variant=outline&amp;size=sm&amp;font=geist&amp;logo=googlechrome&amp;mode=dark"><img alt="Website: blossom.tyranny.me" src="https://shieldcn.dev/badge/site-blossom.tyranny.me.svg?variant=outline&amp;size=sm&amp;font=geist&amp;logo=googlechrome&amp;mode=light"></picture></a>
  <a href="LICENSE"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/badge/license-MIT-71717A.svg?variant=secondary&amp;size=sm&amp;font=geist&amp;mode=dark"><img alt="MIT license" src="https://shieldcn.dev/badge/license-MIT-71717A.svg?variant=secondary&amp;size=sm&amp;font=geist&amp;mode=light"></picture></a>
</p>

**[Open Blossom](https://blossom.tyranny.me)** to paint with a mouse, pen or touch.
Blossom lets you paint in your browser with nothing to install and keeps your work on your device.
It's free and needs no account.

[blossom.tyranny.me](https://blossom.tyranny.me) runs the latest version of `main` that passed CI.
There are no numbered releases.

**Back up your paintings.** Browsers can clear saved data. Click the flower to open the Sketchbook
and choose **Back up everything** to download a zip of your `.blossom` files and custom brushes.
Choose **Open a file** and select the zip to restore your paintings as new copies and add the brushes.

![Blue cosmos in Blossom, with the tools on the left and the color picker and layers on the right](docs/desktop.jpg)

_A script drew Blue cosmos with Blossom's brushes, without AI images or Assist._

## What you need

Use a current desktop or mobile browser with WebGL2 and OffscreenCanvas support in a web worker.
Without them, Blossom shows an error instead of the canvas. Automated browser tests run in Chromium
only.

The Sketchbook uses IndexedDB to save automatically. Only one tab can use it at a time. If Blossom
warns that it can't save your work, choose **Export** → **Blossom file** before closing the tab.
This keeps your layers and masks.

![Tablet layout with brush size and opacity on the left and layers on the right](docs/tablet.jpg)

<p align="center"><img alt="Phone layout with tools along the bottom" src="docs/phone.jpg" width="320"></p>

## Painting

- **Brushes.** Nine presets, from pencil to watercolor. Adjust the tip, spacing, flow, jitter,
  texture, tilt and pressure curve. Preview the changes on your last recorded stroke or draw a new
  one. Share a brush as a `.blossombrush` file.
- **Pen.** Adjust stabilization to steady a line. Pressure, tilt, the eraser end and the barrel
  button work when the pen and browser support them.
- **Layers.** 13 blend modes, nested groups with their own opacity and blend mode, clipping, alpha
  lock and masks you can paint on. Edit several layers together and undo the change in one step.
- **Selections.** Use the lasso, rectangle, ellipse or wand. Select by color or select the paint on
  a layer. Grow, shrink, soften or move the selection without moving the paint.
- **Edits.** Move, rotate, flip and scale artwork. Crop or resize the canvas. Preview changes to
  hue, saturation, lightness, levels and blur before applying them.
- **View.** Mirror the canvas, check values in grayscale or dim the workspace. These only change
  what you see on screen.

![The brush picker with all nine presets](docs/brushes.jpg)

![Blue cosmos in the dim workspace](docs/dim.jpg)

## Files

Start with a blank canvas or open an image. Paintings can be up to 8,192 pixels per side, subject
to your graphics hardware's texture limit. Export PNGs with a background color or transparency.

Blossom reads and writes PSD files with layers, groups and pixel masks. Keep the original PSD.
On import, Blossom converts text to pixels, reduces color to 8 bits per channel and skips adjustment
layers, layer effects and vector masks. It copies group masks onto individual layers, drops clipping
to whole groups and replaces unsupported blend modes.

We haven't tested PSD support with files saved by Photoshop yet. If a file opens incorrectly,
please [report what went wrong](https://github.com/tyrannyme/blossom/issues/new).

![New painting dialog with canvas shape, size, paper color and timelapse settings](docs/new-painting.jpg)

## History and timelapse

Blossom records edits and pen pressure by default. Open **History** to scrub through the painting
and see how many suggestions you accepted. You can pause or delete the recording for each painting.
In very long recordings, older edits become a single starting image.

**Export** → **Timelapse** replays your strokes as a video. Keep painting while it renders, then
preview it before downloading. Your browser needs to encode H.264 for MP4 or VP9 for WebM.

<p align="center"><img alt="History showing the recorded strokes and a slider to replay the painting" src="docs/history.png"></p>

<p align="center"><img alt="Timelapse of Blue cosmos, from the first background strokes to the fallen petals" src="docs/timelapse.webp"></p>

## Optional AI help

AI suggestions use your own OpenRouter key. You pay OpenRouter directly.

The **Assist** panel stays hidden until you open it. Connect [OpenRouter](https://openrouter.ai),
choose a model and describe a change. Use **Mark up** to draw directions that won't appear in
your painting.

Each request sends your prompt and an image through OpenRouter to the model. The image can include
the area around a selection or the whole painting. Blossom shows estimates for recommended models
and the actual cost when OpenRouter reports it. **Suggest when I pause** is off by default. Each
automatic request can cost money too. Blossom never retries a failed request on its own.

Preview a suggestion, change its opacity, hide it or discard it. Accept it to add a layer you can
mask, paint over or undo. You can paint behind line art.

<p align="center"><img alt="Eclipse Koi, a portrait with flowing hair, golden fish and an eclipse behind" src="docs/eclipse-koi.jpg" width="440"></p>

_Eclipse Koi began as a sketch and blocks of color. AI suggestions did most of the rendering._

**Before sharing a file**, remember that `.blossom` files and Sketchbook backups include recorded
history and prompts by default. To leave history out, choose **Export**, then **Blossom file**, and
turn off **Include how it was made**. Layer names and hidden layers are kept either way.

## Run your own copy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tyrannyme/blossom)

Blossom is a static site with no backend. It fits Cloudflare's free plan and needs no secrets.
To deploy by hand, follow the setup below, then run `pnpm run deploy` to publish to your own
Cloudflare account. For any other static host, run `pnpm build` and upload the contents of `dist/`.

## Development

You'll need Node.js 24 or newer and [pnpm](https://pnpm.io/installation).

```sh
git clone https://github.com/tyrannyme/blossom.git
cd blossom
pnpm install
pnpm dev
```

The dev server also listens on your local network. Run `pnpm check` for formatting, lint, types,
unit tests and browser tests. `pnpm bench` times the painting engine and prints a fingerprint of
what each test painted.

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and checks, [AGENTS.md](AGENTS.md) for how the
painting engine works and [SECURITY.md](SECURITY.md) for reporting security issues.

## License

[MIT](LICENSE).
