; One "send" button per request. The captured text of the whole request is
; handed to the task as $ZED_CUSTOM_request, which works without reading the
; file from disk.
((request) @request @run
  (#set! tag http-request))

((curl_command) @request @run
  (#set! tag http-request))
