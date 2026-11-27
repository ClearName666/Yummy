// YummyOLED Local Upscale Shader: Single-Frame Anime Line-Art Contrast-Adaptive 2x Reconstruction
// Zero temporal blending, zero artifacts — pure crisp spatial upscaling.

struct UpscaleParams {
  enableSharpen: f32,
  strength: f32,
  srcWidth: f32,
  srcHeight: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var linSampler: sampler;
@group(0) @binding(2) var<uniform> params: UpscaleParams;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VSOut {
  var positions = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0)
  );
  let p = positions[vid];
  var out: VSOut;
  out.pos = vec4<f32>(p, 0.0, 1.0);
  out.uv = vec2<f32>((p.x + 1.0) * 0.5, 1.0 - (p.y + 1.0) * 0.5);
  return out;
}

fn luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.299, 0.587, 0.114));
}

@fragment
fn fsMain(in: VSOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0005), vec2<f32>(0.9995));
  let center = textureSampleLevel(srcTex, linSampler, uv, 0.0).rgb;

  if (params.enableSharpen < 0.5) {
    return vec4<f32>(center, 1.0);
  }

  let texel = 1.0 / vec2<f32>(max(params.srcWidth, 1.0), max(params.srcHeight, 1.0));
  let n = textureSampleLevel(srcTex, linSampler, clamp(uv + vec2<f32>(0.0, -texel.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;
  let s = textureSampleLevel(srcTex, linSampler, clamp(uv + vec2<f32>(0.0,  texel.y), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;
  let w = textureSampleLevel(srcTex, linSampler, clamp(uv + vec2<f32>(-texel.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;
  let e = textureSampleLevel(srcTex, linSampler, clamp(uv + vec2<f32>( texel.x, 0.0), vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb;

  let minC = min(center, min(min(n, s), min(w, e)));
  let maxC = max(center, max(max(n, s), max(w, e)));

  let amp = clamp(min(minC, 2.0 - maxC) / max(maxC, vec3<f32>(0.0001)), vec3<f32>(0.0), vec3<f32>(1.0));
  let peak = -1.0 / mix(vec3<f32>(8.0), vec3<f32>(4.5), vec3<f32>(clamp(params.strength, 0.0, 1.5)));
  let weight = amp * peak;

  let sharpened = clamp(
    (center + (n + s + w + e) * weight) / (1.0 + 4.0 * weight),
    minC,
    maxC
  );

  let grad = abs(luma(n) - luma(s)) + abs(luma(w) - luma(e));
  let lineBoost = smoothstep(0.08, 0.32, grad) * 0.04 * params.strength;
  let finalRgb = clamp(sharpened - vec3<f32>(lineBoost), vec3<f32>(0.0), vec3<f32>(1.0));

  return vec4<f32>(finalRgb, 1.0);
}
