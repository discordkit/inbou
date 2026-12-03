# Changelog









## 1.5.0
<sub>2026-12-03</sub>

- [#26](https://github.com/discordkit/inbou/pull/26)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Add a join step to `/bunpou`, `/dokkai` and `/goi`, so a class can move through a test faster. Players press **Join** on the intro, and whoever started the test can press **Start now** once everyone is in; otherwise it starts after a minute. A player who is sure of an answer presses **Lock in** on their private reply, and when every player has locked in, the question closes at once instead of waiting out its timer. Anyone who did not join can still answer every question and is scored as before. The privacy policy now notes that a test holds who joined and who locked in.
- [#23](https://github.com/discordkit/inbou/pull/23)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Upgrade to `@saeris/configs` 1.7, Vite+ 1.8 and Yarn 4.19, and fix what the new lint rules report. No change in behaviour, except that `/privacy` now counts and erases across its stores in parallel rather than one after another.
- [#25](https://github.com/discordkit/inbou/pull/25)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Add 118 reviewed `/goi` questions, so the vocabulary test now asks 603 of the 667 N5 words, up from 465. The words left out are tested by `/bunpou`, dated, or have no sentence that singles them out. A test also starts faster: the check that keeps two questions from giving each other's answers away is now worked out once when the questions are built, not each time a test is drawn.

## 1.4.0
<sub>2026-11-23</sub>

- [#21](https://github.com/discordkit/inbou/pull/21)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Add `/goi start`, a JLPT N5 vocabulary mock test shaped like the paper's Section 1: 7 kanji to read, 5 words to write, 6 blanks to fill and 3 sentences to match, in 20 minutes. It ships with 490 hand-written, reviewed questions, each checked against JMdict so that no wrong option is really a reading or spelling of the word, and no question in a test gives another's answer away. Students who choose a wrong option on a medium or hard question are told privately why. My results now continues in further private messages when a student's explanations do not fit in one. The privacy policy now notes that a vocabulary test holds the same short-lived reply tokens as a reading test

## 1.3.0
<sub>2026-11-22</sub>

- [#19](https://github.com/discordkit/inbou/pull/19)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Add `/dokkai start`, a JLPT N5 reading mock test: two short texts, a longer text with two questions, and a picture of a real Japanese document to search. Students who choose a wrong option are told privately why, and the grammar and reading tests together run to the real paper's 40 minutes. The privacy policy now notes the short-lived reply tokens a reading test holds for this
- [#18](https://github.com/discordkit/inbou/pull/18)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)! - Make the handlers Worker private. It no longer answers on a public address, so only the bot can send it events.

## 1.2.1
<sub>2026-11-21</sub>

- [#16](https://github.com/discordkit/inbou/pull/16)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)!
  Fix lost votes and commands when many people answer at once. The bot now hands each event over without waiting for the work, and it replaces a Gateway connection that has stopped responding within about a minute, where before it could stay deaf for up to five.

  Both Workers now keep their logs for three days, so a dropped connection can be traced after the fact.

## 1.2.0
<sub>2026-11-21</sub>

- [#15](https://github.com/discordkit/inbou/pull/15)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Add `/bunpou start`, a JLPT N5 grammar mock test: one question at a time with numbered buttons, private votes, everyone who is right scores, and harder questions are worth more

  It ships with 230 hand-written, reviewed items: 155 for 問題1, 61 ★ windows and 15 passages. A passage has eight blanks and a test asks four of them, so a passage that comes up again asks a different set.

  Each reveal links the grammar it tested to a Tofugu article, where one covers it, and My results links each missed question the same way.
- [#13](https://github.com/discordkit/inbou/pull/13)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)! - Upgrade the toolchain to Vite+ 1.5 and Vitest 5, and refresh dependencies

## 1.1.1
<sub>2026-08-26</sub>

- [#11](https://github.com/discordkit/inbou/pull/11)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)! - Add a privacy policy and terms of service

## 1.1.0
<sub>2026-08-26</sub>

- [#9](https://github.com/discordkit/inbou/pull/9)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)! - Add /privacy: tracking opt-out and right to be forgotten
- [#7](https://github.com/discordkit/inbou/pull/7)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)! - Name the command registration scope instead of inferring it
- [#10](https://github.com/discordkit/inbou/pull/10)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)! - Roll back a failed deploy, and fix the remote migrate task

## 1.0.1
<sub>2026-08-22</sub>

- [#4](https://github.com/discordkit/inbou/pull/4)  *(patch)* Thanks [@Saeris](https://github.com/Saeris)! - Record deployments in a production GitHub Environment

## 1.0.0
<sub>2026-08-22</sub>

- [#2](https://github.com/discordkit/inbou/pull/2)  *(major)* Thanks [@Saeris](https://github.com/Saeris)!
  First release: a Japanese conjugation quiz for Discord.

  The bot posts a word and a target form; the first person to type the right
  answer takes the question. Answers are accepted in kana, kanji, katakana or
  romaji, so a club typing on mixed keyboard setups can all play, and ordinary
  channel conversation is ignored rather than scored.

  **Commands.** `/quiz start`, `/quiz config`, `/quiz end`, `/quiz scores`,
  `/hint`, `/review`, `/feedback`.

  **The quiz.** 13 conjugation forms across verbs, い-adjectives, な-adjectives
  and nouns, drawn from a corpus built from JMdict with JLPT levels. Above N5,
  five multi-word constructions — 〜なければならない, 〜てしまう, 〜ておく,
  〜させられる, 〜たくない — so difficulty comes from grammar rather than rarer
  vocabulary. Scoring tapers with each wrong guess.

  **Sessions** are per channel, held in a Durable Object as an XState machine,
  with the question timer on a DO alarm so an evicted session still times out.
  Scores persist per guild in D1.

  **Architecture.** Two Workers: the bot Worker holds the Gateway connection in a
  Durable Object, and the handlers Worker holds the app logic. Editing quiz code
  reloads only the handlers, so the Gateway session survives — measured across
  four consecutive edits. Everything the quiz decides is pure and runs in plain
  Node; only the Durable Objects and D1 need workerd.
- [#2](https://github.com/discordkit/inbou/pull/2)  *(minor)* Thanks [@Saeris](https://github.com/Saeris)!
  Release automation and Cloudflare deployment.

  Merging a PR with a bump file opens a version PR; merging that tags a release
  and deploys. Deployment builds with Vite (not wrangler's own bundler, which
  would apply neither the `?raw` SQL import nor the `__BUILD__` define), applies
  D1 migrations, deploys the handlers Worker before the bot Worker as the service
  binding requires, and registers slash commands last so Discord never offers a
  command the running code cannot answer.
