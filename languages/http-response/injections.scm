; The response tab injects JSON only. HTML would bring JavaScript (and its
; runnable queries) along, and a response body is written by a server.

((body) @injection.content
  (#match? @injection.content "^[ \t\r\n]*[\\[{]")
  (#set! injection.language "json"))
