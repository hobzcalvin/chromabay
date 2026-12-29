// Push buttons on a device (firmware feat >= 17): any number, each on its own GPIO, each with an
// action for a click, a double click and a long press. The numbers and the byte format match
// esp32/src/buttons.h. The device calls are in ble.ts (readButtons / writeButtons).

export const BUTTON_ACTIONS: { value: number; label: string }[] = [
  { value: 0, label: 'Nothing' },
  { value: 1, label: 'Brightness down / cycle' },
  { value: 2, label: 'Brightness up / cycle' },
  { value: 3, label: 'Brightness down' },
  { value: 4, label: 'Brightness up' },
  { value: 5, label: 'Next pattern' },
  { value: 6, label: 'Previous pattern' },
  { value: 9, label: 'Random pattern' },
  { value: 7, label: 'Cycle mode on / off' },
  { value: 8, label: 'Lights on / off' },
];
export const ACT_BRI_DOWN = 3, ACT_BRI_UP = 4;

/** Actions for [click, double click, long press]. */
export type ButtonActions = [number, number, number];
export interface ButtonConfig { pin: number; act: ButtonActions }
export interface ButtonsConfig { gap: number; buttons: ButtonConfig[] }
/** A read: the setup, plus what the device has to say about it. */
export interface ButtonsStatus extends ButtonsConfig {
  max: number;
  /** Pins of buttons that are switched off because an LED strip has the same pin. */
  off: number[];
  /** Why part of the last write was dropped ('' = it wasn't). */
  note: string;
}

export const GAP_MIN = 150, GAP_MAX = 1000, GAP_DEFAULT = 300;

/** What a new button starts out doing: the first is the one-button setup devices always had. */
export function defaultActions(index: number): ButtonActions {
  return index === 0 ? [1, 5, 7] : [5, 6, 7];
}

/** [format 1][gap ms u16 LE] then [pin][click][double][long] per button. */
export function encodeButtons(c: ButtonsConfig): Uint8Array {
  const gap = Math.max(GAP_MIN, Math.min(GAP_MAX, Math.round(c.gap)));
  return new Uint8Array([1, gap & 0xff, gap >> 8, ...c.buttons.flatMap((b) => [b.pin, ...b.act])]);
}

/** The device's JSON; null while it's still applying a write (ask again). */
export function parseButtons(json: string): ButtonsStatus | null {
  const j = JSON.parse(json);
  if (j.pend) return null;
  return {
    gap: j.gap, max: j.max, off: j.off ?? [], note: j.note ?? '',
    buttons: (j.b as number[][]).map(([pin, a, b, c]) => ({ pin, act: [a, b, c] })),
  };
}
