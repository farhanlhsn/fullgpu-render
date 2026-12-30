// Tests de las partes de la página que no necesitan navegador.
import { test } from "node:test";
import assert from "node:assert/strict";
import { videoOutput, stillOutput } from "../output.mjs";
import { parseArgs } from "../cli.mjs";
import { clock } from "./ui/dom.js";
import { FORMATS, formatOf, renderOptions, withFormat } from "./ui/formats.js";
import { blank, changed, guess } from "./ui/props.js";
import { lanes, steps } from "./ui/timeline.js";

test("clock escribe minutos, segundos y fotogramas, y horas si hacen falta", () => {
  assert.deepEqual([clock(0, 30), clock(83, 30), clock(90, 30), clock(1859, 30), clock(119, 120)], ["0:00.00", "0:02.23", "0:03.00", "1:01.29", "0:00.119"]);
  assert.deepEqual([clock(29, 29.97), clock(30, 29.97), clock(1798, 29.97), clock(1799, 29.97)], ["0:00.29", "0:01.00", "0:59.29", "1:00.00"]);
  assert.deepEqual([clock(108000, 30), clock(3600 * 25 * 11 + 25 * 61 + 3, 25)], ["1:00:00.00", "11:01:01.03"]);
  assert.deepEqual([clock(90, 30, true), clock(95, 30, true), clock(0, 30, true)], ["0:03", "0:03.05", "0:00"], "corto: sin los fotogramas si no sobra ninguno");
});

test("los tramos iguales que van uno detrás de otro comparten fila", () => {
  const t = (name, from, duration, parent = null, kind = "sequence") => ({ name, from, duration, parent, kind });
  const list = [t("Intro", 0, 10), t("Caption", 0, 30), t("Caption", 30, 30), t("Caption", 70, 30), t("Caption", 80, 30), t("Title", 80, 5, "x"), t("Caption", 120, 5), t("Caption", 130, 5, null, "video")];
  assert.deepEqual(lanes(list).map((l) => l.map((x) => x.from)), [[0], [0, 30, 70], [80], [80], [120], [130]]);
});

test("las marcas de la regla caen siempre en un fotograma y caben con su número", () => {
  assert.deepEqual(steps(30, 4), { major: 30, minor: 2 });
  assert.deepEqual(steps(25, 20), { major: 5, minor: 1 });
  assert.deepEqual(steps(30, 0.1), { major: 900, minor: 150 });
  for (const fps of [24, 25, 29.97, 30, 60]) {
    for (const width of [0.001, 0.05, 0.7, 3, 12, 80]) {
      const { major, minor } = steps(fps, width);
      assert.ok(Number.isInteger(minor) && major % minor === 0 && major >= minor);
    }
  }
});

test("el formulario adivina el tipo de cada prop y solo manda las que cambian", () => {
  assert.deepEqual(guess({ a: "x", b: "#fff", c: 1, d: true, e: [{ f: 1 }], g: null, h: [] }), {
    type: "object",
    fields: {
      a: { type: "string" }, b: { type: "color" }, c: { type: "number" }, d: { type: "boolean" },
      e: { type: "array", item: { type: "object", fields: { f: { type: "number" } } } }, g: { type: "json" }, h: { type: "json" },
    },
  });
  assert.deepEqual(guess("2024-05-17T10:30:00.000Z"), { type: "date" }, "así llega una fecha en JSON");
  assert.deepEqual([guess("2024-05-17"), guess("in 2024-05-17T10:30:00.000Z")], [{ type: "string" }, { type: "string" }]);
  assert.deepEqual(changed({ a: 1, b: [1, 2], c: "z" }, { a: 1, b: [1], c: "z" }), { b: [1, 2] });
});

test("un valor nuevo tiene la forma de su campo, y al cambiar de variante se queda lo que valga en la otra", () => {
  const image = { type: "object", fields: { kind: { type: "enum", options: ["image"] }, src: { type: "string" }, size: { type: "number", min: 10 } } };
  const text = { type: "object", fields: { kind: { type: "enum", options: ["text"] }, size: { type: "number" }, bold: { type: "boolean", optional: true }, lines: { type: "array", item: { type: "string" } } } };
  assert.deepEqual(blank({ type: "union", key: "kind", options: [image, text] }), { kind: "image", src: "", size: 10 });
  assert.deepEqual(blank(text, { kind: "image", src: "a.png", size: 40 }), { kind: "text", size: 40, lines: [] });
  assert.ok(!Number.isNaN(Date.parse(blank({ type: "date" }))));
});

test("todo lo que ofrece el cuadro de renderizar lo entiende la CLI", () => {
  for (const [format, f] of Object.entries(FORMATS)) {
    const out = withFormat("out/A.mp4", format);
    assert.equal(FORMATS[formatOf(out)].ext, f.ext);
    for (const quality of ["", "high", "medium", "small"]) {
      for (const alpha of [false, true]) {
        const { still, options } = renderOptions({ format, quality, alpha, scale: 2 }, out);
        const args = parseArgs([still ? "still" : "render", "a.tsx", "A", out, ...options]);
        assert.equal(args.out, out);
        const plan = (still ? stillOutput : videoOutput)(args, out);
        assert.equal(plan.codec, f.codec ?? format);
        if (f.more) assert.match(plan.engine({ fps: 30, seconds: 1 }).color, /^bt2020-(pq|hlg)$/);
        if (f.alpha) assert.equal(plan.alpha("implicit"), alpha, format);
      }
    }
  }
});

test("el formato y la extensión del archivo van a la par", () => {
  assert.deepEqual([withFormat("out/a.b/v 1.mp4", "prores"), withFormat("video", "gif"), withFormat("out/v1.2", "h264"), withFormat("C:\\x\\a.PNG", "jpeg")], ["out/a.b/v 1.mov", "video.gif", "out/v1.2.mp4", "C:\\x\\a.jpg"]);
  assert.deepEqual(["a.mp4", "a.JPEG", "a.webm", "a.xyz", "mp4"].map(formatOf), ["h264", "jpeg", "vp9", null, null]);
  assert.deepEqual(renderOptions({}, "a.mkv"), { still: false, options: [] }, "lo que no se conoce lo decide la CLI");
});
