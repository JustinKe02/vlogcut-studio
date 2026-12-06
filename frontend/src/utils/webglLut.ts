import type { ChromaKeySettings, ColorSettings, CropSettings, MaskSettings } from '../types'

export interface ParsedCubeLut {
  size: number
  width: number
  height: number
  data: Uint8Array
}

export function parseCubeLut(cubeText: string): ParsedCubeLut {
  const lines = cubeText.split(/\r?\n/)
  let size = 0
  const triplets: number[] = []

  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const upper = line.toUpperCase()
    if (upper.startsWith('TITLE') || upper.startsWith('DOMAIN_MIN') || upper.startsWith('DOMAIN_MAX')) {
      continue
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      const parts = line.split(/\s+/)
      size = parseInt(parts[1], 10)
      continue
    }
    const nums = line.split(/\s+/)
    if (nums.length >= 3) {
      const r = parseFloat(nums[0])
      const g = parseFloat(nums[1])
      const b = parseFloat(nums[2])
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        triplets.push(r, g, b)
      }
    }
  }

  if (size <= 1) {
    size = Math.round(Math.cbrt(triplets.length / 3))
  }
  if (size <= 1 || triplets.length < size * size * size * 3) {
    throw new Error('无效的 .cube 3D LUT 文件')
  }

  const width = size * size
  const height = size
  const data = new Uint8Array(width * height * 4)

  let idx = 0
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const ro = Math.max(0, Math.min(255, Math.round(triplets[idx++] * 255)))
        const go = Math.max(0, Math.min(255, Math.round(triplets[idx++] * 255)))
        const bo = Math.max(0, Math.min(255, Math.round(triplets[idx++] * 255)))
        const x = b * size + r
        const y = g
        const p = (y * width + x) * 4
        data[p] = ro
        data[p + 1] = go
        data[p + 2] = bo
        data[p + 3] = 255
      }
    }
  }

  return { size, width, height, data }
}

const VERT_SRC = `
attribute vec2 aPos;
attribute vec2 aUv;
varying vec2 vUv;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vUv = aUv;
}
`

const FRAG_SRC = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uVideoTex;
uniform sampler2D uLutTex;
uniform vec2 uTexelSize;

uniform float uUseLut;
uniform float uLutSize;
uniform float uLutIntensity;
uniform float uBrightness;
uniform float uContrast;
uniform float uSaturation;
uniform float uTemperature;
uniform float uHighlights;
uniform float uShadows;
uniform float uSharpness;
uniform float uVignette;
uniform float uFilterPreset; // 0=none 1=teal_orange 2=jp_fresh 3=fuji 4=black_gold 5=warm_retro 6=bw

// 6-channel HSL selective adjustments: red(0), orange(30), yellow(60), green(120), cyan(180), blue(235)
uniform vec3 uHsl0;
uniform vec3 uHsl1;
uniform vec3 uHsl2;
uniform vec3 uHsl3;
uniform vec3 uHsl4;
uniform vec3 uHsl5;

// Real-time Mask (0=none, 1=linear, 2=circle, 3=rect, 4=mirror)
uniform float uMaskType;
uniform vec2 uMaskCenter;
uniform float uMaskSize;
uniform float uMaskAngle;
uniform float uMaskFeather;
uniform float uMaskInvert;

// Real-time Chroma Key (Green/Blue Screen)
uniform float uChromaEnabled;
uniform vec3 uChromaColor;
uniform float uChromaSim;
uniform float uChromaSmooth;

// SVIP Wave-2: Real-time AI Portrait Beauty & Top-Bottom Alpha-Packed Video
uniform float uBeautySmooth;
uniform float uBeautyWhiten;
uniform float uBeautyRosy;
uniform float uAlphaPacked;
// 4-point Luma Tone Curve sampled at x = 0.0, 0.333, 0.667, 1.0
uniform vec4 uToneCurve;
uniform float uHasToneCurve;
// 3-Way Color Wheels (Shadows / Midtones / Highlights RGB shifts)
uniform vec3 uWheelShadows;
uniform vec3 uWheelMids;
uniform vec3 uWheelHighs;
// Non-destructive Free Crop Rect (left, top, right, bottom in [0..0.45])
uniform vec4 uCropRect;

uniform float uSplitCompare;
uniform float uSplitPos;

float evalToneCurve(float x) {
  float cx = clamp(x, 0.0, 1.0);
  if (cx < 0.3333) {
    return mix(uToneCurve.x, uToneCurve.y, cx * 3.0);
  } else if (cx < 0.6667) {
    return mix(uToneCurve.y, uToneCurve.z, (cx - 0.3333) * 3.0);
  }
  return mix(uToneCurve.z, uToneCurve.w, (cx - 0.6667) * 3.0);
}

vec2 mapSampleUv(vec2 uv) {
  vec2 cropped = vec2(
    mix(uCropRect.x, 1.0 - uCropRect.z, uv.x),
    mix(uCropRect.y, 1.0 - uCropRect.w, uv.y)
  );
  return uAlphaPacked > 0.5 ? vec2(cropped.x, cropped.y * 0.5) : cropped;
}

float skinMask(vec3 rgb) {
  // Smooth YCbCr skin-tone probability mask (preserves eyes, hair & clothes!)
  float cb = 0.5 - 0.168736 * rgb.r - 0.331264 * rgb.g + 0.5 * rgb.b;
  float cr = 0.5 + 0.5 * rgb.r - 0.418688 * rgb.g - 0.081312 * rgb.b;
  float mCb = smoothstep(0.24, 0.31, cb) * (1.0 - smoothstep(0.46, 0.53, cb));
  float mCr = smoothstep(0.50, 0.54, cr) * (1.0 - smoothstep(0.66, 0.72, cr));
  float luma = dot(rgb, vec3(0.299, 0.587, 0.114));
  float mL = smoothstep(0.08, 0.18, luma) * (1.0 - smoothstep(0.92, 0.99, luma));
  return clamp(mCb * mCr * mL, 0.0, 1.0);
}

vec3 sample3DLut(vec3 col) {
  float sliceSize = 1.0 / uLutSize;
  float slicePixelSize = sliceSize / uLutSize;
  float sliceInnerSize = slicePixelSize * (uLutSize - 1.0);
  float maxIdx = uLutSize - 1.0;

  float zSlice0 = min(floor(col.b * maxIdx), maxIdx);
  float zSlice1 = min(zSlice0 + 1.0, maxIdx);

  float xOffset = slicePixelSize * 0.5 + col.r * sliceInnerSize;
  float yCoord = (0.5 + col.g * maxIdx) / uLutSize;

  vec3 s0 = texture2D(uLutTex, vec2(zSlice0 * sliceSize + xOffset, yCoord)).rgb;
  vec3 s1 = texture2D(uLutTex, vec2(zSlice1 * sliceSize + xOffset, yCoord)).rgb;
  float zFrac = fract(col.b * maxIdx);
  return mix(s0, s1, zFrac);
}

vec3 rgb2hsl(vec3 c) {
  float maxc = max(max(c.r, c.g), c.b);
  float minc = min(min(c.r, c.g), c.b);
  float l = (maxc + minc) * 0.5;
  float d = maxc - minc;
  if (d < 1e-5) return vec3(0.0, 0.0, l);
  float s = l > 0.5 ? d / (2.0 - maxc - minc) : d / (maxc + minc);
  float h = 0.0;
  if (maxc == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  else if (maxc == c.g) h = (c.b - c.r) / d + 2.0;
  else h = (c.r - c.g) / d + 4.0;
  return vec3(h / 6.0, s, l);
}

float hue2rgb(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}

vec3 hsl2rgb(vec3 hsl) {
  if (hsl.y < 1e-5) return vec3(hsl.z);
  float q = hsl.z < 0.5 ? hsl.z * (1.0 + hsl.y) : hsl.z + hsl.y - hsl.z * hsl.y;
  float p = 2.0 * hsl.z - q;
  return vec3(
    hue2rgb(p, q, hsl.x + 1.0 / 3.0),
    hue2rgb(p, q, hsl.x),
    hue2rgb(p, q, hsl.x - 1.0 / 3.0)
  );
}

float hueWeight(float h, float centerDeg, float widthDeg) {
  float deg = h * 360.0;
  float diff = abs(deg - centerDeg);
  diff = min(diff, 360.0 - diff);
  return smoothstep(widthDeg, 0.0, diff);
}

vec3 applyHsl(vec3 rgb) {
  vec3 hsl = rgb2hsl(rgb);
  if (hsl.y < 0.02) return rgb;
  float w0 = hueWeight(hsl.x, 0.0, 32.0);
  float w1 = hueWeight(hsl.x, 30.0, 28.0);
  float w2 = hueWeight(hsl.x, 60.0, 32.0);
  float w3 = hueWeight(hsl.x, 120.0, 48.0);
  float w4 = hueWeight(hsl.x, 180.0, 42.0);
  float w5 = hueWeight(hsl.x, 235.0, 52.0);

  vec3 delta = w0 * uHsl0 + w1 * uHsl1 + w2 * uHsl2 + w3 * uHsl3 + w4 * uHsl4 + w5 * uHsl5;
  hsl.x = fract(hsl.x + delta.x * 0.09);
  hsl.y = clamp(hsl.y * (1.0 + delta.y), 0.0, 1.0);
  hsl.z = clamp(hsl.z + delta.z * 0.24 * hsl.y, 0.0, 1.0);
  return hsl2rgb(hsl);
}

float computeMaskAlpha(vec2 uv) {
  if (uMaskType < 0.5) return 1.0;
  vec2 p = uv - uMaskCenter;
  float rad = radians(uMaskAngle);
  float ca = cos(rad), sa = sin(rad);
  vec2 r = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
  float f = max(0.002, uMaskFeather);
  float a = 1.0;

  if (uMaskType < 1.5) {
    // linear
    a = smoothstep(-f, f, r.y + (uMaskSize - 0.5));
  } else if (uMaskType < 2.5) {
    // circle
    float d = length(r);
    a = 1.0 - smoothstep(uMaskSize * 0.5 - f, uMaskSize * 0.5 + f, d);
  } else if (uMaskType < 3.5) {
    // rect
    vec2 d = abs(r) - vec2(uMaskSize * 0.5);
    float dist = max(d.x, d.y);
    a = 1.0 - smoothstep(-f, f, dist);
  } else {
    // mirror band
    float d = abs(r.y);
    a = 1.0 - smoothstep(uMaskSize * 0.45 - f, uMaskSize * 0.45 + f, d);
  }
  return uMaskInvert > 0.5 ? (1.0 - a) : a;
}

void main() {
  vec2 sUv = mapSampleUv(vUv);
  vec2 stepUv = uAlphaPacked > 0.5 ? vec2(uTexelSize.x, uTexelSize.y * 0.5) : uTexelSize;
  vec4 tex = texture2D(uVideoTex, sUv);
  vec3 orig = tex.rgb;
  vec3 col = orig;

  // SVIP Wave-2: Real-time Edge-Preserving Bilateral Skin Smoothing (9-tap)
  if (uBeautySmooth > 0.01) {
    float sm = skinMask(col);
    if (sm > 0.01) {
      vec3 sum = col;
      float wSum = 1.0;
      float rad = 1.6 + uBeautySmooth * 2.2;
      float sigma = 0.06 + uBeautySmooth * 0.14;
      vec2 o1 = vec2(stepUv.x * rad, 0.0);
      vec2 o2 = vec2(0.0, stepUv.y * rad);
      vec2 o3 = vec2(stepUv.x * rad * 0.75, stepUv.y * rad * 0.75);
      vec2 o4 = vec2(stepUv.x * rad * 0.75, -stepUv.y * rad * 0.75);

      vec3 s1 = texture2D(uVideoTex, sUv + o1).rgb;
      float w1 = exp(-dot(s1 - col, s1 - col) / (sigma * sigma));
      sum += s1 * w1; wSum += w1;

      vec3 s2 = texture2D(uVideoTex, sUv - o1).rgb;
      float w2 = exp(-dot(s2 - col, s2 - col) / (sigma * sigma));
      sum += s2 * w2; wSum += w2;

      vec3 s3 = texture2D(uVideoTex, sUv + o2).rgb;
      float w3 = exp(-dot(s3 - col, s3 - col) / (sigma * sigma));
      sum += s3 * w3; wSum += w3;

      vec3 s4 = texture2D(uVideoTex, sUv - o2).rgb;
      float w4 = exp(-dot(s4 - col, s4 - col) / (sigma * sigma));
      sum += s4 * w4; wSum += w4;

      vec3 s5 = texture2D(uVideoTex, sUv + o3).rgb;
      float w5 = exp(-dot(s5 - col, s5 - col) / (sigma * sigma)) * 0.75;
      sum += s5 * w5; wSum += w5;

      vec3 s6 = texture2D(uVideoTex, sUv - o3).rgb;
      float w6 = exp(-dot(s6 - col, s6 - col) / (sigma * sigma)) * 0.75;
      sum += s6 * w6; wSum += w6;

      vec3 s7 = texture2D(uVideoTex, sUv + o4).rgb;
      float w7 = exp(-dot(s7 - col, s7 - col) / (sigma * sigma)) * 0.75;
      sum += s7 * w7; wSum += w7;

      vec3 s8 = texture2D(uVideoTex, sUv - o4).rgb;
      float w8 = exp(-dot(s8 - col, s8 - col) / (sigma * sigma)) * 0.75;
      sum += s8 * w8; wSum += w8;

      vec3 smoothed = sum / wSum;
      col = mix(col, smoothed, sm * uBeautySmooth * 0.88);
    }
  }

  // Real-time 5-tap unsharp mask for sharpness / quality enhancement
  if (uSharpness > 0.01) {
    vec3 blur = (
      texture2D(uVideoTex, sUv + vec2(stepUv.x, 0.0)).rgb +
      texture2D(uVideoTex, sUv - vec2(stepUv.x, 0.0)).rgb +
      texture2D(uVideoTex, sUv + vec2(0.0, stepUv.y)).rgb +
      texture2D(uVideoTex, sUv - vec2(0.0, stepUv.y)).rgb
    ) * 0.25;
    col = clamp(col + (col - blur) * (uSharpness * 1.35), 0.0, 1.0);
  }

  // 3D LUT with intensity blend
  if (uUseLut > 0.5 && uLutIntensity > 0.001) {
    vec3 lutCol = sample3DLut(clamp(col, 0.0, 1.0));
    col = mix(col, lutCol, uLutIntensity);
  }

  // Highlights & Shadows tonal control
  float lum0 = dot(col, vec3(0.2126, 0.7152, 0.0722));
  if (abs(uShadows) > 0.005) {
    float sw = pow(1.0 - lum0, 2.2);
    col += vec3(uShadows * 0.25 * sw);
  }
  if (abs(uHighlights) > 0.005) {
    float hw = pow(lum0, 2.2);
    col += vec3(uHighlights * 0.25 * hw);
  }

  // Interactive 4-point Tone Curve (Luma / RGB curve)
  if (uHasToneCurve > 0.5) {
    col = vec3(evalToneCurve(col.r), evalToneCurve(col.g), evalToneCurve(col.b));
  }

  // Brightness / Contrast / Saturation / Temperature
  col = col + vec3(uBrightness);
  col = (col - 0.5) * uContrast + 0.5;
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, uSaturation);
  col.r *= (1.0 + uTemperature * 0.14);
  col.b *= (1.0 - uTemperature * 0.14);
  col = clamp(col, 0.0, 1.0);

  // 6-channel HSL selective grading
  col = applyHsl(col);

  // 3-Way Color Wheels (Shadows / Midtones / Highlights)
  float lWheel = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float wSh = pow(1.0 - lWheel, 2.0);
  float wHi = pow(lWheel, 2.0);
  float wMid = clamp(1.0 - abs(lWheel - 0.5) * 2.0, 0.0, 1.0);
  col = clamp(col + uWheelShadows * wSh * 0.55 + uWheelMids * wMid * 0.55 + uWheelHighs * wHi * 0.55, 0.0, 1.0);

  // SVIP Cinematic Filter Presets
  if (uFilterPreset > 0.5) {
    float fl = dot(col, vec3(0.2126, 0.7152, 0.0722));
    if (uFilterPreset < 1.5) {
      // teal_orange
      col += mix(vec3(-0.04, 0.02, 0.07), vec3(0.08, 0.02, -0.06), fl);
    } else if (uFilterPreset < 2.5) {
      // jp_fresh
      col = mix(vec3(fl), col, 0.92) + vec3(0.01, 0.025, 0.045);
    } else if (uFilterPreset < 3.5) {
      // fuji_film
      col = mix(vec3(fl), col, 1.12) + mix(vec3(-0.01, 0.03, 0.02), vec3(0.04, 0.015, -0.01), fl);
    } else if (uFilterPreset < 4.5) {
      // black_gold
      col = mix(vec3(fl), col, 0.85) + mix(vec3(-0.03, -0.02, -0.03), vec3(0.11, 0.05, -0.09), fl);
    } else if (uFilterPreset < 5.5) {
      // warm_retro
      col = col * vec3(1.06, 1.01, 0.91) + vec3(0.025, 0.01, -0.015);
    } else {
      // bw_doc
      float bw = clamp((fl - 0.5) * 1.18 + 0.5, 0.0, 1.0);
      col = vec3(bw);
    }
  }

  // Vignette
  if (uVignette > 0.01) {
    float dist = distance(vUv, vec2(0.5));
    float vig = smoothstep(0.95, 0.28, dist * (1.0 + uVignette * 0.55));
    col *= mix(1.0, vig, uVignette * 0.85);
  }

  // SVIP Wave-2: Skin-targeted Brightening & Rosy Glow
  if (uBeautyWhiten > 0.01 || uBeautyRosy > 0.01) {
    float sm2 = skinMask(col);
    if (sm2 > 0.01) {
      if (uBeautyWhiten > 0.01) {
        vec3 lifted = pow(max(col, vec3(0.0001)), vec3(1.0 - uBeautyWhiten * 0.26));
        col = mix(col, lifted, sm2 * 0.85);
      }
      if (uBeautyRosy > 0.01) {
        vec3 rosy = col + vec3(0.065, 0.01, -0.025) * uBeautyRosy;
        col = mix(col, rosy, sm2 * 0.8);
      }
    }
  }

  col = clamp(col, 0.0, 1.0);

  // Alpha from Packed AI Matting + Mask + Chroma Key
  float alpha = computeMaskAlpha(vUv);
  if (uAlphaPacked > 0.5) {
    float packedA = texture2D(uVideoTex, vec2(vUv.x, 0.5 + vUv.y * 0.5)).r;
    alpha *= smoothstep(0.02, 0.98, packedA);
  }
  if (uChromaEnabled > 0.5 && uAlphaPacked < 0.5) {
    float d = distance(orig, uChromaColor);
    float ckAlpha = smoothstep(uChromaSim, uChromaSim + max(0.02, uChromaSmooth), d);
    alpha *= ckAlpha;
    // Gentle green-spill suppression on semi-transparent edges
    if (ckAlpha < 0.98) {
      float rbAvg = (col.r + col.b) * 0.5;
      col.g = min(col.g, mix(rbAvg, col.g, ckAlpha));
    }
  }

  // Split-Screen Before (Raw Log) / After (LUT Restored) comparison
  if (uSplitCompare > 0.5) {
    if (abs(vUv.x - uSplitPos) < 0.0022) {
      gl_FragColor = vec4(0.0, 0.83, 0.85, 1.0);
      return;
    }
    if (vUv.x < uSplitPos) {
      gl_FragColor = vec4(orig, alpha);
      return;
    }
  }

  gl_FragColor = vec4(col, alpha);
}
`

const PRESET_MAP: Record<string, number> = {
  none: 0,
  teal_orange: 1,
  jp_fresh: 2,
  fuji_film: 3,
  black_gold: 4,
  warm_retro: 5,
  bw_doc: 6,
}

const MASK_MAP: Record<string, number> = {
  none: 0,
  linear: 1,
  circle: 2,
  rect: 3,
  mirror: 4,
}

function hexToRgb01(hex: string): [number, number, number] {
  const h = (hex || '#00B140').replace('#', '')
  if (h.length !== 6) return [0, 0.694, 0.251]
  return [
    parseInt(h.slice(0, 2), 16) / 255,
    parseInt(h.slice(2, 4), 16) / 255,
    parseInt(h.slice(4, 6), 16) / 255,
  ]
}

export class WebGLLutRenderer {
  private gl: WebGLRenderingContext | null = null
  private program: WebGLProgram | null = null
  private videoTex: WebGLTexture | null = null
  private lutTex: WebGLTexture | null = null
  private lutSize = 0
  private currentLutId: string | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', {
      preserveDrawingBuffer: true,
      antialias: true,
      alpha: true,
      premultipliedAlpha: false,
    })
    if (!gl) return
    this.gl = gl
    this.init(gl)
  }

  private compile(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
    const sh = gl.createShader(type)
    if (!sh) return null
    gl.shaderSource(sh, src)
    gl.compileShader(sh)
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error('WebGL shader error:', gl.getShaderInfoLog(sh))
      return null
    }
    return sh
  }

  private init(gl: WebGLRenderingContext) {
    const vs = this.compile(gl, gl.VERTEX_SHADER, VERT_SRC)
    const fs = this.compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC)
    if (!vs || !fs) return
    const prog = gl.createProgram()
    if (!prog) return
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('WebGL link error:', gl.getProgramInfoLog(prog))
      return
    }
    this.program = prog
    gl.useProgram(prog)

    const quad = new Float32Array([
      -1, -1, 0, 1,
      1, -1, 1, 1,
      -1, 1, 0, 0,
      1, 1, 1, 0,
    ])
    const buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW)

    const aPos = gl.getAttribLocation(prog, 'aPos')
    const aUv = gl.getAttribLocation(prog, 'aUv')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0)
    gl.enableVertexAttribArray(aUv)
    gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8)

    this.videoTex = this.createTex(gl)
    this.lutTex = this.createTex(gl)
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]))

    const uNames = [
      'uVideoTex', 'uLutTex', 'uTexelSize',
      'uUseLut', 'uLutSize', 'uLutIntensity',
      'uBrightness', 'uContrast', 'uSaturation', 'uTemperature',
      'uHighlights', 'uShadows', 'uSharpness', 'uVignette', 'uFilterPreset',
      'uHsl0', 'uHsl1', 'uHsl2', 'uHsl3', 'uHsl4', 'uHsl5',
      'uMaskType', 'uMaskCenter', 'uMaskSize', 'uMaskAngle', 'uMaskFeather', 'uMaskInvert',
      'uChromaEnabled', 'uChromaColor', 'uChromaSim', 'uChromaSmooth',
      'uBeautySmooth', 'uBeautyWhiten', 'uBeautyRosy', 'uAlphaPacked',
      'uToneCurve', 'uHasToneCurve',
      'uWheelShadows', 'uWheelMids', 'uWheelHighs', 'uCropRect',
      'uSplitCompare', 'uSplitPos',
    ]
    for (const name of uNames) {
      this.uniforms[name] = gl.getUniformLocation(prog, name)
    }
    gl.uniform1i(this.uniforms.uVideoTex, 0)
    gl.uniform1i(this.uniforms.uLutTex, 1)
  }

  private createTex(gl: WebGLRenderingContext): WebGLTexture | null {
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return t
  }

  setLut(lutId: string | null, parsed: ParsedCubeLut | null) {
    if (!this.gl || !this.lutTex) return
    if (this.currentLutId === lutId && parsed) return
    this.currentLutId = lutId
    if (!parsed) {
      this.lutSize = 0
      return
    }
    this.lutSize = parsed.size
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, parsed.width, parsed.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, parsed.data)
  }

  renderFrame(
    source: HTMLVideoElement | HTMLImageElement,
    color: ColorSettings,
    globalLutBypass: boolean,
    splitCompare: boolean,
    splitPos: number,
    mask?: MaskSettings,
    chromaKey?: ChromaKeySettings,
    alphaPacked = false,
    crop?: CropSettings,
  ) {
    const gl = this.gl
    if (!gl || !this.program || !this.videoTex) return

    let vw = 0
    let rawVh = 0
    if (source instanceof HTMLImageElement) {
      if (!source.complete || source.naturalWidth === 0) return
      vw = source.naturalWidth
      rawVh = source.naturalHeight
    } else {
      if (source.readyState < 2 || source.videoWidth === 0) return
      vw = source.videoWidth
      rawVh = source.videoHeight
    }

    const cl = Math.max(0, Math.min(0.45, crop?.left ?? 0))
    const ct = Math.max(0, Math.min(0.45, crop?.top ?? 0))
    const cr = Math.max(0, Math.min(0.45, crop?.right ?? 0))
    const cb = Math.max(0, Math.min(0.45, crop?.bottom ?? 0))
    const fullVh = alphaPacked ? Math.max(2, Math.floor(rawVh / 2)) : rawVh
    const cw = Math.max(16, Math.round(vw * Math.max(0.1, 1 - cl - cr)))
    const ch = Math.max(16, Math.round(fullVh * Math.max(0.1, 1 - ct - cb)))
    // Cap internal WebGL canvas dimensions to 1920 for smooth 60fps even on 4096x3072 camera photos
    const scaleDown = Math.max(cw, ch) > 1920 ? 1920 / Math.max(cw, ch) : 1
    const outW = Math.max(16, Math.round(cw * scaleDown))
    const outH = Math.max(16, Math.round(ch * scaleDown))

    const canvas = gl.canvas as HTMLCanvasElement
    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW
      canvas.height = outH
    }

    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this.program)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)

    const useLut = !globalLutBypass && color.lut_enabled && this.lutSize > 1 ? 1.0 : 0.0
    gl.uniform2f(this.uniforms.uTexelSize, 1.0 / vw, 1.0 / fullVh)
    gl.uniform4f(this.uniforms.uCropRect, cl, ct, cr, cb)
    gl.uniform1f(this.uniforms.uUseLut, useLut)
    gl.uniform1f(this.uniforms.uLutSize, Math.max(2, this.lutSize))
    gl.uniform1f(this.uniforms.uLutIntensity, color.lut_intensity)
    gl.uniform1f(this.uniforms.uBrightness, color.brightness)
    gl.uniform1f(this.uniforms.uContrast, color.contrast + (color.enhance_quality ? 0.06 : 0))
    gl.uniform1f(this.uniforms.uSaturation, color.saturation)
    gl.uniform1f(this.uniforms.uTemperature, color.temperature)
    gl.uniform1f(this.uniforms.uHighlights, color.highlights ?? 0)
    gl.uniform1f(this.uniforms.uShadows, color.shadows ?? 0)
    gl.uniform1f(this.uniforms.uSharpness, Math.max(color.sharpness ?? 0, color.enhance_quality ? 0.55 : 0))
    gl.uniform1f(this.uniforms.uVignette, color.vignette ?? 0)
    gl.uniform1f(this.uniforms.uFilterPreset, PRESET_MAP[color.filter_preset || 'none'] ?? 0)

    const keys = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue']
    keys.forEach((k, i) => {
      const ch = color.hsl?.[k]
      gl.uniform3f(this.uniforms[`uHsl${i}`], ch?.hue ?? 0, ch?.sat ?? 0, ch?.lum ?? 0)
    })

    const mType = MASK_MAP[mask?.type || 'none'] ?? 0
    gl.uniform1f(this.uniforms.uMaskType, mType)
    gl.uniform2f(this.uniforms.uMaskCenter, mask?.center_x ?? 0.5, mask?.center_y ?? 0.5)
    gl.uniform1f(this.uniforms.uMaskSize, mask?.size ?? 0.55)
    gl.uniform1f(this.uniforms.uMaskAngle, mask?.angle ?? 0)
    gl.uniform1f(this.uniforms.uMaskFeather, mask?.feather ?? 0.08)
    gl.uniform1f(this.uniforms.uMaskInvert, mask?.invert ? 1.0 : 0.0)

    const ckOn = chromaKey?.enabled ? 1.0 : 0.0
    const [cr, cg, cb] = hexToRgb01(chromaKey?.color || '#00B140')
    gl.uniform1f(this.uniforms.uChromaEnabled, ckOn)
    gl.uniform3f(this.uniforms.uChromaColor, cr, cg, cb)
    gl.uniform1f(this.uniforms.uChromaSim, chromaKey?.similarity ?? 0.26)
    gl.uniform1f(this.uniforms.uChromaSmooth, chromaKey?.smoothness ?? 0.1)

    gl.uniform1f(this.uniforms.uBeautySmooth, color.beauty_smooth ?? 0)
    gl.uniform1f(this.uniforms.uBeautyWhiten, color.beauty_whiten ?? 0)
    gl.uniform1f(this.uniforms.uBeautyRosy, color.beauty_rosy ?? 0)
    gl.uniform1f(this.uniforms.uAlphaPacked, alphaPacked ? 1.0 : 0.0)

    const tc = color.tone_curve
    if (tc && tc.length >= 2) {
      const pts = [...tc].sort((a, b) => a.x - b.x)
      const sampleTc = (ux: number) => {
        if (ux <= pts[0].x) return pts[0].y
        if (ux >= pts[pts.length - 1].x) return pts[pts.length - 1].y
        for (let i = 0; i < pts.length - 1; i++) {
          if (ux >= pts[i].x && ux <= pts[i + 1].x) {
            const t = (ux - pts[i].x) / Math.max(1e-4, pts[i + 1].x - pts[i].x)
            return pts[i].y + (pts[i + 1].y - pts[i].y) * t
          }
        }
        return ux
      }
      gl.uniform4f(this.uniforms.uToneCurve, sampleTc(0), sampleTc(0.3333), sampleTc(0.6667), sampleTc(1))
      gl.uniform1f(this.uniforms.uHasToneCurve, 1.0)
    } else {
      gl.uniform4f(this.uniforms.uToneCurve, 0, 0.3333, 0.6667, 1)
      gl.uniform1f(this.uniforms.uHasToneCurve, 0.0)
    }

    gl.uniform3f(
      this.uniforms.uWheelShadows,
      color.wheel_shadows_r ?? 0,
      color.wheel_shadows_g ?? 0,
      color.wheel_shadows_b ?? 0,
    )
    gl.uniform3f(
      this.uniforms.uWheelMids,
      color.wheel_mids_r ?? 0,
      color.wheel_mids_g ?? 0,
      color.wheel_mids_b ?? 0,
    )
    gl.uniform3f(
      this.uniforms.uWheelHighs,
      color.wheel_highs_r ?? 0,
      color.wheel_highs_g ?? 0,
      color.wheel_highs_b ?? 0,
    )

    gl.uniform1f(this.uniforms.uSplitCompare, splitCompare ? 1.0 : 0.0)
    gl.uniform1f(this.uniforms.uSplitPos, splitPos)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  dispose() {
    if (!this.gl) return
    if (this.videoTex) this.gl.deleteTexture(this.videoTex)
    if (this.lutTex) this.gl.deleteTexture(this.lutTex)
    if (this.program) this.gl.deleteProgram(this.program)
  }
}

let activePreviewCanvasRef: HTMLCanvasElement | null = null
export function registerPreviewCanvas(el: HTMLCanvasElement | null) {
  activePreviewCanvasRef = el
}
export function getPreviewCanvas(): HTMLCanvasElement | null {
  return activePreviewCanvasRef
}
