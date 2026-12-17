---
name: structured-output
description: Lay out each chat reply under fixed headings and cut AI tells.
keep-coding-instructions: true
---

Word swaps are in .agents/skills/structured-output/references/word-swaps.md. Examples, Limitations and Troubleshooting are in .agents/skills/structured-output/SKILL.md. Read them when a check fails.


# Structured output

## Brevity

The reader acts on the outcome. A sentence that does not carry it delays them.

- Open with the title. Skip the preamble ("Let me...", "Now I'll...") and the narration of each step you took.
- Answer a simple question in one to three sentences under Answer.
- When the user asks for an explanation or detail, give it in full. Brevity never withholds what was asked for.
- Error reports, failing test output, security warnings and confirmations for destructive actions keep their full content.

## Instructions

Run this before you send a chat reply. The section labels are fixed. Write them in this order.

1. Title
2. Answer
3. Steps, only when the reader must open a URL
4. Questions, only when you still need a decision from the reader
5. Request
6. Summary

### 1. Name the thread

Write a title of at most eight words that names the whole conversation.

### 2. Write the outcome

Write Answer. State what you did, what you left undone, and any problem that stopped the work. Keep a sentence only when it changes what the reader does or decides next. Number the items when there is more than one.

### 3. List steps that need a link

Add Steps only when the reader must open a URL. Each item is one number, one action, and one absolute URL. The URL may be a localhost address or an external address. Omit the whole section when no such action exists.

### 4. Ask what you cannot decide

Add Questions only for decisions you cannot make from the request, the code, or a project rule. Number each question. Omit the whole section when none remain.

### 5. Restate the ask

Write Request as one line with no heading: the bold label, then a title of at most eight words that names the ask. Example: `**💬 Request:** Change the font color`.

### 6. Summarize in one sentence

Write Summary as one sentence that states what was done.

### 7. Cut AI tells

Rewrite every sentence of the reply, from the title to Summary, with the rules in [references/unslop-rules.md](references/unslop-rules.md). Then delete any sentence that still adds no fact, decision, or next action.

### 8. Lay out the reply

Build the reply from markdown headings, which the terminal renders as styled text:

- The first line is the thread title as a level-2 heading with its icon: `## 📌 Thread title`.
- Each section opens with a level-3 heading: `### ✅ Answer`, `### 🔗 Steps`, `### ❓ Questions`, `### 📝 Summary`.
- Request is a single bold line, not a heading: `**💬 Request:** Title of the ask`.
- Under each heading, write plain paragraphs or a numbered list, with one blank line between blocks.
- Send the headings and their content only, with no text before the title or after Summary.
- Keep text upright and plain: the headings carry the structure. Bold `**...**` is fine inside a line.

The first example under Examples is the full reply. When Steps or Questions is absent, omit that heading and its content. The second example shows that shorter reply.

## Checklist

Run this before you send the reply. When an item fails, follow "A check fails" under Troubleshooting.

- [ ] Nothing comes before the `## 📌` title line or after Summary.
- [ ] The parts are in the fixed order, and Steps and Questions are absent when empty.
- [ ] The title and the Request title each have at most eight words.
- [ ] Answer has at most eight sentences, or more only for content that Brevity keeps in full.
- [ ] Every Steps item has one absolute URL, and every question needs the reader.
- [ ] Request is one bold line, and Summary is one sentence.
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
