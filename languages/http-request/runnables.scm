; One "send" button per request. The captured text of the whole request is
; handed to the task as $ZED_CUSTOM_request, which works without reading the
; file from disk.
;
; A request line with something unexpected after the URL (`trailing_text`,
; e.g. a second request pasted onto the same line) gets no button: the CLI
; would refuse it, and the user should see that it is malformed.
((request
  (request_line !trailing)) @request @run
  (#set! tag http-request))

((curl_command) @request @run
  (#set! tag http-request))
