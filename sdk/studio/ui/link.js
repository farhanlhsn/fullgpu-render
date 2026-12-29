// Conexión con el servidor del Studio (server.mjs): peticiones con respuesta y avisos. Si se corta, vuelve a conectar sola.

/** on.message(m): lo que llega sin haberlo pedido. on.status(conectado). */
export function connect(on) {
  const waiting = new Map();
  let ws;
  let ids = 0;
  let wait = 250;

  function open() {
    ws = new WebSocket(`ws://${location.host}/ws`);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      wait = 250;
      on.status(true);
    };
    ws.onclose = () => {
      on.status(false);
      for (const w of waiting.values()) w.bad(stale("disconnected"));
      waiting.clear();
      setTimeout(open, (wait = Math.min(wait * 1.6, 4000)));
    };
    ws.onmessage = ({ data }) => {
      let m;
      if (typeof data === "string") m = JSON.parse(data);
      else {
        // Cabecera (longitud y JSON) y, detrás, los bytes: no se copian.
        const size = new DataView(data).getUint32(0, true);
        m = { ...JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, size))), buffer: data, offset: 4 + size };
      }
      const w = m.id && waiting.get(m.id);
      if (!w) return void (m.id || on.message(m));
      waiting.delete(m.id);
      if (m.t === "failed") w.bad(Object.assign(new Error(m.error.message), { detail: m.error, stale: m.error.stale }));
      else w.ok(m);
    };
  }
  const stale = (why) => Object.assign(new Error(why), { stale: true });
  const send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));

  open();
  return {
    send,
    /** Pide algo y espera su respuesta. Un error con `stale` es que ya no hacía falta: se ha recargado, cancelado o cortado. */
    ask: (t, args) =>
      new Promise((ok, bad) => {
        if (ws.readyState !== 1) return bad(stale("disconnected"));
        waiting.set(++ids, { ok, bad, t });
        send({ t, id: ids, ...args });
      }),
    /** Los fotogramas pedidos hasta ahora ya no hacen falta. */
    forget() {
      let any = false;
      for (const [id, w] of waiting) {
        if (w.t !== "frame") continue;
        any = true;
        waiting.delete(id);
        w.bad(stale("cancelled"));
      }
      if (any) send({ t: "cancel", before: ids + 1 });
    },
  };
}
