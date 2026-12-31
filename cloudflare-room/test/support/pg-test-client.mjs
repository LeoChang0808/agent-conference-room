// Test only: a very small PostgreSQL client with the node-postgres shape, so the
// real database tests need no package. Unix socket and trust authentication
// only, text format only. Not for any other use.
import { EventEmitter } from "node:events";
import { connect } from "node:net";

const int16 = value => { const b = Buffer.alloc(2); b.writeInt16BE(value); return b; };
const int32 = value => { const b = Buffer.alloc(4); b.writeInt32BE(value); return b; };
const text = value => Buffer.from(value + "\0");
const message = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
const fields = body => Object.fromEntries(body.toString().split("\0").filter(Boolean).map(f => [f[0], f.slice(1)]));

class Client extends EventEmitter {
  #socket; #buffer = Buffer.alloc(0); #waiting = null; closed = false;

  async open({ host, port = 5432, user, database }) {
    this.#socket = connect(`${host}/.s.PGSQL.${port}`);
    this.#socket.on("data", chunk => { this.#buffer = Buffer.concat([this.#buffer, chunk]); this.#read(); });
    this.#socket.on("error", error => this.#fail(error));
    this.#socket.on("close", () => this.#fail(new Error("Connection closed")));
    const startup = Buffer.concat([int32(196608), text("user"), text(user), text("database"), text(database), Buffer.from([0])]);
    await this.#exchange(Buffer.concat([int32(startup.length + 4), startup]));
    return this;
  }

  #fail(error) {
    const first = !this.closed;
    this.closed = true;
    const waiting = this.#waiting;
    this.#waiting = null;
    if (waiting) waiting.reject(error);
    else if (first && this.listenerCount("error")) this.emit("error", error);
  }

  #exchange(bytes) {
    if (this.closed) return Promise.reject(new Error("Connection closed"));
    if (this.#waiting) return Promise.reject(new Error("A query is already running"));
    return new Promise((resolve, reject) => {
      this.#waiting = { resolve, reject, rows: [], columns: [], tag: "", error: null };
      this.#socket.write(bytes);
    });
  }

  #read() {
    while (this.#buffer.length >= 5) {
      const length = this.#buffer.readInt32BE(1);
      if (this.#buffer.length < length + 1) return;
      const type = String.fromCharCode(this.#buffer[0]);
      const body = this.#buffer.subarray(5, length + 1);
      this.#buffer = this.#buffer.subarray(length + 1);
      const state = this.#waiting;
      if (type === "E") {
        const detail = fields(body);
        const error = Object.assign(new Error(detail.M), { code: detail.C });
        if (state) state.error = error;
        if (detail.S === "FATAL" || detail.V === "FATAL") this.#fail(error);
      } else if (!state) {
        continue;
      } else if (type === "R" && body.readInt32BE(0) !== 0) {
        this.#fail(new Error("Only trust authentication is supported"));
      } else if (type === "T") {
        let at = 2;
        for (let i = 0; i < body.readInt16BE(0); i++) {
          const end = body.indexOf(0, at);
          state.columns.push(body.toString("utf8", at, end));
          at = end + 19;
        }
      } else if (type === "D") {
        let at = 2;
        const row = {};
        for (const column of state.columns) {
          const size = body.readInt32BE(at);
          at += 4;
          row[column] = size < 0 ? null : body.toString("utf8", at, at + size);
          at += Math.max(size, 0);
        }
        state.rows.push(row);
      } else if (type === "C") {
        state.tag = body.toString("utf8", 0, body.length - 1);
      } else if (type === "Z") {
        this.#waiting = null;
        if (state.error) state.reject(state.error);
        else {
          const words = state.tag.split(" ");
          state.resolve({ command: words[0], rowCount: Number(words.at(-1)) || 0, rows: state.rows });
        }
      }
    }
  }

  query(sql, values = []) {
    const parameters = values.flatMap(value => value === null ? [int32(-1)]
      : [int32(Buffer.byteLength(String(value))), Buffer.from(String(value))]);
    return this.#exchange(Buffer.concat([
      message("P", text(""), text(sql), int16(0)),
      message("B", text(""), text(""), int16(0), int16(values.length), ...parameters, int16(0)),
      message("D", Buffer.from("P"), text("")),
      message("E", text(""), int32(0)),
      message("S"),
    ]));
  }

  close() {
    if (!this.closed) this.#socket.end(message("X"));
    this.closed = true;
  }
}

export class Pool {
  #idle = []; #queue = []; #open = 0;
  constructor({ max = 4, ...options }) { this.options = options; this.max = max; }

  async connect() {
    let client = this.#idle.pop();
    while (client?.closed) { this.#open--; client = this.#idle.pop(); }
    if (!client) {
      if (this.#open >= this.max) return new Promise(resolve => this.#queue.push(resolve)).then(() => this.connect());
      this.#open++;
      try {
        client = await new Client().open(this.options);
      } catch (error) {
        this.#open--;
        this.#queue.shift()?.();
        throw error;
      }
    }
    client.release = destroy => {
      if (destroy || client.closed) {
        client.close();
        this.#open--;
      } else this.#idle.push(client);
      this.#queue.shift()?.();
    };
    return client;
  }

  async end() {
    for (const client of this.#idle.splice(0)) client.close();
    this.#open = 0;
  }
}
