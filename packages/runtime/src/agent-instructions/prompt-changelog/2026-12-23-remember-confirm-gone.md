# `remember_confirm` is no longer offered

`remember_confirm` could only finish a question that the old `remember` tool had
asked. No such question is open and nothing can ask one any more. New chats never
had the tool. A chat that saved it stops being offered it at its next prompt epoch
(a compaction or a model switch); until then its definition stays in the request
unchanged, and a call to it answers that the tool is not available right now.

Nothing is added. A chat that listed the tool loses its definition, 1,570 bytes
as JSON.
