# Tasks, branches and history

On a server, several people (and assistants) change the data at once without stepping on
each other. This page is about working there; a local `sapwood.json` has none of it, just
the data.

## Tasks

Your edits go into a **task**: your changes, on top of a branch, that only you see as
current until you **land** them. You don't need to start one: your first edit on a branch
makes one, your **current task**, and the web app shows it in the task bar with its
validation and a Land button.

```bash
sapwood set Blaster cooldown=0.4         # "Set cooldown on Blaster (task 12)."
sapwood task                             # its changes, how far behind it is, conflicts, issues
sapwood undo                             # and redo: step by step, within the task
sapwood task land -m "Faster Blaster"    # a commit on the branch, for everyone
```

- **Several at once:** `task new [<name>]` starts another (and makes it current),
  `task list` and `task switch <id>` move between them, `task name <name>` names one. The web
  app's task bar does the same.
- **Reading:** on a server, reads show your current task (your edits so far), or the branch
  as it is when you have none. `--head` reads the branch as landed; `--task <id>` another
  task; `--commit <id>` any commit.
- **Everyone's tasks are visible:** the home page lists other people's open tasks, and each
  task's changes open as a diff (`/tasks/<n>/changes` in the web app).
- **Leaving one:** `task abandon` puts it aside; it's kept, and `task reopen <id>` brings it
  back.

## Landing

A land puts the task onto the branch's latest commit (its **head**), checks the result, and
makes a commit:

1. **Others landed first?** The task is moved onto the new head. This usually happens on its
   own, as you work: a task behind the head is moved on when it's next read, if nothing
   conflicts.
2. **Conflicts** stop the land until settled. One is a cell both of you changed differently,
   a row one changed and the other deleted, a row moved to two places, an ID renamed to two
   names, or a schema property set two ways. `sapwood task` numbers them, with both sides'
   values ("Blaster's cooldown (Weapons!E2): yours 0.4, the branch's 0.45"). Settle them when
   landing (`--resolve 1=mine --resolve 2=theirs`, or `--resolve all=theirs`), in the web
   app's land form, or by editing the cell. Rows added by both sides, and edits to different
   cells of a row, aren't conflicts.
3. **Validation** runs on the combined result, so problems that only show up together (the
   same ID made in two tasks, a ref to something the other task deleted) are caught. Errors
   stop the land; warnings don't.
4. The commit is made, and everyone's open tasks move onto it.

What you undid and hadn't redone is kept: after a land it's in a new task, ready to redo.

## Roles

| Role | Can |
|---|---|
| **Viewer** | Read everything, export |
| **Editor** | Edit data and scratch, land tasks, make and merge branches, manage sheets |
| **Developer** | Also change the schema, rules and wizards, and make and move packs |
| **Admin** | Also manage people and their roles (the Admin page, or `sapwood-server user add`) |

Who may do something is checked when the change is made: a Developer's schema change can be
landed by any Editor.

**Tokens** for the command line, CI and assistants can be narrower than their owner:
`--read-only`, `--no-land` (edit, but a person lands), `--only-branch <b>`, `--role <r>`,
`--expires <date>`. Make them with `sapwood token create`, or on the web app's Your tokens
page, where they can be revoked. An assistant connected through MCP can never land, merge
or discard, whatever its token can do.

## Branches

A **branch** is a line of commits of its own: a staging branch for the next release, a
branch to try a balance change. `main` is the first; others fork from a branch's head.

```bash
sapwood branch create balance-pass       # from main, or --from <branch>
sapwood branch switch balance-pass       # where your commands work from now on
sapwood branch status                    # commits to merge, commits to sync, conflicts
sapwood branch sync                      # bring in what landed on main since
sapwood branch merge -m "Balance pass"   # into main, as one merge commit
sapwood branch discard balance-pass      # put it aside (kept, never deleted)
```

- **Tasks land onto the branch** they're on, exactly as above.
- **Sync** brings the parent's new commits in, for a long-running branch that needs the
  hotfixes landed on `main`. **Merge** brings the branch's changes into the parent as one
  commit; the branch's own commits stay in history. Both take `--resolve` for conflicts, with
  *mine* the branch, and both are refused while there are validation errors.
- `--branch <name>` (or `$SAPWOOD_BRANCH`) works on another branch for one command.
- Every branch can be read and exported, for testing a build against staging.

## History

Commits are never changed or removed.

```bash
sapwood log                    # this branch's commits, newest first (-n 50 for more)
sapwood get Blaster --commit 3fa2c1
sapwood export --out old --commit 3fa2c1
sapwood revert 3fa2c1          # a new task that undoes that commit
sapwood restore 3fa2c1         # a new task taking the branch back to how it was then
```

A commit can be named by the start of its ID (4 characters or more). `revert` and `restore`
make tasks, not commits: check them with `sapwood task`, settle any conflicts with what came
after, and land them like any other.

In the web app, the History tab lists commits, each opening what it changed. The History of
an entity (in its form, or a row's menu) or of a cell (a cell's menu) lists every commit that
changed it, with what changed.
