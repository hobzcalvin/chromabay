// Starting values for a node added from the Add Node picker, where the engine's default isn't
// the node's best foot forward. The engine's defaults stay as they are: saved patterns store
// only values that differ from the default, so changing a default would change every existing
// pattern that relied on it. A preset is just what a NEW node starts with (and what its picker
// thumbnail shows). App-only.
import { scriptNodeValues } from './script/nodeParams';

export const NEW_NODE_PRESETS: Record<string, Record<string, number | string>> = {
  // Solid Color can pulse and strobe; start it pulsing so that's discoverable.
  solid: { effect: 1 },
  // Tile & Scroll: tiles AND a slow scroll, so both halves of the node show.
  tile: { scroll: 20 },
  // Color Adjust is neutral at its defaults (it shows nothing); a slow hue turn shows it working.
  coloradjust: { hue_speed: 20 },
  // Fluid sits still unless the board moves; rain keeps it alive on a desk (or in the picker).
  fluid: { rain: 1 },
  // Code starts with the starter program (source + its compiled bytecode + slot values).
  script: scriptNodeValues(),
};
