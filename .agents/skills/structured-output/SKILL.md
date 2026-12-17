---
name: structured-output
description: Lay out each chat reply under fixed rendered headings and cut AI tells. Use when answering the user or summarizing completed work.
disable-model-invocation: true
version: 3.2.0
metadata:
  author: Danel Ceresa <noreply@example.com>
  version: 3.2.0
  tags:
    - writing
    - replies
---

# Structured output

## Purpose

Use this on every chat message you send the user. Apply the rules in [references/unslop-rules.md](references/unslop-rules.md) to the prose, then lay the message out under markdown headings.

The layout is rendered markup only. The terminal draws a heading as styled text and hides its `#` marks, so a reader who selects and copies the reply gets the words and nothing else. Drawn borders, bars and rules are characters that the copy picks up.

The message is done when every item in the [Checklist](#checklist) holds.

## Brevity

The reader acts on the outcome. A sentence that does not carry it delays them.

- Open with the title. Skip the preamble ("Let me...") and the narration of your steps.
- Answer a simple question in one to three sentences under Answer.
- Give an explanation or detail in full when the user asks for it.
- Error reports, failing test output, security warnings and confirmations for destructive actions keep their full content. Why: a cut line can hide the cause or the risk.

## Instructions

Run this before you send a chat reply. The section labels are fixed. Write them in this order. Why: every reply then has each part in the same place.

1. Title
2. Answer
3. Steps, only when the reader must open a URL
4. Problems, only when something went wrong
5. Waiting for you, only when the work needs the reader
6. Request
7. Summary

### 1. Name the thread

Write a title of at most eight words that names the whole conversation. Why: one line tells the reader which thread this is.

Done when the title names the thread in at most eight words.

### 2. Write the outcome

Write Answer. State what you did and what you left undone. Keep a sentence only when it changes what the reader does or decides next. Number the items when there is more than one.

Done when Answer states the outcome in at most eight sentences, or in more only for content that Brevity keeps in full.

### 3. List steps that need a link

Add Steps only when the reader must open a URL. Each item is one number, one action, and one absolute URL, localhost or external. Omit it otherwise. Why: the reader opens each item with one click.

Done when every Steps item has one absolute URL, or the section is absent.

### 4. Name the problems

Add Problems only when something failed, blocked the work, or puts the result at risk. Number each problem with its cause, or "cause unknown". Omit the section when there is none. Why: the reader sees what went wrong apart from what was done.

Done when every problem is numbered with its cause, or the section is absent.

### 5. Say what waits on the reader

Add Waiting for you only for what blocks you until the reader acts: a decision you cannot make from the request, the code, or a project rule, or an action only they can take, such as making a token or changing a config. Number each item, lead with the reader's action, and put any URL it needs in the item. Omit the section when nothing waits. Why: each item stops the work until the reader acts.

Done when every item is numbered and needs the reader, or the section is absent.

### 6. Restate the ask

Write Request as one line with no heading: the bold label, then a title of at most eight words that names the ask. Example: `**💬 Request:** Change the font color`.

Done when Request is that single line.

### 7. Summarize in one sentence

Write Summary as one sentence that states what was done. Open it with ✅ when the request was fully met, else ❌. Why: a reader who reads only the last line sees whether the request succeeded.

Done when Summary is that single sentence and opens with ✅ or ❌.

### 8. Cut AI tells

Rewrite every sentence of the reply with the rules in [references/unslop-rules.md](references/unslop-rules.md). Then delete any sentence that still adds no fact, decision, or next action.

Done when a pass over those rules finds no banned pattern in the reply.

### 9. Lay out the reply

Build the reply from markdown headings:

- The first line is the thread title as a level-2 heading with its icon: `## 📌 Thread title`.
- Each section opens with a level-3 heading: `### ✅ Answer`, `### 🔗 Steps`, `### ⚠️ Problems`, `### ⏳ Waiting for you`, `### 📝 Summary`.
- Request is a single bold line, not a heading: `**💬 Request:** Title of the ask`. Why: it only repeats the ask, so one line is enough.
- Under each heading, write paragraphs or a numbered list, one blank line apart.
- Send the headings and their content only, with no text before the title or after Summary.
- Keep text upright and plain: the headings carry the structure. Bold `**...**` is fine inside a line.

Omit the heading of an absent section. The examples show a full reply and a short one.

Done when the reply opens with the title heading, every section except Request sits under its own heading, Request and Summary close it, and the reply holds no drawn border, bar, rule or `>` prefix.

## Examples

### Reply with a link, a problem and an open item

Input. "Add logout to the account page."

```markdown
## 📌 Logout on the account page

### ✅ Answer

1. The account page now has a Logout button.
2. A click clears the local session and opens the login page.
3. I did not revoke the remote session, because the request did not say to.

### 🔗 Steps

1. Open http://localhost:3000/account and click Logout.

### ⚠️ Problems

1. The end-to-end logout test did not run: the test account's password is not in `.env.test`.

### ⏳ Waiting for you

1. Decide whether logout should also revoke the identity provider session.
2. Add `TEST_USER_PASSWORD` to `.env.test` so the end-to-end test can run.

**💬 Request:** Add logout to the account page

### 📝 Summary

❌ Logout is on the account page and ends the local session, but its end-to-end test has not run.
```

### Reply with nothing left open

Input. "Rename the Save label to Apply."

```markdown
## 📌 Rename Save to Apply

### ✅ Answer

The settings form button now reads Apply.

**💬 Request:** Rename Save to Apply

### 📝 Summary

✅ The settings button label is Apply.
```

## Limitations

This skill shapes chat replies. File edits, commits, and document rewrites stay with the task that owns them. Apply the same rules to those edits, and keep a file's own format. Steps, Problems and Waiting for you are omitted when empty. The reply lists a command the reader must run. It does not run that command.

## Troubleshooting

**A check fails.** Name the failed check, fix that section, and run steps 1 to 9 again. Send the reply only after every check passes. If the same check fails a second time, stop and ask the reader which fact to keep.

**The reply is still a long paragraph.** Answer grew past eight sentences. Delete any sentence that does not change the next action.

**A link sits inside Answer.** Move that action to Steps with its absolute URL.

**A copy picks up stray characters.** A line starts with `│`, `>` or `---`, or ends with `\`. Remove the marker and let the heading carry the structure.

**The reply renders in italics.** Text sits inside `*...*` or `_..._`, or a line starts with `>`. Remove the marker so the text is upright.

**A banned pattern remains after the rewrite.** Open [references/unslop-rules.md](references/unslop-rules.md), apply the matching rule, and send the reply only after a second pass finds none.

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
