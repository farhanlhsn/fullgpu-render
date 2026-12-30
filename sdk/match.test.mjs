// Igualar el color de dos planos: las cuentas, con escenas inventadas que pasan por "otra cámara", y la orden entera con un motor de mentira
// (no hace falta GPU).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { matchColor } from "./index.mjs";
import { matchFrames, moments, parseMatchArgs } from "./match.mjs";

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const [W, H] = [128, 72];

/** Números de 0 a 1, siempre los mismos para una semilla. */
function dice(seed) {
  let a = seed * 7919 + 1;
  return () => ((a = (Math.imul(a, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

/** Una escena de manchas de colores: el color de un punto de [0, 1] x [0, 1]. */
function invent(seed) {
  const r = dice(seed);
  const tone = () => [r(), r(), r()].map((v) => 0.12 + 0.7 * v);
  const [top, bottom] = [tone(), tone()];
  const blobs = Array.from({ length: 90 }, () => ({ x: r(), y: r(), w: 0.02 + 0.09 * r(), h: 0.03 + 0.14 * r(), round: r() < 0.5, color: tone() }));
  return (x, y) => {
    let c = top.map((v, i) => v + (bottom[i] - v) * y);
    for (const b of blobs) {
      const [dx, dy] = [Math.abs(x - b.x) / b.w, Math.abs(y - b.y) / b.h];
      if (b.round ? dx * dx + dy * dy < 1 : dx < 1 && dy < 1) c = b.color;
    }
    return c;
  };
}

const scenes = new Map();
const scene = (seed) => scenes.get(seed) ?? scenes.set(seed, invent(seed)).get(seed);

/** Un fotograma de lo que da `at(x, y)`, con los bordes suavizados. */
function shoot(at, w = W, h = H) {
  const px = new Float32Array(w * h * 3);
  const n = 3;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) at((x + (i + 0.5) / n) / w, (y + (j + 0.5) / n) / h).forEach((v, k) => (px[3 * (y * w + x) + k] += v / n / n));
    }
  }
  return { w, h, px };
}

/** El mismo fotograma con otra cámara: más oscuro y cálido, con los negros levantados y menos color. */
const camera = ({ w, h, px }) => {
  const out = px.map((v, i) => [0.05, 0.03, 0.02][i % 3] + 0.9 * (v * [0.88, 0.75, 0.6][i % 3]) ** [1.05, 1.15, 1.2][i % 3]);
  for (let i = 0; i < out.length; i += 3) {
    const y = 0.2126 * out[i] + 0.7152 * out[i + 1] + 0.0722 * out[i + 2];
    for (let k = 0; k < 3; k++) out[i + k] = Math.round((y + (out[i + k] - y) * 0.75) * 255) / 255;
  }
  return { w, h, px: out };
};

/** Lo que da en `v` una curva de puntos, aquí a trozos rectos. */
function along(points, v) {
  const i = points.findIndex(([x]) => x >= v);
  if (i <= 0) return points.at(i)[1];
  const [[x0, y0], [x1, y1]] = [points[i - 1], points[i]];
  return y0 + ((v - x0) / (x1 - x0)) * (y1 - y0);
}

/** Lo que hace shaders/grade.wgsl con lo que da matchFrames(). */
function graded({ w, h, px }, { lift = [0, 0, 0], gamma = [1, 1, 1], gain = [1, 1, 1], saturation = 1, curves = {} }) {
  const out = px.map((v, i) => Math.max(0, gain[i % 3] * (v + lift[i % 3] * (1 - v))) ** (1 / gamma[i % 3]));
  for (let i = 0; i < out.length; i += 3) {
    const y = 0.2126 * out[i] + 0.7152 * out[i + 1] + 0.0722 * out[i + 2];
    for (let k = 0; k < 3; k++) {
      const v = y + (out[i + k] - y) * saturation;
      const points = curves[["red", "green", "blue"][k]];
      out[i + k] = Math.min(1, Math.max(0, points ? along(points, v) : v));
    }
  }
  return { w, h, px: out };
}

/** Lo que se apartan de media dos fotogramas, en % de lo que hay del negro al blanco. */
const apart = (a, b) => (100 * a.px.reduce((sum, v, i) => sum + Math.abs(v - b.px[i]), 0)) / a.px.length;
const average = ({ px }, k) => px.reduce((sum, v, i) => (i % 3 === k ? sum + v : sum), 0) / (px.length / 3);

test("matchFrames: la misma escena con otra cámara vuelve a sus colores", () => {
  for (const seed of [1, 2, 3]) {
    const [first, later] = [scene(seed), (x, y) => scene(seed)(x + 0.06, y)].map((s) => shoot(s));
    const clip = camera(later);
    const { grade, by, shared, difference } = matchFrames([clip], [first]);
    assert.ok(apart(clip, later) > 10, "la otra cámara se nota");
    assert.ok(apart(graded(clip, grade), later) < 1, `escena ${seed}: ${apart(graded(clip, grade), later)}`);
    assert.equal(by, "details");
    assert.ok(shared >= 40 && difference.before > 8 && difference.after < 1.5, JSON.stringify({ shared, difference }));
  }
});

test("matchFrames: lo que solo sale en uno de los dos no cambia el color", () => {
  // Dos encuadres con un trozo en común, y a los lados cosas muy distintas: aquí las medias de cada plano engañan.
  const [room, left, right] = [scene(4), () => [0.75, 0.1, 0.08], () => [0.05, 0.12, 0.5]];
  const reference = shoot((x, y) => (x < 0.45 ? left(x, y) : room(x, y)));
  const truth = shoot((x, y) => (x > 0.55 ? right(x, y) : room(x + 0.45, y)));
  const { grade, by } = matchFrames([camera(truth)], [reference]);
  assert.equal(by, "details");
  assert.ok(apart(graded(camera(truth), grade), truth) < 1.5, `${apart(graded(camera(truth), grade), truth)}`);
});

test("matchFrames: reconoce la escena vista de más cerca o de más lejos", () => {
  const near = (seed) => (x, y) => scene(seed)(0.15 + 0.7 * x, 0.15 + 0.7 * y);
  for (const [clip, reference, name] of [[near(5), scene(5), "más cerca"], [scene(6), near(6), "más lejos"]]) {
    const truth = shoot(clip);
    const { grade, by, shared } = matchFrames([camera(truth)], [shoot(reference)]);
    assert.ok(by === "details" && shared > 60, `${name}: ${by}, ${shared} detalles`); // buscando solo a un tamaño son unos 20
    assert.ok(apart(graded(camera(truth), grade), truth) < 1.5, `${name}: ${apart(graded(camera(truth), grade), truth)}`);
  }
});

test("matchFrames: si no comparten nada solo se acerca al color general", () => {
  const [clip, reference] = [camera(shoot(scene(7))), shoot(scene(8))];
  const { grade, by, difference } = matchFrames([clip], [reference]);
  assert.deepEqual([by, difference], ["overall", null]);
  const after = graded(clip, grade);
  for (const k of [0, 1, 2]) assert.ok(Math.abs(average(after, k) - average(reference, k)) < 0.9 * Math.abs(average(clip, k) - average(reference, k)), `canal ${k}`);
  for (const v of [...grade.gamma, ...grade.gain]) assert.ok(v >= 0.6 && v <= 1.7, JSON.stringify(grade));
});

test("matchFrames: en una referencia oscura todo se parece, y no por eso es lo mismo", () => {
  const dim = (seed, light) => shoot((x, y) => scene(seed)(x, y).map((v) => 0.02 + light * v));
  for (const seed of [25, 30]) assert.equal(matchFrames([shoot(scene(seed))], [dim(seed + 20, 0.13)]).by, "overall", `escena ${seed}`);
  // Y si de verdad es lo mismo, al anochecer también se reconoce.
  assert.equal(matchFrames([shoot((x, y) => scene(25)(x + 0.05, y))], [dim(25, 0.3)]).by, "details");
});

test("matchFrames: lo que las dos cámaras han quemado sigue siendo blanco", () => {
  // Una ventana: el sensor no da más de sí, así que es blanca en las dos aunque lo demás tenga otro tono.
  const inside = (x, y) => x > 0.3 && x < 0.5 && y > 0.2 && y < 0.6;
  const room = (x, y) => (inside(x, y) ? [1, 1, 1] : scene(10)(x, y));
  const truth = shoot((x, y) => room(x + 0.05, y));
  const dimmed = shoot(room);
  dimmed.px.forEach((v, i) => (dimmed.px[i] = v ** 1.3)); // la referencia es más oscura: hay que bajar los tres canales
  const clip = { ...truth, px: truth.px.map((v, i) => (v > 0.999 ? 1 : v * [1, 0.94, 0.86][i % 3])) };
  const { grade, by } = matchFrames([clip], [dimmed]);
  assert.equal(by, "details");
  const after = graded(clip, grade);
  const [window, wall] = [Math.round(0.4 * H) * W + Math.round(0.35 * W), Math.round(0.9 * H) * W + Math.round(0.35 * W)].map((i) => [...after.px.slice(3 * i, 3 * i + 3)]);
  assert.ok(Math.min(...window) > 0.99, `la ventana: ${window}`);
  assert.ok(Math.abs(wall[0] - truth.px[3 * (Math.round(0.9 * H) * W + Math.round(0.35 * W))] ** 1.3) < 0.03, `la pared: ${wall}`);
  assert.ok(apart(after, { ...truth, px: truth.px.map((v) => v ** 1.3) }) < 1.2);
  // Lo mismo si solo se quemó un canal: el azul, demasiado fuerte, ya no daba más, y el rojo no llegó.
  const bluish = { ...truth, px: truth.px.map((v, i) => (v > 0.999 ? [0.9, 0.95, 1][i % 3] : v * [0.9, 0.95, 1.15][i % 3])) };
  const fixed = graded(bluish, matchFrames([bluish], [shoot(room)]).grade);
  const spot = 3 * (Math.round(0.4 * H) * W + Math.round(0.35 * W));
  assert.ok(Math.min(...fixed.px.slice(spot, spot + 3)) > 0.97, `la ventana azulada: ${fixed.px.slice(spot, spot + 3)}`);
  // Si en la referencia no hay nada quemado, el blanco es un color más.
  const plain = matchFrames([camera(shoot((x, y) => scene(10)(x + 0.05, y)))], [shoot(scene(10))]);
  assert.equal(plain.grade.curves, undefined);
});

test("matchFrames: si ya están igualados no hay nada que corregir", () => {
  const still = shoot(scene(9));
  const { grade, by, difference } = matchFrames([still], [shoot((x, y) => scene(9)(x + 0.05, y))]);
  assert.deepEqual([grade, by], [{}, "details"]);
  assert.equal(difference.after, difference.before);
});

test("matchFrames: las bandas negras no cuentan", () => {
  const [clip, reference] = [camera(shoot(scene(7))), shoot(scene(8))];
  // La misma imagen con bandas arriba y abajo, en un cuadro más alto.
  const boxed = ({ w, h, px }) => ({ w, h: h + 40, px: Float32Array.from([...new Float32Array(w * 20 * 3).fill(0.01), ...px, ...new Float32Array(w * 20 * 3).fill(0.01)]) });
  assert.deepEqual(matchFrames([boxed(clip)], [reference]), matchFrames([clip], [reference]));
  assert.deepEqual(matchFrames([clip], [boxed(reference)]), matchFrames([clip], [reference]));
});

test("matchFrames: un plano liso da números, y uno negro, un error", () => {
  const flat = shoot(() => [0.4, 0.5, 0.6], 32, 18);
  const { grade, by } = matchFrames([flat], [shoot(scene(8))]);
  assert.equal(by, "overall");
  assert.ok([...grade.lift, ...grade.gamma, ...grade.gain, grade.saturation].every(Number.isFinite), JSON.stringify(grade));
  const black = shoot(() => [0, 0, 0], 32, 18);
  assert.throws(() => matchFrames([black], [flat]), /the clip is black/);
  assert.throws(() => matchFrames([flat], [black, black]), /the reference is black/);
});

test("moments: repartidos por todo el plano, por un trozo o en un instante", () => {
  assert.deepEqual(moments(8), [1, 3, 5, 7]);
  assert.deepEqual(moments(20, [10, 12]), [10.25, 10.75, 11.25, 11.75]);
  assert.deepEqual(moments(20, 3), [3]);
  assert.deepEqual(moments(20, [3, 3]), [3]);
  assert.deepEqual(moments(20, [18, 30]), [18.25, 18.75, 19.25, 19.75], "hasta donde llega");
  assert.deepEqual(moments(null), [0], "una imagen");
  assert.throws(() => moments(20, 21), /lasts 20 s/);
  assert.throws(() => moments(20, [22, 30]), /lasts 20 s/);
  for (const at of [-1, "a", [3, 2], [1, 2, 3], NaN]) assert.throws(() => moments(20, at), /must be a second or a stretch/, String(at));
});

test("parseMatchArgs: los dos planos, la salida y los momentos", () => {
  assert.deepEqual(parseMatchArgs(["a.mp4", "b.mp4"]), { input: "a.mp4", reference: "b.mp4" });
  assert.deepEqual(parseMatchArgs(["a.mp4", "b.jpg", "c.json", "--at=12", "--reference-at", "3.5-8", "--preview", "p.png", "--json"]), { input: "a.mp4", reference: "b.jpg", output: "c.json", at: 12, referenceAt: [3.5, 8], preview: "p.png", json: true });
  assert.deepEqual(parseMatchArgs(["a.mp4", "--help"]), { help: true });
  assert.throws(() => parseMatchArgs(["a.mp4"]), /needs a clip and a reference/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "c.cube"]), /must end in \.json/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "c.json", "d.json"]), /only one output/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "--preview", "p.mp4"]), /--preview.*\.png, \.jpg or \.webp/);
  assert.throws(() => parseMatchArgs(["a.png", "b.mp4", "--preview", "./a.png"]), /same file/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "--at"]), /--at needs a value/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "--at", "1:20"]), /--at must be a second or a stretch/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "--at", "8-3"]), /--at must be a second or a stretch/);
  assert.throws(() => parseMatchArgs(["a.mp4", "b.mp4", "--strength", "1"]), /Unknown option: --strength/);
});

// ---------- La orden ----------

const linux = { skip: process.platform === "win32" && "el motor de mentira es un script" };

/** Un PNG con el fotograma ampliado cuatro veces: justo lo que la orden le pide al motor. */
function png({ w, h, px }, by = 4) {
  const rows = [];
  for (let y = 0; y < h * by; y++) {
    const row = Buffer.alloc(1 + w * by * 3);
    for (let i = 0; i < w * by * 3; i++) row[i + 1] = Math.round(px[3 * (Math.floor(y / by) * w + Math.floor(i / 3 / by)) + (i % 3)] * 255);
    rows.push(row);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w * by, 0);
  head.writeUInt32BE(h * by, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

/** Carpeta con cuatro imágenes y un motor que, de una composición con una sola, saca esa misma; de las demás guarda lo que le piden. */
function fake() {
  const dir = mkdtempSync(join(tmpdir(), "match-"));
  const engine = join(dir, "engine");
  writeFileSync(engine, `#!${process.execPath}
    const fs = require("fs"), parts = [];
    require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
      const p = JSON.parse(l);
      parts.push(p);
      if (p.abort) process.exit(1);
      if (!p.end) return;
      const images = parts.flatMap((q) => q.images ?? []), { files } = parts.find((q) => q.output).output;
      if (images.length > 1) fs.writeFileSync(__dirname + "/preview.json", JSON.stringify(parts));
      for (const f of files) fs.copyFileSync(images[0].file, f);
      console.log(JSON.stringify({ fps: 100 }));
      process.exit(0);
    });`);
  chmodSync(engine, 0o755);
  const room = shoot(scene(1));
  for (const [name, frame] of [["room", room], ["other-camera", camera(shoot((x, y) => scene(1)(x + 0.06, y)))], ["street", shoot(scene(8))], ["black", shoot(() => [0, 0, 0])]]) writeFileSync(join(dir, `${name}.png`), png(frame));
  const env = { ...process.env, FULLGPU_BIN: engine };
  return { dir, engine, run: (...args) => spawnSync(process.execPath, [CLI, "match", ...args], { cwd: dir, env, encoding: "utf8" }) };
}

test("fullgpu match: escribe el grade en un .json", linux, () => {
  const t = fake();
  const r = t.run("other-camera.png", "room.png", "looks/a.json");
  assert.equal(r.status, 0, r.stderr);
  const grade = JSON.parse(readFileSync(join(t.dir, "looks/a.json"), "utf8"));
  assert.deepEqual(Object.keys(grade), ["lift", "gamma", "gain", "saturation"]);
  assert.match(r.stdout, /^looks\/a\.json: \d+ details that both show were \d+\.\d apart and are now \d+\.\d apart/);
  assert.equal(r.stderr, "");
  assert.deepEqual(readdirSync(join(t.dir, "looks")), ["a.json"]);
  const j = JSON.parse(t.run("other-camera.png", "room.png", "looks/a.json", "--json").stdout);
  assert.deepEqual([j.ok, j.command, j.files, j.grade, j.by, j.warnings], [true, "match", ["looks/a.json"], grade, "details", []]);
  assert.ok(j.shared > 40 && j.difference.after < j.difference.before && j.seconds > 0);
});

test("fullgpu match: sin salida lo enseña, y avisa si es solo una aproximación", linux, () => {
  const t = fake();
  const r = t.run("street.png", "room.png");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).gain, "en stdout, solo el grade");
  assert.match(r.stderr, /warning: .*have little in common.*overall colors.*--at/);
  assert.deepEqual(readdirSync(t.dir).filter((f) => f.endsWith(".json")), []);
  const same = t.run("room.png", "room.png", "same.json");
  assert.match(same.stdout, /already match/);
  assert.equal(readFileSync(join(t.dir, "same.json"), "utf8"), "{}\n");
});

test("fullgpu match: --preview pinta el antes, el después y la referencia", linux, () => {
  const t = fake();
  const r = t.run("other-camera.png", "room.png", "a.json", "--preview", "p.png");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(t.dir, "p.png")));
  const parts = JSON.parse(readFileSync(join(t.dir, "preview.json"), "utf8"));
  assert.deepEqual(parts.flatMap((p) => p.images ?? []).map((i) => i.file.split("/").at(-1)).sort(), ["other-camera.png", "room.png"]);
  assert.equal(JSON.stringify(parts).match(/"kind":"grade"/g).length, 1, "solo uno lleva la corrección");
  assert.match(r.stdout, /p\.png/);
  assert.equal(t.run("other-camera.png", "room.png", "a.json", "--preview", "p.png").status, 0, "se puede repetir");
});

test("fullgpu match: errores claros, sin dejar archivos a medias", linux, () => {
  const t = fake();
  const failed = (args, code, said) => {
    const r = t.run(...args);
    assert.equal(r.status, code, `${args}: ${r.stderr}`);
    assert.match(r.stderr, said);
  };
  failed(["room.png"], 2, /needs a clip and a reference[^]*Usage: fullgpu match/);
  failed(["none.png", "room.png", "a.json"], 1, /Error: none\.png not found/);
  failed(["room.png", "none.png", "a.json"], 1, /Error: none\.png not found/);
  failed(["black.png", "room.png", "a.json"], 1, /Error: black\.png is black/);
  failed(["room.png", "black.png", "a.json"], 1, /Error: black\.png is black/);
  assert.match(t.run("--help").stdout, /Usage: fullgpu match/);
  assert.deepEqual(JSON.parse(t.run("none.png", "room.png", "--json").stdout), { ok: false, command: "match", error: "none.png not found" });
  assert.ok(!existsSync(join(t.dir, "a.json")));
});

test("matchColor: lo mismo desde un programa, y se puede cancelar", linux, async (tc) => {
  const t = fake();
  const old = process.env.FULLGPU_BIN;
  tc.after(() => (old == null ? delete process.env.FULLGPU_BIN : (process.env.FULLGPU_BIN = old)));
  process.env.FULLGPU_BIN = t.engine;
  const [input, reference] = ["other-camera.png", "room.png"].map((f) => join(t.dir, f));
  const r = await matchColor({ input, reference });
  assert.deepEqual([r.by, r.warnings, Object.keys(r.grade)], ["details", [], ["lift", "gamma", "gain", "saturation"]]);
  await assert.rejects(matchColor({ input }), /needs an input and a reference/);
  await assert.rejects(matchColor({ input, reference, signal: AbortSignal.abort(new Error("stop")) }), /stop/);
});
