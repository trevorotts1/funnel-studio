// The made-up clock of the slow build (WALK_BUILD_MINUTES): the app's time is this machine's plus the seconds in WALK_CLOCK.
const { readFileSync } = require('node:fs');
const Real = Date;
const now = () => Real.now() + Number(readFileSync(process.env.WALK_CLOCK, 'utf8')) * 1000;
globalThis.Date = new Proxy(Real, {
  construct: (_, given, made) => Reflect.construct(Real, given.length > 0 ? given : [now()], made === globalThis.Date ? Real : made),
  get: (real, name) => (name === 'now' ? now : real[name]),
});
