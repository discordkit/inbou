import type { Interaction } from "@discordkit/client/interactions/types/Interaction";
import { diagnostics } from "../diagnostics.js";
import type { DiscordEffects, FollowUpEffects, V2Effects } from "../discord.js";
import type { TestId } from "./blueprint.js";
import { drawTest, type Conflicts, type Random } from "./draw.js";
import type { Item, ReviewLink } from "./items.js";
import {
  answersOf,
  cardAt,
  resultsOf,
  type Closed,
  type ExamInput,
  type ExamView,
  type JoinOutcome,
  type LockResult,
  type Reply,
  type StartOutcome,
  type VoteResult
} from "./machine.js";
import {
  closedQuestionMessage,
  followUpText,
  introMessage,
  lockRow,
  myResultsPages,
  questionMessage,
  resultsMessage,
  revealMessage,
  type QuestionView
} from "./render.js";

/**
 * Running a mock test, without knowing it is Discord on the other end.
 *
 * Every dependency is an interface, so a whole test runs against stubs in
 * plain Node. The platform lives at the edge; the decisions live here.
 */

/** What the flow needs from a session, which the Durable Object stub satisfies. */
export interface ExamPort {
  begin: (input: ExamInput) => Promise<ExamView>;
  current: () => Promise<ExamView | null>;
  vote: (
    userId: string,
    token: string,
    option: number,
    reply?: Reply
  ) => Promise<VoteResult>;
  join: (userId: string, testId: string) => Promise<JoinOutcome>;
  start: (userId: string, testId: string) => Promise<StartOutcome>;
  lock: (userId: string, token: string) => Promise<LockResult>;
  close: () => Promise<Closed | null>;
  resume: () => Promise<ExamView | null>;
  next: () => Promise<ExamView | null>;
  pause: (ms: number) => Promise<void>;
  posted: (messageId: string) => Promise<void>;
  end: () => Promise<ExamView | null>;
}

export interface ExamDeps {
  /** Private replies to the person who pressed or typed, and updates to a private reply they pressed on. */
  discord: Pick<DiscordEffects, `reply` | `update`>;
  /** Questions, reveals and results, which are Components V2. */
  cards: V2Effects;
  /** Private follow-ups, sent after a reveal to the players who pressed on its card. */
  followUps: FollowUpEffects;
  session: ExamPort;
  /** Reviewed items only. Drafts never reach a channel. */
  items: readonly Item[];
  /** Which of those items give each other's answer away, as `exam:build` worked it out. */
  conflicts: Conflicts;
  /** Where to read about each grammar point, by point id. */
  review: Readonly<Record<string, ReviewLink>>;
  /** Each hosted 問題6 picture's URL, by item id. Empty when no host is set. */
  pictures: Readonly<Record<string, string>>;
  /** Injected so tests can pin the draw. */
  random: Random;
  /** Injected so tests can pin times. */
  now: () => number;
  /**
   * Is the conjugation quiz running in this channel?
   *
   * Typed answers and button votes in one channel at once would confuse
   * everyone, so a test will not start over a quiz.
   */
  quizRunning: () => Promise<boolean>;
}

/**
 * How long the intro waits for players before question one.
 *
 * A cap, not a wait everyone must sit through: the starter presses Start now once the class is in.
 */
export const INTRO_PAUSE_MS = 60_000;

/**
 * How long the channel gets to read a reveal before the next question.
 * Longer than tome's trivia, because each reveal teaches something.
 */
export const REVEAL_PAUSE_MS = 10_000;

/**
 * Should the question be edited to show this many answers?
 *
 * Discord allows roughly five edits per five seconds per channel, so an edit
 * per press would be rate-limited on a busy question. Doubling thresholds keep
 * the counter lively for the first few votes and quiet afterwards: eight
 * players cost four edits.
 */
export const showsVoteCount = (voters: number): boolean => {
  if (voters <= 0) return false;
  // A power of two, as a loop: the shared lint config bans bitwise operators.
  for (let step = 1; step <= voters; step *= 2) {
    if (step === voters) return true;
  }
  return false;
};

/**
 * How the open card is rendered.
 *
 * Built from the session every time, so the settle-on-close edit reproduces
 * exactly what was posted.
 */
const viewOf = (view: ExamView): QuestionView | null => {
  const questions = cardAt(view.context.questions, view.context.index);
  if (questions.length === 0) return null;
  return {
    questions,
    total: view.context.questions.length,
    endsAt: Math.floor((view.context.deadline ?? 0) / 1000)
  };
};

/** The intro as the session stands: who has joined, and when question one opens or opened. */
const introOf = (
  view: ExamView,
  started: { at: number } | null
): ReturnType<typeof introMessage> => {
  const { test, testId, questions, deadline, players = [] } = view.context;
  return introMessage({
    test,
    testId,
    questions: questions.length,
    startsAt: Math.floor((started?.at ?? deadline ?? 0) / 1000),
    players,
    started: started !== null
  });
};

/**
 * Start a test in a channel.
 *
 * The first question is NOT posted here. The session holds it on the intro,
 * and the alarm calls back through {@link handleResume} to post it.
 */
export const startTest = async (
  deps: ExamDeps,
  interaction: Interaction,
  channelId: string,
  guildId: string | null,
  test: TestId,
  /** Who ran the command: the only one who may press Start now. */
  starter: string | null
): Promise<void> => {
  const refuse = async (content: string): Promise<void> => {
    await deps.discord.reply(interaction, { content, ephemeral: true });
  };

  if (await deps.quizRunning()) {
    await refuse(
      `A conjugation quiz is running here. Finish it, or end it with \`/quiz end\`, first.`
    );
    return;
  }
  const existing = await deps.session.current();
  if (existing !== null && existing.state !== `finished`) {
    await refuse(`A mock test is already running here.`);
    return;
  }

  const questions = drawTest(
    test,
    deps.items,
    deps.conflicts,
    deps.review,
    deps.random,
    deps.pictures
  );
  if (questions.length === 0) {
    await refuse(`No questions are ready for this test yet.`);
    return;
  }

  // The intro goes out BEFORE the session begins, and before the reply. If the
  // bot cannot post here, every question would fail the same way: a test
  // would run invisibly, with no card and so no End button. Posting first
  // turns that into one private message saying what to fix. One REST call
  // fits easily inside the three seconds an interaction allows.
  const now = deps.now();
  const testId = now.toString(36);
  const introUntil = now + INTRO_PAUSE_MS;
  const intro = await deps.cards.post(
    channelId,
    introMessage({
      test,
      testId,
      questions: questions.length,
      startsAt: Math.floor(introUntil / 1000),
      players: []
    })
  );
  if (intro === null) {
    await refuse(
      `I could not post in this channel, so the test did not start. Check that I have **View Channel** and **Send Messages** here.`
    );
    return;
  }

  await deps.session.begin({
    testId,
    channelId,
    guildId,
    test,
    questions,
    introUntil,
    introId: intro,
    starter
  });
  await deps.discord.reply(interaction, {
    content: `Starting the test…`,
    ephemeral: true
  });
};

/** Post the open question, and note its message so the timeout can settle it. */
const postQuestion = async (
  deps: ExamDeps,
  channelId: string,
  view: ExamView
): Promise<void> => {
  const question = viewOf(view);
  if (question === null) return;
  const messageId = await deps.cards.post(channelId, questionMessage(question));
  // Null means the post failed. The test still runs; there is just nothing to
  // settle when this question closes.
  if (messageId !== null) await deps.session.posted(messageId);
};

/**
 * A wait has ended: open the question that was waiting.
 *
 * The intro holds question ONE before anyone has seen it, so it is opened,
 * not advanced past. `posted` says which wait this was; inferring it from "no
 * votes yet" would re-ask any question nobody answered, forever.
 */
export const handleResume = async (
  deps: ExamDeps,
  channelId: string
): Promise<void> => {
  const view = await deps.session.current();
  if (view === null || view.state !== `paused`) return;

  const opening = !view.context.posted;
  const opened = opening
    ? await deps.session.resume()
    : await deps.session.next();
  if (opened?.state !== `asking`) return;
  await postQuestion(deps, channelId, opened);

  // The test has started, so the intro's countdown has served its purpose.
  // Left alone, Discord keeps ticking it: "starts 12 minutes ago". After the
  // question, so question one is never kept waiting on a cosmetic edit. It
  // names the final players, and its buttons go: nobody can join from now on.
  const { introId } = opened.context;
  if (opening && introId !== null) {
    await deps.cards.edit(
      channelId,
      introId,
      introOf(opened, { at: deps.now() })
    );
  }
};

/** Join the test waiting in this channel. Every reply is private; the intro shows who is in. */
export const handleJoin = async (
  deps: ExamDeps,
  interaction: Interaction,
  channelId: string,
  join: { userId: string; testId: string }
): Promise<JoinOutcome> => {
  const outcome = await deps.session.join(join.userId, join.testId);
  const content =
    outcome === `joined`
      ? `You're in. When you are sure of an answer, press **Lock in**. Once every player has, the question closes early.`
      : outcome === `already`
        ? `You have already joined.`
        : outcome === `late`
          ? `The test has already started. You can still answer every question, and your answers score.`
          : `That test is over.`;
  await deps.discord.reply(interaction, { content, ephemeral: true });

  // The whole list, from the session, every time: an edit that lands late or not at all is put right by the next one, and by the edit when question one opens.
  if (outcome === `joined`) {
    const view = await deps.session.current();
    const introId = view?.context.introId ?? null;
    if (view?.state === `paused` && !view.context.posted && introId !== null) {
      await deps.cards.edit(channelId, introId, introOf(view, null));
    }
  }
  return outcome;
};

/** Start the test now, for the person who ran the command. The alarm then opens question one. */
export const handleStart = async (
  deps: ExamDeps,
  interaction: Interaction,
  start: { userId: string; testId: string }
): Promise<StartOutcome> => {
  const outcome = await deps.session.start(start.userId, start.testId);
  const content =
    outcome === `started`
      ? `Starting now.`
      : outcome === `not-starter`
        ? `Only the person who started the test can start it early. Otherwise it starts when the countdown ends.`
        : outcome === `late`
          ? `The test has already started.`
          : `That test is over.`;
  await deps.discord.reply(interaction, { content, ephemeral: true });
  return outcome;
};

/** "**2**", or "［14］ **2** · ［15］ **4**" for a card of several questions. */
const choicesText = (choices: LockResult[`choices`] = []): string =>
  choices.length === 1
    ? `**${String((choices[0]?.option ?? 0) + 1)}**`
    : choices
        .map(
          ({ number, option }) =>
            `［${String(number)}］ **${String(option + 1)}**`
        )
        .join(` · `);

/**
 * Lock in a player's answers on the open card.
 *
 * Answered in place: the private reply that carried the button becomes "Locked in", so no live-looking button is left behind. The last player to lock in is told the card closes now; the alarm does the closing.
 */
export const handleLock = async (
  deps: ExamDeps,
  interaction: Interaction,
  lock: { userId: string; token: string }
): Promise<LockResult> => {
  const result = await deps.session.lock(lock.userId, lock.token);
  const content =
    result.outcome === `locked`
      ? `Locked in ${choicesText(result.choices)}.${
          result.everyone === true
            ? ` Everyone has locked in, so the question closes now.`
            : ``
        }`
      : result.outcome === `already`
        ? `You already locked in ${choicesText(result.choices)}.`
        : result.outcome === `incomplete`
          ? `Answer every question on this card first, then lock in.`
          : result.outcome === `not-player`
            ? `Only players who joined at the start lock in. Your answer still counts.`
            : `That question has already closed.`;
  await deps.discord.update(interaction, {
    content,
    // Kept only while locking in is still to do.
    components: result.outcome === `incomplete` ? [lockRow(lock.token)] : []
  });
  return result;
};

/**
 * The most private follow-ups one reveal sends.
 *
 * Each is a call to Discord, and the free plan allows 50 per invocation. The rest of a reveal makes at most five (close, settle, reveal, then pause or results), so 40 leaves room. A student past the cap still finds their why in My results.
 */
export const FOLLOW_UP_MAX = 40;

/**
 * Tell each player who chose wrong, privately, why their choice was wrong.
 *
 * After the public reveal, so the private note follows the answer it explains. A player's latest press supplies the token, and their final vote is what is explained. Nobody is told anything about a card they did not answer.
 */
const sendFollowUps = async (
  deps: ExamDeps,
  { view, results }: Closed
): Promise<void> => {
  const { index, ballots, replies = {} } = view.context;
  const players = new Set(
    results.flatMap((_, offset) =>
      Object.keys(ballots.at(index + offset) ?? {})
    )
  );
  let sent = 0;
  let skipped = 0;
  for (const userId of players) {
    const reply = replies[userId];
    if (reply === undefined) continue;
    const content = followUpText(
      results.flatMap(({ question }, offset) => {
        const chose = ballots.at(index + offset)?.[userId];
        return chose === undefined ? [] : [{ question, chose }];
      })
    );
    if (content === null) continue;
    if (sent >= FOLLOW_UP_MAX) {
      skipped += 1;
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- one at a time: Discord rate limits follow-ups, and the count caps calls per invocation
    await deps.followUps.send(reply, content);
    sent += 1;
  }
  // oxlint-disable-next-line new-cap -- nostics diagnostic codes are SCREAMING_CASE by design: stable, searchable codes that the docs anchors are built from
  if (skipped > 0) diagnostics.FOLLOW_UPS_CAPPED({ sent, skipped });
};

/** Every path that ends a test comes through here, so none misses its results. */
const postResults = async (
  deps: ExamDeps,
  channelId: string,
  view: ExamView
): Promise<void> => {
  const { test, testId } = view.context;
  await deps.cards.post(
    channelId,
    resultsMessage(test, testId, resultsOf(view.context))
  );
};

/** The question timer ended: settle it, reveal it, and move on. */
export const handleTimeout = async (
  deps: ExamDeps,
  channelId: string
): Promise<void> => {
  const closed = await deps.session.close();
  if (closed === null) return;
  const { view, results } = closed;

  // Settle the card BEFORE the reveal, so a live-looking question never sits
  // above its own answer.
  const { messageId } = view.context;
  if (messageId !== null) {
    await deps.cards.edit(
      channelId,
      messageId,
      closedQuestionMessage({
        questions: results.map(({ question }) => question),
        total: view.context.questions.length,
        endsAt: 0
      })
    );
  }
  await deps.cards.post(channelId, revealMessage(results));
  await sendFollowUps(deps, closed);

  // The last question reaches `finished` straight from `asking`.
  if (view.state === `finished`) {
    await postResults(deps, channelId, view);
    return;
  }
  await deps.session.pause(REVEAL_PAUSE_MS);
};

/** Record a button press. Every reply is private. */
export const handleVote = async (
  deps: ExamDeps,
  interaction: Interaction,
  channelId: string,
  vote: { userId: string; token: string; option: number }
): Promise<VoteResult> => {
  // The press's own token, so the reveal can answer it privately. Absent from
  // a malformed interaction, which then simply gets no follow-up.
  const { applicationId, token } = interaction as Partial<Interaction>;
  const reply =
    typeof applicationId === `string` && typeof token === `string`
      ? { application: applicationId, token }
      : undefined;
  const result = await deps.session.vote(
    vote.userId,
    vote.token,
    vote.option,
    reply
  );
  const chosen = String(vote.option + 1);
  // On a passage card, say which row: four rows, one acknowledgement each.
  const row =
    result.number === undefined ? `` : `［${String(result.number)}］ `;
  const lockable = result.lockable === true;
  const content =
    result.outcome === `recorded`
      ? `${row}You chose **${chosen}**. ${
          lockable
            ? `Lock it in when you are sure.`
            : `You can change it until the question closes.`
        }`
      : result.outcome === `changed`
        ? `${row}Changed to **${chosen}**.`
        : result.outcome === `locked`
          ? `${row}You locked in **${String((result.option ?? vote.option) + 1)}**, so it stays.`
          : result.outcome === `stale`
            ? `That question has already closed.`
            : `No question is open here right now.`;
  await deps.discord.reply(interaction, {
    content,
    ephemeral: true,
    // Only a player with the whole card answered: a drop-in's answer never holds a card open, so they have nothing to lock.
    ...(lockable ? { components: [lockRow(vote.token)] } : {})
  });

  // Show that people are answering, never WHAT they answered.
  if (
    result.outcome === `recorded` &&
    result.voters !== undefined &&
    showsVoteCount(result.voters)
  ) {
    const view = await deps.session.current();
    const question = view === null ? null : viewOf(view);
    const messageId = view?.context.messageId ?? null;
    if (view?.state === `asking` && question !== null && messageId !== null) {
      await deps.cards.edit(
        channelId,
        messageId,
        questionMessage({ ...question, voters: result.voters })
      );
    }
  }
  return result;
};

/** Stop early, on request. Counts only the questions that closed. */
export const endTest = async (
  deps: ExamDeps,
  interaction: Interaction,
  channelId: string
): Promise<void> => {
  const before = await deps.session.current();
  if (before === null || before.state === `finished`) {
    await deps.discord.reply(interaction, {
      content: `No mock test is running here.`,
      ephemeral: true
    });
    return;
  }

  const after = await deps.session.end();
  await deps.discord.reply(interaction, {
    content: `Test ended.`,
    ephemeral: true
  });

  // An open question would otherwise keep its live buttons and countdown.
  const open = viewOf(before);
  if (
    before.state === `asking` &&
    open !== null &&
    before.context.messageId !== null
  ) {
    await deps.cards.edit(
      channelId,
      before.context.messageId,
      closedQuestionMessage(open)
    );
  }
  if (after !== null) await postResults(deps, channelId, after);
};

/** One player's answers, privately, from the results card. */
export const myResults = async (
  deps: ExamDeps,
  interaction: Interaction,
  testId: string,
  userId: string
): Promise<void> => {
  const view = await deps.session.current();
  if (view?.context.testId !== testId) {
    await deps.discord.reply(interaction, {
      content: `Those results belong to an earlier test.`,
      ephemeral: true
    });
    return;
  }
  const result = resultsOf(view.context).find(
    (entry) => entry.userId === userId
  );
  const [first = ``, ...rest] = myResultsPages(
    view.context.questions,
    answersOf(view.context, userId),
    result
  );
  await deps.discord.reply(interaction, { content: first, ephemeral: true });

  // The rest follow privately on the same press, in order: whys that did not fit in one message.
  const { applicationId, token } = interaction as Partial<Interaction>;
  if (typeof applicationId !== `string` || typeof token !== `string`) return;
  for (const page of rest) {
    // oxlint-disable-next-line no-await-in-loop -- in order: each page continues the one before
    await deps.followUps.send({ application: applicationId, token }, page);
  }
};
