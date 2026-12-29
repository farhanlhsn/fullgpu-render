// La copia de los shaders que lleva el reproductor web tiene que ser la de shaders/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shadersModule } from "./shaders.mjs";

test("browser/player/shaders.mjs está al día (npm run shaders)", () => {
  assert.equal(readFileSync(new URL("../browser/player/shaders.mjs", import.meta.url), "utf8"), shadersModule());
});
