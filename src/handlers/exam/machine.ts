import {
  assign,
  createActor,
  setup,
  type Actor,
  type SnapshotFrom
} from "xstate";
import type { Mondai, TestId } from "./blueprint.js";
import { OPTION_COUNT, type ExamQuestion } from "./draw.js";
import { WEIGHT, type ItemType } from "./items.js";

/**
 * A mock test as an explicit state machine.
 *
 * A poll, not a race. **`VOTE` does not leave `asking`**: everyone answers at
 * once, everyone who is right scores, and the question closes only when its
 * timer runs out. `TIMEOUT` is the normal exit and the only place answers are
 * settled. The conjugation quiz is the opposite — the first correct answer ends
 * its question — which is why the two are separate machines. See the spec,
 * section 8.
 *
 * Accuracy, not speed. There is no timestamp on a vote, so a correct answer in
 * the last second is worth exactly what it is worth in the first.
 *
 * States rather than nullable fields, for the reason the quiz machine gives: a
 * closed question with a live deadline is the stale-alarm bug, and `deadline`
 * only means anything in `asking` and `paused`.
 */

/** Votes on one question, by player. The value is the option pressed. */
export type Ballot = Record<string, number>;

/**
 * How to reply privately to a player after their vote: the interaction's application and token.
 *
 * A token can post as the bot for fifteen minutes, so it is a credential: kept only for the card it was pressed on, never logged, and gone when the next card opens.
 */
export interface Reply {
  application: string;
  token: string;
}

/** What starts a test. */
export interface ExamInput {
  /**
   * Names this run of the test, so a results button from an earlier test in
   * the same channel cannot show this one's results.
   */
  testId: string;
  channelId: string;
  guildId: string | null;
  test: TestId;
  questions: ExamQuestion[];
  /** When the intro ends and question one opens. */
  introUntil: number;
  /** The intro's message, edited once question one opens. Null if it failed. */
  introId: string | null;
  /** Who ran the command: the only one who may start the test before the intro ends. */
  starter: string | null;
}

export interface ExamContext {
  testId: string;
  /** The intro's message, so its countdown can be replaced once the test starts. */
  introId: string | null;
  channelId: string;
  /** Null in a DM. Stored because the session can end on its alarm. */
  guildId: string | null;
  test: TestId;
  /**
   * The whole test, drawn once at the start.
   *
   * Stored rather than drawn question by question, so nothing about the draw
   * outlives the session — every card is back in its deck for the next test.
   */
  questions: ExamQuestion[];
  /**
   * 0-based; the first question on the card open, or just closed. A card is
   * usually one question; a passage's blanks share one.
   */
  index: number;
  /**
   * Votes on the open card, by question index, then by player.
   *
   * Keyed by player, and that is load-bearing: a player who changes their mind
   * overwrites their entry, so nobody can hold two votes on one question and
   * the record is always their latest choice.
   */
  votes: Partial<Record<number, Ballot>>;
  /**
   * Each player's latest press on the open card, so its reveal can tell them privately why their choice was wrong. Only for cards that explain their wrong options; a grammar card keeps none.
   *
   * Optional because a test saved before this field existed may still be running when it deploys.
   */
  replies?: Partial<Record<string, Reply>>;
  /** The final votes on each closed question, by question index. */
  ballots: Ballot[];
  /** Epoch ms. Set only while `asking` (the timer) or `paused` (the wait). */
  deadline: number | null;
  /**
   * Has the channel been shown the current question?
   *
   * False only during the intro, which holds question one before anyone sees
   * it. The flow needs to tell that wait apart from the break after a reveal,
   * and inferring it from "no votes yet" re-asks any question nobody answered,
   * forever — a bug tome found. So the machine says so outright.
   */
  posted: boolean;
  /**
   * The message the open question was posted as, so the timeout can settle it.
   * Null until Discord accepts the post, and for a post that failed.
   */
  messageId: string | null;
  /**
   * Who ran the command, and so who may start the test before the intro ends.
   *
   * Optional, like `players` and `locked`, because a test saved before the join step existed may still be running when it deploys. Such a test has no players, so it runs every question to its timer, as it always did.
   */
  starter?: string | null;
  /**
   * Who pressed Join during the intro. A card closes early once all of them have locked in.
   *
   * Fixed when the intro ends. Anyone else may still answer and is scored, but no card waits for them: they may not have seen it.
   */
  players?: string[];
  /** The players who have locked in their answers on the open card. Cleared when the next card opens. */
  locked?: string[];
}

export type ExamEvent =
  /** A vote on one question of the open card, by its index in the test. */
  | {
      type: `VOTE`;
      userId: string;
      question: number;
      option: number;
      /** Set only on a card that explains its wrong options. */
      reply?: Reply;
    }
  | { type: `TIMEOUT` }
  /** Open the next stored question. */
  | { type: `NEXT`; now: number }
  /** Open the current question, without advancing past it. The intro holds one. */
  | { type: `RESUME`; now: number }
  /** Hold before the next question, so the channel can read the reveal. */
  | { type: `PAUSE`; until: number }
  /** The open question reached the channel, as this message. */
  | { type: `POSTED`; messageId: string }
  /** Play this test: the card waits for this player. Only during the intro. */
  | { type: `JOIN`; userId: string; now: number }
  /** End the intro now. Only from the starter. */
  | { type: `START`; userId: string; now: number }
  /** A player's answers on the open card are final. */
  | { type: `LOCK`; userId: string; now: number }
  | { type: `END` };

/**
 * The questions on the card at `index`: the question there, and any after it
 * that share its card. Cards are contiguous, because a passage's questions are
 * drawn together.
 */
export const cardAt = (
  questions: readonly ExamQuestion[],
  index: number
): ExamQuestion[] => {
  const card = questions.at(index)?.card;
  const on: ExamQuestion[] = [];
  for (const question of questions.slice(index)) {
    if (question.card !== card) break;
    on.push(question);
  }
  return on;
};

const playersOf = (context: ExamContext): readonly string[] =>
  context.players ?? [];

/** Has this player locked in on the open card? Then their answers there are final. */
const isLocked = (context: ExamContext, userId: string): boolean =>
  (context.locked ?? []).includes(userId);

/** Is the intro still taking players? It holds question one until its deadline. */
const introOpen = (context: ExamContext, now: number): boolean =>
  !context.posted && context.deadline !== null && now < context.deadline;

/** Has this player answered every question on the open card? A passage's every blank, not only one. */
const answeredCard = (context: ExamContext, userId: string): boolean =>
  cardAt(context.questions, context.index).every((_, offset) =>
    Object.hasOwn(context.votes[context.index + offset] ?? {}, userId)
  );

/** May this player lock in now? Only a player, only once, and only with the whole card answered. */
const canLock = (context: ExamContext, userId: string): boolean =>
  playersOf(context).includes(userId) &&
  !isLocked(context, userId) &&
  answeredCard(context, userId);

/**
 * Bring a deadline forward to now, never back.
 *
 * Setting it is what closes a card early or starts a test: the session arms its alarm from the deadline, and the alarm takes the same path as a timer that ran out.
 */
const soonest = (deadline: number | null, now: number): number =>
  deadline === null ? now : Math.min(deadline, now);

/** Was the card that just closed the last one? */
const testOver = ({ context }: { context: ExamContext }): boolean =>
  context.index + cardAt(context.questions, context.index).length >=
  context.questions.length;

/**
 * Start the clock on the card at `index` and clear the previous votes.
 *
 * A card's time is the sum of its questions' times: four blanks of a passage
 * get the time four questions would, with the passage counted once.
 */
const openQuestion = assign<
  ExamContext,
  ExamEvent,
  undefined,
  ExamEvent,
  never
>({
  votes: {},
  // The last card's tokens are spent: nothing more is said about it.
  replies: {},
  // Locking in is per card: each one waits for every player again.
  locked: [],
  posted: true,
  // The previous card's message, deliberately dropped: carrying it would make
  // the next timeout settle a message the channel has moved past.
  messageId: null,
  deadline: ({ context, event }) =>
    event.type === `NEXT` || event.type === `RESUME`
      ? event.now +
        cardAt(context.questions, context.index).reduce(
          (sum, question) => sum + question.timeoutMs,
          0
        )
      : null
});

const advance = assign<ExamContext, ExamEvent, undefined, ExamEvent, never>({
  index: ({ context }) =>
    context.index + cardAt(context.questions, context.index).length
});

const holdUntil = assign<ExamContext, ExamEvent, undefined, ExamEvent, never>({
  deadline: ({ event }) => (event.type === `PAUSE` ? event.until : null)
});

export const examMachine = setup({
  types: {
    context: {} as ExamContext,
    events: {} as ExamEvent,
    input: {} as ExamInput
  },
  guards: {
    testOver,
    mayJoin: ({ context, event }) =>
      event.type === `JOIN` &&
      introOpen(context, event.now) &&
      !playersOf(context).includes(event.userId),
    mayStart: ({ context, event }) =>
      event.type === `START` &&
      introOpen(context, event.now) &&
      event.userId === context.starter,
    mayLock: ({ context, event }) =>
      event.type === `LOCK` && canLock(context, event.userId),
    mayVote: ({ context, event }) =>
      event.type === `VOTE` && !isLocked(context, event.userId)
  }
}).createMachine({
  id: `exam`,
  // The intro is a pause like any other: question one is stored, not shown.
  initial: `paused`,
  context: ({ input }) => ({
    testId: input.testId,
    introId: input.introId,
    channelId: input.channelId,
    guildId: input.guildId,
    test: input.test,
    questions: input.questions,
    index: 0,
    votes: {},
    replies: {},
    ballots: [],
    deadline: input.introUntil,
    posted: false,
    messageId: null,
    starter: input.starter,
    players: [],
    locked: []
  }),
  states: {
    /** A question is open and its timer is running. */
    asking: {
      on: {
        /**
         * A vote. Stays in `asking`: this is the whole difference from a race.
         * The upsert replaces any earlier vote, so changing an answer is free.
         */
        VOTE: {
          // A locked answer is final: that is what lets the card close before its timer.
          guard: `mayVote`,
          actions: assign({
            votes: ({ context, event }) => ({
              ...context.votes,
              [event.question]: {
                ...context.votes[event.question],
                [event.userId]: event.option
              }
            }),
            // The latest press wins, as the vote does: its token is the freshest.
            replies: ({ context, event }) =>
              event.reply === undefined
                ? context.replies
                : { ...context.replies, [event.userId]: event.reply }
          })
        },
        // Only here: a `POSTED` arriving later would be for a closed question.
        POSTED: {
          actions: assign({ messageId: ({ event }) => event.messageId })
        },
        /**
         * A player's answers on this card are final.
         *
         * The last player to lock in brings the deadline to now, so the alarm closes the card at once, by the same path as a timer that ran out. With no players, nobody can lock in, and every card runs to its timer.
         */
        LOCK: {
          guard: `mayLock`,
          actions: assign(({ context, event }) => {
            const locked = [...(context.locked ?? []), event.userId];
            const everyone = playersOf(context).every((player) =>
              locked.includes(player)
            );
            return {
              locked,
              deadline: everyone
                ? soonest(context.deadline, event.now)
                : context.deadline
            };
          })
        },
        TIMEOUT: {
          target: `revealing`,
          // Every question on the card is settled at once, in order, so
          // `ballots` stays indexed like `questions`.
          actions: assign({
            ballots: ({ context }) => [
              ...context.ballots,
              ...cardAt(context.questions, context.index).map(
                (_, offset) => context.votes[context.index + offset] ?? {}
              )
            ],
            deadline: null
          })
        },
        END: { target: `finished` }
      }
    },

    /**
     * Holding between questions, or before the first.
     *
     * The wait runs on the same alarm as the question timer rather than a
     * `setTimeout`, because a Worker's timers die with its isolate.
     */
    paused: {
      on: {
        /** Only during the intro: the players are fixed once question one opens. */
        JOIN: {
          guard: `mayJoin`,
          actions: assign({
            players: ({ context, event }) => [
              ...playersOf(context),
              event.userId
            ]
          })
        },
        /** The starter says everyone is in. The alarm then opens question one, as it would at the intro's end. */
        START: {
          guard: `mayStart`,
          actions: assign({
            deadline: ({ context, event }) =>
              soonest(context.deadline, event.now)
          })
        },
        RESUME: { target: `asking`, actions: openQuestion },
        NEXT: { target: `asking`, actions: [advance, openQuestion] },
        END: { target: `finished` }
      }
    },

    /**
     * The question has closed and its answer is being shown.
     *
     * Falls through to `finished` after the last question, so the flow reveals
     * it and then posts the results.
     */
    revealing: {
      always: { guard: `testOver`, target: `finished` },
      on: {
        NEXT: { target: `asking`, actions: [advance, openQuestion] },
        PAUSE: { target: `paused`, actions: holdUntil },
        END: { target: `finished` }
      }
    },

    /**
     * Over. Nothing more is scored and no alarm is armed.
     *
     * The questions and ballots are KEPT: the last reveal and the results are
     * posted after this state is reached. An open question's votes are not
     * settled — a test ended early counts only the questions that closed.
     */
    finished: {
      type: `final`,
      entry: assign({ deadline: null })
    }
  }
});

export type ExamActor = Actor<typeof examMachine>;
export type ExamSnapshot = SnapshotFrom<typeof examMachine>;
export type ExamState = ExamSnapshot[`value`];

/** One player's result on one closed question. */
export interface Answer {
  number: number;
  /** The option they ended on, or null if they did not answer. */
  chose: number | null;
  correct: boolean;
  /** What it earned: the question's weight if correct, else 0. */
  points: number;
}

/** How a player did across the whole test. */
export interface Result {
  userId: string;
  points: number;
  /** The most anyone could have earned on the questions that closed. */
  max: number;
  correct: number;
  /** How many questions closed. */
  asked: number;
}

/**
 * Every closed question, and what each player did on it.
 *
 * Derived from the ballots rather than kept as running totals, so a score can
 * never drift from the votes that made it.
 */
const closed = (
  context: ExamContext
): Array<{ question: ExamQuestion; ballot: Ballot }> =>
  context.ballots.flatMap((ballot, index) => {
    const question = context.questions.at(index);
    return question === undefined ? [] : [{ question, ballot }];
  });

/** Everyone who voted on anything, with their results, best first. */
export const resultsOf = (context: ExamContext): Result[] => {
  const questions = closed(context);
  const max = questions.reduce(
    (sum, { question }) => sum + WEIGHT[question.difficulty],
    0
  );
  const players = new Set(
    questions.flatMap(({ ballot }) => Object.keys(ballot))
  );

  return [...players]
    .map((userId) => {
      let points = 0;
      let correct = 0;
      for (const { question, ballot } of questions) {
        if (ballot[userId] === question.correct) {
          points += WEIGHT[question.difficulty];
          correct += 1;
        }
      }
      return { userId, points, max, correct, asked: questions.length };
    })
    .toSorted((a, b) => b.points - a.points || b.correct - a.correct);
};

/** One player's answer to every closed question, for their private results. */
export const answersOf = (context: ExamContext, userId: string): Answer[] =>
  closed(context).map(({ question, ballot }) => {
    const chose = ballot[userId] ?? null;
    const correct = chose === question.correct;
    return {
      number: question.number,
      chose,
      correct,
      points: correct ? WEIGHT[question.difficulty] : 0
    };
  });

/** How the room answered the question that just closed. */
export interface Tally {
  /** Votes per option, in display order. */
  counts: number[];
  correct: number;
  /** Players who got it right. */
  scorers: string[];
}

export const tallyOf = (
  question: ExamQuestion,
  ballot: Ballot,
  optionCount: number
): Tally => {
  const counts = Array.from({ length: optionCount }, () => 0);
  const scorers: string[] = [];
  for (const [userId, option] of Object.entries(ballot)) {
    if (option >= 0 && option < optionCount) {
      counts[option] = (counts.at(option) ?? 0) + 1;
    }
    if (option === question.correct) scorers.push(userId);
  }
  return { counts, correct: question.correct, scorers };
};

/** A snapshot, flattened for callers that only read it. */
export interface ExamView {
  state: ExamState;
  context: ExamContext;
}

export const viewOf = (actor: ExamActor): ExamView => {
  const snapshot = actor.getSnapshot();
  return { state: snapshot.value, context: snapshot.context };
};

/** What a vote did, so the player can be told. */
export interface VoteResult {
  outcome:
    | `recorded`
    | `changed`
    /** Pressed a button from a question that has already closed. */
    | `stale`
    /** No test here, or none taking answers right now. */
    | `not-open`
    /** A player who locked in pressed again. Their answer stands. */
    | `locked`;
  /** The option they are now on, for the private acknowledgement. */
  option?: number;
  /** May they lock in now? A player with the whole card answered, not yet locked. Never a drop-in. */
  lockable?: boolean;
  /**
   * The question voted on, when its card holds several — a passage's blanks —
   * so the acknowledgement can say which row it was.
   */
  number?: number;
  /**
   * How many players have answered anything on the card, present only when
   * this vote brought a new one. The counter shows players, not presses: one
   * player answering four rows of a passage is still one.
   */
  voters?: number;
}

/** How many players have answered anything in these ballots. */
const playersIn = (ballots: ExamContext[`votes`]): number =>
  new Set(Object.values(ballots).flatMap((ballot) => Object.keys(ballot ?? {})))
    .size;

/**
 * Apply a vote, if it may count.
 *
 * Here rather than in the Durable Object so the flow tests' in-memory session
 * runs the same rules: a stub that re-implemented them would be a second copy,
 * free to drift. The session never trusts its caller, so the option is bounded
 * again here even though `parseVote` already did.
 *
 * The token picks the question: every button carries its own question's, so a
 * press on a passage's third row votes on the third blank and nothing else.
 */
export const castVote = (
  actor: ExamActor,
  vote: { userId: string; token: string; option: number; reply?: Reply }
): VoteResult => {
  const before = actor.getSnapshot();
  if (before.value !== `asking`) return { outcome: `not-open` };
  const { questions, index, votes } = before.context;
  const card = cardAt(questions, index);
  const offset = card.findIndex((question) => question.token === vote.token);
  if (offset === -1) return { outcome: `stale` };
  if (
    !Number.isInteger(vote.option) ||
    vote.option < 0 ||
    vote.option >= OPTION_COUNT
  ) {
    return { outcome: `stale` };
  }

  const question = index + offset;
  const number = card.length > 1 ? { number: card[offset]?.number } : {};
  if (isLocked(before.context, vote.userId)) {
    // Told what stands, so a stray press after locking is not mistaken for a change.
    return {
      outcome: `locked`,
      ...(votes[question]?.[vote.userId] === undefined
        ? {}
        : { option: votes[question]?.[vote.userId] }),
      ...number
    };
  }
  const hadVoted = Object.hasOwn(votes[question] ?? {}, vote.userId);
  // A token is a credential: kept only where a reveal will use it.
  const explains = card.some((on) => on.whys !== undefined);
  actor.send({
    type: `VOTE`,
    userId: vote.userId,
    question,
    option: vote.option,
    ...(explains && vote.reply !== undefined ? { reply: vote.reply } : {})
  });

  const after = actor.getSnapshot().context;
  const players = playersIn(after.votes);
  return {
    outcome: hadVoted ? `changed` : `recorded`,
    option: vote.option,
    ...number,
    ...(players > playersIn(votes) ? { voters: players } : {}),
    ...(canLock(after, vote.userId) ? { lockable: true } : {})
  };
};

/** What pressing Join did. */
export type JoinOutcome =
  | `joined`
  | `already`
  /** The intro is over, or no test is waiting: they may still answer, but no card waits for them. */
  | `late`
  /** A Join button from another test in this channel. */
  | `stale`;

/**
 * Join the test waiting in this channel, if it still takes players.
 *
 * The test id comes from the button, so an earlier test's intro, left with its buttons, cannot join a player to this one.
 */
export const joinTest = (
  actor: ExamActor,
  join: { userId: string; testId: string; now: number }
): JoinOutcome => {
  const { value, context } = actor.getSnapshot();
  if (context.testId !== join.testId) return `stale`;
  if (value !== `paused` || !introOpen(context, join.now)) return `late`;
  if (playersOf(context).includes(join.userId)) return `already`;
  actor.send({ type: `JOIN`, userId: join.userId, now: join.now });
  return `joined`;
};

/** What pressing Start did. */
export type StartOutcome = `started` | `not-starter` | `late` | `stale`;

/** End the intro now, if the starter asks while it is still running. */
export const startNow = (
  actor: ExamActor,
  start: { userId: string; testId: string; now: number }
): StartOutcome => {
  const { value, context } = actor.getSnapshot();
  if (context.testId !== start.testId) return `stale`;
  if (value !== `paused` || !introOpen(context, start.now)) return `late`;
  if (start.userId !== context.starter) return `not-starter`;
  actor.send({ type: `START`, userId: start.userId, now: start.now });
  return `started`;
};

/** What pressing Lock in did, with what the player is now held to. */
export interface LockResult {
  outcome:
    | `locked`
    | `already`
    /** Some question on the card has no answer from them yet. */
    | `incomplete`
    /** Only players who joined lock in: no card waits for anyone else. */
    | `not-player`
    | `stale`
    | `not-open`;
  /** Their answer to each question on the card, by number, when they are locked in. */
  choices?: Array<{ number: number; option: number }>;
  /** Did this lock-in complete the card? Then it closes now. */
  everyone?: boolean;
}

/**
 * Lock in a player's answers on the open card.
 *
 * Any of the card's tokens names it, as a vote's does. The guard decides; this only says why it said no.
 */
export const lockIn = (
  actor: ExamActor,
  lock: { userId: string; token: string; now: number }
): LockResult => {
  const before = actor.getSnapshot();
  if (before.value !== `asking`) return { outcome: `not-open` };
  const { context } = before;
  const card = cardAt(context.questions, context.index);
  if (!card.some((question) => question.token === lock.token)) {
    return { outcome: `stale` };
  }
  const choicesOf = (ctx: ExamContext): LockResult[`choices`] =>
    card.flatMap((question, offset) => {
      const option = ctx.votes[ctx.index + offset]?.[lock.userId];
      return option === undefined ? [] : [{ number: question.number, option }];
    });
  if (isLocked(context, lock.userId)) {
    return { outcome: `already`, choices: choicesOf(context) };
  }
  if (!playersOf(context).includes(lock.userId)) {
    return { outcome: `not-player` };
  }
  if (!answeredCard(context, lock.userId)) return { outcome: `incomplete` };

  actor.send({ type: `LOCK`, userId: lock.userId, now: lock.now });
  const after = actor.getSnapshot().context;
  return {
    outcome: `locked`,
    choices: choicesOf(after),
    everyone: playersOf(after).every((player) => isLocked(after, player))
  };
};

/** A card that just closed, with what its reveal needs. */
export interface Closed {
  view: ExamView;
  /** Each question on the card, with how the room answered it. */
  results: Array<{ question: ExamQuestion; tally: Tally }>;
}

/**
 * Close the open card and settle its votes.
 *
 * Returns what the reveal needs, because this is the moment the ballots are
 * final. Null if no card is open.
 */
export const closeQuestion = (actor: ExamActor): Closed | null => {
  if (actor.getSnapshot().value !== `asking`) return null;
  actor.send({ type: `TIMEOUT` });

  const view = viewOf(actor);
  const { index, questions, ballots } = view.context;
  const results = cardAt(questions, index).flatMap((question, offset) => {
    const ballot = ballots.at(index + offset);
    return ballot === undefined
      ? []
      : [{ question, tally: tallyOf(question, ballot, OPTION_COUNT) }];
  });
  return results.length === 0 ? null : { view, results };
};

/** What a Durable Object persists. See the quiz machine for why it is typed. */
export interface PersistedExam {
  snapshot: ReturnType<ExamActor[`getPersistedSnapshot`]>;
}

/** Ignored by {@link restore}: a restored actor takes its context from the snapshot. */
const RESTORE_INPUT: ExamInput = {
  testId: ``,
  channelId: ``,
  guildId: null,
  test: `bunpou`,
  questions: [],
  introUntil: 0,
  introId: null,
  starter: null
};

export const persist = (actor: ExamActor): PersistedExam => ({
  snapshot: actor.getPersistedSnapshot()
});

/**
 * Each question's type, for a test drawn before questions named one.
 *
 * Until then only Section 2 existed, so its 問題 number said which kind of question it was.
 */
const TYPE_OF_MONDAI: Readonly<Record<Mondai, ItemType>> = {
  1: `form`,
  2: `compose`,
  3: `passage`,
  4: `short`,
  5: `mid`,
  6: `info`
};

/** A saved question as an older release stored it. */
type SavedQuestion = Omit<ExamQuestion, `type`> & { type?: ItemType };

/**
 * Does a saved snapshot hold questions? XState types a persisted snapshot loosely, so its context has to be found.
 */
const holdsQuestions = (
  snapshot: object
): snapshot is { context: { questions: SavedQuestion[] } } =>
  `context` in snapshot &&
  typeof snapshot.context === `object` &&
  snapshot.context !== null &&
  `questions` in snapshot.context &&
  Array.isArray(snapshot.context.questions);

/**
 * A saved test with every question's type filled in.
 *
 * A test drawn before questions named their type may still be running when this release deploys. Filled in here, once, so everything after can rely on `type`. A missing type is not "none", the way a missing `review` is "no links", so an optional field would only move this guess into every reader.
 */
const upgrade = (
  snapshot: PersistedExam[`snapshot`]
): PersistedExam[`snapshot`] => {
  if (!holdsQuestions(snapshot)) return snapshot;
  // Named before it is returned: XState's snapshot type has no `context`, and a bare literal would be checked for extra fields.
  const upgraded = {
    ...snapshot,
    context: {
      ...snapshot.context,
      questions: snapshot.context.questions.map((question): ExamQuestion => ({
        ...question,
        type: question.type ?? TYPE_OF_MONDAI[question.mondai]
      }))
    }
  };
  return upgraded;
};

export const restore = (persisted: PersistedExam): ExamActor => {
  const actor = createActor(examMachine, {
    snapshot: upgrade(persisted.snapshot),
    input: RESTORE_INPUT
  });
  actor.start();
  return actor;
};

/** Begin a test, held on its intro until `introUntil`. */
export const begin = (input: ExamInput): ExamActor => {
  const actor = createActor(examMachine, { input });
  actor.start();
  return actor;
};
