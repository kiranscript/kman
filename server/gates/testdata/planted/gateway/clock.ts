export const now = () => Date.now();
export const today = () => new Date().getDate();
const { now: hidden } = Date;
export const other = globalThis.Date;
export default hidden;
const bypass = { mock: { timers: true } };
void bypass.mock.timers;
