// Port of the firmware's LedConfig::xyToIndex (led_manager.h): which LED of a strip shows cell
// x, y of its width × height grid. Returns numLeds for a cell with no LED.
export function xyToIndex(x: number, y: number, width: number, height: number, orientation: number, numLeds: number): number {
  if (x >= width || y >= height) return numLeds;
  let rx = x, ry = y;
  const rot = orientation & 0x03;
  if (rot === 1) { rx = y; ry = width - 1 - x; }
  else if (rot === 2) { rx = width - 1 - x; ry = height - 1 - y; }
  else if (rot === 3) { rx = height - 1 - y; ry = x; }
  const rowLen = rot === 1 || rot === 3 ? height : width;
  if (orientation & 0x04) rx = rowLen - 1 - rx;
  const index = (orientation & 0x08) && ry % 2 === 1 ? ry * rowLen + (rowLen - 1 - rx) : ry * rowLen + rx;
  return index < numLeds ? index : numLeds;
}
