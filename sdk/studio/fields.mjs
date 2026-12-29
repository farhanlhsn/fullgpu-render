// Formulario de props a partir del `schema` (zod) de una <Composition>: { type, help?, optional?, ... } por campo. zod es del proyecto,
// así que solo se mira la forma de sus objetos, en las versiones 3 (_def.typeName) y 4 (_zod.def.type).

const defOf = (s) => s?._zod?.def ?? s?._def ?? {};
const typeOf = (s) => String(defOf(s).type?.constructor === String ? defOf(s).type : (defOf(s).typeName ?? "")).replace(/^Zod/, "").toLowerCase();
const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "catch", "readonly", "effects", "pipeline", "pipe", "branded", "nonoptional"]);

function describe(s) {
  const def = defOf(s);
  const type = typeOf(s);
  const note = s?.description ?? def.description;
  // zColor() de @remotion/zod-types se marca así.
  if (/remotion-color/.test(note ?? "")) return { type: "color" };
  const help = note ? { help: note } : {};
  if (WRAPPERS.has(type)) {
    const inner = describe(def.innerType ?? def.schema ?? def.in ?? def.type);
    return { ...inner, ...help, ...((type === "optional" || type === "nullable") && { optional: true }) };
  }
  switch (type) {
    case "string":
      return { type: "string", ...help };
    case "boolean":
      return { type: "boolean", ...help };
    case "number": {
      const check = (kind) => def.checks?.find((c) => c.kind === kind);
      const [min, max] = [s.minValue ?? check("min")?.value, s.maxValue ?? check("max")?.value];
      const whole = check("int") || /int/.test(s.format ?? "");
      return { type: "number", ...help, ...(Number.isFinite(min) && { min }), ...(Number.isFinite(max) && { max }), ...(whole && { step: 1 }) };
    }
    case "enum":
    case "nativeenum":
      return { type: "enum", options: Array.isArray(def.values) ? def.values : Object.values(def.entries ?? def.values ?? {}), ...help };
    case "literal":
      return { type: "enum", options: def.values ?? [def.value], ...help };
    case "union": {
      const all = def.options.map(describe);
      return all.every((o) => o.type === "enum") ? { type: "enum", options: all.flatMap((o) => o.options), ...help } : { type: "json", ...help };
    }
    case "array":
      return { type: "array", item: describe(def.element ?? def.type), ...help };
    case "object": {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape;
      return { type: "object", fields: Object.fromEntries(Object.entries(shape ?? {}).map(([k, v]) => [k, describe(v)])), ...help };
    }
  }
  return { type: "json", ...help };
}

/** Campos de las props, o null si no hay un esquema de objeto que se entienda. */
export function describeFields(schema) {
  try {
    const all = schema && describe(schema);
    return all?.type === "object" ? all : null;
  } catch {
    return null;
  }
}
