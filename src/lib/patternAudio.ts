/**
 * Patterns that react to sound are shown with a 🎤 before their name, everywhere a name is
 * displayed. The mark is derived from the pattern's contents each time, never stored in the
 * name, so it appears the moment audio is added and disappears the moment the last of it is
 * removed (and a renamed or shared pattern never carries a stale one).
 *
 * "Uses audio" means an Audio node, or any parameter automation following the audio input
 * (the 🎵 shapes in native/Modulation.h: Volume … Beat ramp), or a Code node whose program
 * reads `audio.*` (flagged in its compiled header).
 */
import type { SerializedPattern } from './patternSerializer';
import { isAudioShape, isMotionShape } from './stores/modulatorStore';
import { codeUsesAudio, codeUsesMotion } from './script/index';

export const AUDIO_MARK = '🎤';
/** Patterns that react to the motion sensor (Motion / Sand / Fluid nodes, or motion automation). */
export const MOTION_MARK = '📳';
const MOTION_NODES = ['motion', 'sand', 'fluid', 'gforce'];

/** Does a saved pattern (library, device, gallery) use audio input? */
export function patternUsesAudio(p: SerializedPattern | null | undefined): boolean {
  if (!p || !Array.isArray(p.nodes)) return false;
  return p.nodes.some((n) =>
    n?.t === 'audio' || (n?.t === 'script' && codeUsesAudio(n.p?.code)) || (n?.m != null && Object.values(n.m).some((c) => c && isAudioShape(Number(c.s)))));
}

/**
 * The editor's node types for liveUsesAudio/liveUsesMotion. A Code node counts as an 'audio'
 * and/or 'motion' node when its program reads those inputs.
 */
export function liveNodeTypes(nodes: { id: string; data?: any }[], params: Map<string, Map<string, any>>): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const t = String(n.data?.type ?? '');
    out.push(t);
    if (t === 'script') {
      const code = params.get(n.id)?.get('code');
      if (codeUsesAudio(code)) out.push('audio');
      if (codeUsesMotion(code)) out.push('motion');
    }
  }
  return out;
}

/** The same test on the editor's live state: node types, and the shapes of every automation. */
export function liveUsesAudio(nodeTypes: string[], modShapes: number[]): boolean {
  return nodeTypes.includes('audio') || modShapes.some((s) => isAudioShape(s));
}

/** Does a saved pattern react to motion? */
export function patternUsesMotion(p: SerializedPattern | null | undefined): boolean {
  if (!p || !Array.isArray(p.nodes)) return false;
  return p.nodes.some((n) =>
    MOTION_NODES.includes(n?.t) || (n?.t === 'script' && codeUsesMotion(n.p?.code)) || (n?.m != null && Object.values(n.m).some((c) => c && isMotionShape(Number(c.s)))));
}

/** The same test on the editor's live state. */
export function liveUsesMotion(nodeTypes: string[], modShapes: number[]): boolean {
  return nodeTypes.some((t) => MOTION_NODES.includes(t)) || modShapes.some((s) => isMotionShape(s));
}

/** A name as displayed: "🎤 Name" for a pattern that uses audio, "📳 Name" for motion, else the name. */
export function withAudioMark(name: string, usesAudio: boolean, usesMotion = false): string {
  const marks = (usesAudio ? AUDIO_MARK : '') + (usesMotion ? MOTION_MARK : '');
  return marks ? `${marks} ${name}` : name;
}

/** A saved pattern's display name. */
export function displayPatternName(p: SerializedPattern | null | undefined, fallback = 'Unnamed'): string {
  return withAudioMark(p?.meta?.name || fallback, patternUsesAudio(p), patternUsesMotion(p));
}
