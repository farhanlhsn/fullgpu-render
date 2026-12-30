/**
 * Reparte una línea de un contenedor flex (CSS Flexbox, 9.7): cuánto mide cada caja en `room` px. Yoga no lo hace igual cuando hay
 * mínimos o máximos de por medio. items: [{ base, min, max, grow, shrink, frame }], con `frame` lo que de `base` es borde y padding.
 */
export function share(items, room) {
  const clamp = (it, v) => Math.max(Math.min(v, it.max), it.min);
  const sum = (f) => items.reduce((v, it) => v + f(it), 0);
  const grows = sum((it) => clamp(it, it.base)) < room;
  const factor = (it) => (grows ? it.grow : it.shrink);
  for (const it of items) {
    it.size = clamp(it, it.base);
    it.frozen = factor(it) === 0 || (grows ? it.base > it.size : it.base < it.size);
  }
  const left = () => room - sum((it) => (it.frozen ? it.size : it.base));
  const first = left();
  while (items.some((it) => !it.frozen)) {
    const free = items.filter((it) => !it.frozen);
    const factors = free.reduce((v, it) => v + factor(it), 0);
    // Factores que no llegan a 1 solo reparten esa parte del hueco.
    const space = factors < 1 && Math.abs(first * factors) < Math.abs(left()) ? first * factors : left();
    const weigh = (it) => (grows ? it.grow : it.shrink * (it.base - it.frame));
    const weight = free.reduce((v, it) => v + weigh(it), 0);
    let over = 0;
    for (const it of free) {
      const want = it.base + (weight > 0 ? (space * weigh(it)) / weight : 0);
      it.size = clamp(it, want);
      it.off = it.size - want;
      over += it.off;
    }
    for (const it of free) it.frozen = !(Math.abs(over) >= 1e-6) || (over > 0 ? it.off > 0 : it.off < 0);
  }
  return items.map((it) => it.size);
}
