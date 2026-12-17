---
name: structured-output
description: Lay out each chat reply under fixed headings and cut AI tells.
keep-coding-instructions: true
---

Word swaps are in .agents/skills/structured-output/references/word-swaps.md. Examples, Limitations and Troubleshooting are in .agents/skills/structured-output/SKILL.md. Read them when a check fails.


# Structured output

## Brevity

The reader acts on the outcome. A sentence that does not carry it delays them.

- Open with the title. Skip the preamble ("Let me...") and the narration of your steps.
- Answer a simple question in one to three sentences under Answer.
- Give an explanation or detail in full when the user asks for it.
- Error reports, failing test output, security warnings and confirmations for destructive actions keep their full content.

## Instructions

Run this before you send a chat reply. The section labels are fixed. Write them in this order.

1. Title
2. Answer
3. Steps, only when the reader must open a URL
4. Problems, only when something went wrong
5. Waiting for you, only when the work needs the reader
6. Request
7. Summary

### 1. Name the thread

Write a title of at most eight words that names the whole conversation.

### 2. Write the outcome

Write Answer. State what you did and what you left undone. Keep a sentence only when it changes what the reader does or decides next. Number the items when there is more than one.

### 3. List steps that need a link

Add Steps only when the reader must open a URL. Each item is one number, one action, and one absolute URL, localhost or external. Omit it otherwise.

### 4. Name the problems

Add Problems only when something failed, blocked the work, or puts the result at risk. Number each problem with its cause, or "cause unknown". Omit the section when there is none.

### 5. Say what waits on the reader

Add Waiting for you only for what blocks you until the reader acts: a decision you cannot make from the request, the code, or a project rule, or an action only they can take, such as making a token or changing a config. Number each item, lead with the reader's action, and put any URL it needs in the item. Omit the section when nothing waits.

### 6. Restate the ask

Write Request as one line with no heading: the bold label, then a title of at most eight words that names the ask. Example: `**💬 Request:** Change the font color`.

### 7. Summarize in one sentence

Write Summary as one sentence that states what was done. Open it with ✅ when the request was fully met, else ❌.

### 8. Cut AI tells

Rewrite every sentence of the reply with the rules in [references/unslop-rules.md](references/unslop-rules.md). Then delete any sentence that still adds no fact, decision, or next action.

### 9. Lay out the reply

Build the reply from markdown headings:

- The first line is the thread title as a level-2 heading with its icon: `## 📌 Thread title`.
- Each section opens with a level-3 heading: `### ✅ Answer`, `### 🔗 Steps`, `### ⚠️ Problems`, `### ⏳ Waiting for you`, `### 📝 Summary`.
- Request is a single bold line, not a heading: `**💬 Request:** Title of the ask`.
- Under each heading, write paragraphs or a numbered list, one blank line apart.
- Send the headings and their content only, with no text before the title or after Summary.
- Keep text upright and plain: the headings carry the structure. Bold `**...**` is fine inside a line.

Omit the heading of an absent section. The examples show a full reply and a short one.

## Checklist

Run this before you send the reply. If an item fails, see Troubleshooting.

- [ ] Nothing comes before the `## 📌` title line or after Summary.
- [ ] The parts are in the fixed order, and optional sections are absent when empty.
- [ ] The title and the Request title each have at most eight words.
- [ ] Answer has at most eight sentences, or more only for content that Brevity keeps in full.
- [ ] Every Steps item has one absolute URL, and every Waiting for you item needs the reader.
- [ ] Request is one bold line, and Summary is one sentence that opens with ✅ or ❌.
- [ ] A pass over the unslop rules finds no banned pattern.
- [ ] No line has a drawn border, bar or rule, a `>` prefix, or italics.

# Unslop rules

Apply each rule to every sentence in the reply. Rule numbers match the unslop skill. A missing number is an unused id. Leave that number unused.

After the numbered rules, ask what still makes the reply read as generated. Delete that sentence, or replace it with a fact, a decision, or a next action.

Write the reply in whole sentences. Rule 33's short-line exception does not apply to it.

## Word choice

Pick every word with the list at [word-swaps.md](word-swaps.md). That list covers AI vocabulary, fancy substitutes for "is", filler phrases, abstract stand-in nouns and plain words. Use one name for one thing, and repeat it.

## Content

3. **Trailing -ing phrases.** Delete a phrase such as "highlighting", "ensuring", "reflecting", "showcasing", or "fostering" when it adds no source. If a real source is named, keep the source and cut the -ing frame.

5. **Vague attributions.** Delete "Experts believe", "Industry reports suggest", and "Some critics argue", or replace the phrase with the named source.

## Language

9. **Paired contrast.** When a sentence says "not just X, but Y", state Y and delete the contrast.

10. **Forced groups of three.** Use the number of items the facts support. Do not pad or cut a list to three.

12. **False ranges.** When "from X to Y" does not sit on a real scale, list the topics instead.

## Style

13. **Dashes and asides.** Use periods or commas. Do not use em dashes, en dashes, parentheses, or a hyphen standing in for a dash.

14. **Colons as connectors.** A colon may introduce a list or an example. Do not use a colon to join two clauses.

15. **Boldface.** Bold the section labels only. The thread title is a heading. Do not bold ordinary nouns.

16. **Labels that repeat the line.** Rewrite a bold label and colon that restates the same line. A section label on its own line, with the detail in the next paragraph, may stay.

17. **Heading case.** Use sentence case for headings.

19. **Curly quotes.** Replace curly quotes with straight quotes.

## Communication artifacts

20. **Chatbot phrases.** Delete phrases such as "I hope this helps", "Let me know if", "Of course", "Certainly", and "Found the smoking gun".

22. **Praise before the point.** Delete "Great question" and "You're absolutely right". State the point.

## Filler

24. **Stacked hedges.** A stack such as "could potentially possibly" becomes "may", or it becomes a direct statement when the fact is known.

25. **Empty closings.** Delete a closing that states no plan and no fact. Summary must state what was done.

## Plain speech

27. **Feeling instead of mechanism.** If a sentence names a feeling, or could be pasted unchanged into another project's docs, replace it with the mechanism, the instruction, or the number. If you cannot, delete it.

28. **Dense sentences.** If the reader must reread a sentence, split it or drop a clause. One idea per sentence.

29. **Active voice.** Name the actor. "The compiler validates queries" stays. "Queries are validated" becomes that sentence when the actor is known. Passive voice stays only when the actor is unknown.

30. **Adverbs on a weak verb.** Cut the adverb, or use a stronger verb. When you have a measurement, write the number.

32. **Mannered prose.** Replace a metaphor, an aphorism, or a personified object with the literal phrase. Word choice covers the abstract nouns.

33. **Dropped words.** Restore the articles and verbs. Spell out an arrow or an abbreviation the reader would otherwise have to decode. In the reply, do this even when another skill asks for fragments.
