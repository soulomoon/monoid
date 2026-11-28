///|
test "CodeBuddy's kept ACP messages appear in its timeline" {
  let out : Array[Entry] = []
  let state = ReadState::new()
  for line in [
    #|{"type":"user","time":1000,"text":"hello"}
    ,
    #|{"type":"assistant","time":2000,"text":"world"}
    ,
    #|{"type":"tool","time":3000,"name":"Read","id":"call1","args":{"file":"x"},"result":"done"}
  ] {
    assert_false(can_skip_record_bytes("codebuddy", @utf8.encode(line)[:]))
    timeline_of("codebuddy", @jsjson.parse(line), state, out)
  }
  assert_eq(out.length(), 4)
  assert_eq(out[0].kind, "user")
  assert_eq(out[0].text, "hello")
  assert_eq(out[1].kind, "assistant")
  assert_eq(out[1].text, "world")
  assert_eq(out[2].kind, "tool_call")
  assert_eq(out[3].kind, "tool_result")
}
