### Values changed (12)

| Section | Model | Value | Old | New |
|---|---|---|---|---|
| global | `claude-9` | cache_write | (none) | 5000000 |
| global | `claude-9` | cache_write_1h | (none) | 9000000 |
| global | `claude-9` | long | (none) | [{"above":200000,"input":4000000,"output":25000000,"cache_write":5000000,"cache_write_1h":16000000}] |
| global | `claude-9` | output | 20000000 | 25000000 |
| global | `claude-9` | tiers | (none) | {"batch":{"input":2000000,"output":20000000,"cache_write":5000000,"cache_write_1h":9000000,"long":[{"above":200000,"input":2000000,"output":20000000,"cache_write":5000000,"cache_write_1h":16000000}]}} |
| groq | `llama-9` | cache_write | (none) | 3000000 |
| groq | `llama-9` | cached | (none) | 500000 |
| groq | `llama-9` | long | [{"above":1000,"input":3000000}] | (none) |
| groq | `llama-9` | max_output | 100 | 150 |
| groq | `llama-9` | mode | "chat" | "responses" |
| groq | `llama-9` | tiers | (none) | {"fast":{"input":6000000,"output":2000000,"cached":100000,"cache_write":3000000},"flex":{"input":750000,"output":3000000,"cached":500000}} |
| groq | `llama-9` | tools | {"web_search":40000} | {"web_search":50000} |

### Models added (1)

- xai `grok-4.7`

### Models removed (2)

- global `claude-8`
- poe `m`

### Max output equal to the context window (1)

- xai `grok-4.7`
