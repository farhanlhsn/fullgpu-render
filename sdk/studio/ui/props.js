// Editor de props: un formulario (del esquema de zod si lo hay; si no, según el valor que tenga cada una) y el JSON entero.
import { h, setIcon } from "./dom.js";

/** Descripción de un campo a partir de su valor, como las de fields.mjs. */
export function guess(value) {
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "string") return { type: /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? "color" : /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? "date" : "string" };
  if (Array.isArray(value)) {
    // Con elementos de varias clases no hay un campo que valga para todos.
    const items = value.map(guess);
    if (!items.length || items.length > 40 || items.some((x) => x.type !== items[0].type)) return { type: "json" };
    return { type: "array", item: items[0].type === "object" ? { type: "object", fields: Object.assign({}, ...items.map((x) => x.fields)) } : items[0] };
  }
  if (value && typeof value === "object") return { type: "object", fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, guess(v)])) };
  return { type: "json" };
}

/** Variante de una unión ({ key, options }) a la que pertenece un valor. */
export const variantOf = ({ key, options }, value) => options.find((o) => o.fields[key].options.includes(value?.[key]));

const FITS = { string: "string", color: "string", date: "string", number: "number", boolean: "boolean" };
const fits = (spec, v) => (spec.type === "enum" ? spec.options.includes(v) : spec.type === "array" ? Array.isArray(v) : FITS[spec.type] === typeof v);

/** Valor para empezar un campo. En un objeto se queda lo que valga de `was`, y lo opcional se deja sin poner. */
export function blank(spec, was) {
  if (spec.type === "union") return blank(spec.options[0], was);
  if (spec.type !== "object") return { string: "", number: Math.max(0, spec.min ?? 0), boolean: false, color: "#000000", date: new Date().toISOString(), array: [], enum: spec.options?.[0] }[spec.type] ?? null;
  const own = Object.entries(spec.fields).filter(([k, s]) => !s.optional || fits(s, was?.[k]));
  return Object.fromEntries(own.map(([k, s]) => [k, fits(s, was?.[k]) ? was[k] : blank(s)]));
}

/** Una fecha como la quiere <input type="datetime-local">: en la hora de aquí. */
const local = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(+d) ? "" : new Date(d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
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
    // En una lista, el nombre de cada elemento solo hace falta para quien no la ve.
    const wrap = (input) => h("label", { class: "field" }, h("span", { class: typeof path.at(-1) === "number" && "sr" }, name), input, label);
    switch (spec.type) {
      case "boolean":
        return h("label", { class: "check" }, h("input", { type: "checkbox", id, checked: !!v, onchange: (e) => set(e.target.checked) }), h("span", {}, name), label);
      case "number":
        return wrap(h("input", { type: "number", id, value: v ?? "", step: spec.step ?? "any", min: spec.min, max: spec.max, oninput: (e) => e.target.value !== "" && e.target.validity.valid && set(e.target.valueAsNumber) }));
      case "date":
        return wrap(h("input", { type: "datetime-local", id, value: local(v), oninput: (e) => e.target.value && set(new Date(e.target.value).toISOString()) }));
      case "enum": {
        // Sin valor de partida se puede volver a dejar sin poner.
        const start = get(path, base);
        const options = v == null || start == null ? [start ?? v, ...spec.options] : spec.options;
        return wrap(h("select", { id, onchange: (e) => set(options[e.target.selectedIndex]) }, options.map((o) => h("option", { selected: same(o, v) }, o == null ? "Not set" : String(o)))));
      }
      case "union": {
        const now = variantOf(spec, v);
        const pick = h("select", { id, onchange: () => (set(blank(spec.options[pick.selectedIndex - !now], get(path))), draw(id)) },
          !now && h("option", {}, "Not set"), spec.options.map((o) => h("option", { selected: o === now }, o.fields[spec.key].options.join(", "))));
        const { [spec.key]: _, ...rest } = now?.fields ?? {};
        return h("fieldset", { class: "nest" }, h("legend", {}, name), label, h("label", { class: "field" }, h("span", {}, spec.key), pick), inside(rest, v ?? {}, set, path));
      }
      case "color": {
        const text = h("input", { type: "text", id, "aria-label": name, value: v ?? "", spellcheck: "false", oninput: () => ((picker.value = long(text.value)), set(text.value)) });
        const picker = h("input", { type: "color", value: long(v ?? "#000000"), "aria-label": `${name}: pick a color`, oninput: () => set((text.value = picker.value)) });
        return wrap(h("div", { class: "color" }, picker, text));
      }
      case "string": {
        const many = String(v ?? "").length > 60 || /\n/.test(v ?? "");
        return wrap(h(many ? "textarea" : "input", { ...(many ? { rows: "4" } : { type: "text" }), id, value: v ?? "", oninput: (e) => set(e.target.value) }));
      }
      case "object":
        return h("fieldset", { class: "nest" }, h("legend", {}, name), label, inside(spec.fields, v ?? {}, set, path));
      case "array": {
        const list = Array.isArray(v) ? v : [];
        const rows = list.map((x, i) => {
          const s = spec.item.type === "json" ? guess(x) : spec.item;
          const what = `${name} ${i + 1}`;
          const drop = h("button", { type: "button", class: "icon", title: "Remove", "aria-label": `Remove ${what}`, onclick: () => (set(get(path).filter((_, j) => j !== i)), draw(`${id}-add`)) });
          setIcon(drop, "clear");
          return h("div", { class: "item" }, field(what, s, x, (y) => set(get(path).with(i, y)), [...path, i]), drop);
        });
        // La nueva empieza como la última: así tiene la forma que espera el componente.
        const add = h("button", { type: "button", id: `${id}-add`, "aria-label": `Add to ${name}`, onclick: () => (set([...(get(path) ?? []), structuredClone(list.at(-1) ?? blank(spec.item))]), draw(`${id}-${list.length}`)) }, "Add");
        return h("fieldset", { class: "nest" }, h("legend", {}, name), label, rows, h("div", {}, add));
      }
    }
    return wrap(json(v, set, { id, rows: Math.min(10, JSON.stringify(v, null, 2)?.split("\n").length ?? 1) }));
  }
  const inside = (fields, own, set, path) => Object.entries(fields).map(([k, s]) => field(k, s, own[k], (x) => set({ ...(get(path) ?? {}), [k]: x }), [...path, k]));
  const get = (path, from = value) => path.reduce((v, k) => v?.[k], from);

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

  /** `focus`: id del campo, o principio del id, en el que se sigue. */
  function draw(focus) {
    build();
    if (focus) root.querySelector(`[id^="${CSS.escape(focus)}"]`)?.focus();
  }
  function build() {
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
    clear: () => root.replaceChildren(),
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
