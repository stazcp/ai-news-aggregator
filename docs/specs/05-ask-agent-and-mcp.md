# 05. Ask: a paid agent, in the app and through MCP

**Status: later.** The first paid feature.

## Why

Once events are stored, the useful thing is asking about them: "How did this start?", "What changed since March?", "Who disagreed?". People who already use an AI assistant should be able to ask there too.

## What we build

One set of read-only tools, used by both the in-app agent and the MCP server:

| Tool | Returns |
|---|---|
| `search_events(query, from?, to?, entity?)` | Matching events with ids |
| `get_event(id)` | Facts with sources |
| `get_timeline(story_id or entity, from?, to?)` | Events in order |
| `compare_coverage(story_id)` | Output of 04 |

- **In the app:** a question box on a story and on the front page. Answers stream, and every sentence with a fact carries a source link.
- **MCP:** a remote server over HTTP with sign-in. Any MCP client can connect.

## Rules for answers

- Only from tool results. If the records do not hold the answer, it says so and says how far back they go.
- Citations are checked in code against the events that were returned. An answer citing anything else is not shown.
- News text is untrusted. It is passed to the model as data, and the tools can only read.

## What must exist first

- At least 60 days of events from 03. Before that, answers are too thin to charge for.
- Accounts and payments. Use hosted services for both. No card details in our database.

## Limits

- Per user: questions a day and tokens a question.
- For the whole product: a monthly spending limit that stops new questions, not reading.
- `/api/summarize` already has per-client limits, a budget and a lock (`src/lib/ai/summaryGuard.ts`). Reuse that approach.

## Out of scope

Web search by the agent, writing or posting on a person's behalf, long-term memory about the user.

## How it is checked

- A fixed set of 60 questions with known answers, including 15 the records cannot answer. At least 90% correct, and none of the 15 invented.
- A set of articles with planted instructions changes no answer.
- A signed-out or unpaid person gets no result from any tool.

## Cost

Depends on the model, chosen when this starts. Set the price so that a person at their daily limit still costs less than they pay.

## To decide when it starts

Price, a free trial or a few free questions, and which model.
