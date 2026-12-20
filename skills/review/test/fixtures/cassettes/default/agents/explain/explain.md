# Synthetic replay

## Areas
| # | Area | Where (file:line-range or symbol) | Weight | Why |
|---|---|---|---|---|
| 1 | Call order | `handler.go:80-110` | load-bearing | Controls the order of validation and parsing. |
| 2 | Configuration | `config.go:40-45` | plumbing | Default retry limit. |
