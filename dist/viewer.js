const $ = id => document.getElementById(id);
const canvas = $("viewport");
const gl = canvas.getContext("webgl2", { alpha: true, antialias: true });
const slots = ["base", "normal", "roughness", "metallic", "ao", "emissive", "alpha"];
const presets = {
  studio: [[4, 3.6, 3.2], [1.5, 1.9, 2.7], [.38, .42, .55], [1.7, 1.6, 1.45], [.58, .72, 1.1]],
  neon: [[4, .6, 5], [.15, 4, 5], [.25, .07, .48], [1.9, .3, 2.5], [.05, 1.8, 2.4]],
  sunset: [[5, 2.4, .8], [1, .8, 2], [.58, .29, .16], [2.6, 1.3, .45], [.55, .45, 1]],
};
let model, loadVersion = 0, environment = "studio";
const bitmapOptions = { colorSpaceConversion: "none", premultiplyAlpha: "none", imageOrientation: "flipY" };
let yaw = .55, pitch = .25, zoom = 1, rotating = false;

try {
  if (!gl) throw new Error("WebGL 2 is required to display models.");
  start();
} catch (error) {
  $("status").textContent = error.message;
}

function start() {
  const program = gl.createProgram();
  const shaders = [vertexSource(), fragmentSource()];
  [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].forEach((type, index) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, shaders[index]);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  });
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const uniforms = Object.fromEntries(
    ["world", "center", "scale", "camera", "right", "up", "forward", "aspect", "exposure",
      "keyLight", "fillLight", "skyTop", "skyKey", "skyRim", "baseFactor", "emissiveFactor",
      "roughnessFactor", "metallicFactor", "alphaMode", "cutoff", "channels", "uvSet", "baseSRGB", "emissiveSRGB",
      ...slots.map(key => key + "Map")
    ].map(name => [name, gl.getUniformLocation(program, ["channels", "uvSet"].includes(name) ? name + "[0]" : name)])
  );
  const white = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, white);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  slots.forEach((key, index) => gl.uniform1i(uniforms[key + "Map"], index));
  gl.enable(gl.DEPTH_TEST);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const pointers = new Map();
  canvas.onpointerdown = event => {
    if (event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, [event.clientX, event.clientY]);
  };
  canvas.onpointermove = event => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const point = [event.clientX, event.clientY];
    const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
    if (other) {
      const before = Math.hypot(previous[0] - other[0], previous[1] - other[1]);
      const after = Math.hypot(point[0] - other[0], point[1] - other[1]);
      if (before && after) changeZoom(before / after);
    } else {
      yaw -= (point[0] - previous[0]) * .009;
      pitch = Math.max(-1.55, Math.min(1.55, pitch + (point[1] - previous[1]) * .009));
    }
    pointers.set(event.pointerId, point);
  };
  canvas.onlostpointercapture = event => pointers.delete(event.pointerId);
  canvas.addEventListener("wheel", event => {
    event.preventDefault();
    changeZoom(Math.exp(Math.max(-1, Math.min(1, event.deltaY * .001))));
  }, { passive: false });
  $("frame").onclick = frame;
  $("rotate").onclick = () => $("rotate").setAttribute("aria-pressed", rotating = !rotating);
  const buttons = [...document.querySelectorAll("[data-env]")];
  buttons.forEach(button => button.onclick = () => {
    environment = button.dataset.env;
    buttons.forEach(item => item.setAttribute("aria-pressed", item === button));
  });
  $("exposure").oninput = () => {
    const percentage = Math.round(Number($("exposure").value) * 100) + "%";
    $("exposure-value").value = percentage;
    $("exposure").setAttribute("aria-valuetext", percentage);
  };

  $("reset").onclick = () => {
    loadVersion++;
    dispose(model);
    model = undefined;
    $("model-name").textContent = "No model loaded";
    $("status").textContent = "";
    buttons[0].click();
    $("exposure").value = 1;
    $("exposure").oninput();
    if (rotating) $("rotate").click();
    frame();
  };
  $("browse").onclick = () => $("files").click();
  $("files").onchange = event => {
    loadModel([...event.target.files].map(file => [file.name, file]));
    event.target.value = "";
  };
  document.addEventListener("dragover", event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("drop", async event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    const version = ++loadVersion;
    const entries = [...event.dataTransfer.items].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
    const files = [...event.dataTransfer.files];
    try {
      const assets = entries.some(entry => entry.isDirectory)
        ? (await Promise.all(entries.map(readEntry))).flat()
        : files.map(file => [file.name, file]);
      if (version === loadVersion) await loadModel(assets);
    } catch (error) {
      if (version === loadVersion) $("status").textContent = error.message;
    }
  });
  let previousTime = 0;
  requestAnimationFrame(function render(now) {
    const ratio = Math.min(devicePixelRatio, 2);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (rotating && !pointers.size) yaw += Math.min(now - previousTime, 50) * .00045;
    previousTime = now;
    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (model) {
      const aspect = width / height;
      const distance = 3.25 * zoom / Math.min(aspect, 1);
      const forward = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
      const right = [Math.cos(yaw), 0, -Math.sin(yaw)];
      const up = [-Math.sin(pitch) * Math.sin(yaw), Math.cos(pitch), -Math.sin(pitch) * Math.cos(yaw)];
      gl.uniform3fv(uniforms.camera, forward.map(value => value * distance));
      gl.uniform3fv(uniforms.right, right);
      gl.uniform3fv(uniforms.up, up);
      gl.uniform3fv(uniforms.forward, forward);
      gl.uniform3fv(uniforms.center, model.center);
      gl.uniform1f(uniforms.scale, model.scale);
      gl.uniform1f(uniforms.aspect, aspect);
      gl.uniform1f(uniforms.exposure, Number($("exposure").value));
      const [keyLight, fillLight, skyTop, skyKey, skyRim] = presets[environment];
      gl.uniform3fv(uniforms.keyLight, keyLight);
      gl.uniform3fv(uniforms.fillLight, fillLight);
      gl.uniform3fv(uniforms.skyTop, skyTop);
      gl.uniform3fv(uniforms.skyKey, skyKey);
      gl.uniform3fv(uniforms.skyRim, skyRim);
      for (const primitive of model.primitives) {
        const { material, world, vao, count } = primitive;
        const { base, emissive, roughness, metallic, opacity, cutoff, maps, doubleSided } = material;
        gl.uniformMatrix4fv(uniforms.world, false, world);
        gl.uniform4fv(uniforms.baseFactor, [...base, opacity]);
        gl.uniform3fv(uniforms.emissiveFactor, emissive);
        gl.uniform1f(uniforms.roughnessFactor, roughness);
        gl.uniform1f(uniforms.metallicFactor, metallic);
        gl.uniform1i(uniforms.alphaMode, cutoff > 0 ? 1 : material.blend ? 2 : 0);
        gl.uniform1f(uniforms.cutoff, cutoff);
        gl.uniform1i(uniforms.baseSRGB, Number(Boolean(maps.base?.srgb)));
        gl.uniform1i(uniforms.emissiveSRGB, Number(Boolean(maps.emissive?.srgb)));
        const channels = [], uvSets = [];
        slots.forEach((key, index) => {
          const map = maps[key];
          channels.push(map?.channel ?? -1);
          uvSets.push(map?.uvSet ?? 0);
          gl.activeTexture(gl.TEXTURE0 + index);
          gl.bindTexture(gl.TEXTURE_2D, map?.texture ?? white);
        });
        gl.uniform1iv(uniforms.channels, channels);
        gl.uniform1iv(uniforms.uvSet, uvSets);
        if (doubleSided) gl.disable(gl.CULL_FACE);
        else gl.enable(gl.CULL_FACE);
        gl.frontFace(primitive.mirrored ? gl.CW : gl.CCW);
        if (material.blend) {
          gl.enable(gl.BLEND);
          gl.depthMask(false);
        }
        gl.bindVertexArray(vao);
        gl.drawArrays(gl.TRIANGLES, 0, count);
      }
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    requestAnimationFrame(render);
  });
}

function frame() {
  yaw = .55;
  pitch = .25;
  zoom = 1;
}

function changeZoom(ratio) {
  zoom = Math.max(.15, Math.min(25, zoom * ratio));
}

async function readEntry(entry, path = "") {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [[path + file.name, file]];
  }
  const reader = entry.createReader();
  const entries = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    entries.push(...batch);
  }
  return (await Promise.all(entries.map(child => readEntry(child, path + entry.name + "/")))).flat();
}

function dispose(asset) {
  if (!asset) return;
  asset.arrays.forEach(array => gl.deleteVertexArray(array));
  asset.buffers.forEach(buffer => gl.deleteBuffer(buffer));
  asset.textures.forEach(texture => gl.deleteTexture(texture));
}

async function loadModel(files) {
  const version = ++loadVersion;
  const models = files.filter(([path]) => /\.(usd|usda)$/i.test(path));
  if (models.length !== 1) {
    $("status").textContent = "Select one USDA or text-format USD file and its textures.";
    return;
  }
  const [path, file] = models[0];
  const next = { arrays: [], buffers: [], textures: [], primitives: [] };
  $("status").textContent = "Loading " + file.name + "…";
  try {
    const stage = parseUSDA(await file.text());
    if (version !== loadVersion) return;
    await uploadStage(next, stage, path, files, () => version !== loadVersion);
    if (version !== loadVersion) {
      dispose(next);
      return;
    }
    dispose(model);
    model = next;
    $("model-name").textContent = file.name;
    $("status").textContent = [...stage.warnings].join(" ");
    frame();
  } catch (error) {
    dispose(next);
    if (version === loadVersion) $("status").textContent = error.message;
  }
}

async function uploadStage(next, stage, path, files, cancelled) {
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  const world = stage.metadata.get("upAxis")?.value === "Z" ? usdRotation("X", -90) : usdIdentity;
  const sources = new Map(files);
  const textures = new Map();
  const directory = path.slice(0, path.lastIndexOf("/") + 1);
  const normalizedPath = value => {
    const parts = [];
    for (const part of value.replaceAll("\\", "/").split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return parts.join("/");
  };
  async function textureFor(map) {
    const filename = normalizedPath(directory + map.file);
    const basename = normalizedPath(map.file).split("/").at(-1);
    const matches = files.filter(([name]) => name.split("/").at(-1) === basename);
    const blob = sources.get(filename) ?? (matches.length === 1 ? matches[0][1] : undefined);
    if (!blob) {
      stage.warnings.add("Missing or ambiguous texture: " + map.file + ".");
      return;
    }
    const key = JSON.stringify([filename, map.wrapS, map.wrapT]);
    if (textures.has(key)) return textures.get(key);
    let image;
    try {
      image = await createImageBitmap(blob, bitmapOptions);
    } catch {
      stage.warnings.add("Cannot decode texture: " + map.file + ".");
      return;
    }
    try {
      if (cancelled()) return;
      const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      if (image.width > limit || image.height > limit) {
        stage.warnings.add("Texture exceeds GPU limits: " + map.file + ".");
        return;
      }
      const texture = gl.createTexture();
      next.textures.push(texture);
      const wrap = { clamp: gl.CLAMP_TO_EDGE, repeat: gl.REPEAT, mirror: gl.MIRRORED_REPEAT };
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap[map.wrapS] ?? gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap[map.wrapT] ?? gl.REPEAT);
      gl.generateMipmap(gl.TEXTURE_2D);
      textures.set(key, texture);
      return texture;
    } finally {
      image.close();
    }
  }

  async function drawMesh(prim, triangles, binding, matrix) {
    const material = usdMaterial(prim, binding, stage.prims, stage.warnings);
    const uvNames = [];
    for (const [slot, map] of Object.entries(material.maps)) {
      const uv = "primvars:" + map.uv;
      if (!usdValue(prim, uv)?.length || (!uvNames.includes(uv) && uvNames.length === 2)) {
        stage.warnings.add("Missing or unsupported texture coordinates: " + map.uv + ".");
        delete material.maps[slot];
        continue;
      }
      map.texture = await textureFor(map);
      if (cancelled()) return;
      if (!map.texture) {
        delete material.maps[slot];
        if (slot === "base") material.base = [0.18, 0.18, 0.18];
        if (slot === "emissive") material.emissive = [0, 0, 0];
        if (slot === "metallic") material.metallic = 0;
        if (slot === "roughness") material.roughness = 0.5;
        continue;
      }
      if (!uvNames.includes(uv)) uvNames.push(uv);
      map.uvSet = uvNames.indexOf(uv);
    }
    material.blend = !material.cutoff && (material.opacity < 1 || Boolean(material.maps.alpha));
    const points = usdValue(prim, "points");
    const normal = usdAttribute(prim, usdValue(prim, "primvars:normals") ? "primvars:normals" : "normals", "vertex");
    const display = binding ? () => undefined : usdAttribute(prim, "primvars:displayColor", "constant");
    const readUV = uvNames.map(name => usdAttribute(prim, name, "constant"));
    if (!binding && usdValue(prim, "primvars:displayColor")) material.base = [1, 1, 1];
    const data = new Float32Array(triangles.length * 3 * 14);
    let offset = 0;
    for (const triangle of triangles) {
      triangle.points.forEach((point, index) => {
        const position = points[point];
        if (!position || position.length !== 3 || !position.every(Number.isFinite)) {
          throw new Error("Invalid point on " + prim.path + ".");
        }
        for (let axis = 0; axis < 3; axis++) {
          const value = position[0] * matrix[axis] + position[1] * matrix[axis + 4]
            + position[2] * matrix[axis + 8] + matrix[axis + 12];
          minimum[axis] = Math.min(value, minimum[axis]);
          maximum[axis] = Math.max(value, maximum[axis]);
        }
        const args = [triangle.face, triangle.corners[index], point];
        const uv0 = readUV[0]?.(...args) ?? [0, 0];
        const uv1 = readUV[1]?.(...args) ?? [0, 0];
        data.set([
          ...position, ...(normal(...args) ?? [0, 0, 0]),
          ...uv0, ...uv1,
          ...(display(...args) ?? [1, 1, 1]), 1,
        ], offset);
        offset += 14;
      });
    }
    const vao = gl.createVertexArray();
    next.arrays.push(vao);
    gl.bindVertexArray(vao);
    const buffer = gl.createBuffer();
    next.buffers.push(buffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    let strideOffset = 0;
    [3, 3, 2, 2, 4].forEach((size, location) => {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 14 * 4, strideOffset);
      strideOffset += size * 4;
    });
    const mirrored = matrix[0] * (matrix[5] * matrix[10] - matrix[9] * matrix[6])
      - matrix[4] * (matrix[1] * matrix[10] - matrix[9] * matrix[2])
      + matrix[8] * (matrix[1] * matrix[6] - matrix[5] * matrix[2]) < 0;
    next.primitives.push({ vao, material, world: matrix, count: triangles.length * 3, mirrored });
  }

  async function visit(prim, parent, inheritedBinding) {
    if (cancelled() || prim.specifier === "class" || prim.metadata?.get("active")?.value === false ||
        usdValue(prim, "visibility") === "invisible") return;
    const matrix = usdWorld(prim, parent, world);
    const [bound] = usdTarget(usdValue(prim, "material:binding"));
    const binding = bound ?? inheritedBinding;
    if (prim.type === "Mesh") {
      const faceMaterials = new Map();
      for (const subset of prim.children.filter(child => child.type === "GeomSubset")) {
        const [target] = usdTarget(usdValue(subset, "material:binding"));
        if (!target || usdValue(subset, "elementType") !== "face") continue;
        for (const face of usdValue(subset, "indices") ?? []) faceMaterials.set(face, target);
      }
      const groups = new Map();
      for (const triangle of usdMesh(prim)) {
        const target = faceMaterials.get(triangle.face) ?? binding;
        if (!groups.has(target)) groups.set(target, []);
        groups.get(target).push(triangle);
      }
      for (const [target, group] of groups) {
        if (cancelled()) return;
        await drawMesh(prim, group, target, matrix);
      }
    }
    for (const child of prim.children) await visit(child, matrix, binding);
  }

  for (const prim of stage.roots) await visit(prim, world);
  if (cancelled()) return;
  if (!next.primitives.length || !minimum.every(Number.isFinite) || !maximum.every(Number.isFinite)) {
    throw new Error("No renderable meshes. " + [...stage.warnings].join(" "));
  }
  next.center = minimum.map((value, axis) => (value + maximum[axis]) / 2);
  next.scale = 2 / (Math.hypot(...maximum.map((value, axis) => value - minimum[axis])) || 1);
  next.primitives.sort((a, b) => Number(a.material.blend) - Number(b.material.blend));
}

function transform({ translation = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1] }) {
  const [x, y, z, w] = rotation;
  const [a, b, c] = scale;
  return [
    a * (1 - 2 * (y*y + z*z)), a * 2 * (x*y + z*w), a * 2 * (x*z - y*w), 0,
    b * 2 * (x*y - z*w), b * (1 - 2 * (x*x + z*z)), b * 2 * (y*z + x*w), 0,
    c * 2 * (x*z + y*w), c * 2 * (y*z - x*w), c * (1 - 2 * (x*x + y*y)), 0,
    ...translation, 1,
  ];
}

function multiply(a, b) {
  return b.map((_, i) => {
    const row = i % 4, column = i - row;
    return a[row] * b[column] + a[row + 4] * b[column + 1]
      + a[row + 8] * b[column + 2] + a[row + 12] * b[column + 3];
  });
}

function vertexSource() {
  return `#version 300 es
  layout(location=0) in vec3 position;
  layout(location=1) in vec3 normal;
  layout(location=2) in vec2 uv0;
  layout(location=3) in vec2 uv1;
  layout(location=4) in vec4 color;
  uniform mat4 world;
  uniform vec3 center, camera, right, up, forward;
  uniform float scale, aspect;
  out vec3 p, n;
  out vec2 uv, secondUV;
  out vec4 vertexColor;
  void main() {
    p = ((world * vec4(position, 1.0)).xyz - center) * scale;
    mat3 basis = mat3(world);
    n = transpose(inverse(basis)) * normal;
    uv = uv0;
    secondUV = uv1;
    vertexColor = color;
    vec3 delta = p - camera;
    float depth = -dot(delta, forward);
    gl_Position = vec4(dot(delta, right) * 2.414 / aspect, dot(delta, up) * 2.414,
      depth * 1.00002 - 0.012, depth);
  }`;
}

function fragmentSource() {
  return `#version 300 es
  precision highp float;
  in vec3 p, n;
  in vec2 uv, secondUV;
  in vec4 vertexColor;
  out vec4 pixel;
  uniform sampler2D baseMap, normalMap, roughnessMap, metallicMap, aoMap, emissiveMap, alphaMap;
  uniform int channels[7], uvSet[7], alphaMode;
  uniform bool baseSRGB, emissiveSRGB;
  uniform vec4 baseFactor;
  uniform vec3 camera, keyLight, fillLight, skyTop, skyKey, skyRim, emissiveFactor;
  uniform float exposure, roughnessFactor, metallicFactor, cutoff;
  vec2 coords(int slot) { return uvSet[slot] == 1 ? secondUV : uv; }
  float component(vec4 value, int channel) { return value[max(channel, 0)]; }
  vec3 linearRGB(vec3 c) {
    return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), greaterThan(c, vec3(.04045)));
  }
  vec3 srgb(vec3 c) {
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - .055, greaterThan(c, vec3(.0031308)));
  }
  const vec3 keyDir = normalize(vec3(-.7, 1., 1.5));
  const vec3 rimDir = normalize(vec3(1., .4, .4));
  vec3 sky(vec3 d, float r) {
    vec3 c = mix(vec3(.055, .065, .09), skyTop, clamp(d.y * .6 + .45, 0., 1.));
    float power = mix(150., 2., r * r);
    c += skyKey * pow(max(0., dot(d, keyDir)), power) * mix(2., .25, r);
    c += skyRim * pow(max(0., dot(d, rimDir)), power) * mix(1.2, .2, r);
    c += vec3(.4) * pow(max(0., dot(d, normalize(vec3(.1, 1., -.8)))), mix(70., 2., r)) * mix(1., .1, r);
    return c;
  }
  vec3 light(vec3 norm, vec3 view, vec3 ray, vec3 base, float metal, float rough) {
    vec3 halfRay = normalize(view + ray);
    float nl = max(dot(norm, ray), 0.0);
    float nv = max(dot(norm, view), .001);
    float nh = max(dot(norm, halfRay), 0.0);
    float vh = max(dot(view, halfRay), 0.0);
    float a = rough * rough;
    float a2 = a * a;
    float d = nh * nh * (a2 - 1.0) + 1.0;
    float distribution = a2 / (3.14159 * d * d);
    float k = (rough + 1.0) * (rough + 1.0) / 8.0;
    float visibility = 1.0 / (4.0 * (nv * (1.0 - k) + k) * (nl * (1.0 - k) + k));
    vec3 f0 = mix(vec3(.04), base, metal);
    vec3 fresnel = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
    return nl * ((1.0 - fresnel) * base * (1.0 - metal) / 3.14159 + distribution * visibility * fresnel);
  }
  void main() {
    vec3 albedo = texture(baseMap, coords(0)).rgb;
    float opacity = channels[6] >= 0 ? component(texture(alphaMap, coords(6)), channels[6]) : 1.0;
    vec4 base = vec4(baseSRGB ? linearRGB(albedo) : albedo, opacity) * baseFactor * vertexColor;
    if (alphaMode == 1 && base.a < cutoff) discard;
    vec3 norm = length(n) > .00001 ? normalize(n) : normalize(cross(dFdx(p), dFdy(p)));
    if (!gl_FrontFacing && length(n) > .00001) norm = -norm;
    if (channels[1] >= 0) {
      vec2 xy = coords(1);
      vec2 dx = dFdx(xy), dy = dFdy(xy);
      float det = dx.x * dy.y - dx.y * dy.x;
      vec3 bump = texture(normalMap, xy).xyz * 2.0 - 1.0;
      if (abs(det) > .00000001) {
        vec3 tangent = (dFdx(p) * dy.y - dFdy(p) * dx.y) / det;
        vec3 bitangent = (dFdy(p) * dx.x - dFdx(p) * dy.x) / det;
        tangent = normalize(tangent - norm * dot(norm, tangent));
        norm = normalize(mat3(tangent, cross(norm, tangent) * sign(dot(cross(norm, tangent), bitangent)), norm) * bump);
      }
    }
    float rough = clamp(component(texture(roughnessMap, coords(2)), channels[2]) * roughnessFactor, .045, 1.0);
    float metal = clamp(component(texture(metallicMap, coords(3)), channels[3]) * metallicFactor, 0.0, 1.0);
    float ao = component(texture(aoMap, coords(4)), channels[4]);
    vec3 view = normalize(camera - p);
    vec3 shaded = light(norm, view, keyDir, base.rgb, metal, rough) * keyLight
      + light(norm, view, rimDir, base.rgb, metal, rough) * fillLight;
    vec3 f0 = mix(vec3(.04), base.rgb, metal);
    vec3 fresnel = f0 + (max(vec3(1. - rough), f0) - f0) * pow(1. - max(dot(norm, view), 0.), 5.);
    vec3 emission = texture(emissiveMap, coords(5)).rgb;
    shaded += (base.rgb * (1. - metal) * sky(norm, 1.) * .6 + sky(reflect(-view, norm), rough) * fresnel) * ao
      + (emissiveSRGB ? linearRGB(emission) : emission) * emissiveFactor;
    shaded *= exposure;
    vec3 result = (shaded * (2.51 * shaded + .03)) / (shaded * (2.43 * shaded + .59) + .14);
    pixel = vec4(srgb(clamp(result, 0.0, 1.0)), alphaMode == 2 ? base.a : 1.0);
  }`;
}
