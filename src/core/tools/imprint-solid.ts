// The browser receives this function's source. Keep every dependency inside it.
export function drawSolid(canvas: any, layer: any, light: number): void {
  const gl = canvas.getContext("webgl2", {
    alpha: true, antialias: true, depth: true, premultipliedAlpha: true,
    preserveDrawingBuffer: true,
  });
  if (!gl) throw new Error("WebGL2 is unavailable. The solid could not be rendered.");
  const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
  if (!width || !height || gl.isContextLost()) throw new Error("The WebGL2 drawing surface is unavailable.");

  // The profile is a meridian in radius/height space. Normalize before
  // revolving so world units and the aspect ratio never distort the material.
  type Point = [number, number];
  const source: Point[] = layer.profile;
  const low = Math.min(...source.map(p => p[1]));
  const high = Math.max(...source.map(p => p[1]));
  const radius = Math.max(...source.map(p => p[0]));
  const unit = Math.max(radius, (high - low) / 2);
  if (!(radius > 0 && high > low)) throw new Error("A solid needs both radius and height.");
  const profile: Point[] = [];
  for (const [r, y] of source) {
    const p: Point = [r / unit, (y - (low + high) / 2) / unit];
    const prev = profile.at(-1);
    if (!prev || Math.hypot(prev[0] - p[0], prev[1] - p[1]) > 1e-8) profile.push(p);
  }
  const first = profile[0], last = profile[profile.length - 1];
  const closed = first[0] === last[0] && first[1] === last[1];
  if (!closed) {
    if (first[0] > 0) profile.unshift([0, first[1]]);
    if (last[0] > 0) profile.push([0, last[1]]);
  }
  const edges = profile.slice(1).map(([r, y], i) => {
    const [r0, y0] = profile[i], len = Math.hypot(r - r0, y - y0);
    return { r: (r + r0) / 2, y: (y + y0) / 2, len,
      nr: (y - y0) / len, ny: (r0 - r) / len };
  });
  const area = edges.reduce((a, e) => a + e.r * e.nr * e.len, 0);
  if (!area) throw new Error("The profile encloses no volume.");
  if (area < 0) for (const e of edges) { e.nr *= -1; e.ny *= -1; }

  // Compute one normal and an approximate visibility term per ring. Nearby
  // opposing surfaces occlude a recess. A convex outline casts no such shadow.
  function ring(i: number, end: number) {
    const [r, y] = profile[i + end];
    const e = edges[i], j = i + (end ? 1 : -1);
    const adjacent = edges[closed ? (j + edges.length) % edges.length : j];
    let nr = e.nr, ny = e.ny;
    if (adjacent && nr * adjacent.nr + ny * adjacent.ny > 0.72) {
      nr += adjacent.nr;
      ny += adjacent.ny;
      const length = Math.hypot(nr, ny);
      nr /= length; ny /= length;
    }
    let blocked = 0;
    for (const other of edges) {
      if (other === e || !other.r) continue;
      const dr = other.r - r, dy = other.y - y, d = Math.hypot(dr, dy);
      if (d < 1e-8) continue;
      const facing = Math.max(0, nr * dr + ny * dy) / d;
      const back = Math.max(0, -other.nr * dr - other.ny * dy) / d;
      blocked += facing * back * Math.min(1, other.len / d) / (1 + 8 * d * d);
    }
    return { r, y, nr, ny, visibility: 0.24 + 0.76 / (1 + blocked) };
  }

  const rad = Math.PI / 180;
  const pitch = (layer.pitch ?? 14) * rad, yaw = (layer.yaw ?? 0) * rad, roll = (layer.roll ?? 0) * rad;
  const cx = Math.cos(pitch), sx = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cz = Math.cos(roll), sz = Math.sin(roll);
  function rotate(x: number, y: number, z: number) {
    const b = cx * y - sx * z, c = sx * y + cx * z;
    const a = cy * x + sy * c;
    return [cz * a + sz * b, cz * b - sz * a, cy * c - sy * x];
  }
  const distance = 4.8;
  const slices = Math.min(384, Math.max(96, Math.ceil(Math.sqrt(Math.max(width, height)) * 5)));
  const data = new Float32Array(edges.length * 2 * slices * 10);
  const indices = new Uint32Array(edges.length * slices * 6);
  let offset = 0, index = 0;
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (let i = 0; i < edges.length; i++) {
    for (const v of [ring(i, 0), ring(i, 1)]) {
      for (let k = 0; k < slices; k++) {
        const theta = 2 * Math.PI * k / slices, u = Math.cos(theta), w = Math.sin(theta);
        const [x, y, z] = rotate(v.r * u, v.y, v.r * w);
        const [nx, ny, nz] = rotate(v.nr * u, v.ny, v.nr * w);
        const px = x / (distance - z), py = y / (distance - z);
        left = Math.min(left, px); right = Math.max(right, px);
        bottom = Math.min(bottom, py); top = Math.max(top, py);
        data.set([x, y, z, nx, ny, nz, v.r * u, v.y, v.r * w, v.visibility], offset);
        offset += 10;
      }
    }
    const base = i * 2 * slices;
    for (let k = 0; k < slices; k++) {
      const a = base + k, b = base + (k + 1) % slices;
      indices.set([a, a + slices, b, b, a + slices, b + slices], index);
      index += 6;
    }
  }
  const fit = 1.94 * Math.min(width / (right - left), height / (top - bottom));
  const vs = `#version 300 es
    layout(location=0) in vec3 point;
    layout(location=1) in vec3 normal;
    layout(location=2) in vec3 local;
    layout(location=3) in float visibility;
    uniform vec4 frame;
    uniform float camera;
    out vec3 pos, N, surface;
    out float ao;
    void main() {
      float w = camera - point.z;
      gl_Position = vec4((point.xy - frame.zw * w) * frame.xy, -point.z, w);
      pos = point; N = normal; surface = local; ao = visibility;
    }`;
  const fs = `#version 300 es
    precision highp float;
    in vec3 pos, N, surface;
    in float ao;
    uniform float camera, roughness, grain;
    uniform vec2 direction;
    uniform vec3 pigment;
    uniform int finish;
    out vec4 color;

    float hash(vec3 p) {
      p = fract(p * vec3(0.1031, 0.1030, 0.0973));
      p += dot(p, p.yzx + 33.33);
      return fract((p.x + p.y) * p.z);
    }
    // Soft reflection panels follow the light. The projected camera and
    // surface position both affect the reflection, including on flat caps.
    float panel(vec2 p, vec2 extent, float blur) {
      vec2 d = abs(p) - extent;
      float dist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
      return 1.0 - smoothstep(-blur, blur, dist);
    }
    void main() {
      vec3 n = normalize(N), v = normalize(vec3(0., 0., camera) - pos);
      if (dot(n,v) < 0.) n = -n;
      vec3 l = normalize(vec3(direction, 0.82));
      vec3 key = vec3(1., 0.965, 0.91), bounce = vec3(0.69, 0.81, 1.);
      float metal = finish == 0 ? 1. : (finish == 1 ? 0. : 0.36);
      float nv = max(dot(n,v), 0.);
      float nl = max(dot(n,l), 0.);
      float ridge = surface.y * 810.;
      float lines = sin(ridge) * (1. - smoothstep(0.2, 3.14, fwidth(ridge)));
      float detail = grain * (hash(floor(surface * 440.)) - 0.5 + 0.34 * lines);
      float r = clamp(roughness + 0.15 * detail, 0.04, 1.);
      vec3 base = pow(pigment, vec3(2.2)) * (1. + 0.19 * detail);
      vec3 reflection = reflect(-v,n);
      vec2 side = vec2(-direction.y,direction.x);
      vec2 q = reflection.xy + pos.xy * 0.25;
      vec2 uv = vec2(dot(q, side), dot(q, direction));
      float blur = 0.02 + r * r * 0.6;
      float front = smoothstep(-0.2,0.2,reflection.z);
      float mainPanel = panel(uv - vec2(-0.13,0.51), vec2(0.64,0.18), blur);
      float strip = panel(uv - vec2(0.65,-0.16), vec2(0.05,0.72), blur);
      vec3 env = mix(bounce * 0.065, key * 0.57,
        smoothstep(-0.09 - blur, 0.09 + blur, uv.y + 0.15));
      env += front * (key * 3.4 * mainPanel + bounce * 1.6 * strip) / (1. + 4. * r * r);
      env += bounce * (1. - front) * pow(max(0., -uv.y * 0.75 + 0.25), 5.) * 1.5;
      float sparkle = pow(max(dot(n,normalize(v+l)),0.), 2. + 2. / (r * r));
      vec3 fresnel = mix(vec3(finish == 1 ? 0.025 : 0.055), base, metal);
      fresnel += (1. - fresnel) * pow(max(0., 1. - nv), 5.) * (1. - r * 0.5);
      vec3 diffuse = base * (key * (0.18 + 1.35 * nl) + bounce * (0.24 - 0.19 * dot(n,l)));
      vec3 radiance = (1. - metal) * diffuse + fresnel * (env + key * sparkle * (1. - r) * 2.);
      radiance *= ao * (1. + 0.08 * detail);
      color = vec4(pow(radiance / (0.85 + radiance), vec3(1./2.2)), 1.);
    }`;

  const program = gl.createProgram(), vao = gl.createVertexArray();
  const vertices = gl.createBuffer(), triangles = gl.createBuffer();
  try {
    gl.bindVertexArray(vao);
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const shader = gl.createShader(type);
      try {
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
        gl.attachShader(program, shader);
      } finally { gl.deleteShader(shader); }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, i === 3 ? 1 : 3, gl.FLOAT, false, 40, 12 * i);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, triangles);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    gl.uniform4f(uniform("frame"), fit / width, fit / height, (right + left) / 2, (top + bottom) / 2);
    gl.uniform1f(uniform("camera"), distance);
    gl.uniform2f(uniform("direction"), Math.cos(light * rad), -Math.sin(light * rad));
    const rgb = parseInt(layer.fill.slice(1), 16);
    gl.uniform3f(uniform("pigment"), (rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255);
    const material = layer.material === "chrome" ? 0 : layer.material === "rubber" ? 1 : 2;
    gl.uniform1i(uniform("finish"), material);
    gl.uniform1f(uniform("roughness"), layer.rough ?? [0.14, 0.84, 0.42][material]);
    gl.uniform1f(uniform("grain"), layer.texture ?? 0);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_INT, 0);
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error("WebGL2 failed to draw the solid.");
  } finally {
    gl.bindVertexArray(null); gl.bindBuffer(gl.ARRAY_BUFFER, null); gl.useProgram(null);
    gl.deleteBuffer(vertices); gl.deleteBuffer(triangles);
    gl.deleteVertexArray(vao); gl.deleteProgram(program);
  }
}
