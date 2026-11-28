///|
test "CodeBuddy transcripts are found under its own runtime directory" {
  assert_true(runtime_kind("codebuddy"))
  assert_eq(transcript_dir("codebuddy"), "codebuddy/sessions")
}
