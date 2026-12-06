'use strict';

const MAX_LINES = 300;

class Logger {
  constructor(name = 'mclink') {
    this.name = name;
    this.lines = [];
    this.listeners = [];
  }

  _push(level, msg) {
    const line = {
      t: Date.now(),
      level,
      msg: String(msg)
    };
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.shift();
    for (const fn of this.listeners) {
      try {
        fn(line);
      } catch (_) {
        /* ignore */
      }
    }
    const stamp = new Date(line.t).toTimeString().slice(0, 8);
    // eslint-disable-next-line no-console
    console.log(`[${stamp}] [${level}] ${line.msg}`);
  }

  info(m) { this._push('info', m); }
  warn(m) { this._push('warn', m); }
  error(m) { this._push('error', m); }

  onLine(fn) {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((x) => x !== fn);
    };
  }

  tail(n = 50) {
    return this.lines.slice(-n);
  }
}

module.exports = Logger;
