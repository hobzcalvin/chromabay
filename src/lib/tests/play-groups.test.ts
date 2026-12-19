import { describe, expect, it } from 'vitest';
import { groupDevices, leaderChanges, nearbyGroupText, type GroupInput } from '$lib/playGroups';

const dev = (deviceId: string, name: string, id: string, ptg?: string, ptr?: string, ptl?: string): GroupInput =>
  ({ deviceId, name, info: { id, ptg, ptr, ptl } });

describe('groupDevices', () => {
  it('puts two or more devices of a group in one, the leader first', () => {
    const { groups, solo } = groupDevices([
      dev('wifi:a', 'Porch', 'aa', 'Home', 'follower', 'bb'),
      dev('wifi:b', 'Garage', 'bb', 'Home', 'leader', 'bb'),
      dev('wifi:c', 'Attic', 'cc', 'Home', 'follower', 'bb'),
      dev('wifi:d', 'Desk', 'dd'),
      dev('wifi:e', 'Shed', 'ee', 'Yard', 'solo'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe('Home');
    expect(groups[0].leader?.name).toBe('Garage');
    expect(groups[0].members.map((m) => m.name)).toEqual(['Garage', 'Attic', 'Porch']);
    expect(solo.map((d) => d.name)).toEqual(['Desk', 'Shed']); // a group of one is just a device
  });

  it('keeps the group when the leader is not connected', () => {
    const { groups } = groupDevices([dev('a', 'Porch', 'aa', 'Home', 'follower', 'zz'), dev('b', 'Attic', 'cc', 'Home', 'follower', 'zz')]);
    expect(groups[0].leader).toBeUndefined();
    expect(groups[0].leaderId).toBe('zz');
  });
});

describe('leaderChanges', () => {
  it('says who leads now, and who left', () => {
    const first = groupDevices([dev('a', 'Porch', 'aa', 'Home', 'leader', 'aa'), dev('b', 'Garage', 'bb', 'Home', 'follower', 'aa')]).groups;
    const r1 = leaderChanges(new Map(), first);
    expect(r1.notices).toEqual([]);
    const swapped = groupDevices([dev('a', 'Porch', 'aa', 'Home', 'follower', 'bb'), dev('b', 'Garage', 'bb', 'Home', 'leader', 'bb'), dev('c', 'Attic', 'cc', 'Home', 'follower', 'bb')]).groups;
    expect(leaderChanges(r1.leaders, swapped).notices).toEqual(['Garage is leading now']);
    const gone = groupDevices([dev('b', 'Garage', 'bb', 'Home', 'leader', 'bb'), dev('c', 'Attic', 'cc', 'Home', 'follower', 'bb')]).groups;
    expect(leaderChanges(r1.leaders, gone).notices).toEqual(['Porch left · Garage is leading now']);
  });
});

it('nearbyGroupText', () => {
  expect(nearbyGroupText({ grp: 'Home', role: 'leader' })).toBe('Leading “Home”');
  expect(nearbyGroupText({ grp: '', role: 'off' })).toBe('');
  expect(nearbyGroupText({})).toBe('');
});
