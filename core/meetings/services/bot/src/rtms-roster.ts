/**
 * Who was in the meeting, for `participants.json` and each channel's `display_name`.
 *
 * Zoom's join events are not a roster: `event_code 4` fires once per arrival carrying only the
 * person who just joined, and no leave event is ever sent. So this accumulates and never shrinks.
 */

/** One participant as Zoom's `event_code 4` carries them. */
export interface JoinedParticipant {
  user_id: number;
  user_name: string;
  participant_uuid?: string;
}

export interface Participant {
  userId: number;
  name: string;
  /** Zoom's `participant_uuid`; null when the speaker was only ever heard, never announced. */
  participantId: string | null;
}

export function createRoster(): {
  joined(participants: JoinedParticipant[]): void;
  heard(userId: number, name: string): void;
  nameFor(userId: number): string | null;
  all(): Participant[];
} {
  const people = new Map<number, Participant & { announced: boolean }>();

  const joined = (participants: JoinedParticipant[]): void => {
    for (const p of participants) {
      people.set(p.user_id, {
        userId: p.user_id,
        name: p.user_name,
        participantId: p.participant_uuid ?? null,
        announced: true,
      });
    }
  };

  // A packet names its own speaker, so a missed join event never leaves a channel nameless. It
  // must not overwrite an announced name: packets keep arriving after the join event.
  const heard = (userId: number, name: string): void => {
    if (people.get(userId)?.announced) return;
    people.set(userId, { userId, name, participantId: null, announced: false });
  };

  const nameFor = (userId: number): string | null => people.get(userId)?.name ?? null;
  const all = (): Participant[] =>
    [...people.values()].map(({ announced: _announced, ...p }) => p);

  return { joined, heard, nameFor, all };
}
