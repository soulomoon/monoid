///|
test "CodeBuddy's kept ACP usage is counted" {
  let text =
    #|{"type":"usage","time":1000,"run":"r1","model":"hy4std","usage":{"inputTokens":100,"outputTokens":7,"cacheReadTokens":20,"cacheWriteTokens":5}}
  let calls = calls_of("codebuddy", @utf8.encode(text), false, { model: None, codex_id: None, window: None, speed: no_speed() })
  assert_eq(calls.length(), 1)
  assert_eq(calls[0].id, "codebuddy:r1")
  assert_eq(calls[0].model, Some("hy4std"))
  assert_eq(calls[0].input, 100.0)
  assert_eq(calls[0].output, 7.0)
  assert_eq(calls[0].cache_read, 20.0)
  assert_eq(calls[0].cache_write, 5.0)
}
