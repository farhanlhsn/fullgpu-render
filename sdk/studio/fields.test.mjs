// Tests del formulario de props: lo que se saca de un esquema de zod (3 y 4) sin depender de zod.
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeFields, reviveDates } from "./fields.mjs";

// Lo mínimo de los objetos de zod que se lee: así los tests no necesitan el paquete.
const v3 = (typeName, more = {}) => ({ _def: { typeName, ...more } });
const v4 = (type, more = {}) => ({ _zod: { def: { type, ...more } }, def: { type, ...more } });

test("describe un esquema de zod 3", () => {
  const schema = v3("ZodObject", {
    shape: () => ({
      title: v3("ZodString", { description: "Main line" }),
      size: v3("ZodNumber", { checks: [{ kind: "min", value: 10 }, { kind: "max", value: 90 }, { kind: "int" }] }),
      theme: v3("ZodOptional", { innerType: v3("ZodEnum", { values: ["dark", "light"] }) }),
      tint: v3("ZodEffects", { description: "__remotion-color", schema: v3("ZodString") }),
      items: v3("ZodArray", { type: v3("ZodObject", { shape: () => ({ on: v3("ZodDefault", { innerType: v3("ZodBoolean") }) }) }) }),
      odd: v3("ZodMap"),
    }),
  });
  assert.deepEqual(describeFields(schema), {
    type: "object",
    fields: {
      title: { type: "string", help: "Main line" },
      size: { type: "number", min: 10, max: 90, step: 1 },
      theme: { type: "enum", options: ["dark", "light"], optional: true },
      tint: { type: "color" },
      items: { type: "array", item: { type: "object", fields: { on: { type: "boolean" } } } },
      odd: { type: "json" },
    },
  });
});

test("describe un esquema de zod 4", () => {
  const schema = v4("object", {
    shape: {
      size: Object.assign(v4("number"), { minValue: 1, maxValue: Infinity, format: "safeint" }),
      theme: v4("enum", { entries: { a: "a", b: "b" } }),
      kind: v4("literal", { values: ["x"] }),
      either: v4("union", { options: [v4("literal", { values: ["l"] }), v4("literal", { values: ["r"] })] }),
      note: v4("nullable", { innerType: v4("string") }),
    },
  });
  assert.deepEqual(describeFields(schema).fields, {
    size: { type: "number", min: 1, step: 1 },
    theme: { type: "enum", options: ["a", "b"] },
    kind: { type: "enum", options: ["x"] },
    either: { type: "enum", options: ["l", "r"] },
    note: { type: "string", optional: true },
  });
});

test("una unión con discriminante es una lista de variantes, y una fecha es una fecha", () => {
  const variant = { type: "object", fields: { kind: { type: "enum", options: ["a"] }, at: { type: "date" } } };
  const old = v3("ZodObject", { shape: () => ({ kind: v3("ZodLiteral", { value: "a" }), at: v3("ZodDate") }) });
  const now = v4("object", { shape: { kind: v4("literal", { values: ["a"] }), at: v4("date") } });
  const media = { type: "union", key: "kind", options: [variant, variant] };
  assert.deepEqual(describeFields(v3("ZodObject", { shape: () => ({ media: v3("ZodDiscriminatedUnion", { discriminator: "kind", options: [old, old] }) }) })).fields, { media });
  assert.deepEqual(describeFields(v4("object", { shape: { media: v4("union", { discriminator: "kind", options: [now, now] }), any: v4("union", { options: [now, v4("string")] }) } })).fields, { media, any: { type: "json" } });
});

test("las fechas que han pasado por JSON vuelven a serlo donde el esquema o los valores de partida tienen una", () => {
  const at = new Date("2024-05-17T10:30:00Z");
  const text = at.toJSON();
  assert.deepEqual(reviveDates({ at: text, name: text, list: [{ at: text }, { at: text }] }, { at: new Date(0), name: "", list: [{ at }] }), { at, name: text, list: [{ at }, { at }] });
  const fields = { type: "object", fields: { rows: { type: "array", item: { type: "date" } }, media: { type: "union", key: "kind", options: [{ type: "object", fields: { kind: { type: "enum", options: ["b"] }, at: { type: "date" } } }] } } };
  assert.deepEqual(reviveDates({ rows: [text], media: { kind: "b", at: text } }, {}, fields), { rows: [at], media: { kind: "b", at } });
  const same = { a: { b: 1 }, when: "soon", f() {} };
  assert.equal(reviveDates(same, { a: { b: 2 }, when: at }), same, "sin fechas que cambiar es el mismo objeto");
  assert.equal(reviveDates(undefined, { at }), undefined);
});

test("sin esquema, o con uno que no se entiende, no hay formulario", () => {
  assert.equal(describeFields(undefined), null);
  assert.equal(describeFields({ parse() {} }), null);
  assert.equal(describeFields(v3("ZodString")), null);
});
