// Stands in for gSender's settings store, which lib/units.ts imports as ../store;
// the conversions the parity test compares do not read it.
const store = { get: (key, defaultValue) => defaultValue };
export default store;
