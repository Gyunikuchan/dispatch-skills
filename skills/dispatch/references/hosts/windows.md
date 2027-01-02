# Windows

<!-- role: host, verifier-lead -->
In Windows PowerShell 5.1, never inline JSON: pass a file, or set `$OutputEncoding = [Text.Encoding]::UTF8` and pipe to `-`.
<!-- /role: host, verifier-lead -->
<!-- role: host -->
It has no `&&`: chain as `a; if ($?) { b }`.
<!-- /role: host -->
