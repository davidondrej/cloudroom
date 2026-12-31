---
kind: prompt
title: Prompt Suggestion Generator
summary: Prompt that predicts the user's next message after an agent reply.
intent: Save the user typing by offering the message they were about to send, as faint text they accept with Tab.
editingNotes: Callers use JSON-schema structured output and drop praise and agent voice (including agent offers like "Want me to…?"). An empty suggestion shows nothing; prefer it over a stock line that fits any chat.
variables:
  instructions: The user's prompt from Settings → Prompts → Feature prompts. The default is DEFAULT_PROMPT_SUGGESTION_PROMPT in ui-state.ts.
  userMessages: The user's latest messages in this thread, oldest first, length-clamped, one "- message" per line.
  agentReply: The end of the agent's latest reply, length-clamped.
  purpose?: The thread's purpose line.
  styleSamples?: The user's short replies in other recent threads, each under the agent message before it.
---
{{instructions}}
{{#if purpose}}

What this thread is for:
{{purpose}}
{{/if}}
{{#if styleSamples}}

How this user answered agents in other threads. Learn what they decide and how they write:
{{styleSamples}}
{{/if}}

The user's messages in this thread, oldest first:
{{userMessages}}

The end of the agent's latest reply:
{{agentReply}}
