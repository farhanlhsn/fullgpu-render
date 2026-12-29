// Editor de props: un formulario (del esquema de zod si lo hay; si no, según el valor que tenga cada una) y el JSON entero.
import { h } from "./dom.js";

/** Descripción de un campo a partir de su valor, como las de fields.mjs. */
export function guess(value) {
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "string") return { type: /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? "color" : "string" };
  if (Array.isArray(value)) return value.length && value.length <= 40 ? { type: "array", item: guess(value[0]) } : { type: "json" };
  if (value && typeof value === "object") return { type: "object", fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, guess(v)])) };
  return { type: "json" };
}

const long = (hex) => (/^#[0-9a-f]{3}$/i.test(hex) ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Props que cambian respecto a las de partida: solo esas se mandan, y lo que no cabe en JSON (funciones, fechas) se queda como está. */
export const changed = (now, base) => Object.fromEntries(Object.entries(now).filter(([k, v]) => !same(v, base[k])));

/** on.change(props cambiadas). */
export function createProps(root, on) {
  let base = {}; // las de defaultProps
  let value = {};
  let fields = null;
  let view = "form";

  const commit = () => on.change(changed(value, base));

  function field(name, spec, v, set, path) {
    // Un esquema suele decir solo "texto" también para los colores.
    if (spec.type === "string" && guess(v).type === "color") spec = { ...spec, type: "color" };
    const id = `prop-${path.join("-")}`;
    const label = spec.help ? h("small", {}, spec.help) : null;
    const wrap = (input) => h("label", { class: "field" }, h("span", {}, name), input, label);
    switch (spec.type) {
      case "boolean":
        return h("label", { class: "check" }, h("input", { type: "checkbox", id, checked: !!v, onchange: (e) => set(e.target.checked) }), h("span", {}, name), label);
      case "number":
        return wrap(h("input", { type: "number", id, value: v ?? "", step: spec.step ?? "any", min: spec.min, max: spec.max, oninput: (e) => e.target.value !== "" && e.target.validity.valid && set(e.target.valueAsNumber) }));
      case "enum":
        return wrap(h("select", { id, onchange: (e) => set(spec.options[e.target.selectedIndex]) }, spec.options.map((o) => h("option", { selected: same(o, v) }, String(o)))));
      case "color": {
        const text = h("input", { type: "text", id, value: v ?? "", spellcheck: "false", oninput: () => ((picker.value = long(text.value)), set(text.value)) });
        const picker = h("input", { type: "color", value: long(v ?? "#000000"), "aria-label": `${name}: pick a color`, oninput: () => set((text.value = picker.value)) });
        return wrap(h("div", { class: "color" }, picker, text));
      }
      case "string": {
        const many = String(v ?? "").length > 60 || /\n/.test(v ?? "");
        return wrap(h(many ? "textarea" : "input", { ...(many ? { rows: "4" } : { type: "text" }), id, value: v ?? "", oninput: (e) => set(e.target.value) }));
      }
      case "object": {
        const own = v ?? {};
        const inside = Object.entries(spec.fields).map(([k, s]) => field(k, s, own[k], (x) => set({ ...(get(path) ?? {}), [k]: x }), [...path, k]));
        return h("fieldset", { class: "nest" }, h("legend", {}, name), inside);
      }
      case "array": {
        const list = Array.isArray(v) ? v : [];
        const rows = list.map((x, i) => {
          const s = spec.item.type === "json" ? guess(x) : spec.item;
          const drop = h("button", { type: "button", class: "link", onclick: () => (set(get(path).filter((_, j) => j !== i)), draw()) }, "Remove");
          return h("div", { class: "field" }, field(`${i + 1}`, s, x, (y) => set(get(path).with(i, y)), [...path, i]), drop);
        });
        // La nueva empieza como la última: así tiene la forma que espera el componente.
        const add = h("button", { type: "button", onclick: () => (set([...(get(path) ?? []), structuredClone(list.at(-1) ?? blank(spec.item))]), draw()) }, "Add");
        return h("fieldset", { class: "nest" }, h("legend", {}, name), rows, h("div", {}, add));
      }
    }
    return wrap(json(v, set, { id, rows: 3 }));
  }
  const get = (path) => path.reduce((v, k) => v?.[k], value);
  const blank = ({ type, fields: f, options }) => ({ string: "", number: 0, boolean: false, color: "#000000", array: [], object: Object.fromEntries(Object.entries(f ?? {}).map(([k, s]) => [k, blank(s)])), enum: options?.[0] })[type] ?? null;

  /** Cuadro de texto con JSON: solo cuenta mientras se entienda. */
  function json(v, set, props) {
    const error = h("p", { class: "error-text", role: "alert", hidden: true });
    const box = h("textarea", { class: "json", spellcheck: "false", ...props, value: JSON.stringify(v, null, 2) ?? "", oninput: () => {
      try {
        set(JSON.parse(box.value));
        box.setAttribute("aria-invalid", "false");
        error.hidden = true;
      } catch (e) {
        box.setAttribute("aria-invalid", "true");
        error.textContent = e.message;
        error.hidden = false;
      }
    } });
    return h("div", { class: "field" }, box, error);
  }

  function draw() {
    const names = [...new Set([...Object.keys(fields?.fields ?? {}), ...Object.keys(value)])];
    if (!names.length) return root.replaceChildren(h("p", { class: "dim" }, "This composition has no props to edit. The defaultProps of a Remotion composition show up here."));
    const pick = (v) => h("button", { type: "button", class: "quiet", "aria-pressed": String(view === v), onclick: () => ((view = v), draw()) }, v === "form" ? "Form" : "JSON");
    const reset = h("button", { type: "button", id: "props-reset", onclick: () => ((value = structuredClone(base)), draw(), commit()) }, "Reset");
    const head = h("header", {}, pick("form"), pick("json"), h("span", { class: "grow" }), reset);
    const body = view === "json"
      ? json(value, (v) => {
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Props must be an object: { … }");
          value = v;
          commit();
        }, { id: "props-json", "aria-label": "Props as JSON" })
      : names.map((k) => field(k, fields?.fields[k] ?? guess(value[k]), value[k], (v) => ((value = { ...value, [k]: v }), commit()), [k]));
    root.replaceChildren(head, ...[body].flat());
  }

  return {
    /** Props de una composición: las de partida, las cambiadas a mano y, si lo hay, su esquema. */
    load(defaults, own, schema) {
      const now = { ...defaults, ...own };
      const redraw = !same(base, defaults) || !same(fields, schema) || !same(value, now) || !root.firstChild;
      [base, fields, value] = [defaults, schema, now];
      // Si no cambia nada no se toca: se podría estar escribiendo.
      if (redraw) draw();
    },
  };
}
