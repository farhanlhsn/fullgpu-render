// La copia de los shaders que lleva el reproductor web tiene que ser la de shaders/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shadersModule, slim } from "./shaders.mjs";

test("browser/player/shaders.mjs está al día (npm run shaders)", () => {
  assert.equal(readFileSync(new URL("../browser/player/shaders.mjs", import.meta.url), "utf8"), shadersModule());
});

test("los shaders de la página van sin comentarios, menos el de la licencia de quien los escribió", () => {
  assert.equal(slim("// Copyright (c) gl\n// MIT\n\n// otra cosa\nfn a() {\n  return 1.0; // uno\n}\n"), "// Copyright (c) gl\n// MIT\nfn a() {\nreturn 1.0;\n}\n");
  assert.equal(slim("// Lo que hace.\nfn a() {}\r\n\r\nfn b() {}\n"), "fn a() {}\nfn b() {}\n");
});
