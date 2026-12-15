import type { Adjustment } from "../engine/adjust";
import { BLEND_MODES, blendIndex } from "../engine/blend";
import { unionRect, type Rect } from "../engine/geometry";
import {
  PASS_THROUGH,
  type CompositeLayer,
  type CompositeNode,
  type Paper,
} from "../engine/painting";
import { forEachTile, TILE_BYTES, TILE_SIZE, tileKey, type Tile } from "../engine/tiles";
import type { Selection } from "../engine/selection";
import { clipMatrix, type View } from "../input/view";

const TILE_VERTEX_SHADER = `#version 300 es
uniform vec2 origin;
uniform vec2 documentSize;
out vec2 uv;
out vec2 docPosition;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
  uv = corner;
  docPosition = origin + corner * ${TILE_SIZE}.0;
  gl_Position = vec4(docPosition / documentSize * 2.0 - 1.0, 0.0, 1.0);
}`;

/**
 * The same color math as src/engine/adjust.ts, which defines the result. Hue, saturation, lightness,
 * and levels show here instantly at any painting size, since they only ever need one pixel at a time.
 */
const ADJUST_FUNCTIONS = `
uniform int adjustKind;
uniform vec4 adjustA;
uniform vec2 adjustB;
uniform bool adjustSelected;
uniform sampler2D adjustMask;
uniform vec4 adjustRect;
in vec2 docPosition;

float adjustCoverage() {
  if (!adjustSelected) return 1.0;
  vec2 place = (docPosition - adjustRect.xy) / adjustRect.zw;
  if (place.x < 0.0 || place.y < 0.0 || place.x >= 1.0 || place.y >= 1.0) return 0.0;
  return texture(adjustMask, place).r;
}
float hueChannel(float p, float q, float t) {
  float h = t;
  if (h < 0.0) h += 1.0;
  if (h > 1.0) h -= 1.0;
  if (h < 1.0 / 6.0) return p + (q - p) * 6.0 * h;
  if (h < 0.5) return q;
  if (h < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - h) * 6.0;
  return p;
}
vec3 adjustHsl(vec3 c) {
  float hue = adjustA.x;
  float saturation = adjustA.y;
  float lightness = adjustA.z;
  vec3 rgb = c;
  if (hue != 0.0 || saturation != 0.0) {
    float high = max(c.r, max(c.g, c.b));
    float low = min(c.r, min(c.g, c.b));
    if (high != low) {
      float light = (high + low) * 0.5;
      float spread = high - low;
      float sat = light > 0.5 ? spread / (2.0 - high - low) : spread / (high + low);
      float h;
      if (high == c.r) h = (c.g - c.b) / spread + (c.g < c.b ? 6.0 : 0.0);
      else if (high == c.g) h = (c.b - c.r) / spread + 2.0;
      else h = (c.r - c.g) / spread + 4.0;
      h = fract(h / 6.0 + hue / 360.0);
      sat = clamp(saturation < 0.0 ? sat * (1.0 + saturation) : sat * (1.0 + saturation * 2.0), 0.0, 1.0);
      float q = light < 0.5 ? light * (1.0 + sat) : light + sat - light * sat;
      float p = 2.0 * light - q;
      rgb = vec3(hueChannel(p, q, h + 1.0 / 3.0), hueChannel(p, q, h), hueChannel(p, q, h - 1.0 / 3.0));
    }
  }
  if (lightness < 0.0) rgb *= 1.0 + lightness;
  else if (lightness > 0.0) rgb += (vec3(1.0) - rgb) * lightness;
  return clamp(rgb, 0.0, 1.0);
}
float adjustLevelsChannel(float v) {
  float low = adjustA.x / 255.0;
  float span = max(1.0 / 255.0, (adjustA.z - adjustA.x) / 255.0);
  float adjusted = clamp((v - low) / span, 0.0, 1.0);
  if (adjustA.y != 1.0) adjusted = pow(adjusted, 1.0 / adjustA.y);
  return clamp((adjustB.x + adjusted * (adjustB.y - adjustB.x)) / 255.0, 0.0, 1.0);
}
vec4 adjustPaint(vec4 paint) {
  if (adjustKind == 0 || paint.a <= 0.0) return paint;
  float coverage = adjustCoverage();
  if (coverage <= 0.0) return paint;
  vec3 straight = paint.rgb / paint.a;
  vec3 changed = adjustKind == 1
    ? adjustHsl(straight)
    : vec3(adjustLevelsChannel(straight.r), adjustLevelsChannel(straight.g), adjustLevelsChannel(straight.b));
  return vec4(mix(paint.rgb, changed * paint.a, coverage), paint.a);
}
`;

const TILE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform float opacity;
in vec2 uv;
out vec4 color;
${ADJUST_FUNCTIONS}
void main() {
  color = adjustPaint(texture(image, uv)) * opacity;
}`;

const SHADOW_REACH_PX = 70;

/** The same formula as the engine's blendColor, which defines the painting. */
const SPECIAL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform sampler2D clipImage;
uniform sampler2D backdrop;
uniform sampler2D maskImage;
uniform sampler2D clipMaskImage;
uniform float opacity;
uniform float clipOpacity;
uniform bool clipped;
uniform bool masked;
uniform bool clipMasked;
uniform int mode;
in vec2 uv;
out vec4 color;
${ADJUST_FUNCTIONS}

float softLight(float b, float s) {
  if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b);
  float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
  return b + (2.0 * s - 1.0) * (d - b);
}
float hardLight(float b, float s) {
  return s <= 0.5 ? b * 2.0 * s : 1.0 - (1.0 - b) * (2.0 - 2.0 * s);
}
float separable(int m, float b, float s) {
  if (m == 1) return b * s;
  if (m == 2) return b + s - b * s;
  if (m == 3) return hardLight(s, b);
  if (m == 4) return softLight(b, s);
  if (m == 5) return hardLight(b, s);
  if (m == 6) {
    if (b == 0.0) return 0.0;
    return s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s));
  }
  if (m == 7) {
    if (b >= 1.0) return 1.0;
    return s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s);
  }
  if (m == 8) return min(1.0, b + s);
  if (m == 9) return min(b, s);
  if (m == 10) return max(b, s);
  return s;
}
float luminance(vec3 c) {
  return 0.3 * c.r + 0.59 * c.g + 0.11 * c.b;
}
vec3 setLuminance(vec3 c, float target) {
  vec3 shifted = c + (target - luminance(c));
  float low = min(shifted.r, min(shifted.g, shifted.b));
  float high = max(shifted.r, max(shifted.g, shifted.b));
  float scale = 1.0;
  if (low < 0.0) scale = target / (target - low);
  if (high > 1.0) scale = min(scale, (1.0 - target) / (high - target));
  return target + (shifted - target) * scale;
}
void main() {
  vec4 source = adjustPaint(texture(image, uv));
  vec4 under = texture(backdrop, uv);
  if (mode == ${BLEND_MODES.length}) {
    // A pass-through group at partial opacity: fade between what was below and its result.
    color = mix(under, source, opacity);
    return;
  }
  // Nothing below means there is nothing to blend with, so the layer shows as it is.
  vec3 below = under.a > 0.0 ? under.rgb / under.a : vec3(0.0);
  float amount = source.a * opacity;
  if (masked) amount *= texture(maskImage, uv).r;
  if (clipped) {
    amount *= texture(clipImage, uv).a * clipOpacity;
    if (clipMasked) amount *= texture(clipMaskImage, uv).r;
  }
  vec3 s = source.a > 0.0 ? source.rgb / source.a : vec3(0.0);
  vec3 blended;
  if (mode == 11) blended = setLuminance(s, luminance(below));
  else if (mode == 12) blended = setLuminance(below, luminance(s));
  else blended = vec3(
    separable(mode, below.r, s.r),
    separable(mode, below.g, s.g),
    separable(mode, below.b, s.b)
  );
  vec3 mixed = mix(s, blended, under.a);
  color = vec4(under.rgb * (1.0 - amount) + mixed * amount, amount + under.a * (1.0 - amount));
}`;

const PRESENT_VERTEX_SHADER = `#version 300 es
uniform mat3 matrix;
uniform vec2 size;
out vec2 uv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
  uv = corner;
  gl_Position = vec4((matrix * vec3(corner * size, 1.0)).xy, 0.0, 1.0);
}`;

const PRESENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform float checker;
uniform bool valueCheck;
in vec2 uv;
out vec4 color;
void main() {
  vec4 paint = texture(image, uv);
  if (checker > 0.0) {
    vec2 cell = floor(gl_FragCoord.xy / checker);
    float shade = mod(cell.x + cell.y, 2.0) < 1.0 ? 1.0 : 0.86;
    color = vec4(paint.rgb + vec3(shade) * (1.0 - paint.a), 1.0);
  } else {
    color = paint;
  }
  if (valueCheck) color.rgb = vec3(dot(color.rgb, vec3(0.2126, 0.7152, 0.0722)));
}`;

const SHADOW_VERTEX_SHADER = `#version 300 es
uniform mat3 matrix;
uniform vec2 size;
uniform float reach;
out vec2 position;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
  position = corner * (size + 2.0 * reach) - reach;
  gl_Position = vec4((matrix * vec3(position, 1.0)).xy, 0.0, 1.0);
}`;

const SHADOW_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float zoom;
in vec2 position;
out vec4 color;
void main() {
  vec2 outside = max(-position, position - size);
  float distance = length(max(outside, vec2(0.0))) * zoom;
  float wide = 1.0 - clamp(distance / ${SHADOW_REACH_PX}.0, 0.0, 1.0);
  float near = 1.0 - clamp(distance / 14.0, 0.0, 1.0);
  float alpha = 0.075 * wide * wide + 0.05 * near * near;
  color = vec4(vec3(0.059, 0.09, 0.165) * alpha, alpha);
}`;

/**
 * Fills one size of a texture from the size above it, each pixel the average of everything over it.
 * A size that is odd across has no clean halves, so three pixels share into each one below, by how
 * much of each lies over it. Averaging only two there would let a thin line fade in and out.
 */
const SHRINK_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const SHRINK_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform ivec2 from;
uniform ivec2 to;
out vec4 color;
vec3 shares(int source, int target, int at) {
  if (source == target) return vec3(1.0, 0.0, 0.0);
  if (source == target * 2) return vec3(0.5, 0.5, 0.0);
  return vec3(float(target - at), float(target), float(at + 1)) / float(source);
}
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec3 across = shares(from.x, to.x, at.x);
  vec3 down = shares(from.y, to.y, at.y);
  ivec2 start = ivec2(from.x == to.x ? at.x : at.x * 2, from.y == to.y ? at.y : at.y * 2);
  vec4 sum = vec4(0.0);
  for (int y = 0; y < 3; y += 1) {
    if (down[y] == 0.0) continue;
    for (int x = 0; x < 3; x += 1) {
      if (across[x] == 0.0) continue;
      sum += texelFetch(image, min(start + ivec2(x, y), from - 1), 0) * (across[x] * down[y]);
    }
  }
  color = sum;
}`;

const CHECKER_CSS_PX = 10;
/** A neutral surround, because a tinted one skews every color judged against it. */
export const LIGHT_FIELD = [0.945, 0.945, 0.953] as const;
export const DIM_FIELD = [0.161, 0.161, 0.176] as const;
/** A target, not a limit: tiles needed for the current frame are never evicted. */
const TILE_CACHE_BYTES = 256 * 1024 * 1024;
const TILE_RECT = { x: 0, y: 0, width: TILE_SIZE, height: TILE_SIZE };

/** Where drawing goes: the painting itself, or a scratch tile for a group's contents. */
interface Target {
  readonly framebuffer: WebGLFramebuffer | null;
  /** Where the target's corner is in the document. */
  readonly x: number;
  readonly y: number;
  readonly depth: number;
}

interface Scratch {
  readonly texture: WebGLTexture;
  readonly framebuffer: WebGLFramebuffer;
}

interface AdjustUniforms {
  readonly kind: WebGLUniformLocation | null;
  readonly a: WebGLUniformLocation | null;
  readonly b: WebGLUniformLocation | null;
  readonly selected: WebGLUniformLocation | null;
  readonly rect: WebGLUniformLocation | null;
}

/** Where a painting sits inside a video frame. Fills it unless the shapes differ. */
export interface FrameFit {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface CachedTile {
  readonly texture: WebGLTexture;
  frame: number;
}

/**
 * Composites and shows the painting on the GPU. Everything here is a disposable copy of the worker's
 * tiles. Committed tiles never change, so a texture is cached by tile identity, undo finds its old
 * textures still valid, and losing the context costs only a re-upload.
 */
export class Presenter {
  readonly #gl: WebGL2RenderingContext;
  readonly #documentWidth: number;
  readonly #documentHeight: number;
  readonly #tiles = new Map<Tile, CachedTile>();
  readonly #pendingWrites = new Map<Tile, Rect>();
  #tileProgram: WebGLProgram | null = null;
  #presentProgram: WebGLProgram | null = null;
  #shadowProgram: WebGLProgram | null = null;
  #shadowMatrix: WebGLUniformLocation | null = null;
  #shadowReach: WebGLUniformLocation | null = null;
  #shadowZoom: WebGLUniformLocation | null = null;
  #originLocation: WebGLUniformLocation | null = null;
  #specialProgram: WebGLProgram | null = null;
  #specialOrigin: WebGLUniformLocation | null = null;
  #specialOpacity: WebGLUniformLocation | null = null;
  #specialClipOpacity: WebGLUniformLocation | null = null;
  #specialClipped: WebGLUniformLocation | null = null;
  #specialMasked: WebGLUniformLocation | null = null;
  #specialClipMasked: WebGLUniformLocation | null = null;
  #specialMode: WebGLUniformLocation | null = null;
  #backdropTexture: WebGLTexture | null = null;
  #adjustTile: AdjustUniforms | null = null;
  #adjustSpecial: AdjustUniforms | null = null;
  #adjustMaskTexture: WebGLTexture | null = null;
  #adjustMaskSource: Selection | null = null;
  #opacityLocation: WebGLUniformLocation | null = null;
  #matrixLocation: WebGLUniformLocation | null = null;
  #checkerLocation: WebGLUniformLocation | null = null;
  #valueCheckLocation: WebGLUniformLocation | null = null;
  #valueCheck = false;
  #field: readonly [number, number, number] = LIGHT_FIELD;
  #transparent = false;
  #frameTarget: WebGLTexture | null = null;
  #frameBuffer: WebGLFramebuffer | null = null;
  #documentTexture: WebGLTexture | null = null;
  #framebuffer: WebGLFramebuffer | null = null;
  #shrinkProgram: WebGLProgram | null = null;
  #shrinkFrom: WebGLUniformLocation | null = null;
  #shrinkTo: WebGLUniformLocation | null = null;
  /** One framebuffer for each smaller copy of the painting, so none has to be set up per frame. */
  #shrinkTargets: WebGLFramebuffer[] = [];
  /** Whether this GPU lets one size of a texture be drawn from the size above it. */
  #canShrink = false;
  #levels = 1;
  /**
   * For each smaller copy, the part of the painting it is out of date for. A view only reads the
   * copy or two nearest its zoom, so the rest wait here until some view needs them.
   */
  #staleSmall: (Rect | null)[] = [];
  #frame = 0;
  /** One tile per level of group nesting, so groups cost no more memory for a larger painting. */
  #scratch: Scratch[] = [];
  #root: Target = { framebuffer: null, x: 0, y: 0, depth: 0 };

  constructor(gl: WebGL2RenderingContext, documentWidth: number, documentHeight: number) {
    this.#gl = gl;
    this.#documentWidth = documentWidth;
    this.#documentHeight = documentHeight;
    this.initialize();
  }

  /** Creates GPU resources. Also runs after a lost context is restored. */
  initialize(): void {
    const gl = this.#gl;
    this.#tiles.clear();
    this.#pendingWrites.clear();
    this.#frameTarget = null;
    this.#frameBuffer = null;
    this.#scratch = [];

    this.#tileProgram = this.#program(TILE_VERTEX_SHADER, TILE_FRAGMENT_SHADER);
    gl.useProgram(this.#tileProgram);
    gl.uniform2f(
      gl.getUniformLocation(this.#tileProgram, "documentSize"),
      this.#documentWidth,
      this.#documentHeight,
    );
    this.#originLocation = gl.getUniformLocation(this.#tileProgram, "origin");
    this.#opacityLocation = gl.getUniformLocation(this.#tileProgram, "opacity");
    this.#adjustTile = this.#adjustUniforms(this.#tileProgram);

    this.#specialProgram = this.#program(TILE_VERTEX_SHADER, SPECIAL_FRAGMENT_SHADER);
    gl.useProgram(this.#specialProgram);
    gl.uniform2f(
      gl.getUniformLocation(this.#specialProgram, "documentSize"),
      this.#documentWidth,
      this.#documentHeight,
    );
    gl.uniform1i(gl.getUniformLocation(this.#specialProgram, "image"), 0);
    gl.uniform1i(gl.getUniformLocation(this.#specialProgram, "clipImage"), 1);
    gl.uniform1i(gl.getUniformLocation(this.#specialProgram, "backdrop"), 2);
    gl.uniform1i(gl.getUniformLocation(this.#specialProgram, "maskImage"), 3);
    gl.uniform1i(gl.getUniformLocation(this.#specialProgram, "clipMaskImage"), 4);
    this.#specialOrigin = gl.getUniformLocation(this.#specialProgram, "origin");
    this.#specialOpacity = gl.getUniformLocation(this.#specialProgram, "opacity");
    this.#specialClipOpacity = gl.getUniformLocation(this.#specialProgram, "clipOpacity");
    this.#specialClipped = gl.getUniformLocation(this.#specialProgram, "clipped");
    this.#specialMasked = gl.getUniformLocation(this.#specialProgram, "masked");
    this.#specialClipMasked = gl.getUniformLocation(this.#specialProgram, "clipMasked");
    this.#specialMode = gl.getUniformLocation(this.#specialProgram, "mode");
    this.#adjustSpecial = this.#adjustUniforms(this.#specialProgram);

    this.#presentProgram = this.#program(PRESENT_VERTEX_SHADER, PRESENT_FRAGMENT_SHADER);
    gl.useProgram(this.#presentProgram);
    gl.uniform2f(
      gl.getUniformLocation(this.#presentProgram, "size"),
      this.#documentWidth,
      this.#documentHeight,
    );
    this.#matrixLocation = gl.getUniformLocation(this.#presentProgram, "matrix");
    this.#checkerLocation = gl.getUniformLocation(this.#presentProgram, "checker");
    this.#valueCheckLocation = gl.getUniformLocation(this.#presentProgram, "valueCheck");

    this.#shadowProgram = this.#program(SHADOW_VERTEX_SHADER, SHADOW_FRAGMENT_SHADER);
    gl.useProgram(this.#shadowProgram);
    gl.uniform2f(
      gl.getUniformLocation(this.#shadowProgram, "size"),
      this.#documentWidth,
      this.#documentHeight,
    );
    this.#shadowMatrix = gl.getUniformLocation(this.#shadowProgram, "matrix");
    this.#shadowReach = gl.getUniformLocation(this.#shadowProgram, "reach");
    this.#shadowZoom = gl.getUniformLocation(this.#shadowProgram, "zoom");

    this.#shrinkProgram = this.#program(SHRINK_VERTEX_SHADER, SHRINK_FRAGMENT_SHADER);
    this.#shrinkFrom = gl.getUniformLocation(this.#shrinkProgram, "from");
    this.#shrinkTo = gl.getUniformLocation(this.#shrinkProgram, "to");

    gl.bindVertexArray(gl.createVertexArray());
    gl.activeTexture(gl.TEXTURE0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const levels = Math.floor(Math.log2(Math.max(this.#documentWidth, this.#documentHeight))) + 1;
    this.#levels = levels;
    this.#canShrink = this.#testShrink();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, this.#documentWidth, this.#documentHeight);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.#documentTexture = texture;

    // One tile of what is already composited, since a shader cannot read the target it draws to.
    gl.activeTexture(gl.TEXTURE2);
    this.#backdropTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.#backdropTexture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, TILE_SIZE, TILE_SIZE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Units 0 to 4 hold a layer, its clip, what is below, and the two masks.
    gl.activeTexture(gl.TEXTURE5);
    this.#adjustMaskTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.#adjustMaskTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.#adjustMaskSource = null;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    this.#framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    this.#shrinkTargets = [];
    this.#staleSmall = [];
    const whole = { x: 0, y: 0, width: this.#documentWidth, height: this.#documentHeight };
    for (let level = 1; level < levels; level += 1) {
      const target = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level);
      this.#shrinkTargets[level] = target;
      this.#staleSmall[level] = whole;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /**
   * Tries drawing a small texture from the size above it, on a texture two pixels across, and looks
   * at what came out. Where a browser refuses, the whole chain is rebuilt the slow way instead.
   */
  #testShrink(): boolean {
    const gl = this.#gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 2, gl.RGBA8, 2, 2);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      2,
      2,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([200, 0, 0, 255, 100, 0, 0, 255, 100, 0, 0, 255, 0, 0, 0, 255]),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 1);
    while (gl.getError() !== gl.NO_ERROR) {
      // Whatever went wrong earlier is not this test's to answer for.
    }
    this.#beginShrinking(texture);
    this.#shrinkLevel(target, 1, 2, 2, { x: 0, y: 0, width: 2, height: 2 });
    const pixel = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    this.#endShrinking(2);
    const worked = gl.getError() === gl.NO_ERROR && Math.abs((pixel[0] as number) - 100) <= 1;
    gl.deleteFramebuffer(target);
    gl.deleteTexture(texture);
    return worked;
  }

  #beginShrinking(texture: WebGLTexture): void {
    const gl = this.#gl;
    gl.useProgram(this.#shrinkProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.disable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
  }

  /**
   * Redraws one smaller copy of the bound texture under one area, from the copy above it. `width`
   * and `height` are the size of the texture at full size, and `area` is in its pixels.
   */
  #shrinkLevel(
    target: WebGLFramebuffer,
    level: number,
    width: number,
    height: number,
    area: Rect,
  ): void {
    const gl = this.#gl;
    const fromWidth = Math.max(1, width >> (level - 1));
    const fromHeight = Math.max(1, height >> (level - 1));
    const toWidth = Math.max(1, width >> level);
    const toHeight = Math.max(1, height >> level);
    // Two pixels out on each side. A size that does not halve evenly shares its pixels unevenly,
    // and that has happened once for every level between here and full size.
    const left = Math.max(0, (area.x >> level) - 2);
    const top = Math.max(0, (area.y >> level) - 2);
    const right = Math.min(toWidth, Math.ceil((area.x + area.width) / 2 ** level) + 2);
    const bottom = Math.min(toHeight, Math.ceil((area.y + area.height) / 2 ** level) + 2);
    if (right <= left || bottom <= top) return;
    // Reading is held to the one level above, so the level being drawn is never read from.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, level - 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, level - 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.uniform2i(this.#shrinkFrom, fromWidth, fromHeight);
    gl.uniform2i(this.#shrinkTo, toWidth, toHeight);
    gl.viewport(0, 0, toWidth, toHeight);
    gl.scissor(left, top, right - left, bottom - top);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  #endShrinking(levels: number): void {
    const gl = this.#gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels - 1);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /**
   * Brings the smaller copies of the painting up to date, as far down as `deepest`, before anything
   * shows it zoomed out. Rebuilding all of them for every frame of a stroke costs as much as the
   * whole painting when only a brush's worth has changed, and a view reads only one or two of them.
   */
  #refreshSmall(deepest: number): void {
    const gl = this.#gl;
    const texture = this.#documentTexture;
    if (texture === null) return;
    const last = Math.min(deepest, this.#levels - 1);
    let begun = false;
    for (let level = 1; level <= last; level += 1) {
      const stale = this.#staleSmall[level];
      if (stale === null || stale === undefined) continue;
      if (!this.#canShrink) {
        // The driver can only rebuild every copy at once.
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.generateMipmap(gl.TEXTURE_2D);
        this.#staleSmall.fill(null);
        return;
      }
      if (!begun) this.#beginShrinking(texture);
      begun = true;
      this.#shrinkLevel(
        this.#shrinkTargets[level] as WebGLFramebuffer,
        level,
        this.#documentWidth,
        this.#documentHeight,
        stale,
      );
      this.#staleSmall[level] = null;
    }
    if (begun) this.#endShrinking(this.#levels);
  }

  #adjustUniforms(program: WebGLProgram): AdjustUniforms {
    const gl = this.#gl;
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, "adjustMask"), 5);
    gl.uniform1i(gl.getUniformLocation(program, "adjustKind"), 0);
    return {
      kind: gl.getUniformLocation(program, "adjustKind"),
      a: gl.getUniformLocation(program, "adjustA"),
      b: gl.getUniformLocation(program, "adjustB"),
      selected: gl.getUniformLocation(program, "adjustSelected"),
      rect: gl.getUniformLocation(program, "adjustRect"),
    };
  }

  /** Sets what the layer being drawn shows, or nothing. Only shaders' current programs see it. */
  #setAdjust(uniforms: AdjustUniforms | null, adjust: CompositeLayer["adjust"]): void {
    const gl = this.#gl;
    if (uniforms === null) return;
    const adjustment: Adjustment | undefined = adjust?.adjustment;
    if (adjustment === undefined || adjustment.kind === "blur") {
      gl.uniform1i(uniforms.kind, 0);
      return;
    }
    if (adjustment.kind === "hsl") {
      gl.uniform1i(uniforms.kind, 1);
      gl.uniform4f(uniforms.a, adjustment.hue, adjustment.saturation, adjustment.lightness, 0);
    } else {
      gl.uniform1i(uniforms.kind, 2);
      gl.uniform4f(uniforms.a, adjustment.black, adjustment.gamma, adjustment.white, 0);
      gl.uniform2f(uniforms.b, adjustment.outputBlack, adjustment.outputWhite);
    }
    const selection = adjust?.selection ?? null;
    gl.uniform1i(uniforms.selected, selection === null ? 0 : 1);
    if (selection !== null) {
      const { bounds } = selection;
      gl.uniform4f(uniforms.rect, bounds.x, bounds.y, bounds.width, bounds.height);
      this.#bindAdjustMask(selection);
    }
  }

  #bindAdjustMask(selection: Selection): void {
    if (this.#adjustMaskSource === selection) return;
    const gl = this.#gl;
    this.#adjustMaskSource = selection;
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, this.#adjustMaskTexture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      selection.bounds.width,
      selection.bounds.height,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      selection.mask,
    );
    gl.activeTexture(gl.TEXTURE0);
  }

  #program(vertexSource: string, fragmentSource: string): WebGLProgram {
    const gl = this.#gl;
    const program = gl.createProgram();
    for (const [kind, source] of [
      [gl.VERTEX_SHADER, vertexSource],
      [gl.FRAGMENT_SHADER, fragmentSource],
    ] as const) {
      const shader = gl.createShader(kind);
      if (shader === null) throw new Error("WebGL could not create a shader.");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw new Error(`WebGL could not link a program: ${gl.getProgramInfoLog(program)}`);
    }
    return program;
  }

  /** Frees GPU memory when the painting is replaced. */
  dispose(): void {
    const gl = this.#gl;
    for (const { texture } of this.#tiles.values()) gl.deleteTexture(texture);
    this.#tiles.clear();
    this.#pendingWrites.clear();
    for (const { texture, framebuffer } of this.#scratch) {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
    }
    this.#scratch = [];
    gl.deleteTexture(this.#documentTexture);
    gl.deleteTexture(this.#frameTarget);
    gl.deleteFramebuffer(this.#framebuffer);
    gl.deleteFramebuffer(this.#frameBuffer);
    for (const target of this.#shrinkTargets) gl.deleteFramebuffer(target ?? null);
    this.#shrinkTargets = [];
    gl.deleteProgram(this.#shrinkProgram);
    gl.deleteTexture(this.#backdropTexture);
    gl.deleteTexture(this.#adjustMaskTexture);
    gl.deleteProgram(this.#tileProgram);
    gl.deleteProgram(this.#specialProgram);
    gl.deleteProgram(this.#presentProgram);
    gl.deleteProgram(this.#shadowProgram);
  }

  /** Records that the engine changed part of a tile, so its texture catches up before next use. */
  noteTileWrite(tile: Tile, rect: Rect): void {
    if (!this.#tiles.has(tile)) return;
    const current = this.#pendingWrites.get(tile);
    if (current === undefined) {
      this.#pendingWrites.set(tile, rect);
      return;
    }
    const x = Math.min(current.x, rect.x);
    const y = Math.min(current.y, rect.y);
    this.#pendingWrites.set(tile, {
      x,
      y,
      width: Math.max(current.x + current.width, rect.x + rect.width) - x,
      height: Math.max(current.y + current.height, rect.y + rect.height) - y,
    });
  }

  #textureFor(tile: Tile): WebGLTexture {
    const gl = this.#gl;
    const cached = this.#tiles.get(tile);
    if (cached !== undefined) {
      gl.bindTexture(gl.TEXTURE_2D, cached.texture);
      const write = this.#pendingWrites.get(tile);
      if (write !== undefined) {
        this.#pendingWrites.delete(tile);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, TILE_SIZE);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, write.x);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, write.y);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          write.x,
          write.y,
          write.width,
          write.height,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          tile,
        );
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      }
      // Reinserting keeps the map in least-recently-used order.
      this.#tiles.delete(tile);
      this.#tiles.set(tile, cached);
      cached.frame = this.#frame;
      return cached.texture;
    }
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, TILE_SIZE, TILE_SIZE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TILE_SIZE, TILE_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, tile);
    this.#tiles.set(tile, { texture, frame: this.#frame });
    return texture;
  }

  #evict(): void {
    let excess = this.#tiles.size * TILE_BYTES - TILE_CACHE_BYTES;
    if (excess <= 0) return;
    for (const [tile, cached] of this.#tiles) {
      if (excess <= 0 || cached.frame === this.#frame) break;
      this.#gl.deleteTexture(cached.texture);
      this.#tiles.delete(tile);
      this.#pendingWrites.delete(tile);
      excess -= TILE_BYTES;
    }
  }

  /** Recomposites an area of the document texture from the layer stack over the paper. */
  compose(area: Rect, stack: readonly CompositeNode[], paper: Paper): void {
    const gl = this.#gl;
    this.#frame += 1;
    this.#root = { framebuffer: this.#framebuffer, x: 0, y: 0, depth: 0 };
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#framebuffer);
    gl.viewport(0, 0, this.#documentWidth, this.#documentHeight);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(area.x, area.y, area.width, area.height);
    this.#transparent = paper === null;
    if (paper === null) gl.clearColor(0, 0, 0, 0);
    else gl.clearColor(paper[0] / 255, paper[1] / 255, paper[2] / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    this.#drawStack(stack, area, this.#root);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let level = 1; level < this.#levels; level += 1) {
      this.#staleSmall[level] = unionRect(this.#staleSmall[level] ?? null, area);
    }
    this.#evict();
  }

  #drawStack(stack: readonly CompositeNode[], area: Rect, target: Target): void {
    for (const node of stack) {
      if (node.kind === "group") this.#drawGroup(node, area, target);
      else this.#drawLayer(node, area, target);
    }
  }

  #drawLayer(layer: CompositeLayer, area: Rect, target: Target): void {
    const gl = this.#gl;
    const { tiles, opacity } = layer;
    if (opacity <= 0 || tiles.size === 0) return;
    if (layer.blend !== "normal" || layer.clip !== null || layer.mask !== null) {
      this.#composeSpecial(area, layer, target);
      return;
    }
    gl.useProgram(this.#tileProgram);
    gl.uniform1f(this.#opacityLocation, opacity);
    this.#setAdjust(this.#adjustTile, layer.adjust);
    forEachTile(area, (column, row) => {
      const tile = tiles.get(tileKey(column, row));
      if (tile === undefined) return;
      this.#textureFor(tile);
      gl.uniform2f(this.#originLocation, column * TILE_SIZE, row * TILE_SIZE);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    });
  }

  /** Each tile of a group is drawn into a scratch tile and then onto wherever the group goes. */
  #drawGroup(group: CompositeNode & { readonly kind: "group" }, area: Rect, target: Target): void {
    const gl = this.#gl;
    forEachTile(area, (column, row) => {
      const key = tileKey(column, row);
      if (!hasPaint(group.children, key)) return;
      const x = column * TILE_SIZE;
      const y = row * TILE_SIZE;
      const scratch = this.#scratchTile(target.depth);
      const inner: Target = {
        framebuffer: scratch.framebuffer,
        x,
        y,
        depth: target.depth + 1,
      };
      const width = Math.min(TILE_SIZE, this.#documentWidth - x);
      const height = Math.min(TILE_SIZE, this.#documentHeight - y);
      if (group.blend === PASS_THROUGH) {
        // Starts from what is below, so the layers inside can blend with it.
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, scratch.texture);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, x - target.x, y - target.y, width, height);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.framebuffer);
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(-x, -y, this.#documentWidth, this.#documentHeight);
      if (group.blend !== PASS_THROUGH) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.enable(gl.BLEND);
      this.#drawStack(group.children, { ...TILE_RECT, x, y }, inner);
      this.#useTarget(target);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, scratch.texture);
      if (group.blend === "normal") {
        gl.enable(gl.BLEND);
        gl.useProgram(this.#tileProgram);
        gl.uniform1f(this.#opacityLocation, group.opacity);
        // The scratch tile is already adjusted, if something inside it was.
        this.#setAdjust(this.#adjustTile, undefined);
        gl.uniform2f(this.#originLocation, x, y);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        return;
      }
      gl.disable(gl.BLEND);
      gl.useProgram(this.#specialProgram);
      gl.uniform1f(this.#specialOpacity, group.opacity);
      gl.uniform1i(
        this.#specialMode,
        group.blend === PASS_THROUGH ? BLEND_MODES.length : blendIndex(group.blend),
      );
      gl.uniform1i(this.#specialClipped, 0);
      gl.uniform1i(this.#specialMasked, 0);
      gl.uniform1i(this.#specialClipMasked, 0);
      this.#setAdjust(this.#adjustSpecial, undefined);
      gl.activeTexture(gl.TEXTURE2);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, x - target.x, y - target.y, width, height);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform2f(this.#specialOrigin, x, y);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
    });
  }

  #useTarget(target: Target): void {
    const gl = this.#gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(-target.x, -target.y, this.#documentWidth, this.#documentHeight);
    if (target.depth === 0) gl.enable(gl.SCISSOR_TEST);
  }

  #scratchTile(depth: number): Scratch {
    const gl = this.#gl;
    const existing = this.#scratch[depth];
    if (existing !== undefined) return existing;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, TILE_SIZE, TILE_SIZE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const scratch = { texture, framebuffer };
    this.#scratch[depth] = scratch;
    return scratch;
  }

  /** Blend modes need the pixels below, so each tile copies them out and replaces them. */
  #composeSpecial(
    area: Rect,
    { tiles, opacity, blend, clip, mask: layerMask, adjust }: CompositeLayer,
    target: Target,
  ): void {
    const gl = this.#gl;
    gl.disable(gl.BLEND);
    gl.useProgram(this.#specialProgram);
    gl.uniform1f(this.#specialOpacity, opacity);
    gl.uniform1i(this.#specialMode, blendIndex(blend));
    gl.uniform1i(this.#specialClipped, clip === null ? 0 : 1);
    gl.uniform1f(this.#specialClipOpacity, clip?.opacity ?? 1);
    this.#setAdjust(this.#adjustSpecial, adjust);
    forEachTile(area, (column, row) => {
      const key = tileKey(column, row);
      const tile = tiles.get(key);
      if (tile === undefined) return;
      const mask = clip?.tiles.get(key);
      if (clip !== null && mask === undefined) return;
      const shape = layerMask === null ? undefined : layerMask.tiles.get(key);
      if (layerMask !== null && shape === undefined && layerMask.fill === 0) return;
      const clipShape =
        clip?.mask === null || clip === null ? undefined : clip.mask?.tiles.get(key);
      if (clip?.mask != null && clipShape === undefined && clip.mask.fill === 0) return;
      const x = column * TILE_SIZE;
      const y = row * TILE_SIZE;
      gl.activeTexture(gl.TEXTURE2);
      gl.copyTexSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        x - target.x,
        y - target.y,
        Math.min(TILE_SIZE, this.#documentWidth - x),
        Math.min(TILE_SIZE, this.#documentHeight - y),
      );
      if (mask !== undefined) {
        gl.activeTexture(gl.TEXTURE1);
        this.#textureFor(mask);
      }
      gl.uniform1i(this.#specialMasked, shape === undefined ? 0 : 1);
      if (shape !== undefined) {
        gl.activeTexture(gl.TEXTURE3);
        this.#textureFor(shape);
      }
      gl.uniform1i(this.#specialClipMasked, clipShape === undefined ? 0 : 1);
      if (clipShape !== undefined) {
        gl.activeTexture(gl.TEXTURE4);
        this.#textureFor(clipShape);
      }
      gl.activeTexture(gl.TEXTURE0);
      this.#textureFor(tile);
      gl.uniform2f(this.#specialOrigin, x, y);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    });
    gl.enable(gl.BLEND);
  }

  /** How the screen shows the painting. None of this reaches the painting itself. */
  setDisplay(valueCheck: boolean, dim: boolean): void {
    this.#valueCheck = valueCheck;
    this.#field = dim ? DIM_FIELD : LIGHT_FIELD;
  }

  draw(view: View, screenWidth: number, screenHeight: number): void {
    const gl = this.#gl;
    // Halfway between two copies the screen blends them, so the one past the zoom is needed too.
    if (view.zoom < 1) this.#refreshSmall(Math.ceil(Math.log2(1 / view.zoom)) + 1);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(this.#field[0], this.#field[1], this.#field[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const matrix = clipMatrix(view, screenWidth, screenHeight);

    // The paper reads as an object lying on the field.
    gl.enable(gl.BLEND);
    gl.useProgram(this.#shadowProgram);
    gl.uniformMatrix3fv(this.#shadowMatrix, false, matrix);
    gl.uniform1f(this.#shadowReach, SHADOW_REACH_PX / view.zoom);
    gl.uniform1f(this.#shadowZoom, view.zoom);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);

    gl.useProgram(this.#presentProgram);
    gl.bindTexture(gl.TEXTURE_2D, this.#documentTexture);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      view.zoom < 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, view.zoom >= 2 ? gl.NEAREST : gl.LINEAR);
    gl.uniformMatrix3fv(this.#matrixLocation, false, matrix);
    gl.uniform1i(this.#valueCheckLocation, this.#valueCheck ? 1 : 0);
    gl.uniform1f(
      this.#checkerLocation,
      this.#transparent ? (CHECKER_CSS_PX * gl.drawingBufferWidth) / screenWidth : 0,
    );
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * A small copy of the composite, in document rows and premultiplied, for the timelapse. `fit` is
   * where the painting goes in the frame, on the workspace's own neutral field if it does not fill it.
   */
  readFrame(width: number, height: number, fit: FrameFit): Uint8ClampedArray<ArrayBuffer> {
    const gl = this.#gl;
    if (this.#frameTarget === null || this.#frameBuffer === null) {
      this.#frameTarget = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.#frameTarget);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
      this.#frameBuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.#frameBuffer);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.#frameTarget,
        0,
      );
    }
    this.#refreshSmall(this.#levels - 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#frameBuffer);
    gl.viewport(0, 0, width, height);
    gl.clearColor(LIGHT_FIELD[0], LIGHT_FIELD[1], LIGHT_FIELD[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.viewport(fit.x, fit.y, fit.width, fit.height);
    gl.useProgram(this.#presentProgram);
    gl.bindTexture(gl.TEXTURE_2D, this.#documentTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const matrix = new Float32Array([
      2 / this.#documentWidth,
      0,
      0,
      0,
      2 / this.#documentHeight,
      0,
      -1,
      -1,
      1,
    ]);
    gl.uniformMatrix3fv(this.#matrixLocation, false, matrix);
    gl.uniform1f(this.#checkerLocation, 0);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const output = new Uint8ClampedArray(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, output);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return output;
  }

  readScreenPixel(x: number, y: number, pixelRatio: number): readonly number[] {
    const gl = this.#gl;
    const output = new Uint8Array(4);
    gl.readPixels(
      Math.floor(x * pixelRatio),
      gl.drawingBufferHeight - 1 - Math.floor(y * pixelRatio),
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      output,
    );
    return Array.from(output);
  }

  /** Reads the GPU's composite, in document rows, to check it against the engine's. */
  readDocument(rect: Rect): Uint8Array<ArrayBuffer> {
    const gl = this.#gl;
    const output = new Uint8Array(rect.width * rect.height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#framebuffer);
    gl.readPixels(rect.x, rect.y, rect.width, rect.height, gl.RGBA, gl.UNSIGNED_BYTE, output);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return output;
  }

  /** A small picture of the composite, halved in steps so thin lines survive the shrinking. */
  readThumbnail(box: number): {
    readonly width: number;
    readonly height: number;
    readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  } {
    const gl = this.#gl;
    const scale = Math.min(1, box / Math.max(this.#documentWidth, this.#documentHeight));
    const width = Math.max(1, Math.round(this.#documentWidth * scale));
    const height = Math.max(1, Math.round(this.#documentHeight * scale));
    let source = this.#framebuffer;
    let sourceWidth = this.#documentWidth;
    let sourceHeight = this.#documentHeight;
    const made: { framebuffer: WebGLFramebuffer; renderbuffer: WebGLRenderbuffer }[] = [];
    while (sourceWidth !== width || sourceHeight !== height) {
      const nextWidth = Math.max(width, Math.floor(sourceWidth / 2));
      const nextHeight = Math.max(height, Math.floor(sourceHeight / 2));
      const renderbuffer = gl.createRenderbuffer();
      const framebuffer = gl.createFramebuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, nextWidth, nextHeight);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer);
      gl.framebufferRenderbuffer(
        gl.DRAW_FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.RENDERBUFFER,
        renderbuffer,
      );
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
      gl.blitFramebuffer(
        0,
        0,
        sourceWidth,
        sourceHeight,
        0,
        0,
        nextWidth,
        nextHeight,
        gl.COLOR_BUFFER_BIT,
        gl.LINEAR,
      );
      made.push({ framebuffer, renderbuffer });
      source = framebuffer;
      sourceWidth = nextWidth;
      sourceHeight = nextHeight;
    }
    const pixels = new Uint8ClampedArray(width * height * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    for (const { framebuffer, renderbuffer } of made) {
      gl.deleteFramebuffer(framebuffer);
      gl.deleteRenderbuffer(renderbuffer);
    }
    return { width, height, pixels };
  }

  rendererName(): string {
    const gl = this.#gl;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return String(gl.getParameter(info === null ? gl.RENDERER : info.UNMASKED_RENDERER_WEBGL));
  }
}

function hasPaint(stack: readonly CompositeNode[], key: number): boolean {
  return stack.some((node) =>
    node.kind === "group" ? hasPaint(node.children, key) : node.tiles.has(key),
  );
}
