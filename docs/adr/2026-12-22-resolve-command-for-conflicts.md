# A target's own command may resolve a conflict, with no agent

Date: 2026-12-22

## Decision

`.factory.yml` has two new optional keys that go together, `resolve` and `resolveTest`.

When a round merges the base branch and the merge has conflicts, prepare-patch runs `resolve` on the merged files, with git's conflict markers still in them. A file counts as resolved when it had markers before the command and has none after it, and no marker may be left anywhere in the diff. A conflict that leaves no markers, such as a file one side deleted, always goes to the author.

In a conflict round, when no conflicted file is left and `resolve` exited with 0, prepare-patch runs `resolveTest`. When that passes, the round is `resolved`: no author, no review and no gate commands. The gate pushes and the risk check runs. The change then always waits for a person, also when its ticket is trivial or the `merge_all` switch is on, because no review read the result.

Only the first try of the step can end this way. When a network error or a person runs it again in the same round, the clone may hold work that nobody reviewed, so the author and the review run.

In every other case the round is the one it was before, and the author also gets the output of both commands. A round for a person's requests always has an author, and `resolve` only takes conflicts off its list. So does a round whose ticket a person edited, because no agent has read the new text.

The commands come from the dashboard's Settings page or from the `.factory.yml` of the base branch, never from the change. The scripts they call are the merged ones, so a change can edit those, and the review of the round that edited them reads that edit. A target without the keys works as before, and so does one whose `.factory.yml` is not valid.

## Why

In one target, two pull requests that each bring a database migration both write it after the same one. When the first is merged, the second has to go after it, which changes the name of the migration before it in one file. From 2 to 22 December 2026, 48 merges left such a pair in conflict, and the conflict rounds for them took 58.8 hours. One round took 72 minutes on average, because the author, the review and the whole gate ran again.

The factory knows nothing about migrations. The target's command does, and it exits with an error when the order of the two may matter.

`resolveTest` is a key of its own, and not the gate's `test`, because the gate's checks on that target take from 16 to 120 minutes and `resolve` can only break the backend, whose checks take about ten.

A change that merges with no conflict gets no new check today. A resolved round gets `resolveTest`, so it is checked more than that.

## Considered options

- Let the factory put the migrations in order itself. This was rejected because it would need the rules of one migration tool, and each target has its own.
- Run `resolve` as a git merge driver. This was rejected because a driver sees one file at a time, before the others are merged, and the order of two migrations depends on all of them.
- Keep the review in a resolved round. This was rejected because no agent wrote anything new: the reviewer would read the diff it already approved plus what `resolve` changed.
- Let a later try of the step end with no author too. This was rejected because the factory would have to remember what the first try resolved and what the author had written since. From 18 November to 22 December 2026 a network error ran this step again once.
- Run `resolveTest` in the precommit gate. This was rejected because a failure there would have to send the round back to the author, who works in prepare-patch.
