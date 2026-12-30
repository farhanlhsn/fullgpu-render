// Tests de la lectura de un .cube en el reproductor: los mismos que en native/src/cube.rs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { half, parseCube } from "./cube.mjs";

/** Los números que hay en un téxel. */
const texel = ({ data }, i) =>
  [0, 1, 2].map((k) => {
    const b = data[i * 4 + k];
    const [e, m] = [(b >> 10) & 31, (b & 1023) / 1024];
    return (b & 0x8000 ? -1 : 1) * (e ? (1 + m) * 2 ** (e - 15) : m * 2 ** -14) + 0;
  });

test("half redondea al más cercano, como el motor", () => {
  const cases = [[0, 0], [1, 0x3c00], [-2, 0xc000], [0.5, 0x3800], [65504, 0x7bff], [1e9, 0x7bff], [2 ** -14, 0x0400], [2 ** -24, 1], [1 / 3, 0x3555], [1 + 1.5 / 1024, 0x3c02], [1 + 0.5 / 1024, 0x3c00]];
  for (const [v, want] of cases) assert.equal(half(v), want, `${v}`);
});

test("lee las dos tablas con lo que cubren", () => {
  const cube = parseCube('\ufeffTITLE "Un # raro"\r\n# nota\r\nLUT_3D_SIZE 2\r\nDOMAIN_MIN 0 0 0\r\nDOMAIN_MAX 1 1 2\r\n\r\n0 0 0\r\n1 0 0 # rojo\r\n0 1 0\r\n1 1 0\r\n0 0 1\r\n1 0 1\r\n0 1 1\r\n1 1 -.5\r\n');
  assert.deepEqual([cube.w, cube.h, cube.data.length], [1024, 1, 4096]);
  assert.deepEqual([0, 3, 4, 8, 9, 15].map((i) => texel(cube, i)), [[2, 0, 0], [0, 0, 0], [1, 1, 2], [0, 0, 0], [1, 0, 0], [1, 1, -0.5]]);

  const both = parseCube(`LUT_1D_SIZE 300\nLUT_1D_INPUT_RANGE -0.5 1.5\nLUT_3D_SIZE 2\nLUT_3D_INPUT_RANGE 0 1\n${"0.5 0.5 0.5\n".repeat(300)}${"1 1 1\n".repeat(8)}`);
  assert.deepEqual([0, 1, 2, 3, 4, 307, 308].map((i) => texel(both, i)), [[2, 1, 44], [-0.5, -0.5, -0.5], [1.5, 1.5, 1.5], [0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [1, 1, 1]]);

  assert.equal(parseCube(`LUT_3D_SIZE 33\n${"0 0 0\n".repeat(33 ** 3)}`).h, 36);
});

test("dice qué tiene de malo", () => {
  for (const [text, want] of [
    ["", "it has neither LUT_1D_SIZE nor LUT_3D_SIZE"],
    ["LUT_3D_SIZE 2\n0 0 0\n", "it has 1 colors, and its size needs 8"],
    ["LUT_3D_SIZE 2\nsecreto\n", "line 2 is not understood"],
    ["LUT_3D_SIZE 2\n0 0\n", "line 2 is not understood"],
    ["LUT_3D_SIZE 2\n0 0 nan\n", "line 2 is not understood"],
    ["LUT_3D_SIZE 2\n0 0 0x1\n", "line 2 is not understood"],
    ["LUT_3D_SIZE 200\n", "it has 200 points per side, and 128 is the most"],
    ["LUT_1D_SIZE 1\n", "line 1 is not understood"],
    ["LUT_1D_SIZE 2\nDOMAIN_MAX 0 0 0\n0 0 0\n1 1 1\n", "its input range is empty"],
  ]) assert.throws(() => parseCube(text), { message: want }, JSON.stringify(text));
});
