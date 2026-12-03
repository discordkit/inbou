import type { Interaction } from "@discordkit/client/interactions/types/Interaction";
import { describe, expect, it } from "vite-plus/test";
import {
  endTest,
  FOLLOW_UP_MAX,
  INTRO_PAUSE_MS,
  handleJoin,
  handleLock,
  handleResume,
  handleStart,
  handleTimeout,
  handleVote,
  myResults,
  startTest,
  type ExamDeps,
  type ExamPort
} from "../flow.js";
import type {
  FormItem,
  Item,
  PassageItem,
  ReviewLink,
  ShortItem
} from "../items.js";
import {
  begin,
  castVote,
  closeQuestion,
  joinTest,
  lockIn,
  startNow,
  viewOf,
  type ExamActor,
  type ExamEvent
} from "../machine.js";
import { CONTENT_MAX } from "../render.js";

/**
 * A whole mock test, against stubs.
 *
 * The session here is in memory, but its rules are not copied: votes and
 * closing go through `castVote` and `closeQuestion`, the same functions the
 * Durable Object calls. A stub that re-implemented them would be a second copy
 * free to drift — inbou has been bitten by that twice.
 */

/** The clock is the test's, as the Durable Object's is the runtime's: one clock for the intro, the timers and every lock-in. */
const memorySession = (clock: () => number): ExamPort => {
  let actor: ExamActor | null = null;
  const send = (event: ExamEvent) => {
    if (actor === null) return null;
    actor.send(event);
    return viewOf(actor);
  };
  return {
    begin: async (input) => {
      actor = begin(input);
      return viewOf(actor);
    },
    current: async () => (actor === null ? null : viewOf(actor)),
    vote: async (userId, token, option, reply) =>
      actor === null
        ? { outcome: `not-open` }
        : castVote(actor, {
            userId,
            token,
            option,
            ...(reply === undefined ? {} : { reply })
          }),
    join: async (userId, testId) =>
      actor === null
        ? `stale`
        : joinTest(actor, { userId, testId, now: clock() }),
    start: async (userId, testId) =>
      actor === null
        ? `stale`
        : startNow(actor, { userId, testId, now: clock() }),
    lock: async (userId, token) =>
      actor === null
        ? { outcome: `not-open` }
        : lockIn(actor, { userId, token, now: clock() }),
    close: async () => (actor === null ? null : closeQuestion(actor)),
    resume: async () => send({ type: `RESUME`, now: clock() }),
    next: async () => send({ type: `NEXT`, now: clock() }),
    pause: async (ms) => {
      send({ type: `PAUSE`, until: ms });
    },
    posted: async (messageId) => {
      send({ type: `POSTED`, messageId });
    },
    end: async () => send({ type: `END` })
  };
};

type Call =
  /** `buttons` only when the reply carries some, so most expectations need not mention them. */
  | { kind: `reply`; content: string; buttons?: string }
  /** A private reply replaced in place, from a press on it. */
  | { kind: `update`; content: string; buttons: string }
  | { kind: `post`; id: string; body: string }
  | { kind: `edit`; id: string; body: string }
  | { kind: `followUp`; token: string; content: string };

const item = (n: number): FormItem => ({
  id: `n5-b1-${String(n).padStart(4, `0`)}`,
  type: `form`,
  status: `reviewed`,
  sentence: `ぶん${String(n)}（1）です。`,
  en: `Sentence ${String(n)}.`,
  slots: [
    {
      answer: `あ`,
      wrong: [`い`, `う`, `え`],
      difficulty: 1,
      points: [`point-${String(n)}`],
      note: `Note ${String(n)}.`
    }
  ]
});

const interaction = {} as unknown as Interaction;

/** What a post or edit sent. A private reply has no message body. */
const bodyOf = (call: Call | undefined): string =>
  call === undefined ||
  call.kind === `reply` ||
  call.kind === `update` ||
  call.kind === `followUp`
    ? ``
    : call.body;

/** A seeded generator, so every run draws the same test. */
const seeded = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
};

const setup = (
  options: {
    quizRunning?: boolean;
    items?: Item[];
    review?: Record<string, ReviewLink>;
  } = {}
) => {
  const calls: Call[] = [];
  let posted = 0;
  let time = 1_000_000;
  const clock = (): number => time;
  const deps: ExamDeps = {
    discord: {
      reply: async (_interaction, body) => {
        calls.push({
          kind: `reply`,
          content: body.content ?? ``,
          ...(body.components === undefined
            ? {}
            : { buttons: JSON.stringify(body.components) })
        });
      },
      update: async (_interaction, body) => {
        calls.push({
          kind: `update`,
          content: body.content,
          buttons: JSON.stringify(body.components)
        });
      }
    },
    cards: {
      post: async (_channel, components) => {
        posted += 1;
        const id = `m${String(posted)}`;
        calls.push({ kind: `post`, id, body: JSON.stringify(components) });
        return id;
      },
      edit: async (_channel, id, components) => {
        calls.push({ kind: `edit`, id, body: JSON.stringify(components) });
      }
    },
    followUps: {
      send: async (reply, content) => {
        calls.push({ kind: `followUp`, token: reply.token, content });
      }
    },
    session: memorySession(clock),
    items: options.items ?? [item(1), item(2), item(3)],
    conflicts: {},
    review: options.review ?? {},
    pictures: {},
    // Seeded, not a constant: a constant would give every question the same
    // token, and the stale-press check would have nothing to tell apart.
    random: seeded(42),
    now: clock,
    quizRunning: async () => options.quizRunning ?? false
  };
  /** Let time pass, as it does between presses. */
  const tick = (ms: number): void => {
    time += ms;
  };
  return { deps, calls, tick };
};

/** Start a test and open question one. */
const started = async (options?: Parameters<typeof setup>[0]) => {
  const run = setup(options);
  await startTest(run.deps, interaction, `chan`, `guild`, `bunpou`, `teacher`);
  await handleResume(run.deps, `chan`);
  return run;
};

const tokenOfOpen = async (deps: ExamDeps): Promise<string> => {
  const view = await deps.session.current();
  return view?.context.questions.at(view.context.index)?.token ?? ``;
};

/** The option that is correct on the open question. */
const correctOfOpen = async (deps: ExamDeps): Promise<number> => {
  const view = await deps.session.current();
  return view?.context.questions.at(view.context.index)?.correct ?? -1;
};

describe(`starting a test`, () => {
  it(`refuses while the conjugation quiz is running here`, async () => {
    // WHY: typed answers and button votes in one channel would confuse
    // everyone, and the quiz would grade chat about the test.
    const { deps, calls } = setup({ quizRunning: true });
    await startTest(deps, interaction, `chan`, `guild`, `bunpou`, `teacher`);
    await expect(deps.session.current()).resolves.toBeNull();
    expect(calls).toEqual([
      {
        kind: `reply`,
        content: expect.stringContaining(`conjugation quiz`) as string
      }
    ]);
  });

  it(`refuses while another test is running here`, async () => {
    // WHY: starting over a running test would wipe everyone's votes.
    const { deps } = await started();
    const token = await tokenOfOpen(deps);
    await startTest(deps, interaction, `chan`, `guild`, `bunpou`, `teacher`);
    await expect(tokenOfOpen(deps)).resolves.toBe(token);
  });

  it(`posts the intro, then answers privately, and holds question one`, async () => {
    // WHY: the intro goes first so a failed post can still be reported in
    // the one reply an interaction allows. Question one waits for the intro
    // to be read.
    const { deps, calls } = setup();
    await startTest(deps, interaction, `chan`, `guild`, `bunpou`, `teacher`);
    expect(calls.map((call) => call.kind)).toEqual([`post`, `reply`]);
    expect((await deps.session.current())?.state).toBe(`paused`);
  });

  it(`does not start where it cannot post, and says why`, async () => {
    // WHY: found in the first live test. Without permission to post, every
    // question failed too: the test ran invisibly, with no card and so no
    // End button, and the channel could not start another one.
    const { deps, calls } = setup();
    deps.cards.post = async () => null;
    await startTest(deps, interaction, `chan`, `guild`, `bunpou`, `teacher`);
    await expect(deps.session.current()).resolves.toBeNull();
    expect(calls).toEqual([
      {
        kind: `reply`,
        content: expect.stringContaining(`Send Messages`) as string
      }
    ]);
  });
});

const url = (point: string) =>
  `https://www.tofugu.com/japanese-grammar/${point}/`;

describe(`running a test`, () => {
  it(`opens question one after the intro, not question two`, async () => {
    // WHY: the intro holds question one unseen. Advancing past it would
    // quietly start every test at question two.
    const { deps, calls } = await started();
    const question = calls.find(
      (call) => call.kind === `post` && call.id === `m2`
    );
    expect(bodyOf(question)).toContain(`1 / 3`);
    expect((await deps.session.current())?.context.messageId).toBe(`m2`);
  });

  it(`replaces the intro's countdown once question one opens`, async () => {
    // WHY: found in the first live test. Discord ticks a relative timestamp
    // forever, so the intro read "starts 12 minutes ago" mid-test.
    const { calls } = await started();
    const edit = calls.find((call) => call.kind === `edit` && call.id === `m1`);
    expect(bodyOf(edit)).toContain(`started at <t:`);
    expect(bodyOf(edit)).not.toContain(`:R>`);
  });

  it(`settles the question before posting its reveal`, async () => {
    // WHY: a live-looking question above its own answer reads as still open.
    const { deps, calls } = await started();
    // The draw shuffles, so read which item question one turned out to be.
    const note = (await deps.session.current())?.context.questions.at(0)?.note;
    const before = calls.length;
    await handleTimeout(deps, `chan`);
    const after = calls.slice(before);
    expect(after.map((call) => call.kind)).toEqual([`edit`, `post`]);
    expect(after[0]).toMatchObject({ kind: `edit`, id: `m2` });
    expect(bodyOf(after[1])).toContain(note);
  });

  it(`links the revealed question's grammar to its review page`, async () => {
    // WHY: the links travel from the corpus through the draw and the session to the reveal. Any step that drops them leaves students with nothing to click, and no error anywhere.
    const review = Object.fromEntries(
      [`point-1`, `point-2`, `point-3`].map((point) => [
        point,
        { label: point, url: url(point) }
      ])
    );
    const { deps, calls } = await started({ review });
    const point = (await deps.session.current())?.context.questions.at(0)
      ?.points[0];
    await handleTimeout(deps, `chan`);
    expect(point).toBeDefined();
    expect(bodyOf(calls.at(-1))).toContain(`(<${url(point ?? ``)}>)`);
  });

  it(`posts the results after the last question, and does not pause`, async () => {
    // WHY: a test that ended without results would leave every player
    // wondering what they scored.
    const { deps, calls } = await started();
    for (let i = 0; i < 3; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in order: each question must close before the next one opens
      await handleTimeout(deps, `chan`);
      // oxlint-disable-next-line no-await-in-loop -- in order: each question must close before the next one opens
      await handleResume(deps, `chan`);
    }
    expect((await deps.session.current())?.state).toBe(`finished`);
    expect(bodyOf(calls.at(-1))).toContain(`results`);
  });

  it(`acknowledges a vote privately, and a change as a change`, async () => {
    // WHY: votes are private until the reveal; the reply is the only sign a
    // press landed, and "changed" is the only sign the second one did.
    const { deps, calls } = await started();
    const token = await tokenOfOpen(deps);
    await handleVote(deps, interaction, `chan`, {
      userId: `ann`,
      token,
      option: 1
    });
    await handleVote(deps, interaction, `chan`, {
      userId: `ann`,
      token,
      option: 2
    });
    const replies = calls.filter((call) => call.kind === `reply`).slice(-2);
    expect(
      replies.map((call) => (call.kind === `reply` ? call.content : ``))
    ).toEqual([
      expect.stringContaining(`You chose **2**`) as string,
      `Changed to **3**.`
    ]);
  });

  it(`tells a press on a closed question that it closed`, async () => {
    const { deps, calls } = await started();
    const token = await tokenOfOpen(deps);
    await handleTimeout(deps, `chan`);
    await handleResume(deps, `chan`);
    await handleVote(deps, interaction, `chan`, {
      userId: `ann`,
      token,
      option: 0
    });
    expect(calls.at(-1)).toEqual({
      kind: `reply`,
      content: `That question has already closed.`
    });
  });

  it(`updates the answer count at 1, 2 and 4 voters, not at 3`, async () => {
    // WHY: Discord allows about five edits per five seconds per channel. An
    // edit per press would be rate-limited on a busy question.
    const { deps, calls } = await started();
    const token = await tokenOfOpen(deps);
    const counts: string[] = [];
    for (const userId of [`a`, `b`, `c`, `d`]) {
      const before = calls.length;
      // oxlint-disable-next-line no-await-in-loop -- in order: the counter's edits depend on which voter came before
      await handleVote(deps, interaction, `chan`, { userId, token, option: 0 });
      const edit = calls.slice(before).find((call) => call.kind === `edit`);
      counts.push(
        edit === undefined
          ? `-`
          : (/(?<count>\d) answered/u.exec(edit.body)?.groups?.count ?? `?`)
      );
    }
    expect(counts).toEqual([`1`, `2`, `-`, `4`]);
  });
});

describe(`ending and results`, () => {
  it(`ends early: settles the open question and posts the results`, async () => {
    // WHY: End test is the one way out. Leaving the open question live
    // would let people vote on a test that is over.
    const { deps, calls } = await started();
    const before = calls.length;
    await endTest(deps, interaction, `chan`);
    const after = calls.slice(before);
    expect(after.map((call) => call.kind)).toEqual([`reply`, `edit`, `post`]);
    expect(bodyOf(after[2])).toContain(`results`);
  });

  it(`scores two players on what they finally chose`, async () => {
    // WHY: the whole loop, end to end: votes, a change of mind, closing,
    // and the results card that reads them back.
    const { deps, calls } = await started({ items: [item(1)] });
    const token = await tokenOfOpen(deps);
    const right = await correctOfOpen(deps);
    const wrong = (right + 1) % 4;
    await handleVote(deps, interaction, `chan`, {
      userId: `ann`,
      token,
      option: wrong
    });
    await handleVote(deps, interaction, `chan`, {
      userId: `ann`,
      token,
      option: right
    });
    await handleVote(deps, interaction, `chan`, {
      userId: `ben`,
      token,
      option: wrong
    });
    await handleTimeout(deps, `chan`);
    const results = bodyOf(calls.at(-1));
    expect(results).toMatch(/<@ann> \*\*2\*\* \/ 2/u);
    expect(results).toMatch(/<@ben> \*\*0\*\* \/ 2/u);
  });

  it(`will not show one test's results from an older test's button`, async () => {
    // WHY: the session is replaced by the next test. An old button must not
    // show a student someone else's sitting.
    const { deps, calls } = await started();
    await endTest(deps, interaction, `chan`);
    await myResults(deps, interaction, `not-this-test`, `ann`);
    expect(calls.at(-1)).toEqual({
      kind: `reply`,
      content: `Those results belong to an earlier test.`
    });
  });
});

describe(`a passage card`, () => {
  const passage: PassageItem = {
    id: `n5-b3-0001`,
    type: `passage`,
    status: `reviewed`,
    text: `あ（1）い。か（2）き。さ（3）し。た（4）ち。`,
    en: `The passage in English.`,
    blanks: [1, 2, 3, 4].map((n) => ({
      answer: `A${String(n)}`,
      wrong: [`W${String(n)}a`, `W${String(n)}b`, `W${String(n)}c`],
      difficulty: 1 as const,
      points: [`p`],
      note: `Note ${String(n)}.`
    }))
  };

  it(`is posted once for all its blanks, and a row's reply names the row`, async () => {
    // WHY: found in the second live test — one short story split across four
    // cards read badly. One card, four rows; and with four rows a bare
    // "You chose 2" would not say which blank it answered.
    const { deps, calls } = await started({ items: [item(1), passage] });
    await handleTimeout(deps, `chan`);
    const before = calls.length;
    await handleResume(deps, `chan`);
    const posts = calls.slice(before).filter((call) => call.kind === `post`);
    expect(posts).toHaveLength(1);
    expect(bodyOf(posts[0])).toContain(`2–5 / 5`);

    const view = await deps.session.current();
    const third = view?.context.questions.at(2);
    await handleVote(deps, interaction, `chan`, {
      userId: `ann`,
      token: third?.token ?? ``,
      option: 0
    });
    // The reply, not the last call: the answer counter's edit follows it.
    const replies = calls.filter((call) => call.kind === `reply`);
    expect(replies.at(-1)).toEqual({
      kind: `reply`,
      content: expect.stringContaining(`［3］ You chose **1**`) as string
    });
  });
});

const explained = (n: number): ShortItem => ({
  id: `n5-d4-${String(n).padStart(4, `0`)}`,
  type: `short`,
  status: `reviewed`,
  text: `ぶん${String(n)}`,
  en: `Text ${String(n)}.`,
  questions: [
    {
      question: `しつもん${String(n)}`,
      answer: `A`,
      wrong: [
        { option: `B`, why: `WHY-B` },
        { option: `C`, why: `WHY-C` },
        { option: `D`, why: `WHY-D` }
      ],
      difficulty: 2,
      note: `n`
    }
  ]
});

/** A press from one player, carrying its own reply token. */
const press = (userId: string, token: string): Interaction =>
  ({
    applicationId: `app`,
    token,
    member: { user: { id: userId } }
  }) as unknown as Interaction;

const long = (n: number): ShortItem => {
  const base = explained(n);
  const [q] = base.questions;
  if (q === undefined || !(`wrong` in q)) throw new Error(`no question`);
  return {
    ...base,
    questions: [
      {
        ...q,
        wrong: q.wrong.map((option) =>
          typeof option === `string`
            ? option
            : { ...option, why: `${option.why} ${`x`.repeat(1100)}` }
        )
      }
    ]
  };
};

/** A reading test with its first card open, and a way to vote by option text. */
const opened = async () => {
  const run = setup({ items: [explained(1), explained(2)] });
  await startTest(run.deps, interaction, `chan`, `guild`, `dokkai`, `teacher`);
  await handleResume(run.deps, `chan`);
  const view = await run.deps.session.current();
  const open = view?.context.questions.at(view.context.index);
  if (open === undefined) throw new Error(`no open question`);
  const choose = async (userId: string, token: string, option: string) => {
    await handleVote(run.deps, press(userId, token), `chan`, {
      userId,
      token: open.token,
      option: open.options.indexOf(option)
    });
  };
  return { ...run, choose };
};

describe(`private follow-ups after a reading reveal`, () => {
  it(`tells each wrong voter, privately and after the reveal, why their final choice was wrong`, async () => {
    // WHY: the user's design (2026-11-22). The why is personal to the choice, so it goes only to the student who made it, on their latest press, once the public answer is out.
    const { deps, calls, choose } = await opened();
    await choose(`ann`, `ann-1`, `B`);
    await choose(`bob`, `bob-1`, `A`);
    await choose(`cat`, `cat-1`, `C`);
    await choose(`cat`, `cat-2`, `D`);
    await handleTimeout(deps, `chan`);

    const followUps = calls.filter((call) => call.kind === `followUp`);
    expect(
      followUps.map((call) =>
        call.kind === `followUp` ? [call.token, call.content] : []
      )
    ).toEqual([
      [`ann-1`, expect.stringContaining(`WHY-B`)],
      [`cat-2`, expect.stringContaining(`WHY-D`)]
    ]);
    expect(JSON.stringify(followUps)).not.toContain(`WHY-C`);

    const reveal = calls.findLastIndex(
      (call) => call.kind === `post` && call.body.includes(`✅`)
    );
    const first = calls.findIndex((call) => call.kind === `followUp`);
    expect(reveal).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(reveal);
  });

  it(`sends My results in more than one private message when the whys do not fit in one`, async () => {
    // WHY: Discord rejects a reply over 2,000 characters, and My results never drops a why. The rest must follow on the same press, privately and in order, or the student who missed the most sees nothing.
    const run = setup({ items: [long(1), long(2)] });
    await startTest(
      run.deps,
      interaction,
      `chan`,
      `guild`,
      `dokkai`,
      `teacher`
    );
    for (let card = 0; card < 2; card += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in order: each card must be answered and closed before the next one opens
      await handleResume(run.deps, `chan`);
      // oxlint-disable-next-line no-await-in-loop -- in order: each card must be answered and closed before the next one opens
      const view = await run.deps.session.current();
      const open = view?.context.questions.at(view.context.index);
      if (open === undefined) throw new Error(`no open question`);
      // oxlint-disable-next-line no-await-in-loop -- in order: each card must be answered and closed before the next one opens
      await handleVote(run.deps, press(`ann`, `vote-${String(card)}`), `chan`, {
        userId: `ann`,
        token: open.token,
        option: open.options.indexOf(`B`)
      });
      // oxlint-disable-next-line no-await-in-loop -- in order: each card must be answered and closed before the next one opens
      await handleTimeout(run.deps, `chan`);
    }
    const testId = (await run.deps.session.current())?.context.testId ?? ``;

    const before = run.calls.length;
    await myResults(run.deps, press(`ann`, `results`), testId, `ann`);
    const sent = run.calls.slice(before);
    expect(sent.map((call) => call.kind)).toEqual([`reply`, `followUp`]);
    const [reply, rest] = sent;
    expect(rest).toEqual({
      kind: `followUp`,
      token: `results`,
      content: expect.stringContaining(`WHY-B`) as string
    });
    expect(reply?.kind === `reply` ? reply.content : ``).toContain(`WHY-B`);
    for (const call of sent) {
      const content =
        call.kind === `reply` || call.kind === `followUp` ? call.content : ``;
      expect(content.length).toBeLessThanOrEqual(CONTENT_MAX);
    }
  });

  it(`sends at most FOLLOW_UP_MAX follow-ups from one reveal`, async () => {
    // WHY: each follow-up is a call to Discord, and the free plan allows 50 per invocation. Past the cap the reveal itself, or the next question, would fail; the students left out still have My results.
    const { deps, calls, choose } = await opened();
    for (let n = 0; n < FOLLOW_UP_MAX + 5; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in order: votes on one session land one at a time, as the Durable Object takes them
      await choose(`p${String(n)}`, `t${String(n)}`, `B`);
    }
    await handleTimeout(deps, `chan`);
    expect(calls.filter((call) => call.kind === `followUp`)).toHaveLength(
      FOLLOW_UP_MAX
    );
  });
});

/** A one-question test with its intro up, and how to press things on it. */
const lobby = async () => {
  const run = setup({ items: [item(1)] });
  await startTest(run.deps, interaction, `chan`, `guild`, `bunpou`, `teacher`);
  const testId = (await run.deps.session.current())?.context.testId ?? ``;
  const join = async (userId: string) =>
    handleJoin(run.deps, interaction, `chan`, { userId, testId });
  const choose = async (userId: string, option: number) =>
    handleVote(run.deps, interaction, `chan`, {
      userId,
      token: await tokenOfOpen(run.deps),
      option
    });
  const lock = async (userId: string) =>
    handleLock(run.deps, interaction, {
      userId,
      token: await tokenOfOpen(run.deps)
    });
  return { ...run, testId, join, choose, lock };
};

describe(`playing with a join step`, () => {
  it(`lists the players on the intro as they join, and for good once question one opens`, async () => {
    // WHY: the class sees who is in before it starts, as on a Jackbox lobby. Once question one opens the list is final, so the intro must lose its buttons: a Join pressed later would look as if it had worked.
    const { deps, calls, join } = await lobby();
    await join(`ann`);
    const joined = calls.findLast((call) => call.kind === `edit`);
    expect(joined).toMatchObject({ kind: `edit`, id: `m1` });
    expect(bodyOf(joined)).toContain(`<@ann>`);
    expect(bodyOf(joined)).toContain(`exam:join:`);

    await handleResume(deps, `chan`);
    const final = calls.findLast((call) => call.kind === `edit`);
    expect(final).toMatchObject({ kind: `edit`, id: `m1` });
    expect(bodyOf(final)).toContain(`<@ann>`);
    expect(bodyOf(final)).toContain(`started at`);
    expect(bodyOf(final)).not.toContain(`exam:join:`);
    expect(bodyOf(final)).not.toContain(`exam:start:`);
  });

  it(`starts early for the person who ran the command, and tells anyone else why not`, async () => {
    // WHY: Start ends the join window for everyone. A student who presses it must be told it is not theirs to press, and the test must keep waiting for classmates.
    const { deps, calls, testId } = await lobby();
    await handleStart(deps, interaction, { userId: `ann`, testId });
    expect(calls.at(-1)).toEqual({
      kind: `reply`,
      content: expect.stringContaining(`Only the person who started`) as string
    });
    const waiting = (await deps.session.current())?.context.deadline;
    expect(waiting).toBe(deps.now() + INTRO_PAUSE_MS);

    await handleStart(deps, interaction, { userId: `teacher`, testId });
    expect(calls.at(-1)).toEqual({ kind: `reply`, content: `Starting now.` });
    expect((await deps.session.current())?.context.deadline).toBe(deps.now());
  });

  it(`offers Lock in to a player who answered, never to a drop-in`, async () => {
    // WHY: without the button a player cannot close the card early; with it, a drop-in would be offered something that does nothing, because no card waits for them.
    const { deps, calls, join, choose } = await lobby();
    await join(`ann`);
    await handleResume(deps, `chan`);
    // The last reply, not the last call: the answer counter's edit follows it.
    const lastReply = () => calls.findLast((call) => call.kind === `reply`);
    await choose(`ann`, 1);
    const player = lastReply();
    expect(player?.kind === `reply` ? player.buttons : ``).toContain(`exam:l:`);
    await choose(`cid`, 1);
    expect(lastReply()).toEqual({
      kind: `reply`,
      content: expect.stringContaining(`You chose **2**`) as string
    });
  });

  it(`closes the card once every player has locked in, and still scores a drop-in`, async () => {
    // WHY: this is the faster test the class asked for. The last lock-in brings the card's time to now, and the alarm then closes it by the usual path. A drop-in's answer must still count, or joining late would cost a student their score.
    const { deps, calls, tick, join, choose, lock } = await lobby();
    await join(`ann`);
    await join(`bob`);
    await handleResume(deps, `chan`);
    const timer = (await deps.session.current())?.context.deadline;
    const right = await correctOfOpen(deps);
    await choose(`ann`, right);
    await choose(`bob`, right);
    await choose(`cid`, right);

    tick(5000);
    await lock(`ann`);
    expect(calls.at(-1)).toEqual({
      kind: `update`,
      content: `Locked in **${String(right + 1)}**.`,
      buttons: `[]`
    });
    expect((await deps.session.current())?.context.deadline).toBe(timer);

    tick(1000);
    await lock(`bob`);
    expect(calls.at(-1)).toMatchObject({
      kind: `update`,
      content: expect.stringContaining(`closes now`) as string
    });
    expect((await deps.session.current())?.context.deadline).toBe(deps.now());

    // What the alarm does when it fires.
    await handleTimeout(deps, `chan`);
    const results = calls.findLast((call) => call.kind === `post`);
    for (const userId of [`ann`, `bob`, `cid`]) {
      expect(bodyOf(results)).toContain(`<@${userId}>`);
    }
  });
});
