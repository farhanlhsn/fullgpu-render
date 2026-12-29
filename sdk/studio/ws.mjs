// WebSocket mínimo del lado del servidor (RFC 6455), lo justo para el Studio: mensajes de texto JSON del navegador y de texto o
// binarios hacia él, sin extensiones. Los binarios pueden ir por trozos según llegan del motor, sin juntarlos en memoria.
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Más que esto en un mensaje del navegador no es del Studio (los más grandes son las props). */
const MAX_MESSAGE = 16 << 20;

export const acceptKey = (key) => createHash("sha1").update(key + GUID).digest("base64");

/** Cabecera de una trama del servidor, sin máscara. */
export function frameHeader(opcode, length) {
  if (length < 126) return Buffer.from([0x80 | opcode, length]);
  if (length < 65536) return Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]);
  const h = Buffer.alloc(10);
  h[0] = 0x80 | opcode;
  h[1] = 127;
  h.writeBigUInt64BE(BigInt(length), 2);
  return h;
}

/** Lee tramas del cliente (enmascaradas) de un flujo de bytes y llama a `on(opcode, datos)` con cada mensaje entero. */
export function frameReader(on, fail) {
  let buf = Buffer.alloc(0);
  let parts = [];
  let kind = 0;
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      const [fin, opcode, masked] = [buf[0] & 0x80, buf[0] & 15, buf[1] & 0x80];
      let [length, at] = [buf[1] & 127, 2];
      if (length === 126) {
        if (buf.length < 4) return;
        [length, at] = [buf.readUInt16BE(2), 4];
      } else if (length === 127) {
        if (buf.length < 10) return;
        [length, at] = [Number(buf.readBigUInt64BE(2)), 10];
      }
      if (!masked || length > MAX_MESSAGE) return fail();
      if (buf.length < at + 4 + length) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + length);
      if (opcode >= 8) {
        on(opcode, data); // las de control pueden ir entre los trozos de un mensaje
        continue;
      }
      if (opcode) kind = opcode;
      parts.push(data);
      if (parts.reduce((n, p) => n + p.length, 0) > MAX_MESSAGE) return fail();
      if (!fin) continue;
      const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = [];
      on(kind, whole);
    }
  };
}

/**
 * Completa la petición de `upgrade` y devuelve el canal: { send(objeto), blob(datos), binary(longitud) -> { write(trozo) }, close(),
 * onmessage, onclose }. Quien llama ya ha comprobado de dónde viene la petición.
 */
export function acceptSocket(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (!key || req.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.destroy();
    return null;
  }
  socket.setNoDelay(true);
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  let open = true;
  let left = 0; // bytes que faltan del binario a medias
  const later = []; // mensajes enteros que esperan a que acabe: [clase, datos]
  const whole = (opcode, data) => {
    if (!open) return;
    if (left) return void later.push([opcode, data]);
    socket.write(frameHeader(opcode, data.length));
    socket.write(data);
  };
  const channel = {
    onmessage: () => {},
    onclose: () => {},
    get open() {
      return open;
    },
    /** Bytes que el navegador aún no ha recogido. */
    get buffered() {
      return socket.writableLength;
    },
    send: (message) => whole(1, Buffer.from(JSON.stringify(message))),
    /** Un binario entero. */
    blob: (data) => whole(2, data),
    /** Empieza un binario de `length` bytes que se completa con write(). Lo que se mande mientras tanto sale detrás. */
    binary(length) {
      if (open) socket.write(frameHeader(2, length));
      left = length;
      return {
        write(chunk) {
          if (!open) return;
          socket.write(chunk);
          left -= chunk.length;
          if (!left) for (const m of later.splice(0)) whole(...m);
        },
      };
    },
    close() {
      if (!open) return;
      if (left) socket.destroy(); // a medio mensaje no cabe una despedida
      else {
        socket.write(frameHeader(8, 0));
        socket.end();
      }
      done();
    },
  };
  const done = () => {
    if (!open) return;
    open = false;
    channel.onclose();
  };
  const read = frameReader(
    (opcode, data) => {
      if (opcode === 1) {
        let message;
        try {
          message = JSON.parse(data.toString("utf8"));
        } catch {
          return channel.close();
        }
        channel.onmessage(message);
      } else if (opcode === 8) channel.close();
      else if (opcode === 9) whole(10, data);
    },
    () => channel.close(),
  );
  socket.on("data", read);
  socket.on("close", done);
  socket.on("error", done);
  if (head?.length) read(head);
  return channel;
}
