// Play together on the Devices page: connected devices that say they're in the same group
// (device info "ptg", firmware feat >= 13) show as one card, with the controls on the leader.

export interface GroupInput {
  deviceId: string;
  name: string;
  info?: { id?: string; ptg?: string; ptr?: string; ptl?: string } | null;
}

export interface PlayGroup {
  name: string;
  /** The leader's device id (the firmware's `id`), as the members say. */
  leaderId?: string;
  /** The connected device that leads, if it's connected. */
  leader?: GroupInput;
  /** Connected members, the leader first. */
  members: GroupInput[];
}

/** Connected devices that play together (two or more in a group), and the rest. */
export function groupDevices(devices: GroupInput[]): { groups: PlayGroup[]; solo: GroupInput[] } {
  const byGroup = new Map<string, GroupInput[]>();
  for (const d of devices) {
    const g = d.info?.ptg;
    if (!g) continue;
    byGroup.set(g, [...(byGroup.get(g) ?? []), d]);
  }
  const grouped = new Set<string>();
  const groups: PlayGroup[] = [];
  for (const [name, members] of byGroup) {
    if (members.length < 2) continue;
    // The leader as most members name it (they can disagree for a beacon or two).
    const votes = new Map<string, number>();
    for (const m of members) if (m.info?.ptl) votes.set(m.info.ptl, (votes.get(m.info.ptl) ?? 0) + 1);
    const leaderId = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const leader = members.find((m) => leaderId && m.info?.id === leaderId)
      ?? members.find((m) => m.info?.ptr === 'leader');
    const rest = members.filter((m) => m !== leader).sort((a, b) => a.name.localeCompare(b.name));
    groups.push({ name, leaderId: leaderId ?? leader?.info?.id, leader, members: leader ? [leader, ...rest] : rest });
    for (const m of members) grouped.add(m.deviceId);
  }
  groups.sort((a, b) => a.name.localeCompare(b.name));
  return { groups, solo: devices.filter((d) => !grouped.has(d.deviceId)) };
}

export type Leaders = Map<string, { id?: string; name: string }>;

/**
 * What to say when a group's leader changes: "Porch left · Garage is leading now" when the old
 * leader isn't a member any more, else "Garage is leading now". Returns the notices and the
 * leaders to remember for next time.
 */
export function leaderChanges(prev: Leaders, groups: PlayGroup[]): { notices: string[]; leaders: Leaders } {
  const leaders: Leaders = new Map();
  const notices: string[] = [];
  for (const g of groups) {
    if (!g.leader) continue;
    const now = { id: g.leaderId, name: g.leader.name };
    leaders.set(g.name, now);
    const was = prev.get(g.name);
    if (!was || was.id === now.id) continue;
    const stillHere = g.members.some((m) => m.info?.id === was.id);
    notices.push(`${stillHere ? '' : `${was.name} left · `}${now.name} is leading now`);
  }
  return { notices, leaders };
}

/** A nearby (not connected) device's line, from its TXT record. */
export function nearbyGroupText(d: { grp?: string; role?: string }): string {
  if (!d.grp || !d.role || d.role === 'off') return '';
  if (d.role === 'leader') return `Leading “${d.grp}”`;
  if (d.role === 'follower') return `Playing with “${d.grp}”`;
  return `In “${d.grp}”, on its own`;
}
