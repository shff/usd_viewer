function parseUSDA(source) {
  if (!/^\uFEFF?#usda\s+1\.0\b/.test(source)) {
    throw new Error("Open a USDA file or a USD file saved as USDA text.");
  }
  const tokens = source.match(/#[^\r\n]*|"(?:(?:\\[\s\S])|[^"\\])*"|<[^>]*>|@[^@]*@|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[\w:!.]+|[^\s]/g)
    .filter(token => !token.startsWith("#"));
  let index = 0;
  const prims = new Map();
  const warnings = new Set();
  const peek = () => tokens[index];
  const take = () => {
    if (index >= tokens.length) throw new Error("Unexpected end of USDA file.");
    return tokens[index++];
  };
  const expect = expected => {
    if (take() !== expected) throw new Error("Expected " + expected + " in USDA file.");
  };
  const isPrim = () => ["def", "over", "class"].includes(peek());
  function value() {
    const token = take();
    if (token === "[" || token === "(") {
      const end = token === "[" ? "]" : ")";
      const values = [];
      while (peek() !== end) {
        if (peek() === ",") take();
        else values.push(value());
      }
      take();
      return values;
    }
    if (token === "{") {
      skipBlock("{", "}");
      return null;
    }
    if (token.startsWith('"')) return JSON.parse(token);
    if (token.startsWith("<") || token.startsWith("@")) return token.slice(1, -1);
    if (token === "true" || token === "false") return token === "true";
    if (token === "None") return null;
    return Number.isNaN(Number(token)) ? token : Number(token);
  }
  function skipBlock(open, close) {
    let depth = 1;
    while (depth) {
      const token = take();
      if (token === open) depth++;
      if (token === close) depth--;
    }
  }
  function properties(end, prim) {
    const entries = new Map();
    while (peek() !== end && peek() !== undefined) {
      if ([";", ","].includes(peek())) {
        take();
        continue;
      }
      if (prim && isPrim()) {
        prim.children.push(readPrim(prim.path));
        continue;
      }
      const declaration = [];
      while (peek() !== undefined && !["=", "(", "{", end, ";", ","].includes(peek()) &&
             !(prim && isPrim())) {
        if (declaration.length && /^(?:custom|uniform|varying|rel|prepend|append|delete|reorder)$/.test(peek()) &&
            declaration.length > 1) break;
        // A declaration without a default is normally followed by another typed property.
        if (declaration.length >= 2 && !["[", "]"].includes(peek()) &&
            /^(?:asset|bool|color\d[fdh]|double\d?|float\d?|half\d?|int\d?|matrix\d[fd]|normal\d[fdh]|point\d[fdh]|quat[fdh]|string|texCoord\d[fdh]|token|vector\d[fdh])$/.test(peek()) &&
            !["custom", "uniform", "varying"].includes(declaration.at(-1))) break;
        declaration.push(take());
      }
      const name = declaration.at(-1);
      if (!name) throw new Error("Invalid USDA property near " + peek() + ".");
      if (peek() === "=") {
        take();
        entries.set(name, { value: value() });
        if (["references", "payload", "subLayers", "inherits", "specializes"].includes(name) &&
            entries.get(name).value?.length) {
          warnings.add("External layers and composition arcs require a flattened USDA export.");
        }
        // External references may include a prim path after the asset identifier.
        if (["references", "payload"].includes(name) && peek()?.startsWith("<")) take();
      }
      if (peek() === "(") {
        take();
        const metadata = properties(")");
        take();
        if (entries.has(name)) entries.get(name).metadata = metadata;
      }
      if (peek() === "{") {
        take();
        skipBlock("{", "}");
        warnings.add("Variant sets require a flattened USDA export.");
      }
    }
    return entries;
  }
  function readPrim(parent) {
    const specifier = take();
    const type = peek().startsWith('"') ? "" : take();
    const name = value();
    if (typeof name !== "string") throw new Error("Invalid USDA prim name.");
    const path = parent + "/" + name;
    const prim = { type, path, children: [], specifier };
    if (peek() === "(") {
      take();
      prim.metadata = properties(")");
      expect(")");
    }
    expect("{");
    prim.entries = properties("}", prim);
    expect("}");
    prims.set(path, prim);
    return prim;
  }
  let metadata = new Map();
  if (peek() === "(") {
    take();
    metadata = properties(")");
    expect(")");
  }
  const roots = [];
  while (peek() !== undefined) {
    if (!isPrim()) throw new Error("Expected a USDA prim near " + peek() + ".");
    roots.push(readPrim(""));
  }
  return { roots, prims, metadata, warnings };
}

const usdIdentity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const usdValue = (prim, name) => prim?.entries.get(name)?.value;

function usdRotation(axis, degrees) {
  const angle = degrees * Math.PI / 360;
  const rotation = [0, 0, 0, Math.cos(angle)];
  rotation["XYZ".indexOf(axis)] = Math.sin(angle);
  return transform({ rotation });
}

function usdInverse(matrix) {
  const rows = Array.from({ length: 4 }, (_, row) => [
    ...Array.from({ length: 4 }, (_, col) => matrix[col * 4 + row]),
    ...Array.from({ length: 4 }, (_, col) => Number(col === row)),
  ]);
  for (let col = 0; col < 4; col++) {
    const pivot = rows.reduce((best, row, i) =>
      i >= col && Math.abs(row[col]) > Math.abs(rows[best][col]) ? i : best, col);
    [rows[col], rows[pivot]] = [rows[pivot], rows[col]];
    const divisor = rows[col][col];
    if (!divisor) throw new Error("USD transform has no inverse.");
    rows[col] = rows[col].map(value => value / divisor);
    for (let i = 0; i < 4; i++) {
      if (i !== col) rows[i] = rows[i].map((value, j) => value - rows[i][col] * rows[col][j]);
    }
  }
  return matrix.map((_, i) => rows[i % 4][4 + Math.floor(i / 4)]);
}

function usdWorld(prim, parent, stage) {
  const order = usdValue(prim, "xformOpOrder") ?? [];
  let world = order.includes("!resetXformStack!") ? stage : parent;
  for (const token of order) {
    if (token === "!resetXformStack!") continue;
    const inverse = token.startsWith("!invert!");
    const name = inverse ? token.slice(8) : token;
    const operation = name.split(":")[1];
    const value = usdValue(prim, name);
    if (value === undefined) throw new Error("Missing static transform value for " + name + ".");
    let matrix;
    if (operation === "transform") matrix = value.flat();
    else if (operation === "translate") matrix = transform({ translation: value });
    else if (operation === "scale") matrix = transform({ scale: value });
    else if (operation === "orient") matrix = transform({ rotation: [...value.slice(1), value[0]] });
    else if (/^rotate[XYZ]$/.test(operation)) matrix = usdRotation(operation.at(-1), value);
    else if (/^rotate[XYZ]{3}$/.test(operation)) {
      matrix = [...operation.slice(6)].reverse().reduce((result, axis) =>
        multiply(result, usdRotation(axis, value["XYZ".indexOf(axis)])), usdIdentity);
    } else throw new Error("Unsupported USD transform " + name + ".");
    world = multiply(world, inverse ? usdInverse(matrix) : matrix);
  }
  return world;
}

function usdMesh(prim) {
  const points = usdValue(prim, "points");
  const counts = usdValue(prim, "faceVertexCounts");
  const indices = usdValue(prim, "faceVertexIndices");
  if (!points || !counts || !indices) return [];
  const holes = new Set(usdValue(prim, "holeIndices") ?? []);
  const leftHanded = usdValue(prim, "orientation") === "leftHanded";
  return counts.reduce((faces, count, face) => {
    const offset = faces.offset;
    faces.offset += count;
    if (holes.has(face)) return faces;
    for (let i = 1; i + 1 < count; i++) {
      const corners = leftHanded ? [offset, offset + i + 1, offset + i] : [offset, offset + i, offset + i + 1];
      faces.triangles.push({ face, corners, points: corners.map(corner => indices[corner]) });
    }
    return faces;
  }, { offset: 0, triangles: [] }).triangles;
}

function usdAttribute(prim, name, fallbackInterpolation) {
  const entry = prim.entries.get(name);
  if (!entry?.value?.length) return () => undefined;
  const interpolation = entry.metadata?.get("interpolation")?.value ??
    usdValue(prim, name + ":interpolation") ?? fallbackInterpolation;
  const indices = usdValue(prim, name + ":indices");
  return (face, corner, point) => {
    const index = {
      constant: 0, uniform: face, vertex: point, varying: point, faceVarying: corner,
    }[interpolation];
    return entry.value[indices ? indices[index] : index];
  };
}

function usdTarget(path) {
  const value = Array.isArray(path) ? path[0] : path;
  if (typeof value !== "string") return [];
  const separator = value.lastIndexOf(".");
  return separator < 0 ? [value] : [value.slice(0, separator), value.slice(separator + 1)];
}

function usdMaterial(prim, binding, prims, warnings) {
  const material = prims.get(binding);
  const [shaderPath] = usdTarget(usdValue(material, "outputs:surface.connect"));
  const shader = prims.get(shaderPath);
  if (material && usdValue(shader, "info:id") !== "UsdPreviewSurface") {
    warnings.add("Some materials use shaders other than UsdPreviewSurface.");
  }
  if (usdValue(shader, "inputs:useSpecularWorkflow")) {
    warnings.add("UsdPreviewSurface specular workflow is approximated using metallic workflow.");
  }
  const materialInput = (name, fallback) => usdValue(shader, "inputs:" + name) ?? fallback;
  const maps = {};
  const result = {
    base: materialInput("diffuseColor", [0.18, 0.18, 0.18]),
    emissive: materialInput("emissiveColor", [0, 0, 0]),
    roughness: materialInput("roughness", 0.5),
    metallic: materialInput("metallic", 0),
    opacity: materialInput("opacity", 1),
    cutoff: materialInput("opacityThreshold", 0),
    doubleSided: usdValue(prim, "doubleSided") ?? false,
    maps,
  };
  const inputs = [
    ["base", "diffuseColor", [1, 1, 1]], ["emissive", "emissiveColor", [1, 1, 1]],
    ["roughness", "roughness", 1], ["metallic", "metallic", 1], ["alpha", "opacity", 1],
    ["ao", "occlusion", 1], ["normal", "normal", 1],
  ];
  for (const [slot, name, multiplier] of inputs) {
    const [target, output] = usdTarget(usdValue(shader, "inputs:" + name + ".connect"));
    if (!target) continue;
    const texture = prims.get(target);
    const file = usdValue(texture, "inputs:file");
    if (!file || usdValue(texture, "info:id") !== "UsdUVTexture") {
      warnings.add("Some material inputs do not connect directly to a UsdUVTexture.");
      continue;
    }
    const [readerPath] = usdTarget(usdValue(texture, "inputs:st.connect"));
    const reader = prims.get(readerPath);
    const [parameterPath, parameter] = usdTarget(usdValue(reader, "inputs:varname.connect"));
    const uv = usdValue(reader, "inputs:varname") ?? usdValue(prims.get(parameterPath), parameter) ?? "st";
    const colorSpace = usdValue(texture, "inputs:sourceColorSpace");
    if (reader && usdValue(reader, "info:id") !== "UsdPrimvarReader_float2") {
      warnings.add("Texture coordinate shader nodes other than UsdPrimvarReader_float2 are approximated.");
    }
    maps[slot] = {
      file, uv, channel: { "outputs:r": 0, "outputs:g": 1, "outputs:b": 2, "outputs:a": 3 }[output] ?? 0,
      srgb: colorSpace === "sRGB" || (colorSpace !== "raw" && ["base", "emissive"].includes(slot)),
      wrapS: usdValue(texture, "inputs:wrapS"), wrapT: usdValue(texture, "inputs:wrapT"),
    };
    if (slot in result) result[slot] = multiplier;
    if (slot === "alpha") result.opacity = 1;
  }
  return result;
}
