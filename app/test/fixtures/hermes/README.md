# Authored ACP frames

`fake-acp.ts` sends these after its turn ends (`REPLAY:<name>`), as an ACP agent such as Hermes does when a
background job it started finishes. They are written by hand for the tests, not recorded: each line is
`{"after": ms, "update": <session/update params.update>}`.

What the tests rely on, and what an edit must keep:

- the order of the updates: words, then (in `agent-started-tool`) a tool call and its result, more words, a usage
  report, and a `config_option_update` last;
- one `messageId` repeated on every chunk of the same message, and a new one for the words after the tool call;
- the gaps between `after` values (the fake waits for each gap, up to 200 ms): chunks of a message share one time,
  the usage report follows soon after, and the closing update about 100 ms later;
- the text, the tool's command (`echo checked`) and the usage numbers, which the tests compare.
