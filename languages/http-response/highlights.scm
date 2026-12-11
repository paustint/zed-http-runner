; Zed applies the last matching pattern, so general rules come first.

(comment) @comment

; REST Client request metadata: "# @name login", "// @no-redirect", ...
((comment) @preproc
  (#match? @preproc "^(#|//)[ \t]*@[A-Za-z-]+"))

(separator) @punctuation.special
(separator
  title: (title) @title)

; ---------------------------------------------------------------- variables

(variable_declaration
  "@" @punctuation.special
  name: (variable_name) @variable
  "=" @operator)

(variable_declaration
  value: (value) @string)

(variable) @variable.special

; ---------------------------------------------------------------- requests

(method) @keyword

(url) @link_uri

(http_version) @constant

(header
  name: (header_name) @property
  ":" @punctuation.delimiter)

(header
  value: (value) @string)

; ---------------------------------------------------------------- responses

(status_line) @title

(status_line
  status: (status) @number)

(reason_phrase) @title

; ---------------------------------------------------------------- curl

(command_name) @function

(option) @attribute

[
  (raw_string)
  (ansi_c_string)
  (string)
] @string

(word) @string

(escape_sequence) @string.escape

; $VAR, $(cmd), `cmd`: zed-http refuses these, so make them stand out.
(expansion) @variable.special

(shell_operator) @operator

(line_continuation) @punctuation.delimiter

; The request URL, bare or quoted.
((argument
  (word) @link_uri)
  (#match? @link_uri "^https?://"))

((argument
  (raw_string
    (string_content) @link_uri))
  (#match? @link_uri "^https?://"))

((argument
  (string
    (string_content) @link_uri))
  (#match? @link_uri "^https?://"))

; -X POST: the method.
(curl_command
  (option) @_opt
  .
  (argument
    [
      (word) @keyword
      (raw_string (string_content) @keyword)
      (string (string_content) @keyword)
    ])
  (#match? @_opt "^(-X|--request)$"))
