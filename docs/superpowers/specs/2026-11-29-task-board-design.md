# Task board

A chat that runs many subagents writes hundreds of events a minute, nearly all
of them the subagents'. Its owner, on a phone, wants to know what is being
worked on and how far along it is. The board is a second view of a chat that
says only that. Nothing in it scrolls by: tasks appear, move and go.

## Who writes it

- Only the chat's main agent, with one tool (`mcp__taskboard__update`; `read`
  gives it back). Every write replaces what it changes. Calls and results are
  left out of the chat.
- Claude tells only the PreToolUse hook which agent is calling (`agent_id`,
  absent for the main thread). The hook approves a call by its id, and the
  tool writes only for an approved id, once. If the hook does not run, nothing
  is written.
- An agent finishing never marks a task done.
- The guidance is in the tool server's instructions, not the system prompt,
  which a resumed conversation keeps from when it began.

## What it holds

One note; tasks (title, status, 2 to 6 stages of their own, a status line,
what it is about, a note per stage); up to 5 decisions with 2 to 4 options; the last 200
changes. It is kept beside the chat's log and survives restarts, account
switches and compaction. A fork takes the tasks, not the decisions. Stages have no default, so each task gets
steps that fit it, and they can change as the work does. An update
is all or nothing, and a mistake is told to the main agent.

A change is a task added, started, moved to another stage, stuck, finished or
removed. A reworded note or status line is not one, nor is the first filling
of a board. Changes are numbered, so a phone never compares clocks.

## Agents

Steps, current tool and running time come from Claude's own task reports, held
in memory. `[task:<id>]` in an agent's prompt puts it under that task; its
helpers follow it, and a resumed agent keeps its task. Others are shown apart.

## Protocol

Additive, so the protocol version stays: `watchBoard`, `unwatchBoard`,
`boardAgents`, a `board` push to the clients watching that chat, and
`boardAnswer` on `sendMessage`. An answer is an ordinary message; the decision
is marked answered once the chat has it, and stays until the main agent clears
it. Following a board does not attach to the chat, so none of its stream is
sent. A new decision is an `attention` notification, taken down when settled.

## On the phone

- A two-icon switch beside Stop and Close: the chat, or its board. Each chat
  remembers which. In the chat, the board's icon counts unanswered decisions.
- The note and what changed since the owner last looked on this phone;
  decisions; totals; what is being worked on; then stuck, waiting, done today
  and earlier, folded. A task opens in place.
- A finished task stays where it is, green, for 5 seconds. One that is open
  stays until it is closed.
- Agent details are asked for only while a task is open and the app is on
  screen, every 5 seconds at most. Offline, the last board seen is shown.

## If it fails

The tool is loaded apart from the rest of the server: if it cannot be, chats
run without a board. A board that cannot be read is put aside, not written
over. A failed write is an error to the main agent, and the board is unchanged.

## Left out

The editor panel, one board across chats, reordering, and editing by hand.

## What is really running

A board says what its main agent last wrote. In two busy chats nearly every
task disagreed with what was running: "waiting" with agents on it, "working"
with nothing on it, one stage marked while agents worked on three. So:

- What is running comes only from Claude's own reports: agents, the main
  agent's background commands, and the main agent while it is in a turn. The
  phone's groups and blue dots follow that, not the status.
- Agents can be on several stages of a task at once, and each such stage is
  marked. A stage is the one named in `[task:<id>/<stage>]`, else the only one
  whose name is in what the agent says it is doing.
- "now" is the task the main agent itself is on. "outside" is a job Claude
  cannot see; it is shown with the time it was last checked, since nothing
  else can vouch for it.
- Each update answers with every difference. The main agent can put agents in
  their place through the tool, without sending them a message.
