import Foundation

// Exercise the helper's input and output boundaries without network or Keychain access.
for invalid in ["", ".", "..", "a/b", "a?b", "a#b", "a%b", "a\nb", "a@b", "🔑"] {
  precondition(SentryProject(invalid, "app") == nil)
  precondition(SentryProject("org", invalid) == nil)
}
let project = SentryProject("my-org", "my_app")!
precondition(project.url.absoluteString == "https://sentry.io/api/0/projects/my-org/my_app/events/?per_page=10&full=false")
let row = ["eventID": "123", "title": "Bearer fake-token", "user": "private", "extra": "private"]
let data = try JSONSerialization.data(withJSONObject: Array(repeating: row, count: 12))
let summaries = SentryProject.summaries(data, token: "fake-token")!
precondition(summaries.count == 10)
precondition(summaries[0] == ["eventID": "123", "title": "Bearer [redacted]"])
precondition(SentryProject.summaries(Data("error".utf8), token: "fake-token") == nil)
