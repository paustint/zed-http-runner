; Bodies are highlighted by their shape: JSON objects and arrays, XML/HTML.

((body) @injection.content
  (#match? @injection.content "^[ \t\r\n]*[\\[{]")
  (#set! injection.language "json"))

((body) @injection.content
  (#match? @injection.content "^[ \t\r\n]*<(!(?i:doctype)[ \t]+(?i:html)|(?i:html)[ \t>])")
  (#set! injection.language "html"))

((body) @injection.content
  (#match? @injection.content "^[ \t\r\n]*<([?A-Za-z])")
  (#not-match? @injection.content "^[ \t\r\n]*<(!(?i:doctype)|(?i:html)[ \t>])")
  (#set! injection.language "xml"))

; curl -d / --data-raw / --json '{...}' in single quotes.
((curl_command
  (option) @_opt
  .
  (argument
    (raw_string
      (string_content) @injection.content)))
  (#match? @_opt "^(-d|--data|--data-raw|--data-binary|--data-ascii|--json)$")
  (#match? @injection.content "^[ \t\r\n]*[\\[{]")
  (#set! injection.language "json"))
