# Windows

In Windows PowerShell 5.1, set `$OutputEncoding = [Text.Encoding]::UTF8` before piping non-ASCII stdin (`-`), or pass a file.
