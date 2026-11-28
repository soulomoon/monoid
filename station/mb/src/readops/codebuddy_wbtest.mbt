///|
test "CodeBuddy profiles retain their runtime in usage views" {
  let profile = @jsjson.parse(
    #|{"runtime":"codebuddy","access":{"kind":"env"}}
  )
  assert_eq(first_runtime(profile), "codebuddy")
}
