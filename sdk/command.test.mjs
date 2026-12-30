import { test } from "node:test";
import assert from "node:assert/strict";
import { command } from "./command.mjs";

/** Lo que dice una orden: { code, out, err }. */
async function said(argv, { run = async () => ({ files: ["a"], lines: ["hecho"], count: 2, warnings: ["ojo"] }), parse = (a) => ({ a }), doing = "working" } = {}) {
  const [out, err, log, error] = [[], [], console.log, console.error];
  console.log = (l) => out.push(l);
  console.error = (l) => err.push(l);
  try {
    return { code: await command(argv, { name: "x", usage: "Usage: x", doing, parse, run }), out, err };
  } finally {
    Object.assign(console, { log, error });
  }
}

test("command: el resultado para personas y para programas, y sus códigos", async () => {
  assert.deepEqual(await said([]), { code: 0, out: ["hecho"], err: ["warning: ojo"] });
  assert.deepEqual(await said(["--json"]), { code: 0, out: ['{"ok":true,"command":"x","files":["a"],"count":2,"warnings":["ojo"]}'], err: [] });
  const bad = { parse: () => { throw new Error("no vale"); } };
  assert.deepEqual(await said([], bad), { code: 2, out: [], err: ["no vale\n\nUsage: x"] });
  assert.deepEqual(await said(["--json"], bad), { code: 2, out: ['{"ok":false,"command":"x","error":"no vale"}'], err: [] });
  const fails = { run: async () => { throw new Error("se rompió"); } };
  assert.deepEqual(await said([], fails), { code: 1, out: [], err: ["Error: se rompió"] });
  assert.deepEqual(await said([], { parse: () => ({ help: true }) }), { code: 0, out: ["Usage: x"], err: [] });
});

test("command: --progress lo cuenta sin terminal, sin repetirse, y la orden ni lo ve", async () => {
  let seen;
  const run = async (args, { onProgress }) => {
    seen = args;
    for (const progress of [0, 0.501, 0.502, 1]) onProgress({ stage: "read", progress });
    return {};
  };
  const { err } = await said(["b", "--progress", "--json"], { run });
  assert.deepEqual(seen, { a: ["b", "--json"] });
  assert.deepEqual(err.map((l) => JSON.parse(l).progress), [{ stage: "read", progress: 0 }, { stage: "read", progress: 0.501 }, { stage: "read", progress: 1 }]);
  assert.deepEqual((await said(["--progress"], { run })).err, ["working: 0%", "working: 50%", "working: 100%"]);
  assert.deepEqual((await said(["--progress"], { run, doing: ({ stage }) => stage })).err, ["read"]);
  assert.deepEqual((await said([], { run: async (_, { onProgress }) => { assert.equal(onProgress, undefined); return {}; } })).err, []);
});

test("command: lo que no es el resultado va por stderr, y con --json no sale", async () => {
  const run = async () => ({ lines: ["{}"], notes: ["resumen"], grade: {} });
  assert.deepEqual(await said([], { run }), { code: 0, out: ["{}"], err: ["resumen"] });
  assert.deepEqual((await said(["--json"], { run })).out, ['{"ok":true,"command":"x","grade":{},"warnings":[]}']);
});
