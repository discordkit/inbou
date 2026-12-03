import { InteractionType } from "@discordkit/client";
import type { Interaction } from "@discordkit/client/interactions/types/Interaction";
import { diagnostics } from "../diagnostics.js";
import { readCustomId, readInvoker, readOptions } from "../quiz/options.js";
import {
  endTest,
  handleJoin,
  handleLock,
  handleStart,
  handleVote,
  myResults,
  startTest,
  type ExamDeps
} from "./flow.js";
import type { TestId } from "./blueprint.js";
import {
  BUTTON,
  parseJoin,
  parseLock,
  parseResults,
  parseStart,
  parseVote
} from "./render.js";

/** Each test's slash command. `start` and `end` work the same for every test. */
export const TESTS: Readonly<Partial<Record<string, TestId>>> = {
  bunpou: `bunpou`,
  dokkai: `dokkai`,
  goi: `goi`
};

/**
 * Route the interactions that belong to mock tests.
 *
 * Separate from the quiz's router so the two engines stay apart. Returns
 * whether it handled the interaction; anything it does not recognise goes on
 * to the quiz's router.
 */
export const handleExamInteraction = async (
  deps: ExamDeps,
  interaction: Interaction
): Promise<boolean> => {
  const channelId = interaction.channelId ?? null;

  if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
    const customId = readCustomId(interaction.data);
    if (customId?.startsWith(`exam:`) !== true) return false;
    const userId = readInvoker(interaction);
    if (channelId === null || userId === null) return true;

    if (customId === BUTTON.end) {
      await endTest(deps, interaction, channelId);
      return true;
    }
    const vote = parseVote(customId);
    if (vote !== null) {
      await handleVote(deps, interaction, channelId, {
        userId,
        token: vote.token,
        option: vote.index
      });
      return true;
    }
    const lock = parseLock(customId);
    if (lock !== null) {
      await handleLock(deps, interaction, { userId, token: lock });
      return true;
    }
    const joining = parseJoin(customId);
    if (joining !== null) {
      await handleJoin(deps, interaction, channelId, {
        userId,
        testId: joining
      });
      return true;
    }
    const starting = parseStart(customId);
    if (starting !== null) {
      await handleStart(deps, interaction, { userId, testId: starting });
      return true;
    }
    const testId = parseResults(customId);
    if (testId !== null) {
      await myResults(deps, interaction, testId, userId);
      return true;
    }
    // oxlint-disable-next-line new-cap -- nostics diagnostic codes are SCREAMING_CASE by design: stable, searchable codes that the docs anchors are built from
    diagnostics.UNKNOWN_INTERACTION({ name: customId });
    return true;
  }

  if (interaction.type !== InteractionType.APPLICATION_COMMAND) return false;
  const name = interaction.data?.name;
  const test = name === undefined ? undefined : TESTS[name];

  if (test !== undefined) {
    if (channelId === null) {
      await deps.discord.reply(interaction, {
        content: `That command only works in a channel.`,
        ephemeral: true
      });
      return true;
    }
    const { subcommand } = readOptions(interaction.data?.options);
    if (subcommand === `start`) {
      await startTest(
        deps,
        interaction,
        channelId,
        interaction.guildId ?? null,
        test,
        // Null only on a malformed interaction: then nobody can start early, and the intro runs to its end.
        readInvoker(interaction)
      );
      return true;
    }
    // The End test button's twin. Needed when the card holding the button
    // never reached the channel, or has scrolled out of reach.
    if (subcommand === `end`) {
      await endTest(deps, interaction, channelId);
      return true;
    }
    // oxlint-disable-next-line new-cap -- nostics diagnostic codes are SCREAMING_CASE by design: stable, searchable codes that the docs anchors are built from
    diagnostics.UNKNOWN_INTERACTION({ name: `${name} ${subcommand ?? ``}` });
    await deps.discord.reply(interaction, {
      content: `I do not have a handler for that yet.`,
      ephemeral: true
    });
    return true;
  }

  return false;
};
