(request
  (request_line) @name) @item

((curl_command
  (command_name) @context
  (argument) @name) @item
  (#match? @name "^['\"]?https?://"))
