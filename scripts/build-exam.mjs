/**
 * Build the mock-test corpus.
 *
 * Reads the hand-written items under `data/jlpt/n5/`, checks every one of them,
 * and writes the reviewed ones to `src/handlers/exam/corpus.json`. Like the
 * word corpus, it is built on purpose, never automatically, and the output is
 * committed.
 *
 * Three rules worth knowing before changing anything:
 *
 *  - **Every item is checked, drafts included.** A draft with a broken blank is
 *    a problem now, not when someone reviews it. One problem fails the build.
 *  - **Only reviewed items ship.** Code cannot tell whether a wrong option is
 *    really wrong in its sentence; a person has to. `--drafts` includes drafts
 *    for a local preview, and must never be committed — `exam.spec.ts` fails if
 *    it is.
 *  - **The checks are the app's own.** `items.ts` imports only valibot so this
 *    script can load it, and `blueprint.ts` only a type, so the coverage report
 *    reads the same blueprint the draw does.
 *  - **Each 問題6 picture is named here, and drawn by `exam:draw`.** The name
 *    is a hash of what the picture draws (see `lib/pictures.mjs`), so the
 *    handlers can link a picture's URL before it is drawn, and a changed
 *    picture gets a new URL.
 *  - **The give-away conflicts are worked out here**, by the draw's own rule
 *    (`conflictsOf`), because comparing every pair of vocabulary cards in the
 *    Worker cost most of a draw's CPU. The draw only looks them up.
 *
 * Usage: `vp run exam:build`, or `vp run exam:build -- --drafts` to preview.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as v from "valibot";
import { parse } from "yaml";
// Before the templates load: it lets their "./kit.js" imports reach the .ts files.
import "./lib/ts-hooks.mjs";
import { BLUEPRINTS, READING_MIX } from "../src/handlers/exam/blueprint.ts";
import {
  corpusProblems,
  grammarPointsSchema,
  isVocab,
  itemHints,
  itemProblems,
  itemsSchema,
  PAPER_KANJI,
  pointsOf,
  reviewLinksOf,
  vocabListSchema,
  wordHints,
  wordProblems
} from "../src/handlers/exam/items.ts";
import { pictureName, versionsOf } from "./lib/pictures.mjs";

// Dynamic, so the hook above is in place: the templates import "./kit.js".
const { materialHtml, materialWidth } = await import(
  `../src/handlers/exam/material/index.ts`
);
const { bare } = await import(`../src/handlers/exam/items.ts`);
// The draw's own give-away rule, so the build and the draw cannot disagree.
const { conflictsOf } = await import(`../src/handlers/exam/draw.ts`);

const ROOT = `data/jlpt/n5`;
const OUT = `src/handlers/exam/corpus.json`;
const DRAFTS = process.argv.includes(`--drafts`);

const read = (path) => parse(readFileSync(path, `utf8`));

/** Parse with a schema, or stop with every issue and where it is. */
const parseOrExit = (schema, data, file) => {
  const result = v.safeParse(schema, data);
  if (result.success) return result.output;
  for (const issue of result.issues) {
    const path = (issue.path ?? []).map((step) => step.key).join(`.`);
    console.error(`${file} ${path}: ${issue.message}`);
  }
  process.exit(1);
};

const points = parseOrExit(
  grammarPointsSchema,
  read(`${ROOT}/grammar-points.yaml`),
  `grammar-points.yaml`
);
const pointIds = new Set(points.map((point) => point.id));
if (pointIds.size !== points.length) {
  console.error(`grammar-points.yaml: a grammar point id is used twice`);
  process.exit(1);
}

/** Grammar, reading and vocabulary: one folder of YAML each. */
const DECKS = [`bunpou`, `dokkai`, `goi`];

const items = DECKS.flatMap((deck) =>
  readdirSync(`${ROOT}/${deck}`)
    .filter((file) => file.endsWith(`.yaml`))
    .toSorted()
    .flatMap((file) =>
      parseOrExit(
        itemsSchema,
        read(`${ROOT}/${deck}/${file}`),
        `${deck}/${file}`
      )
    )
);

// The N5 and N4 words, which the vocabulary items are checked against. Built by `exam:vocab`.
const vocab = parseOrExit(
  vocabListSchema,
  JSON.parse(readFileSync(`data/jlpt/vocab.json`, `utf8`)),
  `vocab.json`
);

const problems = [
  ...corpusProblems(items),
  ...items.flatMap((item) => itemProblems(item, pointIds)),
  ...wordProblems(items, vocab)
];
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(`\n${String(problems.length)} problems. Nothing was written.`);
  process.exit(1);
}

// Hints never fail the build: they need a reviewer's judgement.
const hints = [...items.flatMap(itemHints), ...wordHints(items, vocab)];
for (const hint of hints) console.log(`hint: ${hint}`);

const shipped = items.filter((item) => DRAFTS || item.status === `reviewed`);
const review = reviewLinksOf(points, shipped);
const versions = versionsOf(process.cwd());
const pictures = Object.fromEntries(
  shipped
    .filter((item) => item.type === `info`)
    .map((item) => [
      item.id,
      pictureName(
        item.id,
        materialHtml(item.material, bare),
        materialWidth(item.material),
        versions
      )
    ])
);
const conflicts = conflictsOf(shipped);
writeFileSync(
  OUT,
  `${JSON.stringify({ level: `N5`, drafts: DRAFTS, items: shipped, conflicts, review, pictures }, null, 2)}\n`
);

console.log(
  `Wrote ${String(shipped.length)} of ${String(items.length)} items to ${OUT}${
    DRAFTS ? ` — DRAFTS INCLUDED, do not commit` : ``
  }.`
);

// Give-away pairs: each one narrows which cards can share a test, so a batch's cost shows here.
const pairs =
  Object.values(conflicts).reduce((sum, ids) => sum + ids.length, 0) / 2;
console.log(
  `Give-away conflicts: ${String(pairs)} pairs over ${String(Object.keys(conflicts).length)} of ${String(shipped.filter(isVocab).length)} vocabulary items.`
);

// Review links: which points in use have no Tofugu page, so the gaps stay visible.
const linkless = [...new Set(shipped.flatMap(pointsOf))].filter(
  (point) => !(point in review)
);
console.log(
  `Review links: ${String(Object.keys(review).length)} points in use have one${
    linkless.length === 0 ? `.` : `; none for ${linkless.join(`, `)}.`
  }`
);

// Coverage: how many cards each deck holds, beside what one test draws. A
// deck is playable when it holds at least twice that, so two tests in a row
// differ. A form's cards are its slots, a compose item's its windows, a
// passage deck's its whole passages, and a vocabulary item is one card.
const unitsOf = (type) =>
  shipped
    .filter((item) => item.type === type)
    .flatMap((item) =>
      item.type === `form`
        ? item.slots
        : item.type === `compose`
          ? item.windows
          : [item]
    );
const report = (label, have, draw) =>
  console.log(
    `${label}: ${String(have)} cards, a test draws ${String(draw)} (${have >= draw * 2 ? `ok` : `short`})`
  );

// Reading: items and questions per type, drafts included, so a batch's progress shows before anyone reviews it. A test asks one question of a 問題4 or 問題6 item, and two of a 問題5 item.
const READING = { short: `問題4`, mid: `問題5`, info: `問題6` };
for (const [type, label] of Object.entries(READING)) {
  const of = items.filter((item) => item.type === type);
  const questions = of.flatMap((item) => item.questions);
  const reviewed = of.filter((item) => item.status === `reviewed`).length;
  const levels = [1, 2, 3]
    .map(
      (level) =>
        `d${String(level)} ${String(questions.filter((question) => question.difficulty === level).length)}`
    )
    .join(`, `);
  console.log(
    `dokkai ${label}: ${String(of.length)} items (${String(reviewed)} reviewed), ${String(questions.length)} questions (${levels})`
  );

  // Fixed-order answers drift to the middle: in one draft, 23 of 28 were option 2 or 3. A student who learns that guesses better than chance.
  const spread = [1, 2, 3, 4].map(
    (position) =>
      questions.filter(
        (question) => `options` in question && question.answer === position
      ).length
  );
  const ordered = spread.reduce((sum, count) => sum + count, 0);
  if (ordered >= 8 && Math.min(...spread) < ordered / 4 / 2) {
    console.log(
      `hint: dokkai ${label} fixed-order answers sit at ${spread.map((count, i) => `${String(i + 1)}: ${String(count)}`).join(`, `)}; choose distractors so the answer lands on every position`
    );
  }
}

// Vocabulary: items per type, drafts included, as for reading. A vocabulary item is one question.
const VOCAB = {
  kanji: `問題1 漢字読み`,
  spelling: `問題2 表記`,
  context: `問題3 文脈規定`,
  paraphrase: `問題4 言い換え類義`
};
for (const [type, label] of Object.entries(VOCAB)) {
  const of = items.filter((item) => item.type === type);
  const reviewed = of.filter((item) => item.status === `reviewed`).length;
  const levels = [1, 2, 3]
    .map(
      (level) =>
        `d${String(level)} ${String(of.filter((item) => item.difficulty === level).length)}`
    )
    .join(`, `);
  console.log(
    `goi ${label}: ${String(of.length)} items (${String(reviewed)} reviewed; ${levels})`
  );
}

// How much of N5 the 漢字読み and 表記 decks reach, drafts included, to steer the next batch toward words not yet asked.
const asked = new Set(
  items
    .filter((item) => item.type === `kanji` || item.type === `spelling`)
    .map((item) => item.word)
);
// Only spellings the paper could print: kanji from N5 and N4 (彼処 for あそこ is JMdict's, not the paper's).
const printable = (form) =>
  [...form].every(
    (char) => !/\p{Script=Han}/u.test(char) || PAPER_KANJI.has(char)
  ) && /\p{Script=Han}/u.test(form);
const n5Kanji = vocab.words.filter(
  (word) => word.level === 5 && word.kanji.some(printable)
);
console.log(
  `goi asks ${String(n5Kanji.filter((word) => word.kanji.some((form) => asked.has(form))).length)} of ${String(n5Kanji.length)} N5 words the paper could write in kanji`
);

for (const [test, plans] of Object.entries(BLUEPRINTS)) {
  for (const plan of plans) {
    if (`questions` in plan) {
      // Reading shares one mix across its decks, shuffled each test, so a deck may be dealt a level up to as often as the mix holds it.
      const questions = shipped
        .filter((item) => item.type === plan.type)
        .flatMap((item) => item.questions);
      for (const level of [1, 2, 3]) {
        report(
          `${test} 問題${String(plan.mondai)} difficulty ${String(level)}`,
          questions.filter((question) => question.difficulty === level).length,
          Math.min(plan.questions, READING_MIX[level])
        );
      }
    } else if (plan.type === `passage`) {
      const passages = shipped.filter(
        (item) => item.type === `passage` && item.blanks.length >= plan.blanks
      ).length;
      report(`${test} 問題3 passages`, passages, 1);
    } else {
      const units = unitsOf(plan.type);
      for (const level of [1, 2, 3]) {
        report(
          `${test} 問題${String(plan.mondai)} difficulty ${String(level)}`,
          units.filter((unit) => unit.difficulty === level).length,
          plan.mix[level]
        );
      }
    }
  }
}
